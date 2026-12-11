// Remote vortex-now/1 documents → what the dashboard may show. Pure functions with an explicit clock.
//
// ORIGINS. A document may list where its values come from: `origins: [{ id, label?, state, observedAt }]`
// (`state`: ok | stale | down | unpublished). Every resource, item and notice then names its origin with
// `origin`; inside a resource, `meters[i].origin`, `counts[i].origin`, `memory.origin`, `stateOrigin` and
// `noteOrigin` may name another one (default: the resource's own `origin`). Slots, lanes and reserved slots
// belong to the resource's own origin. A document WITHOUT `origins` is one implicit origin observed at its
// `generatedAt` (older publishers keep working).
//   - An element whose origin is missing, not listed, or listed twice is dropped (notices included); a field
//     whose origin is invalid is dropped on its own. Nothing is attributed to the source as a fallback.
//   - Ids used twice drop every element with that id. A link (item → resource, item → parent item) that
//     points to something absent or to another origin is cut.
//
// TIME. Per origin, the EFFECTIVE observation time is min(observedAt, the time this dashboard first received
// that observedAt value): receiving the same value again, or a time in the future, never extends it. Values
// are shown until effective + 120 s; after that only the resource identity (id, label, kind) stays, with a
// "stale, last observed" marker. An origin whose observedAt is missing or unreadable is `down` from the start;
// one more than 5 minutes in the future shows no values ("clock skew"). An origin the publisher itself reports
// as stale, down or unpublished shows no values either.
//
// PUBLISHING. `publishEpoch: "<32 hex>:<counter>"` (a random id per publisher start, a counter that goes up
// whenever publishing opens or closes) and `withdrawn: true` (publishing stopped: no data) are passed on; the
// server decides what to keep (server.mjs).
import { normalizeMemory } from "./now-memory.mjs";

export const NOW_KEEP_MS = 120_000;          // values live this long after their effective observation time
export const NOW_FUTURE_MAX_MS = 5 * 60_000; // observedAt further ahead than this: clock skew, no values
export const ORIGIN_RE = /^[A-Za-z0-9_-]{1,32}$/;
export const PUBLISH_EPOCH_RE = /^([0-9a-f]{32}):(\d{1,15})$/;
const ORIGIN_STATES = new Set(["ok", "stale", "down", "unpublished"]);
const LEGACY = "*"; // the implicit origin of a document without `origins` (never a valid listed id)
export const SEEN_MAX = 1024; // first-receipt records kept per source (time-bounded; the oldest go first beyond this)
const MAX_ORIGINS = 32;
const MAX_COUNTS = 8;
export const NOW_ITEM_STATES = new Set(["running", "queued", "held", "waiting", "done", "failed", "stopped", "unknown"]);
export const NOW_RES_STATES = new Set(["ok", "busy", "maint", "down", "unknown"]);

export function nowStr(v, max = 160) {
  if (typeof v !== "string") return "";
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}
export function nowIso(v) {
  if (typeof v !== "string") return undefined;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
}
// ids from a remote document: only strings and finite numbers (an object could throw in String())
export function nowIdText(v) { return typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : ""; }
export function nowNum(v) { return typeof v === "number" && Number.isFinite(v) ? v : undefined; }
export function nowTag(v) {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/[^A-Za-z0-9._:/ -]/g, "").trim().slice(0, 60).trim();
  return s || undefined;
}

// ── item activity (optional) ──────────────────────────────────────────────────
// A work item may carry `activity`: what the job has been doing, as FIXED CODES AND WHOLE NUMBERS ONLY (no names,
// paths, commands or other text). The dashboard turns each code into its own label (now.js); nothing from the
// document is shown as written. Shape, codes and caps are the same as the publisher's (a bot that reports its jobs
// and the collector that republishes them), and normalization is at least as strict:
//   { v: 1, seq, elapsed, last, tools: { <category>: { ok, err } }, events: [{ k: <code>, t: <seconds> }] }
// `t`, `elapsed` and `last` are whole seconds since the item's `startedAt`. Only these fields survive; a field that
// is not a whole number in range is dropped on its own, an event with an unknown code or a bad time is dropped,
// and an unknown `v` drops the whole block. Events are kept in time order, one `run_start` and one `run_end:*`
// at most (the earliest), `run_end:*` only on an ended item, the newest ACT_MAX_EVENTS. A list longer than
// ACT_EVENTS_IN_MAX is not read at all. Seconds may not run past the item's own time frame: start → the origin's
// observation (running) or → `endedAt` (ended), plus one second.
export const ACT_VERSION = 1;
export const ACT_CATS = Object.freeze(["read", "search", "run", "edit", "web", "other"]);
export const ACT_REVIEWERS = Object.freeze(["codex", "gb10", "claude"]);
export const ACT_END_CODES = Object.freeze(["ok", "error", "timeout", "cancel"]);
export const ACT_EVENTS = Object.freeze(["run_start", ...ACT_REVIEWERS.map((r) => "reviewer_start:" + r), "reviewer_answer_ok", "reviewer_answer_missing",
  "post_ok", "post_retry", ...ACT_END_CODES.map((c) => "run_end:" + c)]);
const ACT_EVENT_SET = new Set(ACT_EVENTS);
export const ACT_MAX_EVENTS = 40;       // events kept per item (the newest)
export const ACT_EVENTS_IN_MAX = 200;   // a longer event list is not read
export const ACT_MAX_COUNT = 999_999;   // tool count cap
export const ACT_MAX_SEQ = 1e9;         // seq cap
export const ACT_MAX_SEC = 7 * 86400;   // seconds cap (t, elapsed, last)
const ENDED_STATES = new Set(["done", "failed", "stopped"]);
const whole = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : undefined);
const plain = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const own = (o, k) => (Object.hasOwn(o, k) ? o[k] : undefined);

/**
 * One item's `activity` → the allowed fields only, or undefined (nothing usable). `limitSec`: the largest number of
 * seconds since the start this item can carry; `ended`: the item has ended (only then may a `run_end:*` event stay).
 */
export function normalizeActivity(a, { limitSec = ACT_MAX_SEC, ended = false } = {}) {
  if (!plain(a) || own(a, "v") !== ACT_VERSION) return undefined;
  let top = Math.min(Number.isFinite(limitSec) ? Math.max(0, Math.floor(limitSec)) : 0, ACT_MAX_SEC);
  const out = { v: ACT_VERSION };
  const seq = whole(own(a, "seq"), 0, ACT_MAX_SEQ);
  if (seq !== undefined) out.seq = seq;
  const el = whole(own(a, "elapsed"), 0, top);
  if (el !== undefined) { out.elapsed = el; top = el; } // event times and `last` never pass `elapsed`
  const last = whole(own(a, "last"), 0, top);
  if (last !== undefined) out.last = last;
  const tools = own(a, "tools");
  if (plain(tools)) {
    const tt = {};
    for (const c of ACT_CATS) {
      const x = own(tools, c);
      const ok = plain(x) ? whole(own(x, "ok"), 0, ACT_MAX_COUNT) : undefined, err = plain(x) ? whole(own(x, "err"), 0, ACT_MAX_COUNT) : undefined;
      if (ok !== undefined && err !== undefined) tt[c] = { ok, err };
    }
    if (Object.keys(tt).length) out.tools = tt;
  }
  const evs = own(a, "events");
  if (Array.isArray(evs) && evs.length <= ACT_EVENTS_IN_MAX) {
    const got = [];
    for (const e of evs) {
      if (!plain(e)) continue;
      const k = own(e, "k"), t = whole(own(e, "t"), 0, top);
      if (typeof k !== "string" || !ACT_EVENT_SET.has(k) || t === undefined || (k.startsWith("run_end:") && !ended)) continue;
      got.push({ k, t });
    }
    got.sort((x, y) => x.t - y.t); // stable: equal times keep their order
    const once = new Set(), kept = [];
    for (const e of got) {
      const key = e.k === "run_start" ? "run_start" : e.k.startsWith("run_end:") ? "run_end" : null;
      if (key) { if (once.has(key)) continue; once.add(key); }
      kept.push(e);
    }
    out.events = kept.slice(-ACT_MAX_EVENTS);
  }
  return Object.keys(out).length > 1 ? out : undefined;
}

/** "<32 hex>:<counter>" → { id, counter } or null. */
export function parsePublishEpoch(v) {
  const m = typeof v === "string" ? PUBLISH_EPOCH_RE.exec(v) : null;
  if (!m) return null;
  const counter = Number(m[2]);
  return Number.isSafeInteger(counter) ? { id: m[1], counter } : null;
}

/**
 * First-receipt memo of one source: Map("<origin id>\u0000<observedAt>" → { first, until }). A sample (one origin's
 * observation time) is recorded the first time it is received, whatever happens to it then (clock skew, an
 * origin missing from the next document, many other samples in between), and kept until `until` =
 * max(observedAt, first) + 120 s: from then on the sample is past its deadline whatever its first receipt was, so
 * forgetting it cannot extend anything. Beyond SEEN_MAX records the oldest go first (only far-future samples
 * stay that long). → the record.
 */
export function seenSample(seen, key, obs, receivedMs) {
  let rec = seen.get(key);
  if (!rec) {
    rec = { first: receivedMs, until: Math.max(obs, receivedMs) + NOW_KEEP_MS };
    seen.set(key, rec);
    while (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value);
  }
  return rec;
}
/** Drop the records of samples that are past their deadline anyway. */
export function pruneSeen(seen, nowMs) {
  for (const [k, rec] of seen) if (!(rec && rec.until >= nowMs)) seen.delete(k);
}

// One origin's time record; its sample is recorded in `seen` (above).
function timeOrigin(srcId, id, label, declared, observedRaw, receivedMs, seen) {
  const o = { key: `${srcId}/${id}`, id, label, state: ORIGIN_STATES.has(declared) ? declared : "down" };
  const obs = typeof observedRaw === "string" ? Date.parse(observedRaw) : NaN;
  // what the publisher says first (an unpublished origin has no time at all), then a time that cannot be used
  if (!Number.isFinite(obs)) { if (o.state === "ok") o.state = "down"; o.lapse = o.state; return o; }
  // recorded BEFORE the skew check: a sample first seen far ahead keeps that first receipt when it comes closer
  const rec = seenSample(seen, id + "\u0000" + new Date(obs).toISOString(), obs, receivedMs);
  if (obs - receivedMs > NOW_FUTURE_MAX_MS) { o.lapse = o.state === "ok" ? "skew" : o.state; return o; }
  const eff = Math.min(obs, rec.first);
  o.observedAt = new Date(eff).toISOString();
  if (o.state !== "ok") { o.lapse = o.state; return o; }
  o.expiresAt = new Date(eff + NOW_KEEP_MS).toISOString();
  return o;
}

/**
 * Normalize a remote vortex-now/1 document of source `srcId`: clip strings, whitelist states, prefix ids with
 * "<srcId>:", resolve origins and apply the rules above (values of origins that are already not live are
 * removed). `seen` (the source's first-receipt memo, see seenSample) is updated by every document received, kept
 * or not: recording a first receipt can only make a deadline earlier. A non-array `origins` throws (invalid).
 * → { resources, items, notices, origins, publishEpoch?, withdrawn? }. Throws only on a programming error.
 */
export function normalizeNowDoc(doc, srcId, { receivedMs = Date.now(), seen = new Map() } = {}) {
  // publishing stopped: nothing in the document counts (and the first-received times are left as they are)
  if (doc?.withdrawn === true) {
    return { resources: [], items: [], notices: [], origins: [], withdrawn: true, ...(doc.publishEpoch !== undefined ? { publishEpoch: doc.publishEpoch } : {}) };
  }
  const pre = srcId + ":";
  // `origins` present but not a list is not an old document: refused (its elements would pass unattributed)
  if (doc && typeof doc === "object" && Object.hasOwn(doc, "origins") && !Array.isArray(doc.origins)) throw new TypeError("origins must be an array");
  pruneSeen(seen, receivedMs);
  const listed = Array.isArray(doc?.origins);
  const origins = new Map();
  const rawObs = new Map(); // origin id → observation time as the publisher wrote it (item activity time frame)
  if (listed) {
    const raw = doc.origins.slice(0, MAX_ORIGINS);
    const n = new Map();
    for (const o of raw) { const id = typeof o?.id === "string" ? o.id : ""; if (ORIGIN_RE.test(id)) n.set(id, (n.get(id) || 0) + 1); }
    for (const o of raw) {
      const id = typeof o?.id === "string" ? o.id : "";
      if (!ORIGIN_RE.test(id) || n.get(id) !== 1) continue; // an origin listed twice names nothing
      origins.set(id, timeOrigin(srcId, id, nowStr(o.label, 40), o.state, o.observedAt, receivedMs, seen));
      rawObs.set(id, typeof o.observedAt === "string" ? Date.parse(o.observedAt) : NaN);
    }
  } else {
    origins.set(LEGACY, timeOrigin(srcId, LEGACY, "", "ok", doc?.generatedAt, receivedMs, seen));
    rawObs.set(LEGACY, typeof doc?.generatedAt === "string" ? Date.parse(doc.generatedAt) : NaN);
  }
  const keyOf = (oid) => origins.get(oid).key;
  // origin of an element (or a field, with `fallback` = its resource's origin id) → origin id, or null
  const resolve = (raw, fallback) => {
    if (!listed) return LEGACY;
    const oid = raw === undefined || raw === null ? fallback : raw;
    return typeof oid === "string" && origins.has(oid) ? oid : null;
  };

  // ids are counted over EVERY element as sent (also ones dropped below): an id used twice names nothing
  const rawRes = (Array.isArray(doc?.resources) ? doc.resources : []).slice(0, 24);
  const resCount = new Map();
  for (const r of rawRes) { const id = pre + nowStr(nowIdText(r?.id), 60); resCount.set(id, (resCount.get(id) || 0) + 1); }
  let resources = [];
  for (const r of rawRes) {
    const ro = resolve(r?.origin, undefined);
    const id = pre + nowStr(nowIdText(r?.id), 60);
    if (ro === null || id === pre) continue;
    const so = resolve(r?.stateOrigin, ro), no = resolve(r?.noteOrigin, ro);
    const rawState = r?.state === "maintenance" ? "maint" : r?.state;
    const res = {
      id,
      label: nowStr(r?.label, 60),
      kind: nowStr(r?.kind, 20) || "other",
      origin: keyOf(ro),
      state: so !== null && NOW_RES_STATES.has(rawState) ? rawState : "unknown",
      ...(so !== null ? { stateOrigin: keyOf(so) } : {}),
      // a slot count draws one box each — keep it a small whole number
      slots: Number.isInteger(r?.slots) && r.slots >= 1 ? Math.min(r.slots, 32) : undefined,
      note: no !== null ? nowStr(r?.note, 160) : "",
      ...(no !== null ? { noteOrigin: keyOf(no) } : {}),
      meters: [],
      // priority lines in front of the resource, first = served first; items name one with `lane`
      lanes: (Array.isArray(r?.lanes) ? r.lanes : []).slice(0, 24).map((l) => ({
        id: nowStr(nowIdText(l?.id), 24), label: nowStr(l?.label, 24),
      })).filter((l) => l.id).slice(0, 6),
      // slots kept free for something (1-based slot number)
      reserved: (Array.isArray(r?.reserved) ? r.reserved : []).slice(0, 32).map((v) => ({
        slot: Number.isInteger(v?.slot) && v.slot >= 1 && v.slot <= 32 ? v.slot : 0, label: nowStr(v?.label, 30),
      })).filter((v) => v.slot),
      counts: [],
      memory: undefined,
    };
    for (const m of (Array.isArray(r?.meters) ? r.meters : []).slice(0, 6)) {
      const mo = resolve(m?.origin, ro);
      const mm = {
        label: nowStr(m?.label, 30), value: nowNum(m?.value), max: nowNum(m?.max), unit: nowStr(m?.unit, 8),
        // optional thresholds: at warn the tile says "warn", at crit "high" (colour never carries it alone)
        warn: nowNum(m?.warn), crit: nowNum(m?.crit),
      };
      if (mo !== null && mm.label && mm.value !== undefined) res.meters.push({ ...mm, origin: keyOf(mo) });
    }
    // a few summary numbers ("checked 12", "warnings 1")
    for (const c of (Array.isArray(r?.counts) ? r.counts : []).slice(0, MAX_COUNTS)) {
      const co = resolve(c?.origin, ro);
      const cc = { label: nowStr(c?.label, 24), value: nowNum(c?.value), level: ["ok", "warn", "bad", "info"].includes(c?.level) ? c.level : "info" };
      if (co !== null && cc.label && cc.value !== undefined) res.counts.push({ ...cc, origin: keyOf(co) });
    }
    // optional memory budget bar (one pool, GiB); undefined when absent or unusable
    const mo = resolve(r?.memory && typeof r.memory === "object" ? r.memory.origin : undefined, ro);
    const mem = mo !== null ? normalizeMemory(r?.memory) : undefined;
    if (mem) res.memory = { ...mem, origin: keyOf(mo) };
    resources.push(res);
  }
  resources = resources.filter((r) => resCount.get(r.id) === 1);
  // the origins a resource's fields come from: an item may sit on it only when it comes from one of them
  const resOrigins = new Map(resources.map((r) => [r.id, new Set([r.origin, r.stateOrigin, r.noteOrigin, r.memory?.origin, ...r.meters.map((m) => m.origin), ...r.counts.map((c) => c.origin)].filter(Boolean))]));

  const rawItems = (Array.isArray(doc?.items) ? doc.items : []).slice(0, 200);
  const itemCount = new Map();
  for (const it of rawItems) { const id = pre + nowStr(nowIdText(it?.id), 80); itemCount.set(id, (itemCount.get(id) || 0) + 1); }
  let items = [];
  for (const it of rawItems) {
    const io = resolve(it?.origin, undefined);
    if (io === null) continue;
    const p = it?.progress;
    const origin = keyOf(io);
    const res = pre + nowStr(nowIdText(it?.resource), 60);
    const x = {
      id: pre + nowStr(nowIdText(it?.id), 80),
      parent: nowIdText(it?.parent) ? pre + nowStr(nowIdText(it.parent), 80) : undefined,
      resource: resOrigins.get(res)?.has(origin) ? res : undefined,
      origin,
      kind: nowStr(it?.kind, 20) || "other",
      state: NOW_ITEM_STATES.has(it?.state) ? it.state : "unknown",
      title: nowStr(it?.title, 90),
      detail: nowStr(it?.detail, 240),
      owner: nowStr(it?.owner, 60),
      model: nowTag(it?.model), effort: nowTag(it?.effort),
      rank: nowNum(it?.rank),
      lane: nowStr(nowIdText(it?.lane), 24) || undefined,
      startedAt: nowIso(it?.startedAt), queuedAt: nowIso(it?.queuedAt), endedAt: nowIso(it?.endedAt),
      progress: p && typeof p === "object" && nowNum(p.done) !== undefined && nowNum(p.total)
        ? { done: p.done, total: p.total, label: nowStr(p.label, 30) } : undefined,
    };
    // optional activity (see normalizeActivity): only on a running or ended item with a start inside its time frame;
    // the key is added only when something usable is left, so a document without it normalizes exactly as before
    if (it?.activity !== undefined && (x.state === "running" || ENDED_STATES.has(x.state))) {
      const start = Date.parse(x.startedAt), ended = x.state !== "running";
      const ref = ended ? Date.parse(x.endedAt) : rawObs.get(io);
      if (Number.isFinite(start) && Number.isFinite(ref) && start <= ref) {
        const act = normalizeActivity(it.activity, { limitSec: Math.floor((ref - start) / 1000) + 1, ended });
        if (act) x.activity = act;
      }
    }
    if (x.id !== pre && x.title) items.push(x);
  }
  items = items.filter((it) => itemCount.get(it.id) === 1);
  const itemOrigin = new Map(items.map((it) => [it.id, it.origin]));
  for (const it of items) if (it.parent !== undefined && itemOrigin.get(it.parent) !== it.origin) it.parent = undefined; // absent or another origin: cut

  const notices = [];
  for (const n of (Array.isArray(doc?.notices) ? doc.notices : []).slice(0, 10)) {
    const no = resolve(n?.origin, undefined);
    const text = nowStr(n?.text, 200);
    if (no === null || !text) continue;
    notices.push({ level: ["info", "warn", "bad"].includes(n?.level) ? n.level : "info", text, source: srcId, origin: keyOf(no) });
  }

  const out = { resources, items, notices, origins: [...origins.values()] };
  if (doc?.publishEpoch !== undefined) out.publishEpoch = doc.publishEpoch;
  return expireNowBody(out, receivedMs);
}

/**
 * Remove every value whose origin is not live at `nowMs` (lapsed, or past its deadline). Returns a new body;
 * the input is not changed. A resource keeps its identity; when its state's origin is not live it gets
 * `state: "unknown"` and `lapse: { state, at }` (state: stale | down | unpublished | skew; at: last observed).
 */
export function expireNowBody(body, nowMs) {
  const dead = new Map();
  const origins = (body.origins || []).map((o) => {
    if (o.lapse) { dead.set(o.key, { state: o.lapse, ...(o.observedAt ? { at: o.observedAt } : {}) }); return o; }
    if (Date.parse(o.expiresAt) > nowMs) return o;
    dead.set(o.key, { state: "stale", ...(o.observedAt ? { at: o.observedAt } : {}) });
    const { expiresAt, ...rest } = o;
    return { ...rest, state: "stale", lapse: "stale" };
  });
  if (!dead.size) return body;
  const live = (k) => k !== undefined && !dead.has(k);
  const resources = body.resources.map((r) => {
    const x = { ...r };
    if (!live(r.stateOrigin)) { x.state = "unknown"; x.lapse = r.stateOrigin && dead.has(r.stateOrigin) ? dead.get(r.stateOrigin) : r.lapse; delete x.stateOrigin; }
    if (!live(r.noteOrigin)) { x.note = ""; delete x.noteOrigin; }
    if (!live(r.origin)) { delete x.slots; x.lanes = []; x.reserved = []; }
    x.meters = (r.meters || []).filter((m) => live(m.origin));
    x.counts = (r.counts || []).filter((c) => live(c.origin));
    if (r.memory && !live(r.memory.origin)) x.memory = undefined;
    if (!x.lapse) delete x.lapse;
    return x;
  });
  const items = body.items.filter((it) => live(it.origin));
  const ids = new Set(items.map((it) => it.id));
  const keptItems = items.map((it) => (it.parent !== undefined && !ids.has(it.parent) ? { ...it, parent: undefined } : it));
  const notices = body.notices.filter((n) => live(n.origin));
  return { ...body, origins, resources, items: keptItems, notices };
}

/** The earliest deadline of a body's live origins (ISO), or undefined. */
export function earliestExpiry(origins) {
  let min = Infinity;
  for (const o of origins || []) { const t = Date.parse(o.expiresAt); if (!o.lapse && t < min) min = t; }
  return Number.isFinite(min) ? new Date(min).toISOString() : undefined;
}
