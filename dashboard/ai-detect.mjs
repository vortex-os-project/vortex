// Local AI tool detection: finds running local AI tools (Ollama, ComfyUI, ...) from the process list and
// tells the dashboard when one of them uses this PC's GPU, so the local resource can show a GPU memory bar.
//
// Privacy: no network request is made. Command lines are matched in memory only: they are never
// logged, never stored and never part of any result. Only { id, name, category } of a matched registry
// entry leaves this module.
//
// Like the collector, every probe is async, runs with a hard timeout, and the scan is single-flight and
// cached. All inputs (runner, clock, /proc access, process list) are injectable so tests need no real tools.
import { readFileSync } from "node:fs";
import { readdir, open } from "node:fs/promises";
import { runWithTimeout, defaultRunner, resolveCommands } from "./collector.mjs";
import { localGpuMemory, normalizeMemory } from "./now-memory.mjs";

export const AI_SCAN_INTERVAL_MS = 15000;
export const AI_SCAN_TIMEOUT_MS = 3000; // per probe; the Linux /proc walk has the same overall deadline
export const AI_HOLD_MS = 30000;        // a tool that disappeared stays "detected" this long (no flapping)
export const AI_USER_TOOLS_MAX = 50;
const CATEGORIES = new Set(["llm", "image", "audio"]);
const MAX_PIDS = 5000;                  // /proc walk bound
const MAX_CIM_PIDS = 40;                // per-pid query bound on Windows

const BS = String.fromCharCode(92);
const CTL = new RegExp("[" + String.fromCharCode(0) + "-" + String.fromCharCode(31) + String.fromCharCode(127) + "]+", "g");

export const BUILTIN_REGISTRY = JSON.parse(readFileSync(new URL("./ai-tools.json", import.meta.url), "utf8"));

// ---------- registry ----------
const lowerList = (v, maxItems, maxLen, minLen = 1) => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > maxItems) return null;
  const out = [];
  for (const s of v) {
    if (typeof s !== "string") return null;
    const t = s.trim().toLowerCase();
    if (t.length < minLen || t.length > maxLen || CTL.test(t)) { CTL.lastIndex = 0; return null; }
    CTL.lastIndex = 0;
    out.push(t);
  }
  return out;
};
export const normExe = (n) => String(n || "").toLowerCase().replace(/[.]exe$/, "");

// Returns a clean entry or null. Tokens are lower-cased; a token must be at least 3 characters so an
// over-broad rule (a single letter) cannot match every process.
export function validateEntry(e, { requireSources = false } = {}) {
  if (!e || typeof e !== "object" || Array.isArray(e)) return null;
  const id = typeof e.id === "string" ? e.id.trim() : "";
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(id)) return null;
  const name = typeof e.name === "string" ? e.name.replace(CTL, " ").trim().slice(0, 60) : "";
  CTL.lastIndex = 0;
  if (!name || !CATEGORIES.has(e.category)) return null;
  const m = e.match;
  if (!m || typeof m !== "object" || Array.isArray(m)) return null;
  const exe = lowerList(m.exe, 20, 100, 2), notPath = lowerList(m.notPath, 10, 100, 3);
  if (!exe || !notPath || (exe.some((x) => x.includes("/") || x.includes(BS)))) return null;
  const exePath = [];
  if (m.exePath !== undefined) {
    if (!Array.isArray(m.exePath) || m.exePath.length > 10) return null;
    for (const r of m.exePath) {
      if (!r || typeof r !== "object") return null;
      const re = lowerList(r.exe, 20, 100, 2), rp = lowerList(r.path, 10, 100, 3);
      if (!re || !rp || !re.length || !rp.length) return null;
      exePath.push({ exe: re, path: rp });
    }
  }
  const cmdline = [];
  if (m.cmdline !== undefined) {
    if (!Array.isArray(m.cmdline) || m.cmdline.length > 10) return null;
    for (const r of m.cmdline) {
      if (!r || typeof r !== "object") return null;
      const all = lowerList(r.all, 8, 100, 3), none = lowerList(r.none, 8, 100, 3);
      if (!all || !none || !all.length) return null;
      cmdline.push({ all, none });
    }
  }
  if (!exe.length && !exePath.length && !cmdline.length) return null;
  let sources = [];
  if (Array.isArray(e.sources)) sources = e.sources.filter((u) => typeof u === "string" && /^https:[/][/]/.test(u)).slice(0, 10);
  if (requireSources && !sources.length) return null;
  return { id, name, category: e.category, match: { exe, notPath, exePath, cmdline }, sources };
}

// Built-in entries first, then the user's (config `dashboard.aiTools`, at most 50). A user entry with a
// built-in id replaces it. Invalid user entries are skipped.
export function buildRegistry(userTools) {
  const out = [];
  for (const e of BUILTIN_REGISTRY) { const v = validateEntry(e); if (v) out.push(v); }
  if (Array.isArray(userTools)) {
    for (const e of userTools.slice(0, AI_USER_TOOLS_MAX)) {
      const v = validateEntry(e);
      if (!v) continue;
      const i = out.findIndex((x) => x.id === v.id);
      if (i >= 0) out[i] = v; else out.push(v);
    }
  }
  return out;
}

// ---------- matching ----------
const wordCh = (c) => c !== undefined && c !== "" && /[a-z0-9_]/.test(c);
// A token matches only at word boundaries, so "main.py" does not match "domain.py" or "main.pyc".
export function hasToken(hay, tok) {
  let i = hay.indexOf(tok);
  while (i >= 0) {
    if (!wordCh(hay[i - 1]) && !wordCh(hay[i + tok.length])) return true;
    i = hay.indexOf(tok, i + 1);
  }
  return false;
}
const INTERPRETER = /^(python[0-9.]*|pythonw[0-9.]*|uv|uvx|conda|mamba|micromamba|pipx|poetry|pipenv)$/;
export const isInterpreter = (name) => INTERPRETER.test(normExe(name));

export function baseName(p) {
  const s = String(p || "").split(BS).join("/");
  return s.slice(s.lastIndexOf("/") + 1);
}

// proc: { pid, ppid?, name, path?, cmdline? }. A command line is only looked at for interpreter-like
// processes (python, uv, ...) and for processes whose own name is one of the entry's exe names.
export function procMatches(proc, entry) {
  const name = normExe(proc.name), path = String(proc.path || "").toLowerCase();
  const m = entry.match;
  const exeHit = m.exe.length > 0 && m.exe.some((x) => normExe(x) === name);
  if (exeHit && !(m.notPath.length && m.notPath.some((p) => path.includes(p)))) return true;
  for (const r of m.exePath) if (r.exe.some((x) => normExe(x) === name) && r.path.some((p) => path.includes(p))) return true;
  if (m.cmdline.length && typeof proc.cmdline === "string" && proc.cmdline && (isInterpreter(name) || exeHit)) {
    const c = proc.cmdline.toLowerCase();
    for (const r of m.cmdline) if (r.all.every((t) => hasToken(c, t)) && !r.none.some((t) => hasToken(c, t))) return true;
  }
  return false;
}

// Every registry tool found in `procs`, with the matching pids. `gpuPids` is a Set of pids that use the GPU
// (or null when that is unknown). A tool is "in use" when one of its processes, or a descendant of one,
// uses the GPU; when the GPU users are unknown, any running tool counts as in use.
export function detectTools(procs, registry, gpuPids) {
  const byPid = new Map();
  for (const p of procs) if (p && Number.isFinite(p.pid)) byPid.set(p.pid, p);
  let gpuSet = null;
  if (gpuPids) { // the GPU pids and all their ancestors (a launcher parent of a GPU worker)
    gpuSet = new Set();
    for (const pid of gpuPids) {
      let cur = pid, hops = 0;
      while (Number.isFinite(cur) && cur > 0 && !gpuSet.has(cur) && hops++ < 16) { gpuSet.add(cur); cur = byPid.get(cur)?.ppid; }
    }
  }
  const out = [];
  for (const entry of registry) {
    const pids = [];
    for (const p of procs) if (p && procMatches(p, entry)) pids.push(p.pid);
    if (!pids.length) continue;
    const inUse = gpuSet ? pids.some((pid) => gpuSet.has(pid)) : true;
    out.push({ id: entry.id, name: entry.name, category: entry.category, inUse });
  }
  return out;
}

// ---------- process sources ----------
export const COMPUTE_APPS_ARGS = ["--query-compute-apps=pid,process_name,used_memory", "--format=csv,noheader"];

// "22908, C:\Windows\System32\ShellHost.exe, [N/A]" -> { pid, path }. The path may contain commas, so the
// first field is the pid and the last is the memory.
export function parseComputeApps(out) {
  const res = [];
  for (const line of String(out || "").split(/\r?\n/)) {
    const f = line.split(",").map((s) => s.trim());
    if (f.length < 2) continue;
    const pid = Number(f[0]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const path = f.slice(1, f.length > 2 ? -1 : undefined).join(", ");
    if (path) res.push({ pid, path });
  }
  return res;
}

// "pid|name|path|cmdline" lines (the cmdline is last and may contain "|").
export function parseCimRows(out) {
  const res = [];
  for (const line of String(out || "").split(/\r?\n/)) {
    const f = line.split("|");
    if (f.length < 4) continue;
    const pid = Number(f[0]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    res.push({ pid, name: f[1].trim(), path: f[2].trim(), cmdline: f.slice(3).join("|").trim() });
  }
  return res;
}

const safeName = (n) => /^[A-Za-z0-9._-]{1,80}$/.test(n);
// One PowerShell script, fixed text apart from a filter built from digits and sanitised names.
export function cimScript(filter) {
  const q = "'" + filter.split("'").join("''") + "'";
  return "Get-CimInstance Win32_Process -Filter " + q + " -ErrorAction SilentlyContinue | ForEach-Object { " +
    "@($_.ProcessId, $_.Name, $_.ExecutablePath, ([string]$_.CommandLine).Replace([string][char]13,' ').Replace([string][char]10,' ')) -join '|' }";
}

// /proc/<pid>/cmdline (NUL separated) -> { name (argv0 base name), path (argv0), cmdline }
export function parseProcCmdline(raw) {
  const s = String(raw || "");
  const parts = s.split(String.fromCharCode(0)).filter((x) => x !== "");
  if (!parts.length) return null;
  return { name: baseName(parts[0]), path: parts[0], cmdline: parts.join(" ") };
}
// /proc/<pid>/stat: "pid (comm) S ppid ..." (comm may contain spaces and parentheses)
export function parseProcStat(raw) {
  const s = String(raw || "");
  const i = s.lastIndexOf(")");
  if (i < 0) return null;
  const f = s.slice(i + 2).split(" ");
  const ppid = Number(f[1]);
  const comm = s.slice(s.indexOf("(") + 1, i);
  return { ppid: Number.isInteger(ppid) ? ppid : undefined, comm };
}

// macOS `ps -axo pid=,ppid=,comm=,args=`: comm can contain spaces; args normally starts with comm.
export function parsePs(out) {
  const res = [];
  for (const line of String(out || "").split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const rest = m[3];
    let split = -1;
    for (let k = rest.indexOf(" "); k > 0; k = rest.indexOf(" ", k + 1)) {
      if (rest.slice(k + 1).startsWith(rest.slice(0, k))) { split = k; break; }
    }
    const comm = split > 0 ? rest.slice(0, split) : rest.split(" ")[0];
    const args = split > 0 ? rest.slice(split + 1) : rest;
    res.push({ pid: Number(m[1]), ppid: Number(m[2]), name: baseName(comm), path: comm, cmdline: args });
  }
  return res;
}

async function readHead(path, bytes) {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally { await fh.close().catch(() => {}); }
}
export const realProcFs = { readdir: (p) => readdir(p), readFile: (p) => readHead(p, 8192) };

// Bounded async /proc walk: at most MAX_PIDS processes, chunks of 64 reads, stops at the deadline.
export async function listProcProcs(fsApi, deadlineAt, nowFn) {
  let names = [];
  try { names = (await fsApi.readdir("/proc")).filter((n) => /^[0-9]+$/.test(String(n))).slice(0, MAX_PIDS); } catch { return []; }
  const res = [];
  for (let i = 0; i < names.length; i += 64) {
    if (nowFn() > deadlineAt) break;
    const chunk = names.slice(i, i + 64);
    const got = await Promise.all(chunk.map(async (n) => {
      try {
        const c = parseProcCmdline(await fsApi.readFile("/proc/" + n + "/cmdline"));
        let ppid;
        try { ppid = parseProcStat(await fsApi.readFile("/proc/" + n + "/stat"))?.ppid; } catch { /* no parent info */ }
        if (c) return { pid: Number(n), ppid, ...c };
        // kernel threads and zombies have an empty cmdline: nothing to match
      } catch { /* the process ended */ }
      return null;
    }));
    for (const g of got) if (g) res.push(g);
  }
  return res;
}

// ---------- detector ----------
export function createAiDetector(opts = {}) {
  const run = opts.run || defaultRunner;
  const now = opts.now || Date.now;
  const platform = opts.platform || process.platform;
  const cmds = opts.commands || resolveCommands({ platform });
  const getConfig = opts.getConfig || (async () => ({}));
  const intervalMs = opts.intervalMs ?? AI_SCAN_INTERVAL_MS;
  const timeoutMs = opts.timeoutMs ?? AI_SCAN_TIMEOUT_MS;
  const holdMs = opts.holdMs ?? AI_HOLD_MS;
  const procFs = opts.procFs || realProcFs;
  const listOverride = opts.listProcesses || null; // test hook: async () => ({ procs, gpuPids|null })

  const seen = new Map(); // id -> { tool, at }
  let order = [];         // registry order of the last scan
  let enabled = true;
  let inflight = null, timer = null;
  let regRaw = null, registry = buildRegistry();

  const probe = (cmd, args) => runWithTimeout(run, cmd, args, timeoutMs);

  async function gpuUsers() { // Set of pids using the GPU, or null when unknown
    if (!cmds.nvidia) return { pids: null, list: [] };
    try {
      const list = parseComputeApps(await probe(cmds.nvidia, COMPUTE_APPS_ARGS));
      return { pids: new Set(list.map((x) => x.pid)), list };
    } catch { return { pids: null, list: [] }; }
  }

  async function gatherWindows() {
    const { pids, list } = await gpuUsers();
    const byPid = new Map(list.map((x) => [x.pid, { pid: x.pid, name: baseName(x.path), path: x.path }]));
    if (cmds.powershell) {
      let filter = null;
      if (pids) { // only the GPU processes that could carry a command line rule
        const ids = [...byPid.values()].filter((p) => isInterpreter(p.name)).map((p) => p.pid).slice(0, MAX_CIM_PIDS);
        if (ids.length) filter = ids.map((id) => "ProcessId=" + id).join(" OR ");
      } else { // GPU users unknown: look at the interpreters and the registry's own executable names
        const names = new Set();
        for (const e of registry) {
          for (const x of e.match.exe) names.add(x);
          for (const r of e.match.exePath) for (const x of r.exe) names.add(x);
        }
        const conds = ["Name LIKE 'python%'", "Name LIKE 'uv%'", "Name LIKE 'conda%'", "Name LIKE 'mamba%'", "Name LIKE 'micromamba%'"];
        for (const n of names) for (const f of [n, n + ".exe"]) if (safeName(f)) conds.push("Name='" + f + "'");
        filter = conds.slice(0, 80).join(" OR ");
      }
      if (filter) {
        try {
          for (const r of parseCimRows(await probe(cmds.powershell, ["-NoProfile", "-NonInteractive", "-Command", cimScript(filter)]))) {
            const cur = byPid.get(r.pid) || { pid: r.pid };
            byPid.set(r.pid, { ...cur, name: r.name || cur.name, path: r.path || cur.path, cmdline: r.cmdline });
          }
        } catch { /* the command line probe failed: exe based matches still work */ }
      }
    }
    return { procs: [...byPid.values()], gpuPids: pids };
  }

  async function gatherLinux() {
    const { pids } = await gpuUsers();
    const procs = await listProcProcs(procFs, now() + timeoutMs, now);
    return { procs, gpuPids: pids };
  }

  async function gatherMac() {
    const { pids } = await gpuUsers();
    let procs = [];
    try { procs = parsePs(await probe("/bin/ps", ["-axo", "pid=,ppid=,comm=,args="])); } catch { /* ps failed */ }
    return { procs, gpuPids: pids };
  }

  async function gather() {
    if (listOverride) return listOverride();
    if (platform === "win32") return gatherWindows();
    if (platform === "darwin") return gatherMac();
    return gatherLinux();
  }

  async function scanOnce() {
    let cfg = {};
    try { cfg = (await getConfig()) || {}; } catch { cfg = {}; }
    if (cfg.aiDetect === false) { enabled = false; seen.clear(); return; }
    enabled = true;
    const raw = JSON.stringify(cfg.aiTools ?? null);
    if (raw !== regRaw) { regRaw = raw; registry = buildRegistry(cfg.aiTools); }
    order = registry.map((e) => e.id);
    const snap = await gather();
    if (!snap || !Array.isArray(snap.procs)) return;
    const t = now();
    for (const d of detectTools(snap.procs, registry, snap.gpuPids ? new Set(snap.gpuPids) : null)) {
      if (d.inUse) seen.set(d.id, { tool: { id: d.id, name: d.name, category: d.category }, at: t });
    }
  }

  // Single-flight: a tick while a scan is still running gets the same promise.
  function scan() {
    if (inflight) return inflight;
    inflight = scanOnce().catch(() => {}).finally(() => { inflight = null; });
    return inflight;
  }
  function start() {
    if (timer) return;
    scan();
    timer = setInterval(() => { scan(); }, intervalMs);
    if (timer.unref) timer.unref();
  }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  // [{ id, name, category }] of tools in use now or within the hold time; never a command line.
  function getDetected() {
    if (!enabled) return [];
    const t = now(), out = [];
    for (const [id, v] of seen) if (t - v.at > holdMs) seen.delete(id);
    const rank = (id) => { const i = order.indexOf(id); return i < 0 ? 1e9 : i; };
    for (const v of seen.values()) out.push({ ...v.tool });
    return out.sort((a, b) => rank(a.id) - rank(b.id));
  }

  return { scan, start, stop, getDetected, inflight: () => !!inflight };
}

// The local resource's memory bar while AI tools use the GPU: one part named after the tools, plus a short
// English note ("AI in use: ComfyUI (image)"). undefined when there is no usable GPU value or no tool.
export function aiMemory(gpu, tools) {
  if (!Array.isArray(tools) || !tools.length) return undefined;
  const base = localGpuMemory(gpu);
  if (!base) return undefined;
  const label = tools.map((t) => t.name).join(", ");
  const note = "AI in use: " + tools.map((t) => t.name + " (" + t.category + ")").join(", ");
  return normalizeMemory({ total: base.total, used: base.used, unit: base.unit, parts: [{ label, size: base.used, kind: "model" }], note });
}
