// The optional `memory` field of a vortex-now/1 resource (dashboard/now-memory.mjs): the rules on their own,
// then the real server with a fake remote source, and the current browser code coping with the field.
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import http from "node:http";
import vm from "node:vm";
import { spawn } from "node:child_process";
import { freePorts, listenEphemeral, cleanupOnExit, isOwnServer, failUnlessOwn } from "./lib/free-port.mjs";
import { readFileSync, rmSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeMemory as nm, localGpuMemory } from "../dashboard/now-memory.mjs";

const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const J = (x) => JSON.stringify(x);
const base = (extra = {}) => ({ total: 128, used: 60, unit: "GiB", ...extra });

// ---- rules ----
{
  const m = nm(base({ parts: [{ label: "Qwen 32B", size: 40, kind: "model" }, { label: "Embed", size: 20 }], safety: 8, note: "ok" }));
  ok(m && m.total === 128 && m.used === 60 && m.unit === "GiB" && m.parts.length === 2 && m.parts[0].kind === "model" && m.parts[1].kind === undefined && m.safety === 8 && m.note === "ok", `valid memory passes (${J(m)})`);
  ok(J(nm({ total: 16, used: 4 })?.parts) === J([{ label: "other", size: 4, kind: "other" }]), "no parts at all: the whole use is one remainder part");
  ok(nm(base({ unit: undefined }))?.unit === "GiB", "a missing unit is accepted and normalised to GiB");
  ok(nm(base({ unit: "GB" })) === undefined, "another unit drops memory");
}
{
  const bad = [["total 0", { total: 0, used: 0 }], ["total negative", { total: -4, used: 0 }], ["used > total", { total: 8, used: 9 }], ["used negative", { total: 8, used: -1 }],
    ["NaN total", { total: NaN, used: 1 }], ["NaN used", { total: 8, used: NaN }], ["Infinity", { total: Infinity, used: 1 }], ["strings", { total: "8", used: "1" }],
    ["tiny total rounds to 0", { total: 0.04, used: 0 }]];
  for (const [n, v] of bad) ok(nm(v) === undefined, `memory dropped: ${n}`);
  ok(nm(null) === undefined && nm("x") === undefined && nm([1]) === undefined && nm(5) === undefined, "non-object memory dropped");
  ok(nm({ total: 8, used: 8 })?.used === 8 && nm({ total: 8, used: 0 })?.used === 0, "used = total and used = 0 are allowed");
}
{
  const parts = Array.from({ length: 9 }, (_, i) => ({ label: "p" + i, size: 5 }));
  const m = nm(base({ used: 45, parts }));
  ok(m.parts.length === 8 && m.parts.map((p) => p.label).join() === "p0,p1,p2,p3,p4,p5,p6,other" && J(m.parts[7]) === J({ label: "other", size: 10, kind: "other" }), `9 parts: the 9th is dropped, its size is covered by the remainder, and the output stays at 8 (${J(m.parts.at(-1))})`);
  const n = nm(base({ used: 40, parts: parts.slice(0, 8) }));
  ok(n.parts.length === 8 && n.parts[7].label === "p7", "exactly 8 parts that fill used: all 8 kept, no remainder");
  ok(nm(base({ used: 30, parts: [{ label: "a", size: 10 }, { label: "bad", size: -1 }, { label: "nan", size: NaN }, { label: "str", size: "3" }] })).parts.map((p) => p.label).join() === "a,other", "negative, NaN and non-number parts are dropped");
  const f = nm(base({ used: 30, parts: [{ label: "Free", size: 98 }, { label: "x", size: 5, kind: "free" }, { label: "FREE", size: 1 }, { label: "m", size: 30, kind: "model" }] }));
  ok(f && f.parts.length === 1 && f.parts[0].label === "m", `free parts are ignored (${J(f?.parts)})`);
  ok(nm(base({ used: 10, parts: [{ label: "a", size: 6 }, { label: "b", size: 5 }] })) === undefined, "parts sum above used: memory dropped, never rescaled");
  ok(nm(base({ used: 10, parts: [{ label: "a", size: 6 }, { label: "b", size: 4.04 }] })) !== undefined, "parts sum a hair above used (within 0.05) is tolerated");
  const rem = nm(base({ used: 10, parts: [{ label: "a", size: 6 }] }));
  ok(J(rem.parts) === J([{ label: "a", size: 6 }, { label: "other", size: 4, kind: "other" }]), "parts below used: a remainder part is appended");
  ok(nm(base({ used: 10, parts: [{ label: "a", size: 10 }] })).parts.length === 1, "no remainder when the parts fill used");
  ok(J(nm(base({ used: 1, parts: [{ label: "a", size: 1.05 }] })).parts) === J([{ label: "a", size: 1 }]), "part sizes are floored to tenths (1.05 becomes 1.0)");
  ok(nm(base({ used: 10, parts: [{ label: "a", size: 9.9 }] })).parts.length === 2 && nm(base({ used: 10, parts: [{ label: "a", size: 9.95 }] })).parts[1].size === 0.1, "a remainder of 0.1 GiB is added (flooring makes 9.95 leave 0.1)");
  ok(nm(base({ parts: "nope" })).parts.length === 1 && nm(base({ parts: [null, 5, "x", []] })).parts.length === 1, "malformed parts are skipped");
  const kk = nm(base({ used: 5, parts: [{ label: "a", size: 5, kind: "gpu" }, { label: "b", size: 0, kind: "System" }] })).parts;
  ok(J(kk) === J([{ label: "a", size: 5 }, { label: "b", size: 0, kind: "system" }]), "an unknown kind is omitted, a known one is kept (case-insensitive)");
}
{
  const s = (v) => nm(base({ safety: v }))?.safety;
  ok(s(8) === 8 && s(128) === 128 && s(0) === undefined && s(-1) === undefined && s(129) === undefined && s(NaN) === undefined && s("8") === undefined && s(0.04) === undefined && s(undefined) === undefined, "safety kept only for 0 < safety <= total");
  ok(nm(base({ safety: 500 })) !== undefined, "a bad safety does not drop memory");
}
{
  const CTL = String.fromCharCode(1, 7, 27, 127, 133);
  const lab = (l) => nm(base({ used: 1, parts: [{ label: l, size: 1 }] })).parts[0].label;
  ok(lab('  say "hi" <b>&amp;</b>  ') === 'say "hi" <b>&amp;</b>', "quotes, < and & stay as plain text (the page escapes them)");
  ok(lab("a" + CTL + "b") === "a b" && !/[\u0000-\u001f\u007f-\u009f]/.test(lab("x" + CTL + "y" + String.fromCharCode(10, 13, 9) + "z")), "control characters are removed");
  ok(lab("한국어 모델") === "한국어 모델", "Korean labels pass");
  ok(lab("x".repeat(100)).length === 40 && lab("x".repeat(100)).endsWith("…"), "labels are capped at 40 characters");
  ok(nm(base({ used: 1, parts: [{ label: "   ", size: 1 }, { size: 1 }, { label: 5, size: 1 }] })).parts.length === 1, "parts without a usable label are dropped (their size lands in the remainder)");
  ok(nm(base({ note: "n".repeat(100) })).note.length === 60 && nm(base({ note: "a" + CTL + "b" })).note === "a b" && nm(base({ note: "  " })).note === undefined && nm(base({ note: 5 })).note === undefined, "note: capped at 60, sanitised, optional");
}
{
  const m = nm({ total: 119.96, used: 59.94, parts: [{ label: "a", size: 33.349 }], safety: 7.25, extra: 1, hist: [1], parts_x: 2 });
  ok(m.total === 120 && m.used === 59.9 && m.parts[0].size === 33.3 && m.safety === 7.3, `numbers are rounded to 1 decimal (${J(m)})`);
  ok(J(Object.keys(m).sort()) === J(["parts", "safety", "total", "unit", "used"]), "unknown keys are dropped");
  ok(Object.keys(nm({ total: 8, used: 1, parts: [{ label: "a", size: 1, junk: 1, kind: "model" }] }).parts[0]).sort().join() === "kind,label,size", "unknown keys inside parts are dropped");
}
{
  const g = localGpuMemory({ name: "RTX 4090", memUsedMb: 6144, memTotalMb: 24576 });
  ok(g && g.total === 24 && g.used === 6 && g.unit === "GiB" && J(g.parts) === J([{ label: "GPU used", size: 6, kind: "other" }]), `local helper builds a single-pool memory from the GPU (${J(g)})`);
  ok(localGpuMemory(null) === undefined && localGpuMemory({ memUsedMb: 1, memTotalMb: null }) === undefined && localGpuMemory({ memUsedMb: 5, memTotalMb: 4 }) === undefined && localGpuMemory({ memUsedMb: 1, memTotalMb: 0 }) === undefined, "local helper: no GPU, unknown or inconsistent total gives nothing");
  { const t = localGpuMemory({ memTotalMb: 1048576, memUsedMb: 65536 }); ok(t && t.total === 1024 && t.used === 64, `local helper: a 1 TiB pool is kept (${J(t)})`); }
  { let bad = 0; for (let mb = 0; mb <= 24576; mb++) { const g = localGpuMemory({ memTotalMb: 24576, memUsedMb: mb }); if (!g || g.parts.length > 1 || (g.parts.length === 1 && g.parts[0].size !== g.used) || (g.parts.length === 0 && g.used !== 0)) bad++; } ok(bad === 0, `local helper: every used value 0..24576 MiB gives at most one part equal to used (bad: ${bad})`); }
  ok(localGpuMemory({ memTotalMb: 24576, memUsedMb: 24577 }) === undefined && localGpuMemory({ memTotalMb: 24576, memUsedMb: 24627 }) === undefined && localGpuMemory({ memTotalMb: 24576, memUsedMb: -1 }) === undefined && localGpuMemory({ memTotalMb: 24576, memUsedMb: 24576 })?.used === 24, "local helper: raw used above total or negative gives nothing, used = total is fine");
  ok(localGpuMemory({ name: "RTX 4090 (+1)", memUsedMb: 1024, memTotalMb: 8192 }) === undefined, "local helper: several GPUs give nothing");
}

{
  ok(nm({ total: 1.8e308 / 2 * 1.9, used: 1 }) === undefined && nm({ total: 1e308, used: 1e308 }) === undefined && nm({ total: Number.MAX_VALUE, used: 1 }) === undefined, "huge total or used (rounds to Infinity) drops memory");
  ok(J(nm(base({ used: 1, parts: [{ label: "big", size: Number.MAX_VALUE }, { label: "a", size: 1 }] })).parts) === J([{ label: "a", size: 1 }]), "a huge part size is skipped, not emitted as null");
  const hs = nm(base({ safety: Number.MAX_VALUE, total: Number.MAX_VALUE, used: 1 }));
  ok(hs === undefined, "huge total with huge safety drops memory");
  ok(!J(nm(base({ safety: 8 }))).includes("null"), "no null in output");
  const fl = nm({ total: 1, used: 0.25, parts: [{ label: "a", size: 0.1 }, { label: "b", size: 0.2 }] });
  ok(fl && fl.parts.length === 2, "float noise: parts 0.1 + 0.2 against used 0.25 (sum 0.30000000000000004) keeps memory");
}

{ // plausibility cap
  ok(nm({ total: 1_000_000, used: 1 }) !== undefined && nm({ total: 1_000_001, used: 1 }) === undefined && nm({ total: 1_000_000, used: 1_000_001 }) === undefined, "total or used above 1,000,000 GiB drops memory");
  ok(nm(base({ used: 1, parts: [{ label: "a", size: 1_000_001 }, { label: "b", size: 1 }] })).parts.length === 1, "a part size above the cap is skipped");
  ok(nm(base({ safety: 1_000_001 })).safety === undefined && nm({ total: 1_000_000, used: 1_000_000, parts: [{ label: "a", size: 1_000_000 }] })?.parts[0].size === 1_000_000, "safety above the cap omitted; exact large boundary passes");
}
{ // property: every kept output is consistent and stable when fed back
  let seed = 12345;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const val = () => pick([0, 0.05, 0.1, 0.25, 0.3, 1, 1.05, 7.25, 33.349, 59.94, 119.96, rnd() * 200, rnd() * 1e6, 1e6, 999999.95, 1e6 + 1, 1e308, Number.MAX_VALUE, NaN, Infinity, -1]);
  let kept = 0, bad = 0;
  for (let i = 0; i < 20000; i++) {
    const total = val(), used = rnd() < 0.5 ? val() : total * rnd();
    const parts = Array.from({ length: Math.floor(rnd() * 12) }, () => ({ label: "p" + i, size: rnd() < 0.5 ? val() : (used / 3) * rnd() * 2, kind: pick(["model", "system", "other", "free", "x", undefined]) }));
    const m = nm({ total, used, parts, safety: rnd() < 0.5 ? val() : undefined });
    if (!m) continue;
    kept++;
    const sum = m.parts.reduce((a, p) => a + p.size, 0);
    const finite = [m.total, m.used, ...m.parts.map((p) => p.size), ...(m.safety === undefined ? [] : [m.safety])].every(Number.isFinite);
    if (!finite || sum > m.used + 1e-6 || m.used > m.total || m.parts.length > 8 || J(nm(m)) !== J(m) || J(m).includes("null")) { bad++; if (bad < 4) console.log("counterexample", J({ total, used, parts }), J(m)); }
  }
  ok(kept > 500 && bad === 0, `property: ${kept} kept outputs are finite, sum(parts) <= used <= total, <= 8 parts, and stable when re-fed (bad: ${bad})`);
}

// ---- the real server with a fake remote source ----
const root = mkdtempSync(join(tmpdir(), "vx-nowmem-"));
mkdirSync(join(root, ".agent"), { recursive: true });
mkdirSync(join(root, "data", "_indexes", "now", "sessions"), { recursive: true });
const { server: srcServer, port: PORT_SRC } = await listenEphemeral();
const [PORT_DASH] = await freePorts(1);
const children = [];
cleanupOnExit({ children, dirs: [root] });
writeFileSync(join(root, ".agent", "vortex.json"), JSON.stringify({ dashboard: { aiDetect: false, now: { sources: [{ id: "lab", label: "lab", url: `http://127.0.0.1:${PORT_SRC}/now` }] } } }));
const doc = { schema: "vortex-now/1", generatedAt: new Date().toISOString(), items: [], resources: [
  { id: "box", label: "Box", state: "ok", memory: { total: 119.96, used: 60, unit: "GiB", note: "model info unavailable", junk: 1,
    parts: [{ label: "<img src=x onerror=alert(1)> & co", size: 40, kind: "model" }, { label: "free", size: 60 }], safety: 8 } },
  { id: "bad", label: "Bad", state: "ok", memory: { total: 8, used: 12 } },
  { id: "old", label: "Old", state: "ok", meters: [{ label: "Temp", value: 50, unit: "C" }] },
] };
const src = srcServer.on("request", (req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(J(doc)); });
const dash = spawn(process.execPath, [fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url)), "--port", String(PORT_DASH), "--data-dir", join(root, "data")], { stdio: "ignore" });
children.push(dash);
const get = async () => (await (await fetch(`http://127.0.0.1:${PORT_DASH}/api/now`, { signal: AbortSignal.timeout(3000) })).json());
try {
  let d, own = false;
  for (let i = 0; i < 80; i++) { await sleep(250); try { if (!(await isOwnServer(PORT_DASH, dash))) continue; own = true; d = await get(); if (d.resources.some((r) => r.id === "lab:box")) break; } catch { /* not up yet */ } }
  failUnlessOwn(own, PORT_DASH, dash);
  const box = d?.resources.find((r) => r.id === "lab:box");
  ok(!!box, "dashboard server started and the remote source reported");
  ok(box.memory?.total === 120 && box.memory.used === 60 && box.memory.safety === 8 && box.memory.note === "model info unavailable" && box.memory.junk === undefined, `remote memory is normalised in /api/now (${J(box.memory)})`);
  ok(box.memory.parts.length === 2 && box.memory.parts[0].label === "<img src=x onerror=alert(1)> & co" && box.memory.parts[1].label === "other" && box.memory.parts[1].size === 20, `free part ignored, remainder added, label kept as plain text (${J(box.memory.parts)})`);
  ok(d.resources.find((r) => r.id === "lab:bad").memory === undefined, "inconsistent remote memory is dropped, the resource stays");
  const old = d.resources.find((r) => r.id === "lab:old");
  ok(old.memory === undefined && old.meters.length === 1, "a source without memory is unaffected");
  ok(d.resources.find((r) => r.id === "local").memory === undefined, "this PC gets no memory while no AI tool is detected (detection is off here, so the PC state cannot matter)");

  const nowJs = readFileSync(fileURLToPath(new URL("../dashboard/now.js", import.meta.url)), "utf8");
  const mkEl = () => ({ innerHTML: "", className: "", contains: () => false, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, getAttribute: () => null });
  const els = { now: mkEl(), devices: mkEl(), lang: mkEl() };
  const errs = [];
  const sb = {
    document: { getElementById: (id) => els[id] ?? null, createElement: () => { throw new Error("no canvas"); }, readyState: "complete", addEventListener() {}, activeElement: null, querySelectorAll: () => [] },
    location: { hash: "" }, navigator: { language: "en" }, localStorage: { getItem: () => null, setItem() {} }, console: { error: (...a) => errs.push(a) },
    Date, AbortController, setTimeout, clearTimeout, addEventListener() {}, setInterval() {}, clearInterval() {}, fetch: () => new Promise(() => {}),
  };
  sb.window = sb;
  vm.runInNewContext(nowJs, sb);
  sb.__vxNowTest.set(d);
  ok(errs.length === 0 && els.now.innerHTML.includes("devcard") && els.now.innerHTML.includes("nowhead") && !els.now.innerHTML.includes("<img src=x"), `the current client renders a response that carries memory (errors: ${errs.length})`);
  sb.__vxNowTest.view("list");
  ok(errs.length === 0 && els.devices.innerHTML.includes("devcard") && !els.devices.innerHTML.includes("<img src=x"), `list view: the device column renders it too (errors: ${errs.length})`);
} finally {
  const dashGone = (dash.exitCode !== null || dash.signalCode !== null) ? Promise.resolve() : new Promise((r) => { dash.once("exit", r); setTimeout(r, 3000); });
  dash.kill();
  src.closeAllConnections();
  await new Promise((r) => src.close(r));
  await dashGone;
  try { rmSync(root, { recursive: true, force: true }); } catch { /* dashboard child still releasing files */ }
}
