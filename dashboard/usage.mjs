// Usage strip data for GET /api/usage: tokens used TODAY on this PC (Claude Code and Codex session
// logs) and the weekly quota where a source for it exists. Read-only, offline, no money figures.
// Work is async and incremental: each log file keeps {offset, partial-line remainder, today's sums}
// and only new bytes are read on the next refresh. Results are cached for 60 s, and one refresh reads
// at most MAX_READ_BYTES (the rest is "partial" until a later refresh catches up).
import { open, readdir, stat, readFile } from "node:fs/promises";
import { join } from "node:path";

const CACHE_MS = 60_000;
const MAX_READ_BYTES = 64 * 1024 * 1024;
const CHUNK = 1024 * 1024;
const FUTURE_SLACK_MS = 5 * 60_000;
const WEEK_MINUTES = 10080;

const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const pad = (n) => String(n).padStart(2, "0");
const dayDir = (d) => join(String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));

async function isDir(p) { try { return (await stat(p)).isDirectory(); } catch { return false; } }

// .jsonl files under dir, at most `depth` levels of sub-folders deep (subagent folders)
async function jsonlFiles(dir, depth) {
  const out = [];
  let ents;
  try { ents = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = join(dir, e.name);
    if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
    else if (e.isDirectory() && depth > 0) out.push(...(await jsonlFiles(p, depth - 1)));
  }
  return out;
}

// Reads the new bytes of one file and hands each complete line to onLine(string). Returns bytes read.
// st: { size, ino, off, rem } is updated in place; a shrunk or replaced file is re-read from zero by
// the caller (st.reset). budget: { left } shared across the refresh.
async function readNew(path, st, budget, onLine) {
  let fh;
  try {
    fh = await open(path, "r");
    const size = (await fh.stat()).size;
    const buf = Buffer.allocUnsafe(CHUNK);
    while (st.off < size && budget.left > 0) {
      const n = Math.min(CHUNK, size - st.off, budget.left);
      const { bytesRead } = await fh.read(buf, 0, n, st.off);
      if (bytesRead <= 0) break;
      st.off += bytesRead; budget.left -= bytesRead;
      const data = st.rem.length ? Buffer.concat([st.rem, buf.subarray(0, bytesRead)]) : Buffer.from(buf.subarray(0, bytesRead));
      const cut = data.lastIndexOf(10);
      if (cut < 0) { st.rem = data; continue; }
      st.rem = data.subarray(cut + 1);
      for (const line of data.subarray(0, cut).toString("utf8").split("\n")) if (line) onLine(line);
    }
    st.size = size;
    return st.off < size; // true = unfinished (budget ran out)
  } catch { return false; }
  finally { try { await fh?.close(); } catch { /* ignore */ } }
}

async function freshState(path, prev, mk) {
  let s;
  try { s = await stat(path); } catch { return null; }
  if (prev && s.size >= prev.size && s.ino === prev.ino) return prev;
  return { size: 0, ino: s.ino, off: 0, rem: Buffer.alloc(0), ...mk() };
}

export function createUsage({ home, getConfig = () => ({}), now = () => Date.now() }) {
  let dayStart = 0;
  let claudeFiles = new Map(); // path -> state
  let codexFiles = new Map();
  let cache = null, cacheAt = 0, inflight = null;

  function claudeLine(st, line, ds, cutoff) {
    if (!line.includes('"usage"')) return;
    let row;
    try { row = JSON.parse(line); } catch { return; }
    const u = row?.message?.usage;
    if (!u || typeof u !== "object") return;
    const ts = Date.parse(row.timestamp);
    if (!(ts >= ds) || ts > cutoff) return;
    const key = `${row.message.id}|${row.requestId}`;
    if (st.keys.has(key)) return;
    st.keys.add(key);
    st.sums.input += num(u.input_tokens); st.sums.output += num(u.output_tokens);
    st.sums.cacheRead += num(u.cache_read_input_tokens); st.sums.cacheWrite += num(u.cache_creation_input_tokens);
  }

  function codexLine(st, line, ds, cutoff) {
    if (!line.includes("token_count")) return;
    let row;
    try { row = JSON.parse(line); } catch { return; }
    const p = row?.payload;
    if (p?.type !== "token_count") return;
    const ts = Date.parse(row.timestamp);
    if (!Number.isFinite(ts) || ts > cutoff) return;
    const tu = p.info?.total_token_usage;
    if (tu && typeof tu === "object") {
      const snap = { input: num(tu.input_tokens), cached: num(tu.cached_input_tokens), output: num(tu.output_tokens), total: num(tu.total_tokens) };
      if (ts < ds) st.before = snap; else st.after = snap;
    }
    const pr = p.rate_limits?.primary;
    if (pr && pr.window_minutes === WEEK_MINUTES && Number.isFinite(pr.used_percent) && Number.isFinite(pr.resets_at) && (!st.quota || ts >= st.quota.observedAt)) {
      st.quota = { weekUsedPct: pr.used_percent, weekResetAt: pr.resets_at * 1000, observedAt: ts };
    }
  }

  async function claudeQuota(cfg, nowMs) {
    let p = cfg.claudeLimitsFile;
    if (typeof p !== "string" || !p) return null;
    const lad = typeof cfg.localAppData === "string" && cfg.localAppData ? cfg.localAppData : process.env.LOCALAPPDATA;
    if (p.startsWith("%LOCALAPPDATA%")) { if (!lad) return null; p = lad + p.slice("%LOCALAPPDATA%".length); }
    try {
      const j = JSON.parse(await readFile(p, "utf8"));
      const w = j?.rate_limits?.seven_day, f = j?.rate_limits?.five_hour;
      if (!w || !Number.isFinite(w.used_percentage) || !Number.isFinite(w.resets_at)) return null;
      const weekResetAt = w.resets_at * 1000;
      if (nowMs > weekResetAt) return null; // stale: the window it describes is over
      const q = { weekUsedPct: w.used_percentage, weekResetAt, observedAt: Number.isFinite(j.at) ? j.at : nowMs };
      if (f && Number.isFinite(f.used_percentage) && Number.isFinite(f.resets_at) && nowMs <= f.resets_at * 1000) q.fiveHourUsedPct = f.used_percentage;
      return q;
    } catch { return null; }
  }

  async function compute() {
    const nowMs = now();
    const d0 = new Date(nowMs); d0.setHours(0, 0, 0, 0);
    const ds = d0.getTime();
    if (ds !== dayStart) { dayStart = ds; claudeFiles = new Map(); codexFiles = new Map(); }
    const cutoff = nowMs + FUTURE_SLACK_MS;
    const cfg = getConfig() || {};
    const budget = { left: MAX_READ_BYTES };
    let claudePartial = false, codexPartial = false;

    // Claude
    const projects = join(home, ".claude", "projects");
    let claude = { id: "claude", tokensToday: null, tokensStatus: "unknown", quota: null };
    if (await isDir(projects)) {
      const files = [];
      try {
        for (const e of await readdir(projects, { withFileTypes: true })) if (e.isDirectory()) files.push(...(await jsonlFiles(join(projects, e.name), 2)));
      } catch { /* ignore */ }
      const seen = new Set();
      for (const f of files) {
        let s; try { s = await stat(f); } catch { continue; }
        if (s.mtimeMs < ds) continue;
        seen.add(f);
        const st = await freshState(f, claudeFiles.get(f), () => ({ keys: new Set(), sums: zero() }));
        if (!st) continue;
        claudeFiles.set(f, st);
        if (await readNew(f, st, budget, (l) => claudeLine(st, l, ds, cutoff))) claudePartial = true;
      }
      for (const k of [...claudeFiles.keys()]) if (!seen.has(k)) claudeFiles.delete(k);
      const sum = zero();
      for (const st of claudeFiles.values()) for (const k of Object.keys(sum)) sum[k] += st.sums[k];
      sum.total = sum.input + sum.output + sum.cacheRead + sum.cacheWrite;
      claude.tokensToday = sum;
      claude.tokensStatus = claudePartial ? "partial" : "ok";
    }
    claude.quota = await claudeQuota(cfg, nowMs);

    // Codex
    const sessions = join(home, ".codex", "sessions");
    let codex = { id: "codex", tokensToday: null, tokensStatus: "unknown", quota: null };
    if (await isDir(sessions)) {
      const files = [];
      for (const d of [new Date(nowMs), new Date(ds - 1)]) files.push(...(await jsonlFiles(join(sessions, dayDir(d)), 0)));
      // newest first (paths sort by date folder, then by the timestamp in the rollout file name), so when the
      // read budget runs out the freshest quota has already been read and an old one is never shown as current
      files.sort((a, b) => b.localeCompare(a));
      const seen = new Set();
      for (const f of files) {
        seen.add(f);
        const st = await freshState(f, codexFiles.get(f), () => ({ before: null, after: null, quota: null }));
        if (!st) continue;
        codexFiles.set(f, st);
        if (await readNew(f, st, budget, (l) => codexLine(st, l, ds, cutoff))) codexPartial = true;
      }
      for (const k of [...codexFiles.keys()]) if (!seen.has(k)) codexFiles.delete(k);
      const sum = zero();
      let quota = null;
      for (const st of codexFiles.values()) {
        if (st.after) {
          const b = st.before || { input: 0, cached: 0, output: 0, total: 0 };
          const a = st.after;
          sum.input += Math.max(0, (a.input - a.cached) - (b.input - b.cached));
          sum.cacheRead += Math.max(0, a.cached - b.cached);
          sum.output += Math.max(0, a.output - b.output);
          sum.total += Math.max(0, a.total - b.total);
        }
        if (st.quota && (!quota || st.quota.observedAt > quota.observedAt)) quota = st.quota;
      }
      codex.tokensToday = sum;
      codex.tokensStatus = codexPartial ? "partial" : "ok";
      if (quota && nowMs <= quota.weekResetAt) codex.quota = quota;
    }
    return { generatedAt: nowMs, dayStart: ds, providers: [claude, codex] };
  }

  // Never throws; concurrent callers share one refresh.
  return async function getUsage() {
    if (cache && now() - cacheAt < CACHE_MS) return cache;
    if (!inflight) {
      inflight = compute().then((r) => { cache = r; cacheAt = now(); return r; })
        .catch(() => cache || { generatedAt: now(), dayStart, providers: [] })
        .finally(() => { inflight = null; });
    }
    return inflight;
  };
}
