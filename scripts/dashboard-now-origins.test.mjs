// Dashboard remote documents: origins, ids, observation deadlines, publishing marks (now-normalize.mjs and the
// server around it), and the page's single /api/now request, its deadline timer and detail checks (now.js).
// Hermetic: the fake source runs on a free port of this machine, the page runs in a vm sandbox.
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { freePorts, cleanupOnExit, ownStatus, failUnlessOwn } from "./lib/free-port.mjs";

const { normalizeNowDoc, expireNowBody, parsePublishEpoch, NOW_KEEP_MS } = await import("../dashboard/now-normalize.mjs");
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (ms) => new Date(ms).toISOString();

// ── 1. normalization: origins and ids (same contract as the publisher) ──────
const T0 = Date.parse("2026-12-11T00:00:00Z");
const ORIGINS = (obs = T0) => [
  { id: "meter", state: "ok", observedAt: iso(obs) }, { id: "gate", state: "ok", observedAt: iso(obs) },
  { id: "bot", state: "ok", observedAt: iso(obs) }, { id: "twice", state: "ok", observedAt: iso(obs) }, { id: "twice", state: "ok", observedAt: iso(obs) },
  { id: "checks", state: "unpublished" },
];
const gpuRes = (extra = {}) => ({
  id: "gpu", label: "GPU box", kind: "gpu", origin: "meter", stateOrigin: "gate", noteOrigin: "gate", state: "busy", note: "open", slots: 2,
  meters: [{ label: "GPU", value: 40, unit: "%" }, { label: "Temp", value: 70, unit: "°C", origin: "meter" }],
  counts: [{ label: "queue 1", value: 2, origin: "gate" }, { label: "queue 2", value: 0, origin: "gate" }],
  memory: { total: 128, used: 60 }, ...extra,
});
{
  const doc = {
    schema: "vortex-now/1", generatedAt: iso(T0), origins: ORIGINS(),
    resources: [gpuRes(), { id: "dup", origin: "bot" }, { id: "dup", origin: "bot" }, { id: "nores", label: "x" }, { id: "unl", origin: "nope" }, { id: "tw", origin: "twice" },
      { id: "bot", label: "Bot", kind: "bot", origin: "bot", state: "ok" }],
    items: [
      { id: "a", origin: "gate", resource: "gpu", title: "ticket", state: "running" },
      { id: "b", origin: "bot", resource: "gpu", title: "cross-origin resource", state: "running" },
      { id: "c", origin: "bot", parent: "a", resource: "bot", title: "cross-origin parent", state: "running" },
      { id: "d", origin: "gate", parent: "missing", resource: "gpu", title: "absent parent", state: "queued" },
      { id: "e", origin: "gate", parent: "a", title: "same-origin parent", state: "running" },
      { id: "dd", origin: "gate", title: "one", state: "running" }, { id: "dd", origin: "gate", title: "two", state: "running" },
      { id: "f", title: "no origin", state: "running" }, { id: "g", origin: "twice", title: "origin listed twice", state: "running" },
    ],
    notices: [{ origin: "gate", level: "warn", text: "plain notice, no resource" }, { text: "no origin" }, { origin: "nope", text: "unlisted" }, { origin: "twice", text: "listed twice" }],
  };
  const b = normalizeNowDoc(doc, "lab", { receivedMs: T0 });
  const ids = b.resources.map((r) => r.id);
  ok(ids.join() === "lab:gpu,lab:bot", `resources: duplicate id, missing / unlisted / doubly listed origin all dropped (${ids})`);
  const it = Object.fromEntries(b.items.map((x) => [x.id.slice(4), x]));
  ok(Object.keys(it).sort().join() === "a,b,c,d,e", `items: duplicate id, no origin, doubly listed origin dropped (${Object.keys(it)})`);
  ok(it.a.resource === "lab:gpu" && it.b.resource === undefined && it.c.parent === undefined && it.c.resource === "lab:bot" && it.d.parent === undefined && it.e.parent === "lab:a", "links: cross-origin resource and parent cut, absent parent cut, same-origin parent kept");
  ok(b.notices.length === 1 && b.notices[0].text === "plain notice, no resource" && b.notices[0].origin === "lab/gate", `notices: a notice with a good origin and no resource stays, every unattributable one goes (${b.notices.map((n) => n.text)})`);
  const g = b.resources[0];
  ok(g.origin === "lab/meter" && g.stateOrigin === "lab/gate" && g.meters.every((m) => m.origin === "lab/meter") && g.counts.every((c) => c.origin === "lab/gate") && g.memory?.origin === "lab/meter", "per-field origins resolved (state and counts from the gate, meters and memory from the GPU)");
  ok(b.origins.find((o) => o.id === "checks")?.lapse === "unpublished" && !b.origins.some((o) => o.id === "twice"), "an unpublished origin carries no values; an origin listed twice is not an origin");
  const many = normalizeNowDoc({ schema: "vortex-now/1", generatedAt: iso(T0), resources: [{ id: "r", counts: Array.from({ length: 10 }, (_, i) => ({ label: "c" + i, value: i })) }] }, "s", { receivedMs: T0 });
  ok(many.resources[0].counts.length === 8, `up to 8 counts per resource (${many.resources[0].counts.length})`);
  const half = normalizeNowDoc({ schema: "vortex-now/1", generatedAt: iso(T0), resources: [{ id: "r", label: "kept?" }, { id: "r", origin: "nope" }], items: [{ id: "i", title: "kept?" }, { id: "i" }] }, "s", { receivedMs: T0 });
  ok(half.resources.length === 0 && half.items.length === 0, "an id used twice drops every element with it, also when the other copy was invalid");
}

// ── 2. deadlines ─────────────────────────────────────────────────────────────
{
  // only the gate expires: state, note and gate counts go, meters and memory stay
  const doc = { schema: "vortex-now/1", origins: [{ id: "meter", state: "ok", observedAt: iso(T0) }, { id: "gate", state: "ok", observedAt: iso(T0 - 100_000) }], resources: [gpuRes()],
    items: [{ id: "a", origin: "gate", resource: "gpu", title: "t", state: "running" }], notices: [{ origin: "gate", text: "gate open" }] };
  const b = normalizeNowDoc(doc, "lab", { receivedMs: T0 });
  const e = expireNowBody(b, T0 + 30_000);
  const r = e.resources[0];
  ok(r.state === "unknown" && r.lapse?.state === "stale" && r.lapse.at === iso(T0 - 100_000) && !r.note && r.counts.length === 0 && r.meters.length === 2 && r.memory && e.items.length === 0 && e.notices.length === 0,
    "gate expired alone: state, note, gate counts, gate items and gate notices gone; meters and memory stay");
  // only the meters' origin expires
  const doc2 = { ...doc, origins: [{ id: "meter", state: "ok", observedAt: iso(T0 - 100_000) }, { id: "gate", state: "ok", observedAt: iso(T0) }] };
  const e2 = expireNowBody(normalizeNowDoc(doc2, "lab", { receivedMs: T0 }), T0 + 30_000);
  const r2 = e2.resources[0];
  ok(r2.state === "busy" && !r2.lapse && r2.note === "open" && r2.counts.length === 2 && r2.meters.length === 0 && !r2.memory && r2.slots === undefined && e2.items.length === 1, "meters expired alone: meters, memory and slots gone; state, note, counts and gate work stay");
  ok(r2.id === "lab:gpu" && r2.label === "GPU box" && r2.kind === "gpu", "identity stays");
  // 119 s keeps, 121 s strips (the deadline is effective observation + 120 s)
  const one = (obs) => normalizeNowDoc({ schema: "vortex-now/1", origins: [{ id: "o", state: "ok", observedAt: iso(obs) }], resources: [{ id: "r", origin: "o", state: "ok", meters: [{ label: "x", value: 1 }] }] }, "s", { receivedMs: T0 });
  const b3 = one(T0);
  ok(expireNowBody(b3, T0 + 119_000).resources[0].meters.length === 1 && expireNowBody(b3, T0 + 121_000).resources[0].meters.length === 0 && NOW_KEEP_MS === 120_000, "deadline: values at 119 s, gone at 121 s");
  // a time 4 minutes ahead, received again and again: the deadline never moves past first receipt + 120 s
  const seen = new Map();
  const fut = (recv) => normalizeNowDoc({ schema: "vortex-now/1", origins: [{ id: "o", state: "ok", observedAt: iso(T0 + 240_000) }], resources: [{ id: "r", origin: "o", meters: [{ label: "x", value: 1 }] }] }, "s", { receivedMs: recv, seen });
  const f1 = fut(T0), f2 = fut(T0 + 60_000), f3 = fut(T0 + 115_000);
  ok([f1, f2, f3].every((x) => x.origins[0].expiresAt === iso(T0 + 120_000)), `4 minutes ahead, repeated: deadline stays first receipt + 120 s (${f3.origins[0].expiresAt})`);
  ok(fut(T0 + 125_000).resources[0].meters.length === 0, "and once past it, the same value received again shows nothing");
  // 6 minutes ahead: no values, clock skew
  const sk = normalizeNowDoc({ schema: "vortex-now/1", origins: [{ id: "o", state: "ok", observedAt: iso(T0 + 360_000) }], resources: [{ id: "r", origin: "o", state: "ok", meters: [{ label: "x", value: 1 }] }] }, "s", { receivedMs: T0 });
  ok(sk.resources[0].meters.length === 0 && sk.resources[0].lapse?.state === "skew" && sk.origins[0].lapse === "skew", "6 minutes ahead: no values, clock skew");
  // no observation time, or an unreadable one: down from the start
  for (const obs of [undefined, "yesterday", 5]) {
    const d = normalizeNowDoc({ schema: "vortex-now/1", origins: [{ id: "o", state: "ok", observedAt: obs }], resources: [{ id: "r", origin: "o", state: "ok", meters: [{ label: "x", value: 1 }] }] }, "s", { receivedMs: T0 });
    ok(d.resources[0].meters.length === 0 && d.resources[0].lapse?.state === "down" && d.origins[0].state === "down", `observedAt ${JSON.stringify(obs)}: down, no values`);
  }
  // an origin the publisher reports as down shows nothing even with a fresh time
  const dn = normalizeNowDoc({ schema: "vortex-now/1", origins: [{ id: "o", state: "down", observedAt: iso(T0) }], resources: [{ id: "r", origin: "o", state: "ok", meters: [{ label: "x", value: 1 }] }] }, "s", { receivedMs: T0 });
  ok(dn.resources[0].meters.length === 0 && dn.resources[0].lapse?.state === "down", "an origin reported down shows no values");
  // older publishers: no origins, generatedAt is the observation time
  const legacy = (gen, recv = T0) => normalizeNowDoc({ schema: "vortex-now/1", generatedAt: gen, resources: [{ id: "gpu", label: "GPU", state: "busy", slots: 2, meters: [{ label: "x", value: 1 }] }], items: [{ id: "j", resource: "gpu", title: "job", state: "running", parent: "zz" }, { id: "j", title: "dup" }], notices: [{ text: "n" }] }, "meter", { receivedMs: recv });
  const L1 = legacy(iso(T0 - 5_000));
  ok(L1.resources[0].state === "busy" && L1.resources[0].meters.length === 1 && L1.items.length === 0 && L1.notices.length === 1, "old document: shown as one origin (duplicate item ids dropped)");
  const L2 = legacy(iso(T0 - 5_000));
  const L2b = normalizeNowDoc({ schema: "vortex-now/1", generatedAt: iso(T0 - 5_000), resources: [{ id: "gpu", state: "busy" }], items: [{ id: "j", resource: "gpu", title: "job", state: "running", parent: "zz" }] }, "meter", { receivedMs: T0 });
  ok(L2b.items[0].parent === undefined && L2b.items[0].resource === "meter:gpu" && !!L2, "old document: an absent parent is cut");
  const L3 = expireNowBody(legacy(iso(T0 - 200_000)), T0);
  ok(L3.resources[0].state === "unknown" && L3.resources[0].lapse?.state === "stale" && L3.resources[0].meters.length === 0 && L3.notices.length === 0 && L3.resources[0].label === "GPU", "old document past its deadline: name only, stale marker");
  ok(legacy(undefined).resources[0].lapse?.state === "down", "old document without generatedAt: down, no values");
  ok(parsePublishEpoch("a".repeat(32) + ":7")?.counter === 7 && parsePublishEpoch("A".repeat(32) + ":1") === null && parsePublishEpoch("x:1") === null && parsePublishEpoch(5) === null, "publishEpoch format");
}

// ── 2b. the first-receipt memo survives every path (review round 1, item 1) ──
{
  const one = (seen, recv, obs, withOrigin = true) => normalizeNowDoc({ schema: "vortex-now/1", origins: withOrigin ? [{ id: "o", state: "ok", observedAt: iso(obs) }] : [],
    resources: [{ id: "r", origin: "o", meters: [{ label: "x", value: 1 }] }] }, "s", { receivedMs: recv, seen });
  // first seen 330 s ahead (clock skew), the same sample again every 20 s: once inside the window it is already
  // anchored at its first receipt, so it never lives past first receipt + 120 s
  const s1 = new Map();
  const ahead = T0 + 330_000;
  const live = [];
  for (let t = T0; t <= T0 + 200_000; t += 20_000) live.push([t - T0, one(s1, t, ahead).resources[0]?.meters.length || 0]);
  ok(live.every(([dt, n]) => n === 0 || dt < 120_000), `a sample first seen far ahead keeps its first receipt (${JSON.stringify(live.filter(([, n]) => n))})`);
  // the origin missing from one document, then the same sample again: no new deadline
  const s2 = new Map();
  const a = one(s2, T0, T0 + 240_000);
  one(s2, T0 + 130_000, 0, false);
  const back = one(s2, T0 + 135_000, T0 + 240_000);
  ok(a.origins[0].expiresAt === iso(T0 + 120_000) && back.resources[0].meters.length === 0, "an origin missing from one document does not reset its samples' first receipt");
  // many other samples in between do not push the first receipt out
  const s3 = new Map();
  one(s3, T0, T0 + 240_000);
  for (let i = 1; i <= 20; i++) one(s3, T0 + i * 1000, T0 + i * 1000);
  ok(one(s3, T0 + 30_000, T0 + 240_000).origins[0].expiresAt === iso(T0 + 120_000), "twenty other samples in between keep the first receipt");
  // records leave only once their sample is past its deadline anyway
  ok(s3.size > 0 && (one(s3, T0 + 400_000, T0 + 400_000), [...s3.keys()].every((k) => !k.endsWith(iso(T0 + 240_000)))), "a record goes once its sample cannot be live any more");
  // `origins` that is present but not a list is refused (item 2)
  for (const bad of [null, {}, "x"]) {
    let threw = false;
    try { normalizeNowDoc({ schema: "vortex-now/1", generatedAt: iso(T0), origins: bad, resources: [{ id: "r" }], items: [{ id: "i", title: "t" }], notices: [{ text: "n" }] }, "s", { receivedMs: T0 }); } catch { threw = true; }
    ok(threw, `origins ${JSON.stringify(bad)}: the document is refused (not read as an old one)`);
  }
}
// ── 2c. meter history follows the meter, not its position (item 3) ──
{
  const { createNowHistory } = await import("../dashboard/now-hist.mjs");
  const h = createNowHistory();
  const A = { label: "A", value: 1, unit: "%", origin: "s/a" }, B = { label: "B", value: 2, unit: "°C", origin: "s/b" };
  let t = 10_000_000;
  for (let i = 0; i < 6; i++, t += 5000) h.observeRemote("s", t, { ok: true, generatedAt: iso(t) }, [{ id: "s:r", meters: [A, { ...B, value: 2 + i }] }]);
  // A's origin expired: only B is left, now first in the list
  h.observeRemote("s", t, { ok: true, generatedAt: iso(t) }, [{ id: "s:r", meters: [{ ...B, value: 9 }] }]);
  const shown = h.decorate([{ id: "s", resources: [{ id: "s:r", meters: [{ ...B, value: 9 }] }] }])[0].resources[0].meters[0].hist;
  const pts = shown?.v.filter((x) => x !== null) || [];
  ok(pts.length === 7 && pts.at(-1) === 9 && pts[0] === 2, `the live meter keeps its whole line when another origin's meter drops out (${JSON.stringify(pts)})`);
  const twin = h.decorate([{ id: "s", resources: [{ id: "s:r", meters: [{ ...A, origin: "s/x" }, { ...B, value: 9 }] }] }])[0].resources[0].meters;
  ok(!twin[0].hist && !!twin[1].hist, "a meter with the same label from another origin never inherits a line");
}

// ── 3. the server: publishing marks, deadlines, old documents ───────────────
const root = mkdtempSync(join(tmpdir(), "vx-origins-"));
mkdirSync(join(root, ".agent"), { recursive: true });
mkdirSync(join(root, "data", "_indexes", "now", "sessions"), { recursive: true });
const children = [];
cleanupOnExit({ children, dirs: [root] });
let serve = {}; // path -> () => { status, body }
const fake = http.createServer((req, res) => {
  const h = serve[req.url];
  const r = h ? h() : { status: 404, body: "{}" };
  res.writeHead(r.status, { "content-type": "application/json" });
  res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body));
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
const SRC = fake.address().port;
const [PORT] = await freePorts(1);
writeFileSync(join(root, ".agent", "vortex.json"), JSON.stringify({ dashboard: { now: { sources: [
  { id: "pub", label: "pub", url: `http://127.0.0.1:${SRC}/pub` },
  { id: "old", label: "old", url: `http://127.0.0.1:${SRC}/old` },
  { id: "near", label: "near", url: `http://127.0.0.1:${SRC}/near` },
] } } }));
const P1 = "1".repeat(32), P2 = "2".repeat(32);
const pubDoc = (epoch, rid, extra = {}) => ({ status: 200, body: { schema: "vortex-now/1", generatedAt: new Date().toISOString(), publishEpoch: epoch,
  origins: [{ id: "o", state: "ok", observedAt: new Date().toISOString() }], resources: [{ id: rid, label: rid, origin: "o", state: "ok", meters: [{ label: "m", value: 1 }] }], ...extra } });
serve["/pub"] = () => pubDoc(P1 + ":2", "first");
serve["/old"] = () => ({ status: 200, body: { schema: "vortex-now/1", generatedAt: new Date().toISOString(), resources: [{ id: "gpu", label: "GPU", state: "busy", meters: [{ label: "GPU", value: 30, unit: "%" }] }], items: [{ id: "j", resource: "gpu", title: "job", state: "running" }] } });
// observed 116 s ago: shown now, gone within a few seconds
const nearObs = new Date(Date.now() - 116_000).toISOString();
serve["/near"] = () => ({ status: 200, body: { schema: "vortex-now/1", generatedAt: new Date().toISOString(), origins: [{ id: "o", state: "ok", observedAt: nearObs }, { id: "f", state: "ok", observedAt: new Date(Date.now() + 360_000).toISOString() }],
  resources: [{ id: "r", label: "R", origin: "o", state: "ok", meters: [{ label: "m", value: 1 }] }, { id: "s", label: "S", origin: "f", state: "ok", meters: [{ label: "m", value: 2 }] }] } });
const dash = spawn(process.execPath, [fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url)), "--port", String(PORT), "--data-dir", join(root, "data")],
  { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, VORTEX_DASHBOARD_TEST_NOW_TTL_MS: "200" } });
children.push(dash);
let own = false;
for (let i = 0; i < 60 && !own; i++) { await sleep(250); own = (await ownStatus(PORT, dash)) === "own"; }
failUnlessOwn(own, PORT, dash);
const getNow = async () => (await fetch(`http://127.0.0.1:${PORT}/api/now`, { signal: AbortSignal.timeout(4000) })).json();
const meta = (d, id) => d.sources.find((s) => s.id === id);
const resOf = (d, id) => d.resources.filter((r) => r.id.startsWith(id + ":"));
async function until(pred, ms = 6000) { const end = Date.now() + ms; let d; while (Date.now() < end) { d = await getNow(); if (pred(d)) return d; await sleep(100); } return d; }
try {
  let d = await until((x) => resOf(x, "pub").some((r) => r.id === "pub:first") && resOf(x, "old").length && resOf(x, "near").length);
  ok(meta(d, "pub")?.publishEpoch === P1 + ":2" && Array.isArray(meta(d, "pub")?.origins) && !!meta(d, "pub")?.expiresAt && !!meta(d, "pub").origins[0].expiresAt, "/api/now carries publishEpoch, origins with deadlines and the earliest deadline");
  const oldRes = resOf(d, "old")[0];
  ok(oldRes?.state === "busy" && oldRes.meters?.length === 1 && d.items.some((it) => it.id === "old:j") && meta(d, "old")?.ok === true && !meta(d, "old")?.stale, "an old publisher's document (no origins) still shows as before");
  const nearS = resOf(d, "near").find((r) => r.id === "near:s");
  ok(nearS && nearS.meters.length === 0 && nearS.lapse?.state === "skew", "an origin 6 minutes ahead: no values, clock skew");
  serve["/pub"] = () => ({ status: 200, body: { schema: "vortex-now/1", generatedAt: new Date().toISOString(), publishEpoch: P1 + ":3", withdrawn: true, resources: [{ id: "leak", origin: "o" }] } });
  d = await until((x) => meta(x, "pub")?.withdrawn === true);
  ok(meta(d, "pub")?.withdrawn === true && resOf(d, "pub").length === 0, "withdrawn: no data at once (even what the withdrawn answer carried)");
  serve["/pub"] = () => pubDoc(P1 + ":2", "late-lower");
  await sleep(1200);
  d = await getNow();
  ok(meta(d, "pub")?.withdrawn === true && !resOf(d, "pub").length, "after withdrawn, an answer of the same id with a lower counter is ignored");
  serve["/pub"] = () => pubDoc(P1 + ":4", "reopened");
  d = await until((x) => resOf(x, "pub").some((r) => r.id === "pub:reopened"));
  ok(resOf(d, "pub").some((r) => r.id === "pub:reopened") && !meta(d, "pub")?.withdrawn, "a higher counter of the same id is taken again");
  serve["/pub"] = () => pubDoc(P2 + ":1", "new-run");
  d = await until((x) => resOf(x, "pub").some((r) => r.id === "pub:new-run"));
  serve["/pub"] = () => pubDoc(P1 + ":9", "old-run-high");
  await sleep(600);
  serve["/pub"] = () => ({ status: 500, body: "{}" });
  await sleep(600);
  d = await getNow();
  ok(!resOf(d, "pub").some((r) => r.id === "pub:reopened"), "a new publishing id: nothing of the previous id is kept (not even as the last good picture)");
  // deadline on the server: the origin observed 116 s ago is gone a few seconds later, its name stays
  d = await until((x) => resOf(x, "near").find((r) => r.id === "near:r")?.meters?.length === 0, 9000);
  const nr = resOf(d, "near").find((r) => r.id === "near:r");
  ok(nr && nr.meters.length === 0 && nr.lapse?.state === "stale" && nr.label === "R" && meta(d, "near")?.stale === true, "server: values past the deadline are gone, the name stays with a stale marker, though the source keeps answering");
} finally {
  dash.kill();
  fake.closeAllConnections?.();
  await new Promise((r) => fake.close(r));
}

// ── 4. the page: one request, cut requests never shown, deadline timer, detail checks ──
const nowJs = readFileSync(fileURLToPath(new URL("../dashboard/now.js", import.meta.url)), "utf8");
function page() {
  const fetches = []; // { resolve(doc), reject(e), signal, settled }
  const intervals = new Map();
  const docListeners = {};
  const mkEl = () => ({ innerHTML: "", hidden: true, style: {}, contains: () => false, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, getAttribute: () => null, setAttribute() {}, appendChild() {}, classList: { add() {}, remove() {}, toggle() {} }, get offsetHeight() { return 10; }, getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10, bottom: 10 }) });
  const now = { ...mkEl(), closest: () => null, addEventListener() {} };
  const pinEl = { ...mkEl(), getAttribute: (a) => (a === "data-id" ? "lab:a" : null) };
  now.querySelector = (q) => (q.includes("lab:a") ? pinEl : null);
  const popEl = mkEl();
  const sb = {
    document: { getElementById: (id) => (id === "now" ? now : null), createElement: (t) => { if (t === "canvas") throw new Error("no canvas"); return popEl; }, readyState: "complete",
      addEventListener(t, f) { docListeners[t] = f; }, hidden: false, activeElement: null, querySelectorAll: () => [], body: mkEl() },
    location: { hash: "" }, navigator: { language: "en" }, localStorage: { getItem: () => null, setItem() {} }, console, Date, AbortController,
    innerWidth: 1200, innerHeight: 800, CSS: { escape: (s) => s }, addEventListener() {},
    setTimeout: (f, ms) => setTimeout(f, ms >= 10000 ? 120 : ms), clearTimeout,
    setInterval: (f, ms) => { intervals.set(ms, f); return ms; }, clearInterval() {},
    fetch: (url, o) => new Promise((resolve, reject) => {
      const f = { signal: o.signal, settled: false };
      f.resolve = (doc) => { f.settled = true; resolve({ ok: true, json: async () => doc }); };
      f.reject = (e) => { f.settled = true; reject(e); };
      fetches.push(f);
    }),
  };
  sb.window = sb;
  vm.runInNewContext(nowJs, sb);
  return { sb, hook: sb.__vxNowTest, fetches, intervals, docListeners, now, popEl };
}
const pdoc = (sources, resources = [], items = []) => ({ schema: "vortex-now/1", generatedAt: new Date().toISOString(), sources: [{ id: "local", kind: "local", ok: true }, ...sources], resources, items, notices: [] });
const src = (extra = {}) => ({ id: "lab", kind: "remote", ok: true, label: "Lab", generatedAt: new Date().toISOString(), origins: [{ key: "lab/o", id: "o", state: "ok", observedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() }], ...extra });
const labRes = (extra = {}) => ({ id: "lab:gpu", label: "GPU", kind: "gpu", state: "ok", origin: "lab/o", stateOrigin: "lab/o", meters: [{ label: "m", value: 5, origin: "lab/o" }], ...extra });
{
  const p = page();
  await sleep(10);
  ok(p.fetches.length === 1, "page: one request at start");
  p.intervals.get(5000)(); p.docListeners.visibilitychange?.(); p.hook.pin("lab:a"); p.hook.poll(); p.intervals.get(5000)();
  await sleep(10);
  ok(p.fetches.length === 1 && p.hook.inflight(), `page: tick, return to the tab and opening a detail while a request runs start nothing (${p.fetches.length} request)`);
  p.fetches[0].resolve(pdoc([src({ approval: "e:1", publishEpoch: "a".repeat(32) + ":1" })], [labRes()], [{ id: "lab:a", origin: "lab/o", title: "job", state: "running", resource: "lab:gpu" }]));
  await sleep(20);
  ok(!p.hook.inflight() && p.hook.doc()?.resources.some((r) => r.id === "lab:gpu"), "page: the answer is shown and the line is free");
  // a request cut at its deadline: its late answer is never shown, and the next tick sends a new one
  p.intervals.get(5000)();
  await sleep(10);
  const cut = p.fetches[1];
  await sleep(200); // past the (shortened) deadline
  ok(cut.signal.aborted && !p.hook.inflight() && !!p.hook.err(), "page: a request past the deadline is cut, the line is free, the page says no connection");
  p.intervals.get(5000)();
  await sleep(10);
  ok(p.fetches.length === 3, "page: the next tick after the cut sends a new request");
  cut.resolve(pdoc([src({ approval: "e:1", publishEpoch: "b".repeat(32) + ":1" })], [labRes({ id: "lab:late" })]));
  await sleep(20);
  ok(!p.hook.doc().resources.some((r) => r.id === "lab:late"), "page: the cut request's late answer is never shown (old server, old publishing id)");
  // the answer after the restart shows a new publishing id: the tab drops what it kept and asks again at once
  p.hook.pin("lab:a");
  const before = p.fetches.length;
  p.fetches[2].resolve(pdoc([src({ approval: "e:1", publishEpoch: "c".repeat(32) + ":1" })], [labRes({ id: "lab:new" })]));
  await sleep(20);
  ok(p.fetches.length === before + 1 && p.hook.inflight(), "page: a new publishing id makes the tab ask again at once");
  ok(p.hook.pinned() === null, "page: and the open detail of that source is closed");
  // the old id never comes back after the new one was shown
  p.fetches.at(-1).resolve(pdoc([src({ approval: "e:2", withdrawn: true, publishEpoch: "c".repeat(32) + ":2" })], []));
  await sleep(20);
  const again = p.fetches.length;
  ok(again === before + 2 && p.hook.doc().sources.find((s) => s.id === "lab")?.withdrawn === true, "page: a new approval mark and withdrawn: shown, asked again at once");
  p.fetches.at(-1).resolve(pdoc([src({ approval: "e:2", withdrawn: true, publishEpoch: "c".repeat(32) + ":2" })], []));
  await sleep(20);
  ok(p.fetches.length === again && !p.hook.inflight() && !p.hook.doc().resources.some((r) => r.id.startsWith("lab:")), "page: the same state again: no new request, nothing of the old id");
  ok(p.now.innerHTML.includes("publishing stopped"), "page: the source line says publishing stopped");
  // the same approvals of both addresses with another route's mark (LAN <-> outside) is no change: no restart
  p.hook.poll();
  await sleep(10);
  const st = { approvals: "e:2|", withdrawn: true, publishEpoch: "c".repeat(32) + ":2" };
  p.fetches.at(-1).resolve(pdoc([src({ approval: "e:2", ...st })], []));
  await sleep(20);
  // the first answer that carries `approvals` changes what the tab compares once: answer that restart too
  if (p.hook.inflight()) { p.fetches.at(-1).resolve(pdoc([src({ approval: "e:2", ...st })], [])); await sleep(20); }
  const afterRoute = p.fetches.length;
  p.hook.poll();
  await sleep(10);
  p.fetches.at(-1).resolve(pdoc([src({ approval: "e:7", ...st })], []));
  await sleep(20);
  ok(p.fetches.length === afterRoute + 1 && !p.hook.inflight(), "page: a move between the LAN and the outside address (same approvals) asks nothing again");
}
{
  // the 1 s deadline timer works without any answer; 119 s keeps, 121 s strips; a detail is checked before it opens
  const p = page();
  await sleep(10);
  const obs = Date.now() - 100_000;
  const s = src({ origins: [{ key: "lab/o", id: "o", state: "ok", observedAt: new Date(obs).toISOString(), expiresAt: new Date(obs + 120_000).toISOString() }] });
  p.fetches[0].resolve(pdoc([s], [labRes()], [{ id: "lab:a", origin: "lab/o", title: "job", state: "running", resource: "lab:gpu" }]));
  await sleep(20);
  ok(p.hook.expire(obs + 119_000) === false && p.hook.doc().resources[0].meters.length === 1, "page: at 119 s the values are still there");
  p.hook.pin("lab:a");
  ok(p.hook.expire(obs + 121_000) === true, "page: at 121 s they expire");
  const r = p.hook.doc().resources.find((x) => x.id === "lab:gpu");
  ok(r.meters.length === 0 && r.state === "unknown" && r.lapse?.state === "stale" && !p.hook.doc().items.length, "page: name only, stale marker, the work item gone");
  p.hook.view("c");
  ok(/stale, last observed \d\d:\d\d/.test(p.now.innerHTML), "page: the card says stale, last observed HH:MM");
  p.hook.showTip({ getAttribute: () => "lab:a", getBoundingClientRect: () => ({ left: 0, top: 0, width: 1, height: 1, bottom: 1 }), classList: { add() {} } });
  ok(!p.hook.tipVisible(), "page: a detail of an expired item does not open again");
  // a detail opened by hover (not pinned) closes when its item expires (item 5)
  const p3 = page();
  await sleep(10);
  const obs3 = Date.now() - 100_000;
  const s3 = src({ origins: [{ key: "lab/o", id: "o", state: "ok", observedAt: new Date(obs3).toISOString(), expiresAt: new Date(obs3 + 120_000).toISOString() }] });
  p3.fetches[0].resolve(pdoc([s3], [labRes()], [{ id: "lab:a", origin: "lab/o", title: "job", state: "running", resource: "lab:gpu" }]));
  await sleep(20);
  p3.hook.showTip({ getAttribute: () => "lab:a", getBoundingClientRect: () => ({ left: 0, top: 0, width: 1, height: 1, bottom: 1 }), classList: { add() {} } });
  const openBefore = p3.hook.tipVisible();
  p3.hook.expire(obs3 + 121_000);
  p3.hook.view("a");
  ok(openBefore && !p3.hook.tipVisible(), "page: a detail opened by hover closes once its item expired");
  // another origin of the same source running out leaves a live hot reading alone (item 4)
  const p4 = page();
  const hot = { id: "lab:gpu", label: "GPU", kind: "gpu", state: "busy", origin: "lab/g", stateOrigin: "lab/g", meters: [{ label: "GPU temp", value: 95, unit: "°C", warn: 85, crit: 90, origin: "lab/g" }] };
  const s4 = src({ stale: true, origins: [{ key: "lab/g", id: "g", state: "ok", observedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() }, { key: "lab/gate", id: "gate", state: "stale", lapse: "stale", observedAt: new Date(Date.now() - 200_000).toISOString() }] });
  const card = p4.hook.rowCard(hot, s4, [], false, Date.now(), false);
  ok(/data-cs="warn"/.test(card) && !/devcard[^"]* stale/.test(card) && card.includes("high"), "page: a lapsed gate origin neither dims the GPU card nor hides its high temperature");
  // the timer alone: registered at 1 s, and it removes values past their deadline without any answer
  const p2 = page();
  await sleep(10);
  const s2 = src({ origins: [{ key: "lab/o", id: "o", state: "ok", observedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 300).toISOString() }] });
  p2.fetches[0].resolve(pdoc([s2], [labRes()]));
  await sleep(20);
  ok(typeof p2.intervals.get(1000) === "function" && p2.hook.doc().resources[0].meters.length === 1, "page: a 1 s deadline timer runs beside polling");
  await sleep(400);
  p2.intervals.get(1000)();
  ok(p2.hook.doc().resources[0].meters.length === 0, "page: the deadline timer removes the values with no new answer");
}
try { rmSync(root, { recursive: true, force: true }); } catch { /* a child may still hold files */ }
