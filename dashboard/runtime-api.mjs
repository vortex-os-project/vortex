// Local AI runtime queries (opt-in): asks a model runtime running on THIS PC which models sit in GPU memory,
// so the local GPU memory bar can be split into one part per model (name + VRAM size).
//
// Off by default. Only runtimes the user enabled in `.agent/vortex.json` (`dashboard.localRuntimes`) are
// queried; the agent asks the user once (at `vortex init` and `vortex update`, see runtimeOfferNotes).
//
// Hard limits of every request: the address is the literal 127.0.0.1 (no name resolution), the port comes
// from the config (or the runtime's fixed default port), the path is fixed per runtime kind, one GET,
// redirects are never followed (anything but 200 is a failure), the body is capped at 64 KB, and the whole
// request (connect, headers and body) must finish within 1 second. Nothing from a remote source or a browser
// request can change a target: the targets come from the local config file only.
//
// Like the collector, the queries run in the background: HTTP requests to the dashboard only read the cache.
// Privacy: model names stay on this PC (the dashboard is served on 127.0.0.1 only); nothing is logged.
import http from "node:http";
import { localGpuMemory, normalizeMemory, exceedsUsed } from "./now-memory.mjs";
import { aiMemory } from "./ai-detect.mjs";

export const RUNTIME_INTERVAL_MS = 5000;   // same rhythm as the collector
export const RUNTIME_TIMEOUT_MS = 1000;    // whole request, body included
export const RUNTIME_MAX_BYTES = 65536;    // response body cap
export const RUNTIME_RETAIN_MS = 15000;    // a failed query keeps the last good answer this long (collector rule)
export const RUNTIME_MAX_ENTRIES = 4;      // targets queried at most (an output cap: every entry is still read, so a refusal anywhere counts)
const GIB = 1024 * 1024 * 1024;
const MAX_VRAM_BYTES = 1_000_000 * GIB;    // the memory contract's plausibility cap (1,000,000 GiB)

// ---------- supported runtimes ----------
// Only runtimes whose API reports per-model VRAM residency are listed (shapes verified from primary sources).
//
// Ollama `GET /api/ps` -> { models: [{ name, model, size, digest, details, expires_at, size_vram, ... }] }
//   https://github.com/ollama/ollama/blob/main/docs/api.md ("List Running Models")
//   https://github.com/ollama/ollama/blob/main/api/types.go (ProcessModelResponse: Size int64 `size`,
//   SizeVRAM int64 `size_vram`) and server/routes.go (PsHandler fills SizeVRAM per loaded model).
// size_vram is the part of the model held in GPU memory, in bytes; 0 means the model runs on the CPU only.
//
// Not supported (no per-model VRAM in their APIs): LM Studio `GET /api/v0/models` (load state only),
// llama.cpp server `/v1/models` (model file size in `meta`, not memory use), vLLM `/v1/models`
// (ModelCard: id, root, max_model_len, ... no memory field).
export function parseOllamaPs(body) {
  let j;
  try { j = typeof body === "string" ? JSON.parse(body) : body; } catch { return null; }
  if (!j || typeof j !== "object" || Array.isArray(j) || !Array.isArray(j.models)) return null; // not the documented shape
  const out = [];
  for (const m of j.models) { // every model counts: the body is already capped at 64 KB
    if (!m || typeof m !== "object") continue;
    const name = typeof m.name === "string" && m.name.trim() ? m.name.trim() : typeof m.model === "string" ? m.model.trim() : "";
    const v = m.size_vram;
    // only a model the runtime says is resident in VRAM: a finite positive byte count below the cap
    if (!name || typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > MAX_VRAM_BYTES) continue;
    out.push({ name, vramBytes: v });
  }
  return out;
}

export const RUNTIME_KINDS = Object.freeze({
  ollama: Object.freeze({ kind: "ollama", toolId: "ollama", name: "Ollama", category: "llm", defaultPort: 11434, path: "/api/ps", parse: parseOllamaPs }),
});

const validPort = (v) => (Number.isInteger(v) && v >= 1 && v <= 65535 ? v : null);

// `dashboard.localRuntimes`: [{ kind, port?, enabled? }]. An entry is ON unless `enabled` is false; an entry
// with `enabled: false` records "the user said no" (it is never queried and never offered again).
// Returns the runtimes to query: [{ kind, port }] (unknown kinds and bad ports skipped, duplicates removed).
// A refusal wins: a target (kind and port) that any entry turns off is never queried, whatever other
// entries for the same target say.
export function enabledRuntimes(raw) {
  if (!Array.isArray(raw)) return [];
  const entries = [];
  for (const e of raw) {
    if (!e || typeof e !== "object" || Array.isArray(e) || typeof e.kind !== "string" || !Object.hasOwn(RUNTIME_KINDS, e.kind)) continue;
    const spec = RUNTIME_KINDS[e.kind];
    const port = e.port === undefined ? spec.defaultPort : validPort(e.port);
    if (port === null) continue;
    entries.push({ kind: spec.kind, port, off: e.enabled === false });
  }
  const refused = new Set(entries.filter((x) => x.off).map((x) => x.kind + ":" + x.port));
  const out = [], seen = new Set();
  for (const { kind, port, off } of entries) {
    const key = kind + ":" + port;
    if (off || refused.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({ kind, port });
    if (out.length >= RUNTIME_MAX_ENTRIES) break;
  }
  return out;
}

// Kinds the user already decided on (any entry naming the kind, on or off): they are never offered again.
export function decidedKinds(raw) {
  const out = new Set();
  if (!Array.isArray(raw)) return out;
  for (const e of raw) if (e && typeof e === "object" && typeof e.kind === "string" && Object.hasOwn(RUNTIME_KINDS, e.kind)) out.add(e.kind);
  return out;
}

// ---------- one bounded local GET ----------
// Resolves with the body text of a 200 answer; rejects on anything else (other status including redirects,
// a body over maxBytes, the deadline, a connection error). The socket is destroyed on every outcome.
// `agent: false` gives a fresh agent without proxy settings, so the request always goes straight to 127.0.0.1.
export function localGet(port, path, { timeoutMs = RUNTIME_TIMEOUT_MS, maxBytes = RUNTIME_MAX_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    if (validPort(port) === null || typeof path !== "string" || !path.startsWith("/")) { reject(new Error("bad target")); return; }
    let done = false, req = null;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { req?.destroy(); } catch { /* already closed */ }
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error("timeout")), timeoutMs);
    try {
      req = http.request({ host: "127.0.0.1", family: 4, port, path, method: "GET", agent: false, headers: { accept: "application/json" } }, (res) => {
        if (res.statusCode !== 200) { finish(new Error("status " + res.statusCode)); return; } // 3xx is not followed
        const len = Number(res.headers["content-length"]);
        if (Number.isFinite(len) && len > maxBytes) { finish(new Error("too large")); return; }
        const chunks = [];
        let n = 0;
        res.on("data", (c) => {
          if (done) return;
          n += c.length;
          if (n > maxBytes) { finish(new Error("too large")); return; }
          chunks.push(c);
        });
        res.on("end", () => finish(null, Buffer.concat(chunks).toString("utf8")));
        res.on("error", (e) => finish(e));
        res.on("close", () => finish(new Error("closed")));
      });
      req.on("error", (e) => finish(e));
      req.end();
    } catch (e) { finish(e); }
  });
}

// ---------- background watcher ----------
// getConfig: async () => ({ localRuntimes }). get: (port, path, opts) => Promise<string> (test hook).
export function createRuntimeWatcher(opts = {}) {
  const getConfig = opts.getConfig || (async () => ({}));
  const get = opts.get || localGet;
  const now = opts.now || Date.now;
  const intervalMs = opts.intervalMs ?? RUNTIME_INTERVAL_MS;
  const timeoutMs = opts.timeoutMs ?? RUNTIME_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? RUNTIME_MAX_BYTES;
  const retainMs = opts.retainMs ?? RUNTIME_RETAIN_MS;
  const deadlineMs = opts.deadlineMs ?? timeoutMs * 3; // config read + parallel requests; a stuck refresh is dropped

  const state = new Map(); // "kind:port" -> { models: [{ name, vramBytes }], at }
  let targets = [];         // the current config's runtimes, in config order
  let inflight = null, timer = null, curGen = 0;

  async function refreshOnce(gen) {
    let cfg;
    try { cfg = (await getConfig()) || {}; } catch { cfg = {}; }
    if (gen !== curGen) return; // abandoned: no side effects
    const next = enabledRuntimes(cfg.localRuntimes);
    const keys = new Set(next.map((r) => r.kind + ":" + r.port));
    for (const k of [...state.keys()]) if (!keys.has(k)) state.delete(k); // turned off or removed: forget at once
    targets = next;
    if (!next.length) return; // default: nothing configured, no request at all
    const results = await Promise.all(next.map(async (r) => {
      const spec = RUNTIME_KINDS[r.kind];
      try {
        const models = spec.parse(await get(r.port, spec.path, { timeoutMs, maxBytes }));
        return models ? { key: r.kind + ":" + r.port, models } : null; // a wrong shape counts as a failure
      } catch { return null; }
    }));
    if (gen !== curGen) return; // a late answer of an abandoned refresh never overwrites newer state
    const t = now();
    for (const res of results) if (res && keys.has(res.key)) state.set(res.key, { models: res.models, at: t });
  }

  // Single-flight, with an overall deadline so a stuck refresh cannot hold the flight forever.
  function refresh() {
    if (inflight) return inflight;
    const gen = ++curGen;
    let t;
    const limit = new Promise((res) => { t = setTimeout(() => { curGen++; res(); }, deadlineMs); });
    const p = inflight = Promise.race([refreshOnce(gen).catch(() => {}), limit]).finally(() => { clearTimeout(t); if (inflight === p) inflight = null; });
    return p;
  }
  function start() {
    if (timer) return;
    refresh();
    timer = setInterval(() => { refresh(); }, intervalMs);
    if (timer.unref) timer.unref();
  }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  // [{ kind, name (model), gib }]: resident GPU models from answers younger than retainMs, largest first.
  function getModels() {
    const t = now(), out = [];
    for (const r of targets) {
      const s = state.get(r.kind + ":" + r.port);
      if (!s || t - s.at > retainMs) continue;
      for (const m of s.models) out.push({ kind: r.kind, name: m.name, gib: m.vramBytes / GIB });
    }
    return out.sort((a, b) => b.gib - a.gib);
  }

  return { refresh, start, stop, getModels, inflight: () => !!inflight };
}

// ---------- the local memory bar ----------
// Layer 2 over layer 1: with resident GPU models from an enabled runtime, one part per model (largest first,
// at most 8; normalizeMemory adds the "other" remainder). When the model parts add up to more than the GPU's
// used memory, they are not rescaled: the bar falls back to the layer-1 bar (one part named after the tools).
// tools: the process detector's [{ id, name, category }]; the runtime itself joins them while it has models.
export function localMemory(gpu, tools, models) {
  const list = Array.isArray(tools) ? tools.slice() : [];
  const runtimeTools = [];
  if (Array.isArray(models)) {
    for (const m of models) {
      const spec = RUNTIME_KINDS[m.kind];
      if (spec && !runtimeTools.some((x) => x.id === spec.toolId)) runtimeTools.push({ id: spec.toolId, name: spec.name, category: spec.category });
    }
  }
  for (const t of runtimeTools) if (!list.some((x) => x.id === t.id)) list.push(t);
  if (Array.isArray(models) && models.length) {
    const base = localGpuMemory(gpu);
    // the sum of ALL resident models is checked first: models beyond the 8 kept parts still count, so a total
    // above the GPU's used memory falls back instead of hiding the excess in the remainder
    const total = models.reduce((s, m) => s + (Number.isFinite(m?.gib) && m.gib > 0 ? m.gib : 0), 0);
    if (base && !exceedsUsed(total, base.used)) {
      const note = "AI in use: " + list.map((t) => t.name + " (" + t.category + ")").join(", ");
      const mem = normalizeMemory({ total: base.total, used: base.used, unit: base.unit, note,
        parts: models.slice(0, 8).map((m) => ({ label: m.name, size: m.gib, kind: "model" })) });
      if (mem) return mem;
    }
  }
  return aiMemory(gpu, list);
}

// ---------- ask once: probe at init / update ----------
// Looks for supported runtimes the user has not decided on yet, on their fixed default port only, with the
// same limits as the watcher. Returns [{ kind, name, port }] for runtimes that answered with the documented shape.
// Never probes when the dashboard was declined (`dashboard.autoLaunch === false`).
export async function probeUndecidedRuntimes(dashboardCfg, { get = localGet } = {}) {
  const d = dashboardCfg && typeof dashboardCfg === "object" && !Array.isArray(dashboardCfg) ? dashboardCfg : {};
  if (d.autoLaunch === false) return [];
  const decided = decidedKinds(d.localRuntimes);
  const found = [];
  for (const spec of Object.values(RUNTIME_KINDS)) {
    if (decided.has(spec.kind)) continue;
    try {
      if (spec.parse(await get(spec.defaultPort, spec.path, { timeoutMs: RUNTIME_TIMEOUT_MS, maxBytes: RUNTIME_MAX_BYTES }))) found.push({ kind: spec.kind, name: spec.name, port: spec.defaultPort });
    } catch { /* not running here */ }
  }
  return found;
}

// One line per found runtime, for the agent (init / update output). The agent asks the user once and records
// the answer with the CLI, which writes `dashboard.localRuntimes` (the single source of truth).
export function runtimeOfferNotes(found) {
  if (!Array.isArray(found)) return [];
  return found.map((f) =>
    `📊 A local AI runtime answers on this PC: ${f.name} (127.0.0.1:${f.port}). Ask the user ONCE whether the status dashboard may ask it ` +
    `which models are loaded in GPU memory, to split the GPU memory bar per model (model names and sizes; they stay on this PC). ` +
    `On yes run \`vortex dashboard runtimes enable ${f.kind}\`; on no run \`vortex dashboard runtimes disable ${f.kind}\` so this is never asked again.`);
}

// Pure config edit for `vortex dashboard runtimes enable|disable <kind> [--port N]`: returns the new
// `dashboard.localRuntimes` array. Entries of other kinds are kept as they are; entries of this kind are
// replaced by one entry. Throws on an unknown kind or a bad port.
export function setRuntimeDecision(current, kind, enabled, port) {
  if (typeof kind !== "string" || !Object.hasOwn(RUNTIME_KINDS, kind)) throw new Error(`unknown runtime "${kind}" (supported: ${Object.keys(RUNTIME_KINDS).join(", ")})`);
  if (port !== undefined && validPort(port) === null) throw new Error("invalid port (expected an integer 1-65535)");
  const keep = Array.isArray(current) ? current.filter((e) => !(e && typeof e === "object" && e.kind === kind)) : [];
  const entry = { kind, enabled: !!enabled };
  if (enabled && port !== undefined && port !== RUNTIME_KINDS[kind].defaultPort) entry.port = port;
  return [...keep, entry];
}
