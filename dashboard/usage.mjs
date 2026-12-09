// Usage strip data for GET /api/usage: tokens used TODAY on this PC (Claude Code and Codex session
// logs) and the weekly quota where a source for it exists. Read-only, offline, no money figures.
// Work is async and incremental: each log file keeps {offset, partial-line remainder, today's sums}
// and only new bytes are read on the next refresh. Results are cached for 60 s (and never across a
// local midnight), and one refresh reads at most MAX_READ_BYTES (the rest is "partial" until a later
// refresh catches up).
import { open, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

const CACHE_MS = 45_000;           // shorter than the browser's 60 s poll, so every poll gets a fresh scan
const LIMITS_TIMEOUT_MS = 2000;
const MAX_READ_BYTES = 64 * 1024 * 1024;
const CHUNK = 1024 * 1024;
const MAX_LINE = 4 * 1024 * 1024;   // a longer line is dropped (and the provider reported partial)
const FP_BYTES = 64;                // file start kept to notice a truncated-and-regrown file
const LIMITS_MAX_BYTES = 64 * 1024;
const FUTURE_SLACK_MS = 5 * 60_000;
const WEEK_MINUTES = 10080;
// A file's mtime is only an approximation of its last write: it can lag the line's own timestamp by a
// filesystem tick (measured up to ~1.7 ms). Every mtime comparison against an event time allows this slack.
const MTIME_SLACK_MS = 2000;

const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
// Date.parse coerces objects (a {"toString": null} timestamp throws), so only strings are parsed
const tsOf = (v) => (typeof v === "string" ? Date.parse(v) : NaN);
const idPart = (v) => (typeof v === "string" || typeof v === "number" ? String(v) : "");
const pad = (n) => String(n).padStart(2, "0");
const dayDir = (d) => join(String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
const midnight = (ms, plusDays = 0) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + plusDays).getTime(); };

// Every YYYY/MM/DD folder under the Codex sessions dir (directory listing only, no file stats).
async function codexDayDirs(sessions) {
  const sub = async (d, re) => { try { return (await readdir(d, { withFileTypes: true })).filter((e) => e.isDirectory() && re.test(e.name)).map((e) => join(d, e.name)); } catch { return []; } };
  const out = [];
  for (const y of await sub(sessions, /^[0-9]{4}$/)) for (const m of await sub(y, /^[0-9]{2}$/)) out.push(...(await sub(m, /^[0-9]{2}$/)));
  return out;
}

async function isDir(p) { try { return (await stat(p)).isDirectory(); } catch { return false; } }

// .jsonl files (path + mtime) under dir, at most `depth` levels of sub-folders deep (subagent folders)
async function jsonlFiles(dir, depth) {
  const out = [];
  let ents;
  try { ents = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = join(dir, e.name);
    if (e.isFile() && e.name.endsWith(".jsonl")) { try { out.push({ path: p, mtimeMs: (await stat(p)).mtimeMs }); } catch { /* vanished */ } }
    else if (e.isDirectory() && depth > 0) out.push(...(await jsonlFiles(p, depth - 1)));
  }
  return out;
}

// Reads the new bytes of one file and hands each complete line to onLine(string, byteOffsetOfLine).
// st: { size, ino, off, rem, skip, fp } is updated in place; budget: { left } is shared across the refresh.
// Returns { more: bytes still unread, bad: a line was dropped or the read failed }.
async function readNew(path, st, budget, onLine) {
  let fh, bad = false;
  try {
    fh = await open(path, "r");
    const size = (await fh.stat()).size;
    const buf = Buffer.allocUnsafe(CHUNK);
    while (st.off < size && budget.left > 0) {
      const n = Math.min(CHUNK, size - st.off, budget.left);
      const { bytesRead } = await fh.read(buf, 0, n, st.off);
      if (bytesRead <= 0) break;
      st.off += bytesRead; budget.left -= bytesRead; budget.used += bytesRead;
      let chunk = buf.subarray(0, bytesRead);
      let chunkStart = st.off - bytesRead;
      if (st.skip) { // inside an over-long line: discard up to its end
        const nl = chunk.indexOf(10);
        if (nl < 0) continue;
        chunk = chunk.subarray(nl + 1); chunkStart += nl + 1; st.skip = false;
        if (!chunk.length) continue;
      }
      const data = st.rem.length ? Buffer.concat([st.rem, chunk]) : Buffer.from(chunk);
      const base = st.rem.length ? st.remOff : chunkStart;
      let start = 0, nl;
      while ((nl = data.indexOf(10, start)) >= 0) {
        if (nl > start) {
          if (nl - start > MAX_LINE) { bad = true; st.dropped = true; }
          else onLine(data.toString("utf8", start, nl), base + start);
        }
        start = nl + 1;
      }
      // copy only a real remainder: a subarray would keep the whole (up to 1 MB) chunk alive for every file
      st.rem = start < data.length ? Buffer.from(data.subarray(start)) : Buffer.alloc(0); st.remOff = base + start;
      if (st.rem.length > MAX_LINE) { st.rem = Buffer.alloc(0); st.skip = true; bad = true; st.dropped = true; }
    }
    st.size = size;
    return { more: st.off < size, bad };
  } catch { return { more: false, bad: true }; }
  finally { try { await fh?.close(); } catch { /* ignore */ } }
}

// Returns the kept state when the file only grew; a new state when it shrank, was replaced (inode) or its
// first bytes changed (truncated and regrown past the old size); null when it cannot be read.
async function stateFor(path, prev, mk) {
  let fh;
  try {
    fh = await open(path, "r");
    const s = await fh.stat();
    const b = Buffer.alloc(FP_BYTES);
    const { bytesRead } = await fh.read(b, 0, FP_BYTES, 0);
    const fp = b.subarray(0, bytesRead).toString("latin1");
    if (prev && s.size >= prev.size && s.ino === prev.ino && fp.startsWith(prev.fp)) { prev.fp = fp; return prev; }
    return { size: 0, ino: s.ino, fp, off: 0, rem: Buffer.alloc(0), remOff: 0, skip: false, dropped: false, ...mk() };
  } catch { return null; }
  finally { try { await fh?.close(); } catch { /* ignore */ } }
}

// UNC (\\server\share, //server/share) and device (\\.\, \\?\) paths all start with two slashes of either kind.
export const isNetworkOrDevicePath = (p) => /^[\\/]{2}/.test(p);

// Weekly quota written by Claude Code's status hook: a JSON file named in the config. Relative paths are
// taken from the instance root; network (UNC) and device paths are refused; only a small regular file is read.
async function readLimitsFile(p, cfg, root, { timeoutMs = LIMITS_TIMEOUT_MS, delayMs = 0 } = {}) {
  if (typeof p !== "string" || !p) return null;
  const lad = typeof cfg.localAppData === "string" && cfg.localAppData ? cfg.localAppData : process.env.LOCALAPPDATA;
  if (p.startsWith("%LOCALAPPDATA%")) { if (!lad) return null; p = lad + p.slice("%LOCALAPPDATA%".length); }
  if (isNetworkOrDevicePath(p)) return null;
  const full = root ? resolve(root, p) : resolve(p);
  if (isNetworkOrDevicePath(full)) return null;
  // one bad source (a FIFO, a stalled mount) must never stall the refresh: bounded wait, and stat before open
  // so a non-regular file is refused without being opened (opening a FIFO blocks)
  let timer;
  const work = (async () => {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs)); // test hook
    const s0 = await stat(full);
    if (!s0.isFile() || s0.size > LIMITS_MAX_BYTES) return null;
    let fh;
    try {
      fh = await open(full, "r");
      const s = await fh.stat();
      if (!s.isFile() || s.size > LIMITS_MAX_BYTES) return null;
      const b = Buffer.alloc(s.size);
      const { bytesRead } = await fh.read(b, 0, s.size, 0);
      return JSON.parse(b.subarray(0, bytesRead).toString("utf8").replace(/^\uFEFF/, "")); // a BOM (e.g. PowerShell 5.1 UTF8) must not hide the quota
    } finally { try { await fh?.close(); } catch { /* ignore */ } }
  })().catch(() => null);
  const limit = new Promise((r) => { timer = setTimeout(() => r(null), timeoutMs); });
  try { return await Promise.race([work, limit]); } finally { clearTimeout(timer); }
}

export function createUsage({ home, root = null, getConfig = async () => ({}), now = () => Date.now(), maxReadBytes = MAX_READ_BYTES, testDelayMs = 0, limitsTimeoutMs = LIMITS_TIMEOUT_MS, limitsDelayMs = 0, onScan = null }) {
  let dayStart = 0;
  let claudeFiles = new Map(); // path -> state
  let claudeKeys = new Map();  // message key -> owning file (provider-wide dedupe)
  let codexFiles = new Map();
  let cache = null, cacheAt = 0, inflight = null, inflightDay = 0;
  // Accepted limits: a duplicate row is not re-counted if the file owning its key is later deleted, and a file
  // rewritten in place (same inode) that keeps its first 64 bytes is not noticed.

  function claudeLine(path, st, line, off, ds, de, cutoff) {
    if (!line.includes('"usage"')) return;
    let row;
    try { row = JSON.parse(line); } catch { return; }
    const u = row?.message?.usage;
    if (!u || typeof u !== "object") return;
    const ts = tsOf(row.timestamp);
    if (!(ts >= ds) || ts >= de || ts > cutoff) return;
    // the same message is written on several rows (and in several files); a row without an id gets its own key
    const mid = idPart(row.message.id);
    const key = mid ? `${mid}|${idPart(row.requestId)}` : `${path}@${off}`;
    if (claudeKeys.has(key)) return;
    claudeKeys.set(key, path); st.keys.add(key);
    st.sums.input += num(u.input_tokens); st.sums.output += num(u.output_tokens);
    st.sums.cacheRead += num(u.cache_read_input_tokens); st.sums.cacheWrite += num(u.cache_creation_input_tokens);
  }
  const dropClaude = (st) => { for (const k of st.keys) claudeKeys.delete(k); };

  function codexLine(st, line, ds, de, cutoff) {
    if (!line.includes("token_count")) return;
    let row;
    try { row = JSON.parse(line); } catch { return; }
    const p = row?.payload;
    if (p?.type !== "token_count") return;
    const ts = tsOf(row.timestamp);
    if (!Number.isFinite(ts) || ts > cutoff) return;
    const tu = p.info?.total_token_usage;
    if (tu && typeof tu === "object") {
      const snap = { ts, input: num(tu.input_tokens), cached: num(tu.cached_input_tokens), output: num(tu.output_tokens), total: num(tu.total_tokens) };
      // by event timestamp: the last snapshot before today, and the last one inside today
      if (ts < ds) { if (!st.before || ts >= st.before.ts) st.before = snap; }
      else if (ts < de) { if (!st.after || ts >= st.after.ts) st.after = snap; }
    }
    const rl = p.rate_limits;
    const w = [rl?.primary, rl?.secondary].find((x) => x && x.window_minutes === WEEK_MINUTES && Number.isFinite(x.used_percent) && Number.isFinite(x.resets_at));
    if (w && (!st.quota || ts >= st.quota.observedAt)) st.quota = { weekUsedPct: w.used_percent, weekResetAt: w.resets_at * 1000, observedAt: ts };
  }

  async function claudeQuota(cfg, nowMs) {
    const j = await readLimitsFile(cfg.claudeLimitsFile, cfg, root, { timeoutMs: limitsTimeoutMs, delayMs: limitsDelayMs });
    const w = j?.rate_limits?.seven_day, f = j?.rate_limits?.five_hour;
    if (!w || !Number.isFinite(w.used_percentage) || !Number.isFinite(w.resets_at)) return null;
    const weekResetAt = w.resets_at * 1000;
    if (nowMs > weekResetAt) return null; // stale: the window it describes is over
    const q = { weekUsedPct: w.used_percentage, weekResetAt, observedAt: Number.isFinite(j.at) ? j.at : nowMs };
    if (f && Number.isFinite(f.used_percentage) && Number.isFinite(f.resets_at) && nowMs <= f.resets_at * 1000) q.fiveHourUsedPct = f.used_percentage;
    return q;
  }

  async function compute() {
    const nowMs = now();
    const ds = midnight(nowMs), de = midnight(nowMs, 1);
    if (ds !== dayStart) { dayStart = ds; claudeFiles = new Map(); claudeKeys = new Map();
      // codex files keep their read position across midnight: only the day sums move (the last snapshot of the
      // old day becomes the baseline, nothing is read again)
      for (const st of codexFiles.values()) { if (st.after) st.before = st.after; st.after = null; }
    }
    onScan?.("start"); // test hook
    let used = 0;
    try { const r = await compute2(nowMs, ds, de, (b) => { used = b; }); return r; } finally { onScan?.("end", used); }
  }

  async function compute2(nowMs, ds, de, reportUsed) {
    if (testDelayMs) await new Promise((r) => setTimeout(r, testDelayMs)); // test hook: makes the scan observably slow
    const cutoff = nowMs + FUTURE_SLACK_MS;
    const cfg = (await getConfig()) || {};
    const budget = { left: maxReadBytes, used: 0 };
    let claudeBad = false, codexBad = false;

    // Claude
    const projects = join(home, ".claude", "projects");
    const claude = { id: "claude", tokensToday: null, tokensStatus: "unknown", quota: null };
    if (await isDir(projects)) {
      const files = [];
      try {
        for (const e of await readdir(projects, { withFileTypes: true })) if (e.isDirectory()) files.push(...(await jsonlFiles(join(projects, e.name), 2)));
      } catch { claudeBad = true; }
      files.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const seen = new Set();
      for (const { path: f, mtimeMs } of files) {
        if (mtimeMs < ds - MTIME_SLACK_MS) continue;
        seen.add(f);
        const prev = claudeFiles.get(f);
        const st = await stateFor(f, prev, () => ({ keys: new Set(), sums: zero() }));
        if (!st) { claudeBad = true; continue; }
        if (prev && st !== prev) dropClaude(prev);
        claudeFiles.set(f, st);
        // one malformed row must never abort the read: the position has already moved past this chunk
        const r = await readNew(f, st, budget, (l, off) => { try { claudeLine(f, st, l, off, ds, de, cutoff); } catch { /* skip the row */ } });
        if (r.more || r.bad) claudeBad = true;
      }
      for (const [k, st] of [...claudeFiles]) if (!seen.has(k)) { dropClaude(st); claudeFiles.delete(k); }
      const sum = zero();
      for (const st of claudeFiles.values()) for (const k of Object.keys(sum)) sum[k] += st.sums[k];
      sum.total = sum.input + sum.output + sum.cacheRead + sum.cacheWrite;
      claude.tokensToday = sum;
      claude.tokensStatus = claudeBad || [...claudeFiles.values()].some((f) => f.dropped) ? "partial" : "ok"; // a dropped line stays "partial" for the rest of the day
    }
    claude.quota = await claudeQuota(cfg, nowMs);

    // Codex. Tokens: a session lives in the folder of its START date, so a long-running one writes today's lines
    // into an older folder; every date folder is listed, a file is read only when it changed today (plus all of
    // yesterday's folder, the pre-midnight baseline). Quota: the most recent valid weekly event from whatever
    // session file holds it; when today's files have none, files changed within the last 7 days are read
    // newest first until one yields it (older quotas have reset). Read positions live in codexFiles, so a big
    // file continues over several refreshes.
    const sessions = join(home, ".codex", "sessions");
    const codex = { id: "codex", tokensToday: null, tokensStatus: "unknown", quota: null };
    if (await isDir(sessions)) {
      const todays = [], recent = [];
      const yesterdayDir = join(sessions, dayDir(new Date(midnight(nowMs, -1) + 12 * 3600_000)));
      for (const dir of await codexDayDirs(sessions)) {
        for (const f of await jsonlFiles(dir, 0)) {
          if (dir === yesterdayDir || f.mtimeMs >= ds - MTIME_SLACK_MS) todays.push(f);
          else if (f.mtimeMs >= nowMs - 7 * 86400_000) recent.push(f);
        }
      }
      const byNewest = (a, b) => b.mtimeMs - a.mtimeMs; // newest first: the freshest quota is read before the budget runs out
      todays.sort(byNewest); recent.sort(byNewest);
      const keep = new Set([...todays, ...recent].map((f) => f.path));
      const readCodex = async (f) => {
        const st = await stateFor(f, codexFiles.get(f), () => ({ before: null, after: null, quota: null }));
        if (!st) { codexFiles.delete(f); return { more: false, bad: true }; }
        codexFiles.set(f, st);
        return readNew(f, st, budget, (l) => { try { codexLine(st, l, ds, de, cutoff); } catch { /* skip the row */ } });
      };
      for (const { path: f } of todays) { const r = await readCodex(f); if (r.more || r.bad) codexBad = true; }
      for (const k of [...codexFiles.keys()]) if (!keep.has(k)) codexFiles.delete(k);
      const validQuota = () => {
        let q = null;
        for (const st of codexFiles.values()) if (st.quota && nowMs <= st.quota.weekResetAt && (!q || st.quota.observedAt > q.observedAt)) q = st.quota;
        return q;
      };
      // One stop condition: walk the files changed in the last 7 days, newest mtime first, and stop at the first one
      // older than the best quota so far (its events cannot be newer than its mtime). A file with saved state is
      // not skipped: only the bytes past its saved offset are read, so a file changed just before midnight is
      // still read after it.
      let quotaIncomplete = false;
      if (!codexBad) {
        for (const f of recent) {
          const best = validQuota();
          if (best && f.mtimeMs < best.observedAt - MTIME_SLACK_MS) break;
          const r = await readCodex(f.path);
          if (r.more || r.bad) { quotaIncomplete = true; break; }
        }
      }
      const sum = zero();
      for (const st of codexFiles.values()) {
        if (st.after) {
          const b = st.before || { input: 0, cached: 0, output: 0, total: 0 };
          const a = st.after;
          sum.input += Math.max(0, (a.input - a.cached) - (b.input - b.cached));
          sum.cacheRead += Math.max(0, a.cached - b.cached);
          sum.output += Math.max(0, a.output - b.output);
          sum.total += Math.max(0, a.total - b.total);
        }
      }
      codex.tokensToday = sum;
      codex.tokensStatus = codexBad || [...codexFiles.values()].some((f) => f.dropped) ? "partial" : "ok";
      // an unfinished or failed read may hide a newer quota: report none rather than a possibly stale one
      // (an unfinished quota SEARCH does not make the token figures partial)
      if (!codexBad && !quotaIncomplete) codex.quota = validQuota();
    }
    reportUsed(budget.used);
    return { generatedAt: nowMs, dayStart: ds, providers: [claude, codex] };
  }

  // Never throws; concurrent callers share one refresh. A cache from an earlier local day is never served.
  return async function getUsage() {
    if (cache && cache.dayStart === midnight(now()) && now() - cacheAt < CACHE_MS) return cache;
    const today = midnight(now());
    // inflight is always the LATEST refresh and is cleared only by that same promise. A refresh that started
    // before midnight is not handed to a request made after it: a new one is chained after it.
    if (!inflight || inflightDay !== today) {
      const after = inflight;
      inflightDay = today;
      const me = (after ? after.then(() => compute()) : compute()).then((r) => { cache = r; cacheAt = r.generatedAt; return r; }) // age counts from the scan START
        .catch(() => (cache && cache.dayStart === midnight(now()) ? cache : { generatedAt: now(), dayStart: midnight(now()), providers: [] }))
        .finally(() => { if (inflight === me) inflight = null; });
      inflight = me;
    }
    return inflight;
  };
}
