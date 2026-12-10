// Dashboard local collector: CPU, memory and GPU sampled in the background (dashboard/collector.mjs),
// /api/status GPU fields pinned, /api/now local meters, startup wait, single-flight, event-loop safety,
// and the browser poller's no-overlap rule. Run: node scripts/<this file> (part of `npm run test:tooling`).
import http from "node:http";
import vm from "node:vm";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCollector as createReal, parseNvidia, parseWmi, resolveCommands, defaultRunner } from "../dashboard/collector.mjs";
// tests see the bare command names unless they pass their own
const createCollector = (o = {}) => createReal({ commands: { nvidia: "nvidia-smi", powershell: "powershell.exe" }, ...o });

const ok = (cond, m) => { console.log((cond ? "PASS " : "FAIL ") + m); if (!cond) process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const SMI_ONE = "NVIDIA GeForce RTX 5090, 3072, 32768, 17, 45\n";
const SMI_TWO = "GPU A, 1024, 8192, 5, 40\nGPU B, 4096, 16384, 70, 66\n";
const WMI_OUT = "Intel UHD Graphics|536870912|12\n";
const GPU_5090 = { name: "NVIDIA GeForce RTX 5090", memUsedMb: 3072, memTotalMb: 32768, utilPct: 17, tempC: 45, source: "nvidia-smi" };

// A fake command runner: `script` decides per call; every call is recorded.
function fakeRunner(script) {
  const calls = [];
  const run = (cmd, args, o) => { calls.push({ cmd, args, o }); return script(cmd, args, o, calls.length); };
  run.calls = calls;
  return run;
}
const fakeCpus = (idle, busy) => () => [{ times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } }];

// 1. parsing: GPU selection rule and the Windows fallback keep their old shapes
ok(same(parseNvidia(SMI_ONE), GPU_5090), "nvidia-smi: one GPU gives the documented fields and units");
{
  const g = parseNvidia(SMI_TWO);
  ok(g.name === "GPU B (+1)" && g.memUsedMb === 4096 && g.memTotalMb === 16384 && g.utilPct === 70 && g.tempC === 66, "nvidia-smi: several GPUs report the one with the highest VRAM use, with (+n)");
}
ok(parseNvidia("") === null && parseNvidia("\n") === null, "nvidia-smi: empty output is no GPU");
ok(same(parseWmi(WMI_OUT), { name: "Intel UHD Graphics", memUsedMb: 512, memTotalMb: null, utilPct: 12, tempC: null, source: "windows" }), "WMI fallback: used VRAM and utilization only, no total, no temperature");
ok(parseWmi("Dev|1|250").utilPct === 100, "WMI fallback: utilization is capped at 100");

// 2. success, CPU delta, memory
{
  let t = 1000, idle = 100, busy = 100;
  const run = fakeRunner(async () => SMI_ONE);
  const c = createCollector({ run, now: () => t, cpus: () => fakeCpus(idle, busy)(), totalmem: () => 32 * 1024 ** 3, freemem: () => 24 * 1024 ** 3, timeoutMs: 200 });
  await c.collect();
  let m = c.meters();
  ok(!m.some((x) => x.label === "CPU"), "first collection: CPU is absent (no delta yet), never a 0 placeholder");
  ok(same(c.getGpu(), GPU_5090) && c.getGpuObservedAt() === 1000, "GPU cached with observedAt");
  idle = 400; busy = 200; t = 6000;
  await c.collect();
  m = c.meters();
  const by = Object.fromEntries(m.map((x) => [x.label, x]));
  ok(by.CPU?.value === 25 && by.CPU.unit === "%", "CPU % from the delta between two collections (100 busy of 400)");
  ok(by.Memory?.value === 8 && by.Memory.max === 32 && by.Memory.unit === "GiB", "memory used/total in GiB");
  ok(by.GPU?.value === 17 && by["GPU temp"]?.value === 45 && by.VRAM?.value === 3 && by.VRAM.max === 32 && m.length <= 6, "GPU %, temperature and VRAM GiB meters, at most 6");
  ok(m.every((x) => typeof x.label === "string" && Number.isFinite(x.value) && typeof x.unit === "string"), "meters follow the {label,value,max,unit} contract");
  ok(run.calls.every((x) => x.cmd !== "nvidia-smi" || Array.isArray(x.args)), "nvidia-smi is run with an argument list (no shell)");
}

// 3. failure keeps the last good value for 15 s with its original observedAt, then it is gone
{
  let t = 0, mode = "ok";
  const c = createCollector({ run: fakeRunner(async () => { if (mode === "fail") throw new Error("boom"); return SMI_ONE; }), now: () => t, cpus: fakeCpus(1, 1), timeoutMs: 200 });
  await c.collect();
  mode = "fail"; t = 5000; await c.collect();
  ok(same(c.getGpu(), GPU_5090) && c.getGpuObservedAt() === 0, "failed collection keeps the last good GPU with its ORIGINAL observedAt");
  t = 15000; ok(c.getGpu() !== null, "still kept at exactly 15 s");
  t = 15001; ok(c.getGpu() === null && c.getGpuObservedAt() === null, "after 15 s it counts as no GPU data");
  ok(!c.meters().some((x) => /GPU|VRAM/.test(x.label)), "expired GPU gives no GPU meters");
  mode = "ok"; t = 20000; await c.collect();
  ok(same(c.getGpu(), GPU_5090) && c.getGpuObservedAt() === 20000, "a later success replaces it");
}

// 4. no GPU at all: no nvidia-smi, no Windows fallback
{
  const c = createCollector({ run: fakeRunner(async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); }), platform: "linux", cpus: fakeCpus(1, 1), timeoutMs: 200 });
  await c.collect();
  ok(c.getGpu() === null, "no GPU: getGpu is null (what /api/status returned before)");
  ok(c.meters().every((x) => !/GPU|VRAM/.test(x.label)) && c.meters().some((x) => x.label === "Memory"), "no GPU: memory still measured, no GPU meters");
  const w = fakeRunner(async (cmd) => { if (cmd === "nvidia-smi") throw new Error("ENOENT"); return WMI_OUT; });
  const cw = createCollector({ run: w, platform: "win32", cpus: fakeCpus(1, 1), timeoutMs: 200 });
  await cw.collect();
  ok(cw.getGpu()?.source === "windows" && w.calls.map((x) => x.cmd).join() === "nvidia-smi,powershell.exe", "windows: nvidia-smi first, then the async PowerShell/WMI fallback");
  const lx = fakeRunner(async () => { throw new Error("x"); });
  await createCollector({ run: lx, platform: "linux", timeoutMs: 200 }).collect();
  ok(lx.calls.length === 1, "non-windows: no PowerShell fallback");
  const wm = createCollector({ run: fakeRunner(async (cmd) => { if (cmd === "nvidia-smi") throw new Error("x"); return WMI_OUT; }), platform: "win32", cpus: fakeCpus(1, 1), timeoutMs: 200 });
  await wm.collect();
  const names = wm.meters().map((x) => x.label);
  ok(names.includes("GPU") && names.includes("VRAM") && !names.includes("GPU temp") && wm.meters().find((x) => x.label === "VRAM").max === undefined, "WMI fallback meters: GPU % and used VRAM only, no temperature, no VRAM total");
}

// 5. hard timeout kills the child and releases the collector
{
  let aborted = false;
  const run = fakeRunner((cmd, args, o) => new Promise((_, rej) => { o.signal.addEventListener("abort", () => { aborted = true; rej(new Error("aborted")); }); }));
  const c = createCollector({ run, platform: "linux", timeoutMs: 60, cpus: fakeCpus(1, 1) });
  const t0 = Date.now();
  await c.collect();
  ok(aborted && Date.now() - t0 < 1000 && !c.inflight(), "timeout aborts (kills) the child and the collection ends");
  const hang = createCollector({ run: fakeRunner(() => new Promise(() => {})), platform: "linux", timeoutMs: 60, cpus: fakeCpus(1, 1) });
  const t1 = Date.now();
  await hang.collect();
  ok(Date.now() - t1 < 1000, "a runner that ignores the abort signal cannot hold the collector");
}

// 6. single flight: ticks during a slow run start no second child
{
  let release;
  const run = fakeRunner(() => new Promise((res) => { release = () => res(SMI_ONE); }));
  const c = createCollector({ run, platform: "linux", intervalMs: 10, timeoutMs: 2000, cpus: fakeCpus(1, 1) });
  c.start();
  const first = c.collect();
  await sleep(120); // many interval ticks while the run is in flight
  const second = c.collect();
  ok(run.calls.length === 1 && first === second, "two ticks while a slow run is in flight start only one child");
  release(); await first;
  c.stop();
  ok(run.calls.length >= 1 && same(c.getGpu(), GPU_5090), "after it finishes the value is cached");
}

// 7. startup wait is capped
{
  const c = createCollector({ run: fakeRunner(() => new Promise(() => {})), platform: "linux", timeoutMs: 5000, cpus: fakeCpus(1, 1) });
  const t0 = Date.now();
  await c.startupWait(150);
  const dt = Date.now() - t0;
  ok(dt >= 140 && dt < 1000 && c.getGpu() === null, "startup wait returns after the cap with GPU absent");
  const fast = createCollector({ run: fakeRunner(async () => SMI_ONE), timeoutMs: 500, cpus: fakeCpus(1, 1) });
  const t1 = Date.now();
  await fast.startupWait(3000);
  ok(Date.now() - t1 < 500 && fast.getGpu() !== null, "startup wait returns as soon as the first collection is done");
}

// 7b. WMI: an unidentified, all-zero reading is not a GPU
ok(parseWmi("|0|0") === null && parseWmi("") === null, "WMI: empty name with 0 used and 0 util is no GPU");
ok(parseWmi("Dev|0|0")?.name === "Dev" && parseWmi("|2097152|0") !== null, "WMI: a named GPU or any measured value still counts");
{
  let n = 0;
  const c = createCollector({ run: fakeRunner(async (cmd) => { if (cmd.includes("nvidia")) throw new Error("x"); n++; return n === 1 ? WMI_OUT : "|0|0"; }), platform: "win32", commands: { nvidia: "nvidia-smi", powershell: "powershell.exe" }, cpus: fakeCpus(1, 1), timeoutMs: 200 });
  await c.collect(); await c.collect();
  ok(c.getGpu()?.name === "Intel UHD Graphics" && !c.meters().some((m) => m.label === "GPU" && m.value === 0), "WMI: an empty reading keeps the last good value and adds no 0 meters");
}

// 7c. meter order: the device card shows the first four
{
  let idle = 100, busy = 100;
  const c = createCollector({ run: fakeRunner(async () => SMI_ONE), cpus: () => fakeCpus(idle, busy)(), timeoutMs: 200 });
  await c.collect(); idle = 400; busy = 200; await c.collect();
  const names = c.meters().map((m) => m.label);
  ok(names.slice(0, 4).join() === "CPU,Memory,GPU,VRAM" && names[4] === "GPU temp", "meter order: VRAM is within the first four, temperature last (" + names.join() + ")");
}

// 7d. an empty CPU sample does not reset the baseline
{
  let sample = [{ times: { user: 1000, nice: 0, sys: 0, idle: 1000, irq: 0 } }];
  const c = createCollector({ run: fakeRunner(async () => { throw new Error("x"); }), platform: "linux", cpus: () => sample, timeoutMs: 100 });
  await c.collect();
  sample = []; await c.collect();
  ok(!c.meters().some((m) => m.label === "CPU"), "empty CPU sample: no CPU meter");
  sample = [{ times: { user: 1200, nice: 0, sys: 0, idle: 1000, irq: 0 } }]; await c.collect();
  ok(c.meters().find((m) => m.label === "CPU")?.value === 100, "after an empty sample the delta is against the last real sample (100%, not boot-time cumulative)");
}

// 7e. command resolver (Windows absolute paths first)
{
  const env = { SystemRoot: join("C:", "Win"), ProgramFiles: join("C:", "PF") };
  const sysNv = join(env.SystemRoot, "System32", "nvidia-smi.exe"), pfNv = join(env.ProgramFiles, "NVIDIA Corporation", "NVSMI", "nvidia-smi.exe");
  const ps = join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  let r = resolveCommands({ platform: "win32", env, exists: (f) => f === sysNv || f === ps });
  ok(r.nvidia === sysNv && r.powershell === ps, "resolver: System32 nvidia-smi and the absolute PowerShell path");
  r = resolveCommands({ platform: "win32", env, exists: (f) => f === pfNv });
  ok(r.nvidia === pfNv && r.powershell === "powershell.exe", "resolver: Program Files NVSMI second, bare PowerShell only when not found");
  r = resolveCommands({ platform: "win32", env, exists: () => false });
  ok(r.nvidia === "nvidia-smi" && r.powershell === "powershell.exe", "resolver: bare names only when no known location exists");
  r = resolveCommands({ platform: "linux", env, exists: () => true });
  ok(r.nvidia === "nvidia-smi", "resolver: other platforms use the bare name");
  const seen = [];
  await createCollector({ run: fakeRunner(async (cmd) => { seen.push(cmd); throw new Error("x"); }), platform: "win32", commands: r = { nvidia: sysNv, powershell: ps }, timeoutMs: 100 }).collect();
  ok(seen[0] === sysNv && seen[1] === ps, "collector runs the resolved commands");
}

// 7f. a child that traps SIGTERM is killed (SIGKILL) at the timeout and the next collection does not overlap
if (process.platform !== "win32") {
  const pidFile = join(tmpdir(), "vx-trap-" + process.pid + ".pid");
  const trap = "require('fs').writeFileSync(" + JSON.stringify(pidFile) + ",String(process.pid));process.on('SIGTERM',()=>{});setInterval(()=>{},1000)";
  let spawned = 0;
  const run = (cmd, args, o) => { spawned++; return defaultRunner(process.execPath, ["-e", trap], o); };
  const c = createCollector({ run, platform: "linux", timeoutMs: 300, cpus: fakeCpus(1, 1) });
  await c.collect();
  const pid = Number(readFileSync(pidFile, "utf8"));
  await sleep(300);
  let alive = true; try { process.kill(pid, 0); } catch { alive = false; }
  ok(!alive, "a child that traps SIGTERM is dead shortly after the timeout");
  await c.collect();
  const pid2 = Number(readFileSync(pidFile, "utf8"));
  await sleep(300);
  let alive2 = true; try { process.kill(pid2, 0); } catch { alive2 = false; }
  ok(spawned === 2 && pid2 !== pid && !alive && !alive2, "the next collection starts a fresh child with none left over");
  rmSync(pidFile, { force: true });
} else console.log("SKIP trap-TERM child test (win32)");

// 8. the real server with a fake runner module
const tmp = mkdtempSync(join(tmpdir(), "vx-collector-"));
const dataDir = join(tmp, "data");
mkdirSync(join(dataDir, "_indexes", "now", "sessions"), { recursive: true });
mkdirSync(join(tmp, ".agent"), { recursive: true });
writeFileSync(join(tmp, ".agent", "vortex.json"), "{}");
const modeFile = join(tmp, "mode.txt");
const runnerFile = join(tmp, "runner.mjs");
const startLog = join(tmp, "starts.log");
writeFileSync(runnerFile, `import { readFileSync, appendFileSync } from "node:fs";
const mode = () => { try { return readFileSync(${JSON.stringify(modeFile)}, "utf8").trim(); } catch { return "ok"; } };
export default function run(cmd, args, o) {
  const m = mode();
  appendFileSync(${JSON.stringify(startLog)}, "start" + String.fromCharCode(10));
  if (m === "busy") { const e = Date.now() + 400; while (Date.now() < e) { /* synchronous work blocks the loop */ } return Promise.reject(new Error("busy")); }
  if (m === "slow") return new Promise((_, rej) => { o.signal.addEventListener("abort", () => rej(new Error("aborted"))); });
  if (cmd.includes("nvidia")) {
    if (m === "nogpu") return Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    return Promise.resolve(${JSON.stringify(SMI_TWO)});
  }
  return Promise.reject(new Error("no fallback in tests"));
}
`);
const serverJs = fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url));
const get = (port, path) => new Promise((resolve, reject) => {
  const t0 = Date.now();
  http.get({ host: "127.0.0.1", port, path }, (r) => {
    let b = ""; r.on("data", (d) => (b += d)); r.on("end", () => { try { resolve({ ms: Date.now() - t0, body: JSON.parse(b) }); } catch (e) { reject(e); } });
  }).on("error", reject);
});
async function startServer(port, mode) {
  writeFileSync(modeFile, mode);
  const t0 = Date.now();
  const proc = spawn(process.execPath, [serverJs, "--port", String(port), "--data-dir", dataDir], {
    env: { ...process.env, VORTEX_DASHBOARD_COLLECTOR_RUNNER: runnerFile }, stdio: "ignore", windowsHide: true });
  let up = false;
  for (let i = 0; i < 150 && !up; i++) {
    try { await get(port, "/api/server"); up = true; } catch { await sleep(100); }
  }
  return { proc, up, startMs: Date.now() - t0 };
}
const localRes = (now) => now.resources.find((r) => r.id === "local");
try {
  // 8a. GPU present: /api/status keeps its fields, /api/now has local meters
  let s = await startServer(7791, "ok");
  ok(s.up, "server starts with the fake runner");
  const st = (await get(7791, "/api/status")).body;
  ok(same(st.gpu, { name: "GPU B (+1)", memUsedMb: 4096, memTotalMb: 16384, utilPct: 70, tempC: 66, source: "nvidia-smi" }), "/api/status gpu: same field names, units and selection rule");
  const nw = await get(7791, "/api/now");
  const lm = localRes(nw.body)?.meters || [];
  const labels = lm.map((m) => m.label);
  ok(["Memory", "GPU", "GPU temp", "VRAM"].every((l) => labels.includes(l)) && lm.length <= 6, "/api/now local resource carries meters from the cache");
  ok(lm.find((m) => m.label === "VRAM")?.value === 4 && lm.find((m) => m.label === "VRAM")?.max === 16, "VRAM meter is GiB used / total");
  ok(lm.every((m) => m.value > 0 || m.label === "GPU" || m.label === "CPU"), "no placeholder zero meters");
  ok(nw.ms < 100 && (await get(7791, "/api/status")).ms < 500, "handlers answer from the cache quickly (now " + nw.ms + " ms)");
  // CPU shows up after the second collection (5 s interval)
  await sleep(5600);
  ok((localRes((await get(7791, "/api/now")).body).meters || []).some((m) => m.label === "CPU" && m.value >= 0 && m.value <= 100), "CPU meter appears after the second collection");
  s.proc.kill();

  // 8b. no GPU at all: today's response (gpu null), no GPU meters
  await sleep(300);
  s = await startServer(7792, "nogpu");
  const st2 = (await get(7792, "/api/status")).body;
  const lm2 = (localRes((await get(7792, "/api/now")).body).meters || []).map((m) => m.label);
  ok(st2.gpu === null, "no GPU: /api/status gpu is null as before");
  ok(!lm2.some((l) => /GPU|VRAM/.test(l)) && lm2.includes("Memory"), "no GPU: local meters have no GPU entries");
  s.proc.kill();

  // 8c. a hung collection: server still starts after the 3 s cap and stays responsive
  await sleep(300);
  s = await startServer(7793, "slow");
  ok(s.up && s.startMs >= 2800, "startup waits for the first collection at most about 3 s, then listens (" + s.startMs + " ms)");
  const st3 = (await get(7793, "/api/status")).body;
  ok(st3.gpu === null, "GPU fields absent until the first success");
  // measure continuously for 6 s: that window contains the next 5 s tick, i.e. a collection really in flight
  // (the runner logs every start). A synchronous collector would stall the loop at that moment.
  const starts = () => { try { return readFileSync(startLog, "utf8").split(String.fromCharCode(10)).filter(Boolean).length; } catch { return 0; } };
  const times = [];
  const w0 = Date.now();
  while (Date.now() - w0 < 6000) { times.push((await get(7793, "/api/server")).ms); await sleep(15); }
  const inFlight = starts() >= 2;
  ok(inFlight && Math.max(...times) < 100, "event loop stays free while a slow collection is in flight (second start seen: " + inFlight + ", " + times.length + " probes, max " + Math.max(...times) + " ms)");
  writeFileSync(modeFile, "ok");
  await sleep(5600);
  ok((await get(7793, "/api/status")).body.gpu?.name === "GPU B (+1)", "GPU appears after the first successful collection");
  s.proc.kill();
} finally {
  await sleep(300);
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* temp dir */ }
}

// 9. the browser poller never overlaps requests
{
  const src = readFileSync(fileURLToPath(new URL("../dashboard/now.js", import.meta.url)), "utf8");
  let fetches = 0, finish;
  const el = { innerHTML: "", addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, classList: { add() {}, remove() {}, toggle() {} }, style: {}, setAttribute() {}, appendChild() {} };
  let tick;
  const sandbox = {
    document: { getElementById: (id) => (id === "now" || /now/i.test(id) ? el : null), createElement: () => { throw new Error("no canvas"); }, readyState: "complete", addEventListener() {}, hidden: false, body: el },
    location: { hash: "" }, navigator: { language: "en" }, localStorage: { getItem: () => null, setItem() {} },
    window: {}, addEventListener() {}, Date, AbortController, setInterval: (f) => { tick = f; return 1; }, clearInterval() {},
    // the 10 s request deadline is shortened so the test does not wait for it
    setTimeout: (f, ms) => setTimeout(f, ms >= 10000 ? 80 : ms), clearTimeout,
    fetch: (url, o) => { fetches++; return new Promise((res, rej) => { if (o && o.signal) o.signal.addEventListener("abort", () => rej(new Error("aborted"))); finish = () => res({ ok: true, json: async () => ({ schema: "vortex-now/1", generatedAt: new Date().toISOString(), sources: [], resources: [], items: [], notices: [] }) }); }); },
  };
  sandbox.window = sandbox;
  const idm = /ROOT_ID\s*=\s*"([^"]+)"/.exec(src);
  if (idm) sandbox.document.getElementById = (id) => (id === idm[1] ? el : null);
  vm.runInNewContext(src, sandbox);
  await sleep(20);
  const first = fetches;
  if (tick) { tick(); tick(); tick(); }
  await sleep(20);
  ok(first === 1 && fetches === 1, "poller: ticks while /api/now is unfinished start no second request (" + fetches + " fetch)");
  finish(); await sleep(30);
  if (tick) tick();
  await sleep(20);
  ok(fetches === 2, "poller: the next poll runs once the previous request finished");
  // a stalled request: the deadline aborts it and polling resumes
  tick(); await sleep(20);
  ok(fetches === 2, "poller: a stalled request is still counted as in flight before the deadline");
  await sleep(150);
  tick(); await sleep(20);
  ok(fetches === 3, "poller: after the deadline aborts a stalled request, polling resumes (" + fetches + " fetches)");
}
process.exit(process.exitCode || 0);
