// Local resource collector: CPU, system memory and GPU, sampled in the background.
//
// Why a background collector: a synchronous child process in a request path blocks the event loop
// (PR 17: remote fetches timed out while a status build ran nvidia-smi). Here every probe runs
// asynchronously on its own timer, never overlaps itself (single-flight), is killed after a hard
// timeout, and HTTP handlers only read the cached result.
//
// All inputs are injectable (command runner, clock, os readers) so tests need no real GPU.
import { execFile } from "node:child_process";
import os from "node:os";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const COLLECT_INTERVAL_MS = 5000;
export const COLLECT_TIMEOUT_MS = 3000;
export const GPU_RETAIN_MS = 15000; // keep the last good GPU value for 3 cycles after a failure
export const STARTUP_WAIT_MS = 3000;

const GIB = 1024 * 1024 * 1024;
const DEG_C = String.fromCharCode(176) + "C";

// Default runner: no shell, hard timeout that kills the child, abortable.
// The abort signal is handled here (not passed to execFile, which would only send SIGTERM): the
// child is killed with SIGKILL so a process that traps TERM cannot outlive the timeout.
export function defaultRunner(cmd, args, { timeout, signal, input } = {}) {
  return new Promise((resolve, reject) => {
    try {
      const child = execFile(cmd, args, { timeout, killSignal: "SIGKILL", encoding: "utf8", windowsHide: true, maxBuffer: 1 << 20 },
        (err, stdout) => (err ? reject(err) : resolve(String(stdout || ""))));
      if (input !== undefined && child.stdin) { child.stdin.on("error", () => {}); child.stdin.end(String(input)); } // data for the child's stdin (kept out of the command line)
      const kill = () => { try { child.kill("SIGKILL"); } catch { /* already gone */ } };
      if (signal) { if (signal.aborted) kill(); else signal.addEventListener("abort", kill, { once: true }); }
    } catch (e) { reject(e); }
  });
}

// One probe with a hard timeout: the child is aborted (killed) and the caller is released even if a
// runner ignores the abort signal. Shared with the AI-tool scanner (ai-detect.mjs).
export function runWithTimeout(run, cmd, args, timeoutMs, input) {
  const ac = new AbortController();
  let t;
  const limit = new Promise((_, rej) => { t = setTimeout(() => { ac.abort(); rej(new Error("timeout")); }, timeoutMs); });
  let p;
  try { p = Promise.resolve(run(cmd, args, input === undefined ? { timeout: timeoutMs, signal: ac.signal } : { timeout: timeoutMs, signal: ac.signal, input })); } catch (e) { p = Promise.reject(e); }
  p.catch(() => {}); // a late rejection after the timeout is not an unhandled error
  return Promise.race([p, limit]).finally(() => clearTimeout(t));
}

// On Windows, resolve the tools to absolute system paths first (no PATH search for a bare name).
// Resolved once. A missing tool is null (skipped); only non-Windows platforms use bare names.
export function resolveCommands({ platform = process.platform, env = process.env, exists = existsSync } = {}) {
  const out = { nvidia: "nvidia-smi", powershell: "powershell.exe" };
  if (platform !== "win32") return out;
  // Windows: never search PATH for a bare name. A tool that is not at a known absolute location is
  // null and its probe is skipped.
  const first = (list) => list.find((f) => { try { return exists(f); } catch { return false; } }) || null;
  // an env-derived base counts only as a drive-letter absolute path ("C:" then a slash). UNC, root-relative
  // and drive-relative forms are rejected. The backslash is built from its char code.
  const BS = String.fromCharCode(92);
  const abs = (v) => (typeof v === "string" && /^[A-Za-z]:/.test(v) && (v[2] === "/" || v[2] === BS) ? v : null);
  const sys = abs(env.SystemRoot || env.SYSTEMROOT), pf = abs(env.ProgramFiles || env.PROGRAMFILES);
  const nv = [];
  if (sys) nv.push(join(sys, "System32", "nvidia-smi.exe"));
  if (pf) nv.push(join(pf, "NVIDIA Corporation", "NVSMI", "nvidia-smi.exe"));
  out.nvidia = first(nv);
  out.powershell = first(sys ? [join(sys, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")] : []);
  return out;
}

// nvidia-smi: with several GPUs report the one with the HIGHEST VRAM use (the one most likely
// spiking), and note how many others there are.
export function parseNvidia(out) {
  const lines = String(out || "").split(/\r?\n/).filter(Boolean);
  if (!lines.length) return null;
  const gpus = lines.map((l) => {
    const p = l.split(",").map((s) => s.trim());
    return { name: p[0] || null, memUsedMb: Number(p[1]), memTotalMb: Number(p[2]), utilPct: Number(p[3]), tempC: Number(p[4]) };
  });
  const g = gpus.reduce((a, b) => ((Number(b.memUsedMb) || 0) > (Number(a.memUsedMb) || 0) ? b : a));
  return {
    name: (g.name || "GPU") + (gpus.length > 1 ? ` (+${gpus.length - 1})` : ""),
    memUsedMb: Number.isFinite(g.memUsedMb) ? g.memUsedMb : null,
    memTotalMb: Number.isFinite(g.memTotalMb) ? g.memTotalMb : null,
    utilPct: Number.isFinite(g.utilPct) ? g.utilPct : null,
    tempC: Number.isFinite(g.tempC) ? g.tempC : null,
    source: "nvidia-smi",
  };
}

export const NVIDIA_ARGS = ["--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu", "--format=csv,noheader,nounits"];

// WDDM WMI perf classes (AMD/Intel/iGPU). memTotalMb is deliberately null: DedicatedUsage is summed
// across ALL adapters but a per-adapter total cannot be reliably paired with it on multi-GPU boxes.
export const WMI_SCRIPT =
  "$m=Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory -ErrorAction SilentlyContinue; " +
  "$used=''; if ($m) { $used=[int64](($m | Measure-Object -Property DedicatedUsage -Sum).Sum) }; " +
  "$e=Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction SilentlyContinue; " +
  "$util=''; if ($e) { $util=[int](($e | Measure-Object -Property UtilizationPercentage -Sum).Sum) }; " +
  "$v=Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | Sort-Object AdapterRAM -Descending | Select-Object -First 1; " +
  "Write-Output ($v.Name + '|' + $used + '|' + $util)";

export function parseWmi(out) {
  const line = String(out || "").split(/\r?\n/).filter(Boolean)[0];
  if (!line) return null;
  const f = line.split("|").map((s) => s.trim());
  // "not measured" (an empty field: the counter class is missing) is different from a real 0
  const num = (v) => (v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
  const usedRaw = num(f[1]), utilRaw = num(f[2]);
  const usedMb = usedRaw === null ? null : Math.round(usedRaw / 1048576);
  const util = utilRaw;
  if (usedMb === null && util === null) return null; // no counter present: no GPU data
  // nothing identified and nothing but zeros: not a GPU reading (it would show 0% / 0 GiB)
  if (!f[0] && !(usedMb > 0) && !(util > 0)) return null;
  return {
    name: f[0] || null,
    memUsedMb: usedMb !== null && usedMb >= 0 ? usedMb : null,
    memTotalMb: null,
    utilPct: util !== null ? Math.max(0, Math.min(100, util)) : null,
    tempC: null,
    source: "windows",
  };
}

function cpuTimes(cpus) {
  let idle = 0, total = 0;
  for (const c of cpus || []) {
    const t = c.times || {};
    idle += t.idle || 0;
    total += (t.user || 0) + (t.nice || 0) + (t.sys || 0) + (t.idle || 0) + (t.irq || 0);
  }
  return { idle, total };
}

export function createCollector(opts = {}) {
  const run = opts.run || defaultRunner;
  const now = opts.now || Date.now;
  const platform = opts.platform || process.platform;
  const readCpus = opts.cpus || (() => os.cpus());
  const totalmem = opts.totalmem || (() => os.totalmem());
  const freemem = opts.freemem || (() => os.freemem());
  const intervalMs = opts.intervalMs ?? COLLECT_INTERVAL_MS;
  const timeoutMs = opts.timeoutMs ?? COLLECT_TIMEOUT_MS;
  const retainMs = opts.retainMs ?? GPU_RETAIN_MS;
  const cmds = opts.commands || resolveCommands({ platform });

  let cpu, mem, gpu; // each { value, observedAt }
  let prevCpu = null;
  let inflight = null;
  let timer = null;

  const probe = (cmd, args) => runWithTimeout(run, cmd, args, timeoutMs);

  async function collectGpu() {
    if (cmds.nvidia) {
      try {
        const v = parseNvidia(await probe(cmds.nvidia, NVIDIA_ARGS));
        if (v) return v;
      } catch { /* nvidia-smi failed, no NVIDIA GPU or timed out: try the Windows fallback */ }
    }
    if (platform !== "win32" || !cmds.powershell) return null;
    try {
      return parseWmi(await probe(cmds.powershell, ["-NoProfile", "-NonInteractive", "-Command", WMI_SCRIPT]));
    } catch { return null; }
  }

  function collectCpuMem() {
    const t = now();
    try {
      const cur = cpuTimes(readCpus());
      if (cur.total > 0) { // an empty sample must not reset the baseline
        if (prevCpu && cur.total > prevCpu.total) {
          const dt = cur.total - prevCpu.total, di = cur.idle - prevCpu.idle;
          cpu = { value: Math.max(0, Math.min(100, Math.round((1 - di / dt) * 100))), observedAt: t };
        }
        prevCpu = cur;
      }
    } catch { /* keep the previous value */ }
    try {
      const total = totalmem(), free = freemem();
      if (Number.isFinite(total) && total > 0 && Number.isFinite(free)) {
        mem = { value: { usedGiB: Math.max(0, (total - free) / GIB), totalGiB: total / GIB }, observedAt: t };
      }
    } catch { /* keep the previous value */ }
  }

  // Single-flight: a tick while a collection is still running returns the same promise.
  // CPU and memory are sampled on every call, even while a slow GPU probe is still running, so they
  // keep their own observation times; only the GPU probe is single-flight.
  function collect() {
    collectCpuMem();
    if (inflight) return inflight;
    inflight = (async () => {
      const v = await collectGpu();
      if (v) gpu = { value: v, observedAt: now() };
    })().catch(() => {}).finally(() => { inflight = null; });
    return inflight;
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { collect(); }, intervalMs);
    if (timer.unref) timer.unref();
  }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  // Wait for the first collection, but never longer than maxMs.
  async function startupWait(maxMs = STARTUP_WAIT_MS) {
    let t;
    const cap = new Promise((r) => { t = setTimeout(r, maxMs); });
    try { await Promise.race([collect(), cap]); } finally { clearTimeout(t); }
  }

  // The GPU value in the shape /api/status always had, or null (no GPU, or older than retainMs).
  function getGpu() {
    if (!gpu || now() - gpu.observedAt > retainMs) return null;
    return gpu.value;
  }
  function getGpuObservedAt() { return gpu && now() - gpu.observedAt <= retainMs ? gpu.observedAt : null; }

  // Meters for the local resource: only values actually measured, never a placeholder 0.
  // For the history sampler: opts.maxAgeMs and opts.seen (an object it keeps between calls). A group of
  // meters (cpu, mem, gpu) whose last observation is too old, or was already handed out through `seen`,
  // keeps its entries with value null: the positions stay the same (history keys use them) but nothing
  // is recorded twice. Without opts the plain current values come back.
  function meters(opts) {
    const maxAge = opts && Number.isFinite(opts.maxAgeMs) ? opts.maxAgeMs : null;
    const seen = opts && opts.seen && typeof opts.seen === "object" ? opts.seen : null;
    const fresh = (o, key) => {
      if (!o) return false;
      if (maxAge !== null && now() - o.observedAt > maxAge) return false;
      if (seen) { if (seen[key] === o.observedAt) return false; seen[key] = o.observedAt; }
      return true;
    };
    const cpuOk = fresh(cpu, "cpu"), memOk = fresh(mem, "mem"), gpuOk = fresh(getGpu() ? gpu : null, "gpu");
    const out = [];
    const r1 = (n) => Math.round(n * 10) / 10;
    if (cpu) out.push({ label: "CPU", value: cpuOk ? cpu.value : null, max: 100, unit: "%" });
    if (mem) out.push({ label: "Memory", value: memOk ? r1(mem.value.usedGiB) : null, max: r1(mem.value.totalGiB), unit: "GiB" });
    const g = getGpu();
    if (g) {
      // order matters: the device card shows only the first four, so temperature goes last
      if (g.utilPct != null) out.push({ label: "GPU", value: gpuOk ? g.utilPct : null, max: 100, unit: "%" });
      if (g.memUsedMb != null) {
        const m = { label: "VRAM", value: gpuOk ? r1(g.memUsedMb / 1024) : null, unit: "GiB" };
        if (g.memTotalMb) m.max = r1(g.memTotalMb / 1024);
        out.push(m);
      }
      if (g.tempC != null) out.push({ label: "GPU temp", value: gpuOk ? g.tempC : null, unit: DEG_C });
    }
    return out.slice(0, 6);
  }

  return { collect, start, stop, startupWait, getGpu, getGpuObservedAt, meters, inflight: () => !!inflight };
}
