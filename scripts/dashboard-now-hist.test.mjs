// Dashboard meter history (`hist` in /api/now): the recording rules (dashboard/now-hist.mjs, injected clock),
// then the real server with fake sources: background refresh, no waiting on slow or hung sources, remote
// `hist` ignored, local history growing, and the current browser code coping with the new field.
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import http from "node:http";
import vm from "node:vm";
import { spawn } from "node:child_process";
import { freePorts, listenEphemeral, cleanupOnExit, isOwnServer, failUnlessOwn } from "./lib/free-port.mjs";
import { readFileSync, rmSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createNowHistory } from "../dashboard/now-hist.mjs";

const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = 1_800_000_000_000 - (1_800_000_000_000 % 5000); // a slot boundary
const meter = (label, value, unit = "%") => ({ label, value, unit });
const res = (id, ...meters) => ({ id, meters });
const REP = { ok: true, stale: false };
const rep = (n) => ({ ...REP, generatedAt: new Date(T0 + n).toISOString() }); // a distinct report per n
const decor = (h, id, resources) => h.decorate([{ id, resources }])[0].resources;
// hist always has 60 entries, the front padded with null; most checks look at the recorded part only
const unpad = (h) => h && { ...h, v: h.v.slice(h.v.findIndex((x) => x !== null)) };
const one = (h, id, r) => decor(h, id, [r])[0].meters.map((m) => unpad(m.hist));

// ---- recording rules (no server, injected clock) ----
{ // 1. normal 10 s reports draw one continuous line
  const h = createNowHistory();
  for (let k = 0; k <= 4; k++) h.observeRemote("lab", T0 + k * 10_000, rep(k * 10_000), [res("lab:g", meter("Temp", 50 + k, "C"))]);
  const [hist] = one(h, "lab", res("lab:g", meter("Temp", 54, "C")));
  { const raw = decor(h, "lab", [res("lab:g", meter("Temp", 54, "C"))])[0].meters[0].hist.v; ok(raw.length === 60 && raw.slice(0, 51).every((x) => x === null) && raw[59] === 54, "v always has 60 entries, padded with null at the front"); }
  ok(hist.step === 5 && hist.end === T0 + 40_000, `hist shape: step 5, end = server observation time (end=${hist?.end})`);
  ok(hist.v.length === 9 && hist.v.every((x) => x !== null), `10 s reports: slots in between are bridged, no nulls (${JSON.stringify(hist.v)})`);
  ok(hist.v[0] === 50 && hist.v[1] === 50 && hist.v[2] === 51 && hist.v[8] === 54, "bridge uses the previous value, newest last");
}
{ // 2. a 40 s gap breaks the line
  const h = createNowHistory();
  h.observeRemote("lab", T0, rep(0), [res("lab:g", meter("Temp", 50, "C"))]);
  h.observeRemote("lab", T0 + 40_000, rep(40_000), [res("lab:g", meter("Temp", 55, "C"))]);
  const [hist] = one(h, "lab", res("lab:g", meter("Temp", 55, "C")));
  ok(hist.v.length === 9 && hist.v.slice(1, 8).every((x) => x === null) && hist.v[0] === 50 && hist.v[8] === 55, `a 40 s gap leaves nulls (${JSON.stringify(hist.v)})`);
  // exactly 30 s is still bridged
  const g = createNowHistory();
  g.observeRemote("lab", T0, rep(0), [res("lab:g", meter("Temp", 50, "C"))]);
  g.observeRemote("lab", T0 + 30_000, rep(30_000), [res("lab:g", meter("Temp", 52, "C"))]);
  ok(one(g, "lab", res("lab:g", meter("Temp", 1, "C")))[0].v.every((x) => x !== null), "30 s apart is still bridged");
}
{ // 3. stale and error reads break the line; an unchanged report records nothing
  const h = createNowHistory();
  h.observeRemote("lab", T0, rep(0), [res("lab:g", meter("Temp", 50, "C"))]);
  h.observeRemote("lab", T0 + 10_000, rep(0), [res("lab:g", meter("Temp", 99, "C"))]); // same generatedAt: nothing new
  ok(one(h, "lab", res("lab:g", meter("Temp", 1, "C")))[0].v.length === 1, "an unchanged report (same generatedAt) is not a new sample");
  h.observeRemote("lab", T0 + 10_000, { ok: false, stale: true, error: "timeout", generatedAt: rep(0).generatedAt }, []);
  h.observeRemote("lab", T0 + 20_000, { ok: true, stale: true, generatedAt: rep(0).generatedAt }, [res("lab:g", meter("Temp", 50, "C"))]);
  const [hist] = one(h, "lab", res("lab:g", meter("Temp", 1, "C")));
  ok(hist.v.length === 5 && hist.v[0] === 50 && hist.v.slice(1).every((x) => x === null) && hist.end === T0 + 20_000, `error and stale reads write nulls (${JSON.stringify(hist.v)})`);
  // recovery within 30 s of the last REAL value is bridged only for slots after the last null
  h.observeRemote("lab", T0 + 25_000, rep(25_000), [res("lab:g", meter("Temp", 60, "C"))]);
  ok(one(h, "lab", res("lab:g", meter("Temp", 1, "C")))[0].v.at(-1) === 60, "a new fresh report after an outage is recorded");
}
{ // 4. label or unit change resets; dupes and non-finite values are not recorded
  const h = createNowHistory();
  h.observeRemote("lab", T0, rep(0), [res("lab:g", meter("Temp", 50, "C"))]);
  h.observeRemote("lab", T0 + 5000, rep(5000), [res("lab:g", meter("Temp", 51, "C"))]);
  h.observeRemote("lab", T0 + 10_000, rep(10_000), [res("lab:g", meter("Temp", 52, "F"))]);
  ok(one(h, "lab", res("lab:g", meter("Temp", 52, "F")))[0].v.length === 1, "a changed unit resets that history");
  h.observeRemote("lab", T0 + 15_000, rep(15_000), [res("lab:g", meter("Heat", 52, "F"))]);
  ok(one(h, "lab", res("lab:g", meter("Heat", 52, "F")))[0].v.length === 1 && one(h, "lab", res("lab:g", meter("Temp", 52, "F")))[0] === undefined, "a changed label resets, the old line is not shown under the new name");
  const d = createNowHistory();
  d.observeRemote("lab", T0, rep(0), [res("lab:g", meter("CPU", 10), meter("CPU", 20), meter("RAM", 30))]);
  const hs = one(d, "lab", res("lab:g", meter("CPU", 10), meter("CPU", 20), meter("RAM", 30)));
  ok(hs[0]?.v[0] === 10 && hs[1] === undefined && hs[2]?.v[0] === 30, "a second meter with the same label+unit is not recorded");
  const n = createNowHistory();
  n.observeRemote("lab", T0, rep(0), [res("lab:g", meter("A", NaN), meter("B", Infinity), { label: "C", value: "5", unit: "%" }, meter("D", 1.26), meter("E", -0.04), { label: "F", unit: "%" })]);
  const ns = one(n, "lab", res("lab:g", meter("A", 1), meter("B", 1), meter("C", 1), meter("D", 1), meter("E", 1), meter("F", 1)));
  ok(ns[0] === undefined && ns[1] === undefined && ns[2] === undefined && ns[3]?.v[0] === 1.3 && ns[4]?.v[0] === 0 && ns[5] === undefined, `only finite numbers, rounded to 1 decimal (${JSON.stringify(ns)})`);
}
{ // 5. a hist already on a meter is never passed through
  const h = createNowHistory();
  const evil = { label: "CPU", value: 5, unit: "%", hist: { step: 5, end: 1, v: [1, 2, 3] } };
  ok(decor(h, "lab", [res("lab:g", evil)])[0].meters[0].hist === undefined, "a hist sent by a remote source is stripped when nothing was recorded");
  h.observeRemote("lab", T0, rep(0), [res("lab:g", evil)]);
  const got = unpad(decor(h, "lab", [res("lab:g", evil)])[0].meters[0].hist);
  ok(got.end === T0 && got.v.length === 1 && got.v[0] === 5, "and replaced by the server's own record when there is one");
  ok(evil.hist.v.length === 3, "the input object is not modified");
}
{ // 6. caps: 4 meters per resource, 32 resources
  const h = createNowHistory();
  h.observeRemote("lab", T0, rep(0), [res("lab:g", ...Array.from({ length: 6 }, (_, k) => meter("m" + k, k)))]);
  const hs = one(h, "lab", res("lab:g", ...Array.from({ length: 6 }, (_, k) => meter("m" + k, k))));
  ok(hs.filter(Boolean).length === 4 && hs[4] === undefined, "at most 4 meters of a resource carry hist (the 5th does not)");
  const c = createNowHistory();
  c.observeLocal(T0, [res("local", meter("CPU", 1))]);
  c.observeRemote("lab", T0, rep(0), Array.from({ length: 40 }, (_, k) => res("lab:r" + k, meter("T", k, "C"))));
  const got = c.decorate([{ id: "local", resources: [res("local", meter("CPU", 1))] }, { id: "lab", resources: Array.from({ length: 40 }, (_, k) => res("lab:r" + k, meter("T", k, "C"))) }])[1].resources.map((r) => !!r.meters[0].hist);
  ok(got.filter(Boolean).length === 31 && got[30] && !got[31], `32 resources in all (this PC + 31 more): the 33rd gets none (${got.filter(Boolean).length})`);
}
{ // 6b. the 32-resource cap follows display order, not the order reports arrived in
  const h = createNowHistory();
  const mk = (p, n) => Array.from({ length: n }, (_, k) => res(p + k, meter("T", k, "C")));
  h.observeRemote("b", T0, rep(0), mk("b:", 20)); // b reports first
  h.observeRemote("a", T0 + 1000, rep(1000), mk("a:", 20));
  const g = h.decorate([{ id: "a", resources: mk("a:", 20) }, { id: "b", resources: mk("b:", 20) }]);
  const na = g[0].resources.filter((r) => r.meters[0].hist).length, nb = g[1].resources.filter((r) => r.meters[0].hist).length;
  ok(na === 20 && nb === 12, `config order a,b with b reporting first: a keeps all 20, b gets the remaining 12 (a=${na}, b=${nb})`);
  // replacement at the cap: a new resource replaces an old one without being skipped
  const r = createNowHistory();
  r.observeRemote("s", T0, rep(0), mk("s:", 32));
  const next = mk("s:", 32).slice(1).concat([res("s:new", meter("T", 5, "C"))]);
  r.observeRemote("s", T0 + 10_000, rep(10_000), next);
  const out = decor(r, "s", next);
  ok(out[31].meters[0].hist && out.every((x) => x.meters[0].hist) && !decor(r, "s", [res("s:0", meter("T", 1, "C"))])[0].meters[0].hist, "at the cap a replacement resource is recorded at once and the old one is dropped");
}
{ // 6c. a source whose url changed starts over; a huge finite value is skipped
  const h = createNowHistory();
  h.observeRemote("lab", T0, rep(0), [res("lab:g", meter("T", 50, "C"))]);
  h.drop("lab");
  h.observeRemote("lab", T0 + 5000, rep(5000), [res("lab:g", meter("T", 99, "C"))]);
  ok(JSON.stringify(one(h, "lab", res("lab:g", meter("T", 1, "C")))[0].v) === "[99]", "after drop() (url change) the old history and last report are gone");
  const e = createNowHistory();
  e.observeRemote("lab", T0, rep(0), [res("lab:g", meter("Big", 1e308, "x"), meter("T", 2, "C"))]);
  const es = one(e, "lab", res("lab:g", meter("Big", 1, "x"), meter("T", 1, "C")));
  ok(es[0] === undefined && es[1]?.v[0] === 2, "a finite value that overflows when rounded (1e308) is skipped, not recorded as null");
}
{ // 7. 40 KB response cap: this PC first, then config order, later resources lose hist first
  const h = createNowHistory();
  const mk = (p, n) => Array.from({ length: n }, (_, k) => res(p + k, ...["a", "b", "c", "d"].map((l) => meter(l, 100.5))));
  for (let k = 0; k < 60; k++) {
    h.observeLocal(T0 + k * 5000, [res("local", ...["a", "b", "c", "d"].map((l) => meter(l, 100.5)))]);
    h.observeRemote("s1", T0 + k * 5000, rep(k * 5000), mk("s1:", 15));
    h.observeRemote("s2", T0 + k * 5000, rep(k * 5000), mk("s2:", 16));
  }
  const groups = h.decorate([{ id: "local", resources: [res("local", ...["a", "b", "c", "d"].map((l) => meter(l, 1)))] }, { id: "s1", resources: mk("s1:", 15) }, { id: "s2", resources: mk("s2:", 16) }]);
  const flat = groups.flatMap((g) => g.resources);
  const has = flat.map((r) => r.meters.some((m) => m.hist));
  const bytes = flat.reduce((n, r) => n + r.meters.reduce((m, x) => m + (x.hist ? JSON.stringify(x.hist).length : 0), 0), 0);
  const firstOff = has.indexOf(false);
  ok(has[0] && has[1] && firstOff > 1 && has.slice(firstOff).every((x) => !x), `later resources lose hist first, none after the first cut (cut at ${firstOff} of ${has.length})`);
  ok(bytes <= 40 * 1024 && bytes > 30 * 1024, `serialized hist stays within 40 KB (${bytes} bytes)`);
}
{ // 8. what disappears is dropped
  const h = createNowHistory();
  h.observeRemote("a", T0, rep(0), [res("a:x", meter("T", 1)), res("a:y", meter("T", 2))]);
  h.observeRemote("b", T0, rep(0), [res("b:x", meter("T", 3))]);
  h.observeRemote("a", T0 + 10_000, rep(10_000), [res("a:x", meter("T", 1))]);
  ok(one(h, "a", res("a:y", meter("T", 1)))[0] === undefined && one(h, "a", res("a:x", meter("T", 1)))[0], "a resource missing from the next report loses its history");
  h.prune(["a"]);
  ok(one(h, "b", res("b:x", meter("T", 1)))[0] === undefined && one(h, "a", res("a:x", meter("T", 1)))[0], "a source that left the configuration loses its history");
}
{ // 9. local: one slot per 5 s, a missed collection leaves null, a skipped timer slot is not a gap
  const h = createNowHistory();
  let t = T0;
  for (let k = 0; k < 6; k++, t += 5000) h.observeLocal(t, [res("local", meter("CPU", 10 + k))]);
  let [hist] = one(h, "local", res("local", meter("CPU", 1)));
  ok(hist.v.length === 6 && hist.v[5] === 15 && hist.end === T0 + 25_000, `local history grows by one value every 5 s (${JSON.stringify(hist.v)})`);
  h.observeLocal(t, [res("local")]); t += 5000;             // collection missed: meter absent this tick
  h.observeLocal(t, [res("local", meter("CPU", 20))]); t += 5000;
  [hist] = one(h, "local", res("local", meter("CPU", 1)));
  ok(hist.v.length === 8 && hist.v[6] === null && hist.v[7] === 20, `a missed collection leaves a null (${JSON.stringify(hist.v.slice(5))})`);
  h.observeLocal(t + 10_000, [res("local", meter("CPU", 30))]); // 15 s later with no tick at all: a real gap
  [hist] = one(h, "local", res("local", meter("CPU", 1)));
  ok(JSON.stringify(hist.v.slice(-4)) === "[20,null,null,30]", `a long silence is null, not a bridge (${JSON.stringify(hist.v.slice(-4))})`);
  const j = createNowHistory();
  j.observeLocal(T0 + 4900, [res("local", meter("CPU", 1))]);
  j.observeLocal(T0 + 10_100, [res("local", meter("CPU", 2))]); // timer jitter skipped slot T0+5000
  ok(one(j, "local", res("local", meter("CPU", 1)))[0].v.join() === "1,1,2", "a one-slot timer jitter is bridged");
  const w = createNowHistory();
  for (let k = 0; k < 100; k++) w.observeLocal(T0 + k * 5000, [res("local", meter("CPU", k))]);
  const full = one(w, "local", res("local", meter("CPU", 1)))[0];
  ok(full.v.length === 60 && full.v[59] === 99 && full.v[0] === 40, "at most 60 values, oldest dropped");
}

// ---- the real server with fake sources ----
const root = mkdtempSync(join(tmpdir(), "vx-nowhist-"));
mkdirSync(join(root, ".agent"), { recursive: true });
mkdirSync(join(root, "data", "_indexes", "now", "sessions"), { recursive: true });
const { server: srcServer, port: PORT_SRC } = await listenEphemeral();
const [PORT_DASH] = await freePorts(1);
const children = [];
cleanupOnExit({ children, dirs: [root] });
const url = (p) => `http://127.0.0.1:${PORT_SRC}${p}`;
writeFileSync(join(root, ".agent", "vortex.json"), JSON.stringify({ dashboard: { now: { sources: [
  { id: "hung", label: "hung", url: url("/hung") },
  { id: "slow", label: "slow", url: url("/slow") },
  { id: "fast", label: "fast", url: url("/fast") },
  { id: "mv", label: "mv", url: url("/mvA") },
] } } }));
const reqs = { fast: 0 };
const src = srcServer.on("request", (req, res) => {
  const body = () => JSON.stringify({ schema: "vortex-now/1", generatedAt: new Date().toISOString(),
    resources: [{ id: "g", label: "G", state: "ok", meters: [{ label: "Temp", value: 60 + (reqs.fast % 3), unit: "C", hist: { step: 5, end: 1, v: [1, 2, 3] } }] }], items: [] });
  if (req.url === "/fast") { reqs.fast++; res.writeHead(200, { "content-type": "application/json" }); return res.end(body()); }
  if (req.url === "/mvA" || req.url === "/mvB") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ schema: "vortex-now/1", generatedAt: new Date().toISOString(), resources: [{ id: "g", label: "G", state: "ok", meters: [{ label: "Temp", value: req.url === "/mvA" ? 50 : 99, unit: "C" }] }], items: [] }));
  }
  if (req.url === "/slow") { setTimeout(() => { res.writeHead(200, { "content-type": "application/json" }); res.end(body()); }, 4000); return; }
  // /hung: never answers (the dashboard's own timeout ends it)
});

const dash = spawn(process.execPath, [fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url)), "--port", String(PORT_DASH), "--data-dir", join(root, "data")], { stdio: "ignore" });
children.push(dash);
const get = async () => { const t = Date.now(); const d = await (await fetch(`http://127.0.0.1:${PORT_DASH}/api/now`, { signal: AbortSignal.timeout(3000) })).json(); return { d, ms: Date.now() - t }; };
const sm = (d, id) => d.sources.find((s) => s.id === id);
try {
  let first;
  for (let i = 0; i < 60; i++) { await sleep(250); try { if (!(await isOwnServer(PORT_DASH, dash))) continue; first = await get(); break; } catch { /* not up yet */ } }
  failUnlessOwn(!!first, PORT_DASH, dash);
  ok(!!first, "dashboard server started");
  // while the slow source (4 s) and the hung source (5 s timeout) are pending, requests answer at once
  let worst = 0, sawPending = false;
  for (let i = 0; i < 6; i++) {
    const r = await get();
    worst = Math.max(worst, r.ms);
    if (sm(r.d, "slow")?.ok === false && sm(r.d, "slow")?.error === "no report yet" && sm(r.d, "hung")?.error === "no report yet") sawPending = true;
    await sleep(100);
  }
  ok(worst < 100, `/api/now does not wait for slow or hung sources (worst ${worst} ms over 6 requests)`);
  ok(sawPending, "before its first report a source shows a fixed 'no report yet' error, no data");
  // the fast source reports although the others are still pending
  let d = (await get()).d;
  ok(sm(d, "fast")?.ok === true && d.resources.some((r) => r.id === "fast:g"), "a hung and a slow source do not block the fast one");
  // the slow one reports after about 4 s; the hung one times out
  for (let i = 0; i < 40 && !(sm(d, "slow")?.ok && sm(d, "hung")?.error === "timeout"); i++) { await sleep(250); d = (await get()).d; }
  ok(sm(d, "slow")?.ok === true && d.resources.some((r) => r.id === "slow:g"), "the slow source shows up once its report arrives");
  ok(sm(d, "hung")?.ok === false && sm(d, "hung")?.error === "timeout", `the hung source ends as a timeout (${sm(d, "hung")?.error})`);
  // hist sent by the remote is ignored: what shows is the server's own record
  const m0 = d.resources.find((r) => r.id === "fast:g")?.meters[0];
  ok(m0?.hist?.step === 5 && m0.hist.v.length === 60 && m0.hist.end > 1_000_000_000_000 && !JSON.stringify(m0.hist.v).includes("[1,2,3]") && m0.hist.v.at(-1) !== 3, `a hist sent by a remote source is ignored (${JSON.stringify(m0?.hist)})`);
  // local history grows, remote history gains the next report without nulls (reports 10 s apart)
  let loc = 0, rem = 0;
  for (let i = 0; i < 60 && !(loc >= 3 && rem >= 2); i++) {
    await sleep(500);
    d = (await get()).d;
    loc = unpad(d.resources.find((r) => r.id === "local")?.meters?.find((m) => m.label === "Memory")?.hist)?.v.length || 0;
    rem = unpad(d.resources.find((r) => r.id === "fast:g")?.meters[0]?.hist)?.v.length || 0;
  }
  const lh = unpad(d.resources.find((r) => r.id === "local")?.meters?.find((m) => m.label === "Memory")?.hist);
  ok(loc >= 3 && lh.v.every((x) => typeof x === "number") && Math.abs(Date.now() - lh.end) < 15_000, `local meters carry hist that grows every 5 s (${loc} values)`);
  const fh = unpad(d.resources.find((r) => r.id === "fast:g")?.meters[0]?.hist);
  ok(rem >= 2 && fh.v.every((x) => typeof x === "number"), `a normal 10 s remote feed makes a continuous line (${JSON.stringify(fh?.v)})`);
  ok(d.resources.find((r) => r.id === "local")?.meters?.every((m) => m.hist === undefined || (m.hist.step === 5 && m.hist.v.length === 60)), "hist shape: step 5, always 60 entries");

  // an unreadable config (half-written file) is not "no sources": everything stays as it was
  const cfgPath = join(root, ".agent", "vortex.json");
  const goodCfg = readFileSync(cfgPath, "utf8");
  writeFileSync(cfgPath, '{"dashboard": {');
  const kept = (await get()).d;
  ok(sm(kept, "fast")?.ok === true && kept.resources.find((r) => r.id === "fast:g")?.meters[0]?.hist && sm(kept, "slow")?.ok === true, "a config that cannot be read keeps sources, caches and histories");
  writeFileSync(cfgPath, goodCfg);
  // the config's history survives the read failure: the next good read still has the same series
  const back = (await get()).d;
  ok(unpad(back.resources.find((r) => r.id === "fast:g")?.meters[0]?.hist)?.v.length >= unpad(kept.resources.find((r) => r.id === "fast:g")?.meters[0]?.hist)?.v.length, "history continues after the config is readable again");

  // a source whose url changes (same id) starts a new history: nothing of the old address carries over
  const mvHist = (x) => x.resources.find((r) => r.id === "mv:g")?.meters[0]?.hist?.v;
  let mv = (await get()).d;
  for (let i = 0; i < 40 && !mvHist(mv)?.includes(50); i++) { await sleep(250); mv = (await get()).d; }
  ok(mvHist(mv)?.at(-1) === 50, "source mv reports 50 from address A");
  const cfg2 = JSON.parse(goodCfg);
  cfg2.dashboard.now.sources.find((x) => x.id === "mv").url = url("/mvB");
  writeFileSync(cfgPath, JSON.stringify(cfg2));
  for (let i = 0; i < 40 && !mvHist(mv)?.includes(99); i++) { await sleep(250); mv = (await get()).d; }
  const vv = mvHist(mv) || [];
  ok(vv.includes(99) && !vv.includes(50) && vv.every((x) => x === null || x === 99), `after the url changed (same id) the history holds only nulls and 99, never 50 (${JSON.stringify(vv.slice(-4))})`);
  writeFileSync(cfgPath, goodCfg);

  // the config can be briefly unreadable or missing, and a reordering changes the display order
  const srcOrder = (x) => x.sources.filter((q) => q.id !== "local").map((q) => q.id).join();
  const noWait = (x) => !x.sources.some((q) => q.error === "no report yet");
  const fh0 = unpad((await get()).d.resources.find((r) => r.id === "fast:g")?.meters[0]?.hist)?.v.length;
  ok(srcOrder((await get()).d) === "hung,slow,fast,mv", "sources are listed in config order");
  const cfg3 = JSON.parse(goodCfg);
  cfg3.dashboard.now.sources.reverse();
  writeFileSync(cfgPath, JSON.stringify(cfg3));
  ok(srcOrder((await get()).d) === "mv,fast,slow,hung", "a reordered config changes the order at once");
  writeFileSync(cfgPath, '{"dashboard": {');
  let bd = (await get()).d;
  ok(srcOrder(bd) === "mv,fast,slow,hung" && noWait(bd), "an unreadable config keeps the last applied order (not insertion order)");
  const { renameSync } = await import("node:fs");
  renameSync(cfgPath, cfgPath + ".away");
  bd = (await get()).d;
  const fhv = unpad(bd.resources.find((r) => r.id === "fast:g")?.meters[0]?.hist)?.v.length;
  ok(srcOrder(bd) === "mv,fast,slow,hung" && noWait(bd) && fhv >= fh0, "a config that is briefly missing keeps sources, order and history (no 'no report yet')");
  renameSync(cfgPath + ".away", cfgPath);
  writeFileSync(cfgPath, goodCfg);
  ok(srcOrder((await get()).d) === "hung,slow,fast,mv", "after the config is back, its order applies");

  // the browser code that ships today copes with the extra field (meters with a hist object)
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
  sb.__vxNowTest.set(d); // the real response, hist and all
  ok(errs.length === 0 && els.now.innerHTML.includes("devcard") && els.now.innerHTML.includes("nowhead"), `the current client renders a real response that carries hist (errors: ${errs.length})`);
  sb.__vxNowTest.view("list");
  ok(errs.length === 0 && els.devices.innerHTML.includes("devcard"), `list view: the device column renders it too (errors: ${errs.length})`);
  sb.__vxNowTest.view("a");
  const odd = { ...d, resources: [{ id: "fast:g", label: "G Box", kind: "gpu", state: "ok", meters: [{ label: "Temp", value: 61, unit: "C", hist: { step: 5, end: 1, v: [1, null, 2] } }, { label: "Odd", value: 3, hist: [1, 2] }, { label: "Odd2", value: 4, hist: "x" }] }] };
  els.devices.innerHTML = ""; els.now.innerHTML = "";
  sb.__vxNowTest.set(odd);
  ok(errs.length === 0 && els.now.innerHTML.includes("G Box") && els.now.innerHTML.includes("61C") && els.now.innerHTML.includes("nowhead"), "the current client ignores hist in any shape and still draws the meters");
  sb.__vxNowTest.view("list");
  ok(errs.length === 0 && els.devices.innerHTML.includes("G Box") && els.devices.innerHTML.includes("61C"), "list view: the device column ignores hist in any shape and still draws the meters");
} finally {
  const dashGone = (dash.exitCode !== null || dash.signalCode !== null) ? Promise.resolve() : new Promise((r) => { dash.once("exit", r); setTimeout(r, 3000); });
  dash.kill();
  src.closeAllConnections();
  await new Promise((r) => src.close(r));
  await dashGone;
  try { rmSync(root, { recursive: true, force: true }); } catch { /* dashboard child still releasing files */ }
}
