// Dashboard feeds with a LAN address and an outside address (dashboard.now.feeds[].lan): the LAN address is
// tried first and gets its credentials only after a TLS-only connection proved the server's identity against
// the LAN CA; otherwise the outside address is used with its own credentials. Each address has its own approval.
// Hermetic: servers on free ports of this machine, certificate authorities generated here, a temporary HOME.
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import https from "node:https";
import net from "node:net";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createTestCa } from "./lib/test-ca.mjs";
import { freePorts, cleanupOnExit, ownStatus, failUnlessOwn } from "./lib/free-port.mjs";

const apprMod = await import("../dashboard/now-approvals.mjs");
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const root = mkdtempSync(join(tmpdir(), "vx-lan-"));
const home = join(root, "home");
const inst = join(root, "inst");
mkdirSync(home, { recursive: true });
mkdirSync(join(inst, ".agent", "certs"), { recursive: true });
mkdirSync(join(inst, "data", "_indexes", "now", "sessions"), { recursive: true });
const children = [];
cleanupOnExit({ children, dirs: [root] });

const lanCa = createTestCa("vortex lan test CA");
const outCa = createTestCa("vortex outside test CA");
const lanGood = lanCa.issue({ cn: "127.0.0.1", sans: ["127.0.0.1"] });
const lanForeign = outCa.issue({ cn: "127.0.0.1", sans: ["127.0.0.1"] }); // right name, another CA
const outGood = outCa.issue({ cn: "localhost", sans: ["localhost", "127.0.0.1"] });
writeFileSync(join(inst, ".agent", "certs", "lan-ca.pem"), lanCa.cert);
writeFileSync(join(inst, ".agent", "certs", "out-ca.pem"), outCa.cert);
const LAN_TOKEN = "lan-FFFF6666-secret", OUT_TOKEN = "out-GGGG7777-secret";

const hits = [];
let tlsLan = 0;
const doc = (rid) => JSON.stringify({ schema: "vortex-now/1", generatedAt: new Date().toISOString(), resources: [{ id: rid, label: rid, state: "ok" }] });
const fail = { lan: false, out: false }; // answer HTTP 500 instead
const handler = (name) => (req, res) => {
  hits.push({ srv: name, auth: req.headers.authorization });
  if (fail[name]) { res.writeHead(500); res.end(); return; }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(doc(name));
};
let lanSrv = https.createServer({ cert: lanGood.cert, key: lanGood.key }, handler("lan"));
lanSrv.on("secureConnection", () => { tlsLan++; });
const outSrv = https.createServer({ cert: outGood.cert, key: outGood.key }, handler("out"));
for (const s of [lanSrv, outSrv]) await new Promise((r, j) => { s.once("error", j); s.listen(0, "127.0.0.1", r); });
const LAN = lanSrv.address().port, OUT = outSrv.address().port;
const count = (srv) => hits.filter((h) => h.srv === srv).length;

writeFileSync(join(inst, ".agent", "vortex.json"), JSON.stringify({ dashboard: { now: { feeds: [
  { id: "lab", label: "Lab", url: `https://localhost:${OUT}/now`, tokenEnv: "OUT_TOKEN", ca: ".agent/certs/out-ca.pem",
    lan: { url: `https://127.0.0.1:${LAN}/now.json`, tokenEnv: "LAN_TOKEN", ca: ".agent/certs/lan-ca.pem" } },
  { id: "noca", label: "No CA", url: `https://localhost:${OUT}/noca`, tokenEnv: "OUT_TOKEN", ca: ".agent/certs/out-ca.pem",
    lan: { url: `https://127.0.0.1:${LAN}/noca`, tokenEnv: "LAN_TOKEN" } },
] } } }, null, 2));

const env = () => { const e = { ...process.env, HOME: home, USERPROFILE: home, LAN_TOKEN, OUT_TOKEN, VORTEX_DASHBOARD_TEST_NOW_TTL_MS: "300", VORTEX_DASHBOARD_TEST_NO_USER_ENV: "1" }; delete e.NODE_TLS_REJECT_UNAUTHORIZED; return e; };
const [PORT] = await freePorts(1);
let dash = null, dashOut = "";
async function startDash() {
  dash = spawn(process.execPath, [fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url)), "--port", String(PORT), "--data-dir", join(inst, "data")], { stdio: ["ignore", "pipe", "pipe"], env: env() });
  children.push(dash);
  dash.stdout.on("data", (c) => { dashOut += c; });
  dash.stderr.on("data", (c) => { dashOut += c; });
  let own = false;
  // Up to 30 s: under a full test:tooling run the server has started slower than the old 15 s (seen 2026-12-12).
  let st = "unknown";
  for (let i = 0; i < 120 && !own; i++) { await sleep(250); st = await ownStatus(PORT, dash); own = st === "own"; if (st === "exited") break; }
  if (!own) console.log(`dashboard did not come up: last status ${st}, exit ${dash.exitCode ?? "-"} / ${dash.signalCode ?? "-"}; output tail:\n${dashOut.slice(-1500)}`);
  failUnlessOwn(own, PORT, dash);
}
async function stopDash() {
  if (!dash) return;
  const gone = dash.exitCode !== null ? Promise.resolve() : new Promise((r) => { dash.once("exit", r); setTimeout(r, 5000); });
  dash.kill();
  await gone;
  dash = null;
}
const getNow = async () => (await fetch(`http://127.0.0.1:${PORT}/api/now`, { signal: AbortSignal.timeout(4000) })).json();
const meta = (d) => d.sources.find((s) => s.id === "lab");
async function until(pred, ms = 8000) { const end = Date.now() + ms; let d; while (Date.now() < end) { d = await getNow(); if (pred(d)) return d; await sleep(150); } return d; }
const runner = join(root, "cli-runner.mjs");
writeFileSync(runner, [
  "const [modUrl, instanceRoot, port, ...args] = process.argv.slice(2);",
  "const { runFeedsCli } = await import(modUrl);",
  "process.exitCode = await runFeedsCli(args, { instanceRoot, port: Number(port), out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) });",
].join("\n"));
const cliOut = [];
const cli = (args) => new Promise((resolveP) => {
  const c = spawn(process.execPath, [runner, pathToFileURL(fileURLToPath(new URL("../dashboard/now-feeds.mjs", import.meta.url))).href, inst, String(PORT), ...args], { stdio: ["ignore", "pipe", "pipe"], env: env() });
  children.push(c);
  let out = "", err = "";
  c.stdout.on("data", (d) => { out += d; });
  c.stderr.on("data", (d) => { err += d; });
  const t = setTimeout(() => c.kill(), 30_000);
  c.on("exit", (code) => { clearTimeout(t); cliOut.push(out, err); resolveP({ code, out, err }); });
});
async function approve(...args) {
  const p = await cli(["approve", ...args]);
  const code = (p.out.match(/--confirm ([0-9a-f]{64})/) || [])[1];
  return { preview: p, done: code ? await cli(["approve", ...args, "--confirm", code]) : null };
}
const QUIET = 1500;

// ── units: a key of one address in the other address's URL, the CA file, revoking both addresses at once ──
{
  const { parseNowSources, buildSnapshot, routeEntry } = await import("../dashboard/now-feeds.mjs");
  const uenv = { OUT_K: "outKey-HHHH8888", LAN_K: "lanKey-IIII9999" };
  const feedOf = (url, lanUrl, extra = {}) => parseNowSources({ dashboard: { now: { feeds: [{ id: "f", url, tokenEnv: "OUT_K", lan: { url: lanUrl, tokenEnv: "LAN_K", ca: ".agent/certs/lan-ca.pem", ...extra } }] } } }).sources[0];
  const f1 = feedOf("https://out.example/lanKey-IIII9999/now", "https://127.0.0.1/now");
  ok(buildSnapshot(f1, { instanceRoot: inst, env: uenv }).error === "credential in url", "the LAN key inside the outside URL is refused");
  // fields the code uses internally cannot come from the config: an entry that claims to be a LAN address, or
  // brings its own "other address", is still checked against its real LAN credentials
  const forged = parseNowSources({ dashboard: { now: { feeds: [{ id: "f", url: "https://out.example/lanKey-IIII9999/now", tokenEnv: "OUT_K", route: "lan", peer: {}, lan: { url: "https://127.0.0.1/now", tokenEnv: "LAN_K", ca: ".agent/certs/lan-ca.pem" } }] } } }).sources[0];
  ok(forged.route === undefined && forged.peer === undefined && buildSnapshot(forged, { instanceRoot: inst, env: uenv }).error === "credential in url", "config fields route and peer are ignored: the other address's key is still refused in the URL");
  const f2 = feedOf("https://out.example/now", "https://127.0.0.1/outKey-HHHH8888");
  ok(buildSnapshot(routeEntry(f2, "lan"), { instanceRoot: inst, env: uenv }).error === "credential in url", "the outside key inside the LAN URL is refused");
  const f3 = feedOf("https://out.example/now", "https://127.0.0.1/now");
  ok(!buildSnapshot(f3, { instanceRoot: inst, env: uenv }).error && !buildSnapshot(routeEntry(f3, "lan"), { instanceRoot: inst, env: uenv }).error, "clean URLs pass on both addresses");
  // a CA path that is not a regular file, or too large: refused without reading it all
  mkdirSync(join(inst, ".agent", "certs", "adir"), { recursive: true });
  writeFileSync(join(inst, ".agent", "certs", "big.pem"), "x".repeat(300 * 1024));
  const caErr = (ca) => buildSnapshot(feedOf("https://out.example/now", "https://127.0.0.1/now", { ca }) && routeEntry(feedOf("https://out.example/now", "https://127.0.0.1/now", { ca }), "lan"), { instanceRoot: inst, env: uenv }).error;
  ok(["CA file is not a regular file", "CA file unreadable"].includes(caErr(".agent/certs/adir")), `a CA path that is a folder is refused (${caErr(".agent/certs/adir")})`);
  ok(caErr(".agent/certs/big.pem") === "CA file too large", "a CA file over 256 KB is refused");
  // revoking both addresses is ONE file write: a write that fails leaves both approved on disk, never one
  const uh = join(root, "unit-home"), ui = join(root, "unit-inst");
  mkdirSync(uh, { recursive: true }); mkdirSync(ui, { recursive: true });
  const st = apprMod.openApprovals(ui, { holder: "cli", home: uh }).store;
  st.approve("f", "a".repeat(64)); st.approve("f:lan", "b".repeat(64));
  const c0 = st.counter;
  const file = st.paths.file;
  const disk = () => JSON.parse(readFileSync(file, "utf8"));
  const r1 = st.revokeMany(["f", "f:lan"]);
  ok(r1.changed && r1.persisted && disk().counter === c0 + 1 && disk().entries.f.state === "revoked" && disk().entries["f:lan"].state === "revoked", "both addresses revoked in one write (counter +1)");
  st.approve("f", "a".repeat(64)); st.approve("f:lan", "b".repeat(64));
  const before = readFileSync(file, "utf8");
  rmSync(file); mkdirSync(file); // the next write cannot replace the file
  const r2 = st.revokeMany(["f", "f:lan"]);
  rmSync(file, { recursive: true, force: true }); writeFileSync(file, before);
  const after = apprMod.parseState(readFileSync(file, "utf8"));
  ok(!r2.persisted && st.mark("f") === null && st.mark("f:lan") === null && after.entries.get("f").state === "approved" && after.entries.get("f:lan").state === "approved", "a failed write revokes both in memory and changes neither on disk (never one of the two)");
  st.close();
}

try {
  await startDash();
  // 1. only the outside address approved: no TLS connection to the LAN address at all
  const a1 = await approve("lab");
  let d = await until((x) => meta(x)?.ok === true);
  ok(a1.done?.code === 0 && meta(d)?.route === "outside" && count("out") > 0 && hits.filter((h) => h.srv === "out").every((h) => h.auth === "Bearer " + OUT_TOKEN), "outside approved: fetched from the outside address with the outside credential");
  ok(count("lan") === 0 && tlsLan === 0, `LAN not approved: not even a TLS connection to it (${tlsLan})`);
  // 2. approve the LAN address: its preview names the LAN address, then the LAN address is used
  const a2 = await approve("lab", "--lan");
  ok(a2.preview.code === 0 && a2.preview.out.includes(`https://127.0.0.1:${LAN}/now.json`) && a2.preview.out.includes("LAN_TOKEN") && a2.preview.out.includes("--lan --confirm") && a2.done?.code === 0, "approve --lan previews and records the LAN address");
  d = await until((x) => meta(x)?.route === "lan" && meta(x)?.ok === true);
  const outBefore = count("out");
  await sleep(QUIET);
  ok(meta(d)?.route === "lan" && d.resources.some((r) => r.id === "lab:lan") && count("out") === outBefore, `at home: the LAN address is used and the outside address gets nothing (${outBefore}->${count("out")})`);
  ok(hits.filter((h) => h.srv === "lan").every((h) => h.auth === "Bearer " + LAN_TOKEN), "the LAN address only ever gets the LAN credential");
  const rec = JSON.parse(readFileSync(apprMod.approvalsPaths(inst, home).file, "utf8"));
  ok(rec.entries.lab?.state === "approved" && rec.entries["lab:lan"]?.state === "approved" && rec.entries.lab.fp !== rec.entries["lab:lan"].fp, "two approvals, one per address");
  // 3. the LAN address shows a certificate of another CA: no request to it, the outside address takes over
  lanSrv.setSecureContext({ cert: lanForeign.cert, key: lanForeign.key });
  const lanBefore = count("lan");
  d = await until((x) => meta(x)?.route === "outside" && meta(x)?.ok === true);
  await sleep(QUIET);
  ok(meta(d)?.lanError === "certificate not trusted", `the source says why the LAN address was not used (${meta(d)?.lanError})`);
  ok(meta(d)?.route === "outside" && count("lan") === lanBefore, `another CA on the LAN address: no request reaches it, outside used (${lanBefore}->${count("lan")})`);
  // 4. the LAN address accepts connections but never answers the handshake, and the outside one fails too: the
  // source shows THIS fetch's LAN reason (timeout), not the earlier one (certificate not trusted)
  await new Promise((r) => { lanSrv.closeAllConnections?.(); lanSrv.close(r); });
  const held = [];
  const silent = net.createServer((s) => { held.push(s); });
  await new Promise((r, j) => { silent.once("error", j); silent.listen(LAN, "127.0.0.1", r); });
  // Only a fetch that STARTED after the switch counts (fetchedAt is the start time). A fetch already running
  // when the switch happened can legitimately finish with HTTP 500 and the previous reason (certificate not
  // trusted): its LAN check ran before the silent server took the port. Under load that window was hit.
  const switched = Date.now();
  fail.out = true;
  d = await until((x) => meta(x)?.error === "HTTP 500" && Date.parse(meta(x)?.fetchedAt) >= switched);
  ok(meta(d)?.error === "HTTP 500" && meta(d)?.lanError === "timeout", `a failed fetch carries its own LAN reason (${meta(d)?.lanError})`);
  // ... and once the outside address answers again, it is used within the 1 s LAN check (not the 5 s request limit)
  const outB = count("out");
  fail.out = false;
  const t0 = Date.now();
  d = await until((x) => meta(x)?.route === "outside" && meta(x)?.ok === true && count("out") > outB);
  const took = Date.now() - t0;
  ok(meta(d)?.route === "outside" && held.length > 0 && took < 3000, `a LAN address that does not answer: the outside address is used (${took} ms)`);
  for (const s of held) s.destroy();
  await new Promise((r) => silent.close(r));
  lanSrv = https.createServer({ cert: lanGood.cert, key: lanGood.key }, handler("lan"));
  lanSrv.on("secureConnection", () => { tlsLan++; });
  await new Promise((r, j) => { lanSrv.once("error", j); lanSrv.listen(LAN, "127.0.0.1", r); });
  d = await until((x) => meta(x)?.route === "lan" && meta(x)?.ok === true);
  ok(meta(d)?.route === "lan" && !meta(d)?.lanError, "the right certificate again: back to the LAN address");
  // 4b. the LAN server proved its identity, then fails the request: that error shows, the outside gets nothing
  fail.lan = true;
  d = await until((x) => meta(x)?.error === "HTTP 500" && meta(x)?.route === "lan");
  const outC = count("out");
  await sleep(QUIET);
  d = await getNow();
  ok(meta(d)?.route === "lan" && meta(d)?.error === "HTTP 500" && count("out") === outC, `a LAN failure after a good TLS check does not fall back to the outside address (${outC}->${count("out")})`);
  fail.lan = false;
  // the TLS-only check is a connection of its own: every LAN request comes with one more TLS connection before it
  const tl0 = tlsLan, rq0 = count("lan");
  await sleep(QUIET);
  ok(count("lan") > rq0 && tlsLan - tl0 >= 2 * (count("lan") - rq0) - 1, `a separate TLS-only check before each LAN request (${tlsLan - tl0} TLS for ${count("lan") - rq0} requests)`);
  // 5. the records with "<id>:lan" survive a restart (the file is valid, the approvals stay)
  await stopDash();
  await startDash();
  d = await until((x) => meta(x)?.route === "lan" && meta(x)?.ok === true);
  ok(meta(d)?.route === "lan", "after a restart the LAN approval is still there");
  // 6. a LAN address without its own CA cannot be approved
  const nc = await cli(["approve", "noca", "--lan"]);
  ok(nc.code === 1 && nc.err.includes("LAN address needs a CA file"), `a LAN address without a CA file is refused (${nc.err.trim()})`);
  const rvl = await cli(["revoke", "lab", "--lan"]);
  ok(rvl.code === 1 && rvl.err.includes("--lan belongs to approve"), "revoke takes no --lan (it covers every address)");
  // 7. revoke: both addresses, nothing more is sent anywhere
  const rv = await cli(["revoke", "lab"]);
  d = await getNow();
  const c1 = [count("lan"), count("out")];
  await sleep(QUIET);
  const rec2 = JSON.parse(readFileSync(apprMod.approvalsPaths(inst, home).file, "utf8"));
  ok(rv.code === 0 && meta(d)?.revoked === true && !d.resources.some((r) => r.id.startsWith("lab:")) && rec2.entries.lab?.state === "revoked" && rec2.entries["lab:lan"]?.state === "revoked", "revoke: both addresses revoked, no data");
  ok(count("lan") === c1[0] && count("out") === c1[1], `and nothing more is sent to either address (${c1} -> ${[count("lan"), count("out")]})`);
  await stopDash();
  const everything = [dashOut, ...cliOut, readFileSync(apprMod.approvalsPaths(inst, home).file, "utf8")].join("\n");
  ok(![LAN_TOKEN, OUT_TOKEN].some((s) => everything.includes(s)), "no credential value in server output, CLI output or the record file");
  ok(!hits.some((h) => h.srv === "lan" && h.auth === "Bearer " + OUT_TOKEN) && !hits.some((h) => h.srv === "out" && h.auth === "Bearer " + LAN_TOKEN), "credentials never cross addresses");
} finally {
  await stopDash();
  for (const s of [lanSrv, outSrv]) { s.closeAllConnections?.(); await new Promise((r) => s.close(() => r())); }
  try { rmSync(root, { recursive: true, force: true }); } catch { /* a child may still release files */ }
}
