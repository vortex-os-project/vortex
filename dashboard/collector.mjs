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

export const COLLECT_INTERVAL_MS = 5000;
export const COLLECT_TIMEOUT_MS = 3000;
export const GPU_RETAIN_MS = 15000; // keep the last good GPU value for 3 cycles after a failure
export const STARTUP_WAIT_MS = 3000;

const GIB = 1024 * 1024 * 1024;
const DEG_C = String.fromCharCode(176) + "C";

// Default runner: no shell, hard timeout that kills the child, abortable.
export function defaultRunner(cmd, args, { timeout, signal } = {}) {
  return new Promise((resolve, reject) => {
    try {
      execFile(cmd, args, { timeout, signal, killSignal: "SIGKILL", encoding: "utf8", windowsHide: true, maxBuffer: 1 << 20 },
        (err, stdout) => (err ? reject(err) : resolve(String(stdout || ""))));
    } catch (e) { reject(e); }
  });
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
  "$used=[int64](($m | Measure-Object -Property DedicatedUsage -Sum).Sum); " +
  "$e=Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction SilentlyContinue; " +
  "$util=[int](($e | Measure-Object -Property UtilizationPercentage -Sum).Sum); " +
  "$v=Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | Sort-Object AdapterRAM -Descending | Select-Object -First 1; " +
  "Write-Output ($v.Name + '|' + $used + '|' + $util)";

export function parseWmi(out) {
  const line = String(out || "").split(/\r?\n/).filter(Boolean)[0];
  if (!line) return null;
  const f = line.split("|").map((s) => s.trim());
  const usedMb = Math.round(Number(f[1]) / 1048576);
  const util = Number(f[2]);
  return {
    name: f[0] || null,
    memUsedMb: Number.isFinite(usedMb) && usedMb >= 0 ? usedMb : null,
    memTotalMb: null,
    utilPct: Number.isFinite(util) ? Math.min(100, util) : null,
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

  let cpu, mem, gpu; // each { value, observedAt }
  let prevCpu = null;
  let inflight = null;
  let timer = null;

  // One probe with a hard timeout: the child is aborted (killed) and the caller is released even
  // if a runner ignores the abort signal.
  function probe(cmd, args) {
    const ac = new AbortController();
    let t;
    const limit = new Promise((_, rej) => { t = setTimeout(() => { ac.abort(); rej(new Error("timeout")); }, timeoutMs); });
    let p;
    try { p = Promise.resolve(run(cmd, args, { timeout: timeoutMs, signal: ac.signal })); } catch (e) { p = Promise.reject(e); }
    p.catch(() => {}); // a late rejection after the timeout is not an unhandled error
    return Promise.race([p, limit]).finally(() => clearTimeout(t));
  }

  async function collectGpu() {
    try {
      const v = parseNvidia(await probe("nvidia-smi", NVIDIA_ARGS));
      if (v) return v;
    } catch { /* nvidia-smi missing, no NVIDIA GPU or timed out: try the Windows fallback */ }
    if (platform !== "win32") return null;
    try {
      return parseWmi(await probe("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WMI_SCRIPT]));
    } catch { return null; }
  }

  function collectCpuMem() {
    const t = now();
    try {
      const cur = cpuTimes(readCpus());
      if (prevCpu && cur.total > prevCpu.total) {
        const dt = cur.total - prevCpu.total, di = cur.idle - prevCpu.idle;
        cpu = { value: Math.max(0, Math.min(100, Math.round((1 - di / dt) * 100))), observedAt: t };
      }
      prevCpu = cur;
    } catch { /* keep the previous value */ }
    try {
      const total = totalmem(), free = freemem();
      if (Number.isFinite(total) && total > 0 && Number.isFinite(free)) {
        mem = { value: { usedGiB: Math.max(0, (total - free) / GIB), totalGiB: total / GIB }, observedAt: t };
      }
    } catch { /* keep the previous value */ }
  }

  // Single-flight: a tick while a collection is still running returns the same promise.
  function collect() {
    if (inflight) return inflight;
    inflight = (async () => {
      collectCpuMem();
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
  function meters() {
    const out = [];
    const r1 = (n) => Math.round(n * 10) / 10;
    if (cpu) out.push({ label: "CPU", value: cpu.value, max: 100, unit: "%" });
    if (mem) out.push({ label: "Memory", value: r1(mem.value.usedGiB), max: r1(mem.value.totalGiB), unit: "GiB" });
    const g = getGpu();
    if (g) {
      if (g.utilPct != null) out.push({ label: "GPU", value: g.utilPct, max: 100, unit: "%" });
      if (g.tempC != null) out.push({ label: "GPU temp", value: g.tempC, unit: DEG_C });
      if (g.memUsedMb != null) {
        const m = { label: "VRAM", value: r1(g.memUsedMb / 1024), unit: "GiB" };
        if (g.memTotalMb) m.max = r1(g.memTotalMb / 1024);
        out.push(m);
      }
    }
    return out.slice(0, 6);
  }

  return { collect, start, stop, startupWait, getGpu, getGpuObservedAt, meters, inflight: () => !!inflight };
}
