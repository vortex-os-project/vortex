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
import { createCollector, parseNvidia, parseWmi } from "../dashboard/collector.mjs";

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
  let t = 1000, idle = 0, busy = 0;
  const run = fakeRunner(async () => SMI_ONE);
  const c = createCollector({ run, now: () => t, cpus: () => fakeCpus(idle, busy)(), totalmem: () => 32 * 1024 ** 3, freemem: () => 24 * 1024 ** 3, timeoutMs: 200 });
  await c.collect();
  let m = c.meters();
  ok(!m.some((x) => x.label === "CPU"), "first collection: CPU is absent (no delta yet), never a 0 placeholder");
  ok(same(c.getGpu(), GPU_5090) && c.getGpuObservedAt() === 1000, "GPU cached with observedAt");
  idle = 300; busy = 100; t = 6000;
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

// 8. the real server with a fake runner module
const tmp = mkdtempSync(join(tmpdir(), "vx-collector-"));
const dataDir = join(tmp, "data");
mkdirSync(join(dataDir, "_indexes", "now", "sessions"), { recursive: true });
mkdirSync(join(tmp, ".agent"), { recursive: true });
writeFileSync(join(tmp, ".agent", "vortex.json"), "{}");
const modeFile = join(tmp, "mode.txt");
const runnerFile = join(tmp, "runner.mjs");
writeFileSync(runnerFile, `import { readFileSync } from "node:fs";
const mode = () => { try { return readFileSync(${JSON.stringify(modeFile)}, "utf8").trim(); } catch { return "ok"; } };
export default function run(cmd, args, o) {
  const m = mode();
  if (m === "slow") return new Promise((_, rej) => { o.signal.addEventListener("abort", () => rej(new Error("aborted"))); });
  if (cmd === "nvidia-smi") {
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
  const times = [];
  for (let i = 0; i < 8; i++) { times.push((await get(7793, "/api/server")).ms); await sleep(20); }
  ok(Math.max(...times) < 100, "event loop stays free while a slow collection runs (max " + Math.max(...times) + " ms)");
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
    window: {}, addEventListener() {}, Date, setInterval: (f) => { tick = f; return 1; }, clearInterval() {}, setTimeout, clearTimeout,
    fetch: () => { fetches++; return new Promise((res) => { finish = () => res({ ok: true, json: async () => ({ schema: "vortex-now/1", generatedAt: new Date().toISOString(), sources: [], resources: [], items: [], notices: [] }) }); }); },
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
}
process.exit(process.exitCode || 0);
