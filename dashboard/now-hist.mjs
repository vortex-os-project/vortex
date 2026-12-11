// Meter history for /api/now (`hist` on resource meters). Pure logic with an explicit clock:
// the server feeds it its OWN observations (local values every 5 s; a remote source's values only
// when a NEW report arrives), and decorates the /api/now resources with `hist`. Nothing is written
// to disk and a remote document can never supply `hist` itself (the normalizer drops unknown fields).
//
// hist = { step: 5, end: <server observation time, ms>, v: [up to 60 numbers | null] }, oldest first.
// Slots are 5 s buckets of the server clock. A null is a break in the line.

const STEP_MS = 5000;
const SIZE = 60;
const REMOTE_FILL_MAX_MS = 30_000;      // a new report within 30 s of the previous one bridges the slots between
const LOCAL_FILL_MAX_MS = 7500;         // local: one skipped timer slot (jitter) is bridged, a missed collection is not
const MAX_METERS = 4;
const MAX_RESOURCES = 32;
const MAX_BYTES = 40 * 1024;

export function createNowHistory(opts = {}) {
  const step = opts.stepMs ?? STEP_MS;
  const size = opts.size ?? SIZE;
  const remoteFillMs = opts.remoteFillMaxMs ?? REMOTE_FILL_MAX_MS;
  const localFillMs = opts.localFillMaxMs ?? LOCAL_FILL_MAX_MS;
  const maxMeters = opts.maxMeters ?? MAX_METERS;
  const maxResources = opts.maxResources ?? MAX_RESOURCES;
  const maxBytes = opts.maxBytes ?? MAX_BYTES;

  // sourceId -> { lastGen, res: Map(resId -> Map(meter key -> series)) } (meter key: meterKey below)
  const stores = new Map();
  const r1 = (n) => Math.round(n * 10) / 10;
  const slot = (t) => Math.floor(t / step);

  function store(id) {
    let s = stores.get(id);
    if (!s) { s = { lastGen: undefined, res: new Map() }; stores.set(id, s); }
    return s;
  }
  // Put `value` into the slot of time t. Slots skipped since the last sample get `fill`.
  function put(series, t, value, fill) {
    const idx = slot(t);
    if (idx < series.endIdx) return; // the clock went backwards: ignore
    series.endT = Math.max(series.endT, t);
    if (idx === series.endIdx) {
      if (value !== null) series.v[series.v.length - 1] = value; // a gap mark never erases a real value
    } else {
      const missing = Math.min(idx - series.endIdx - 1, size);
      for (let i = 0; i < missing; i++) series.v.push(fill);
      series.v.push(value);
      if (series.v.length > size) series.v.splice(0, series.v.length - size);
      series.endIdx = idx;
    }
    if (value !== null) { series.lastReal = value; series.lastRealT = t; }
  }
  // A local meter with no value this look: the line breaks only once the last real value is older than the
  // tolerance (the sampler looks more often than values arrive, so a look without news is normal).
  function missLocal(ser, t) { if (t - ser.lastRealT > localFillMs) put(ser, t, null, null); }
  function fresh(label, unit, t, value) {
    return { label, unit, endIdx: slot(t), endT: t, v: [value], lastReal: value, lastRealT: t };
  }

  // A meter's stable identity: origin + label + unit (never its position in the list: values of another origin
  // dropping out must not shift a live meter onto a foreign line or restart its line).
  function meterKey(m) { return (typeof m.origin === "string" ? m.origin : "") + "\u0000" + m.label + "\u0000" + (typeof m.unit === "string" ? m.unit : ""); }
  // The meters of one resource that may carry history: finite numbers, the first of each identity, at most
  // maxMeters. Returns [[meter key, meter, unit, value], ...].
  function picks(meters) {
    const out = [];
    const seen = new Set();
    (Array.isArray(meters) ? meters : []).forEach((m) => {
      if (!m || typeof m !== "object" || typeof m.label !== "string") return;
      const unit = typeof m.unit === "string" ? m.unit : "";
      const key = meterKey(m);
      if (seen.has(key)) return; // a second meter with the same identity is not recorded
      seen.add(key);
      if (typeof m.value !== "number" || !Number.isFinite(m.value)) return;
      const val = r1(m.value);
      if (!Number.isFinite(val)) return; // 1e308 overflows when rounded: skip, like any non-finite value
      if (out.length < maxMeters) out.push([key, m, unit, val]);
    });
    return out;
  }

  function sweep(s) {
    for (const [rid, ms] of s.res) {
      for (const [i, ser] of ms) if (ser.v.every((x) => x === null)) ms.delete(i);
      if (!ms.size) s.res.delete(rid);
    }
  }

  // Record one observation of `resources` ([{ id, meters }]) at server time t.
  // local: a series without a value this tick gets a null; remote: only called for a NEW report.
  function observe(sourceId, t, resources, local) {
    const s = store(sourceId);
    const fillMs = local ? localFillMs : remoteFillMs;
    const present = new Set();
    for (const r of Array.isArray(resources) ? resources : []) {
      if (!r || typeof r.id !== "string") continue;
      const picked = picks(r.meters);
      let ms = s.res.get(r.id);
      if (!picked.length && !ms) continue;
      if (!ms) {
        ms = new Map();
        s.res.set(r.id, ms);
      }
      present.add(r.id);
      const keep = new Set();
      for (const [i, m, unit, val] of picked) {
        let ser = ms.get(i);
        if (!ser || ser.label !== m.label || ser.unit !== unit) { ms.set(i, fresh(m.label, unit, t, val)); keep.add(i); continue; } // label or unit changed: reset
        keep.add(i);
        const bridge = t - ser.lastRealT <= fillMs ? ser.lastReal : null;
        put(ser, t, val, bridge);
      }
      // a meter without a value this tick: local breaks the line; remote (gone, duplicate, over the
      // cap, not a finite number) loses its history
      for (const [i, ser] of [...ms]) {
        if (keep.has(i)) continue;
        if (local) missLocal(ser, t);
        else ms.delete(i);
      }
    }
    // a resource missing from the document: dropped (remote), or its line breaks and ends (local)
    for (const [rid, ms] of s.res) {
      if (present.has(rid)) continue;
      if (local) for (const ser of ms.values()) missLocal(ser, t);
      else s.res.delete(rid);
    }
    sweep(s);
  }

  // A remote source's result as the refresher saw it at server time t. Only a new, fresh report
  // is recorded; stale or failed reads break the lines.
  function observeRemote(sourceId, t, meta, resources) {
    const s = store(sourceId);
    if (!meta || !meta.ok || meta.stale) { gap(sourceId, t); return; }
    if (!meta.generatedAt || meta.generatedAt === s.lastGen) return; // nothing new to record
    s.lastGen = meta.generatedAt;
    observe(sourceId, t, resources, false);
  }
  function gap(sourceId, t) {
    const s = stores.get(sourceId);
    if (!s) return;
    for (const ms of s.res.values()) for (const ser of ms.values()) put(ser, t, null, null);
    sweep(s);
  }
  function observeLocal(t, resources) { observe("local", t, resources, true); }

  // Sources that are no longer configured lose their history ("local" always stays).
  function prune(activeIds) {
    const keep = new Set(activeIds);
    for (const id of [...stores.keys()]) if (id !== "local" && !keep.has(id)) stores.delete(id);
  }

  function histOf(sourceId, resId, m) {
    const ser = m && typeof m === "object" && typeof m.label === "string" ? stores.get(sourceId)?.res.get(resId)?.get(meterKey(m)) : undefined;
    if (!ser || ser.label !== m.label || ser.unit !== (typeof m.unit === "string" ? m.unit : "")) return undefined;
    // always `size` entries: the front is padded with null (no data yet), a gap is null too
    const v = ser.v.slice(-size);
    return { step: step / 1000, end: ser.endT, v: v.length < size ? Array(size - v.length).fill(null).concat(v) : v };
  }

  // groups: [{ id: sourceId, resources: [...] }] in display order (this PC first, then config order).
  // Returns the same groups with `hist` added to meters on COPIES; the input is not touched.
  // Over the byte budget, later resources lose their hist first.
  function decorate(groups) {
    let used = 0;
    let full = false;
    let withHist = 0; // resources that carry hist so far: the cap follows display order, not arrival order
    return groups.map((g) => ({
      ...g,
      resources: g.resources.map((r) => {
        if (!Array.isArray(r.meters) || !r.meters.length) return r;
        // a `hist` already on a meter (e.g. sent by a remote source) is never passed through
        const plain = r.meters.map((m) => { if (!m || typeof m !== "object" || !("hist" in m)) return m; const { hist, ...rest } = m; return rest; });
        // one line per meter identity: a second meter with the same identity shows none
        const shown = new Set();
        let hs = full || withHist >= maxResources ? [] : r.meters.map((m) => {
          if (!m || typeof m !== "object" || typeof m.label !== "string") return undefined;
          const k = meterKey(m);
          if (shown.has(k)) return undefined;
          shown.add(k);
          return histOf(g.id, r.id, m);
        });
        let n = 0;
        hs = hs.map((h) => (h && n++ < maxMeters ? h : undefined)); // at most maxMeters per resource
        const bytes = hs.reduce((n, h) => n + (h ? JSON.stringify(h).length : 0), 0);
        if (full || used + bytes > maxBytes) { full = true; return { ...r, meters: plain }; }
        used += bytes;
        if (bytes) withHist++;
        return { ...r, meters: plain.map((m, i) => (hs[i] ? { ...m, hist: hs[i] } : m)) };
      }),
    }));
  }

  // The source's identity changed (its url): nothing recorded under the old one may carry over.
  function drop(sourceId) { stores.delete(sourceId); }

  return { drop, observeLocal, observeRemote, prune, decorate, _stores: stores };
}
