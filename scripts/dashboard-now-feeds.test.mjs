// Dashboard authenticated remote sources (dashboard.now.feeds): transport rules, local approval, revocation.
// Everything runs against servers this test starts on free ports, with a certificate authority generated here
// (scripts/lib/test-ca.mjs), and a temporary HOME so the approval records never touch the real ones.
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import http from "node:http";
import https from "node:https";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createTestCa } from "./lib/test-ca.mjs";
import { freePorts, cleanupOnExit, ownStatus, failUnlessOwn } from "./lib/free-port.mjs";

const feedsMod = await import("../dashboard/now-feeds.mjs");
const apprMod = await import("../dashboard/now-approvals.mjs");
const { parseNowSources, buildSnapshot, canonicalSnapshot, lookupEntry } = feedsMod;

const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const root = mkdtempSync(join(tmpdir(), "vx-feeds-"));
const home = join(root, "home");
const inst = join(root, "inst");
mkdirSync(home, { recursive: true });
mkdirSync(join(inst, ".agent", "certs"), { recursive: true });
mkdirSync(join(inst, "data", "_indexes", "now", "sessions"), { recursive: true });
const children = [];
cleanupOnExit({ children, dirs: [root] });

// ── certificates ────────────────────────────────────────────────────────────
const ca = createTestCa("vortex feeds test CA");
const otherCa = createTestCa("some other CA");
const good = ca.issue({ cn: "localhost", sans: ["localhost", "127.0.0.1"] });
const wrongName = ca.issue({ cn: "wrong.example", sans: ["wrong.example"] });
const foreign = otherCa.issue({ cn: "localhost", sans: ["localhost", "127.0.0.1"] });
const caFile = join(inst, ".agent", "certs", "test-ca.pem");
writeFileSync(caFile, ca.cert);

// secrets: none of these may ever appear in /api/now, CLI output, the server's output or the record file
const TOKEN = "tok-AAAA1111-secret-value";
const CID = "cid-BBBB2222-secret-value";
const LITERAL = "LITERAL-CCCC3333-secret";
const BADVAL = "abc" + String.fromCharCode(10) + "SECRETVALUE-DDDD4444";
const SECRETS = [TOKEN, CID, LITERAL, "SECRETVALUE-DDDD4444", "OTHER-EEEE5555-token"];

// ── unit checks (no servers) ────────────────────────────────────────────────
{
  const p = parseNowSources({ dashboard: { now: {
    sources: [{ id: "a", url: "http://x/a" }, { id: "dup", url: "http://x/d" }, { id: "c", url: "https://x/c", tokenEnv: "T" }, { id: "local", url: "http://x/l" }],
    feeds: [{ id: "dup", url: "https://x/d2" }, { id: "f", url: "https://x/f" }],
  } } });
  ok(p.rejected.length === 1 && p.rejected[0].id === "dup" && p.rejected[0].error === "duplicate id" && !p.sources.some((s) => s.id === "dup"), "an id in both sources and feeds rejects both entries");
  ok(p.sources.find((s) => s.id === "a")?.authed === false && p.sources.find((s) => s.id === "c")?.authed === true && p.sources.find((s) => s.id === "f")?.authed === true, "credential-free sources stay plain; credentialed sources and all feeds are authenticated");
  ok(!p.sources.some((s) => s.id === "local"), "\"local\" stays reserved");
  ok(lookupEntry(p, "dup").error === "duplicate id" && lookupEntry(p, "a").error === "source needs no approval" && lookupEntry(p, "zz").error === "unknown source", "approval lookup refuses duplicate, plain and unknown ids");
  const twice = parseNowSources({ dashboard: { now: { sources: [{ id: "s", url: "http://x/1" }, { id: "s", url: "http://x/2" }] } } });
  ok(twice.sources.length === 0 && twice.rejected[0]?.id === "s", "a repeated id inside sources is rejected too (one namespace)");
  const env = { T: "secret-token-1234", C: "client-5678-abcd", BLANK: " \t ", NL: "a\nb" };
  const snap = (e) => buildSnapshot({ id: "x", ...e }, { instanceRoot: inst, env });
  ok(snap({ url: "http://h/p", tokenEnv: "T" }).error === "https required", "plain http refused for credentials");
  ok(snap({ url: "https://h/p?a=1", tokenEnv: "T" }).error === "query in url" && snap({ url: "https://h/p?", tokenEnv: "T" }).error === "query in url", "query refused (also an empty one)");
  ok(snap({ url: "https://u:p@h/p" }).error === "user info in url" && snap({ url: "https://u@h/p" }).error === "user info in url", "user info refused");
  ok(snap({ url: "https://h/p#f" }).error === "fragment in url", "fragment refused");
  ok(snap({ url: "https://h/p", token: "x" }).error === "token in config is never sent", "a literal token in the config is never sent");
  ok(snap({ url: "https://h/secret-token-1234/p", tokenEnv: "T" }).error === "credential in url", "a credential value inside the URL is refused");
  ok(snap({ url: "https://h/p", tokenEnv: "toString" }).error === "missing env toString" && snap({ url: "https://h/p", headers: { "X-A": "constructor" } }).error === "missing env constructor", "inherited names such as constructor count as unset");
  ok(snap({ url: "https://h/p", headers: { "X-A": "BLANK" } }).error === "missing env BLANK", "a whitespace-only value counts as unset");
  ok(snap({ url: "https://h/p", headers: { "X-A": "NL" } }).error === "invalid header value", "a value with a line break is refused with a fixed phrase");
  ok(snap({ url: "https://h/p", ca: "missing.pem" }).error === "CA file unreadable", "a missing CA file refuses the source");
  const s1 = snap({ url: "https://H:443/p", tokenEnv: "T", headers: { "X-C": "C", Host: "C", "Keep-Alive": "UNSET", "bad name": "C" }, ca: ".agent/certs/test-ca.pem" });
  ok(!s1.error && s1.url === "https://h/p" && s1.headers.map((h) => h[0]).join(",") === "authorization,x-c", `snapshot: normalized url, only allowed headers (${s1.headers?.map((h) => h[0])})`);
  const fp = (e, en = env) => canonicalSnapshot(buildSnapshot({ id: "x", url: "https://h/p", tokenEnv: "T", headers: { "X-C": "C" }, ...e }, { instanceRoot: inst, env: en }));
  const base = fp({});
  ok(fp({ url: "https://h/q" }) !== base && fp({ headers: { "X-D": "C" } }) !== base && fp({ headers: { "X-C": "T" } }) !== base && fp({}, { ...env, C: "client-other-0000" }) !== base && fp({ ca: ".agent/certs/test-ca.pem" }) !== base, "the snapshot changes with URL, header name, variable name, value and CA");
  ok(apprMod.parseState("{}") === null && apprMod.parseState("not json") === null, "an invalid record file is not accepted");
  ok(buildSnapshot({ id: "x", url: "https://h/p/ab", headers: { "X-S": "S" } }, { instanceRoot: inst, env: { S: "ab" } }).error === "credential in url"
    && buildSnapshot({ id: "x", url: "https://h/p/%2561b", headers: { "X-S": "S" } }, { instanceRoot: inst, env: { S: "ab" } }).error === "credential in url", "a credential value in the URL is refused however short, also percent-encoded twice");
}

// ── record store units (own temporary home, no server) ─────────────────────
{
  const uhome = join(root, "unit-home");
  const uinst = join(root, "unit-inst");
  mkdirSync(uhome, { recursive: true });
  mkdirSync(uinst, { recursive: true });
  const o = apprMod.openApprovals(uinst, { holder: "cli", home: uhome });
  const st = o.store;
  const fpA = "a".repeat(64), fpB = "b".repeat(64);
  const code = st.preview("one", fpA);
  ok(st.pendingFp("one", code) === fpA && st.pendingFp("two", code) === null && st.pendingFp("one", "0".repeat(64)) === null, "a confirmation code belongs to one source and one preview");
  st.approve("one", fpA);
  ok(st.pendingFp("one", code) === null, "a confirmation code is used up by the approval");
  st.revoke("one");
  ok(st.pendingFp("one", code) === null && st.mark("one") === null, "and stays used after a revocation (cannot bring the approval back)");
  const code2 = st.preview("one", fpB);
  st.approve("one", fpB);
  // a revocation that cannot be saved: memory revokes, the answer says so, and the next revoke saves it
  rmSync(st.paths.file, { force: true });
  mkdirSync(st.paths.file);
  const r1 = st.revoke("one");
  rmSync(st.paths.file, { recursive: true, force: true });
  const r2 = st.revoke("one");
  const onDisk = apprMod.parseState(readFileSync(st.paths.file, "utf8"));
  ok(!!code2 && r1.changed && !r1.persisted && st.mark("one") === null && r2.changed && r2.persisted && onDisk?.entries.get("one")?.state === "revoked", `an unsaved revocation is saved by the next revoke, which then reports it (${JSON.stringify([r1, r2])})`);
  st.close();
  // a live owner that is merely slow keeps its lock (no takeover by age)
  const up = apprMod.approvalsPaths(uinst, uhome);
  writeFileSync(up.lock, JSON.stringify({ pid: process.pid, nonce: "f".repeat(32), kind: "server" }));
  const old = new Date(Date.now() - 3600_000);
  utimesSync(up.lock, old, old);
  const busy = apprMod.openApprovals(uinst, { holder: "cli", home: uhome });
  ok(!busy.store && busy.busy?.pid === process.pid, "a lock whose owner is alive is never taken over, however old");
  const liveText = readFileSync(up.lock, "utf8");
  ok(readdirSync(up.dir).filter((f) => f.includes(".lock-claim")).length === 0 && liveText.includes("f".repeat(32)), "a live owner's lock stays in place, byte for byte, and no claim is left behind");
  rmSync(up.lock, { force: true });
  // a dead owner's lock, and a claim on it left by a claimant that died too: succeeded, both cleared, lock taken
  const deadPid = 2 ** 22 + 12345;
  const deadLock = JSON.stringify({ pid: deadPid, nonce: "d".repeat(32), kind: "server" });
  writeFileSync(up.lock, deadLock);
  writeFileSync(`${up.takeover}-${createHash("sha256").update(deadLock).digest("hex").slice(0, 16)}`, JSON.stringify({ pid: deadPid + 1, nonce: "c".repeat(32) }));
  const took = apprMod.openApprovals(uinst, { holder: "cli", home: uhome });
  ok(!!took.store && JSON.parse(readFileSync(up.lock, "utf8")).pid === process.pid && readdirSync(up.dir).filter((f) => f.includes(".lock-claim")).length === 0, "a dead owner's lock is taken over through a dead claimant's claim, and every claim file is cleared");
  // a key of the right length in characters but not in bytes is refused, not an error
  ok(took.store.keyMatches("é".repeat(32)) === false && took.store.keyMatches("0".repeat(32)) === false, "an approval key is compared as bytes (no error on a multi-byte key)");
  // a revocation that only drops a preview: a failed save is reported, and memory keeps the preview
  const codeP = took.store.preview("pv", "e".repeat(64));
  rmSync(took.store.paths.file, { force: true });
  mkdirSync(took.store.paths.file);
  const rp = took.store.revoke("pv");
  rmSync(took.store.paths.file, { recursive: true, force: true });
  ok(rp.persisted === false && took.store.pendingFp("pv", codeP) === "e".repeat(64) && feedsMod.revokeStep({ store: { revoke: () => rp, revokeMany: () => rp }, id: "pv" }).status === 500, `a revocation whose save failed is never answered as success (${JSON.stringify(rp)})`);
  took.store.close();
}
// ── request rules that need no server ──────────────────────────────────────
{
  const env = { V: "s3cr3t-val", K: "한글", D: "deep-val-1234" };
  const sb = (e) => buildSnapshot({ id: "x", ...e }, { instanceRoot: inst, env });
  ok(sb({ url: "https://example.com/%73%33cr3t-val%zz", headers: { "X-V": "V" } }).error === "credential in url", "a malformed escape elsewhere does not stop the credential check");
  // every character as %XX, then the "%" itself encoded again and again: 11 rounds to decode
  let deep = [..."deep-val-1234"].map((c) => "%" + c.charCodeAt(0).toString(16)).join("");
  for (let i = 0; i < 10; i++) deep = deep.replace(/%/g, "%25");
  ok(sb({ url: "https://example.com/" + deep, headers: { "X-D": "D" } }).error === "url encoded too deeply", `a URL encoded deeper than the limit is refused (${sb({ url: "https://example.com/" + deep, headers: { "X-D": "D" } }).error})`);
  ok(sb({ url: "https://example.com/p", headers: { "X-K": "K" } }).error === "invalid header value", "a header value Node cannot send (not Latin-1) is refused before any approval");
  for (const ca of ["\\\\host\\share\\ca.pem", "//host/share/ca.pem", "\\\\?\\C:\\ca.pem"]) ok(sb({ url: "https://example.com/p", ca }).error === "invalid ca", `a CA on a share or device path is refused without opening it (${ca})`);
  mkdirSync(join(inst, ".agent", "certs", "adir"), { recursive: true });
  writeFileSync(join(inst, ".agent", "certs", "big.pem"), "x".repeat(300 * 1024));
  ok(["CA file is not a regular file", "CA file unreadable"].includes(sb({ url: "https://example.com/p", ca: ".agent/certs/adir" }).error), "a CA path that is a folder is refused");
  ok(sb({ url: "https://example.com/p", ca: ".agent/certs/big.pem" }).error === "CA file too large", "a CA file over 256 KB is refused");
  ok(sb({ url: "https://example.com/p", ca: ".agent/certs/nope.pem" }).error === "CA file unreadable" && buildSnapshot({ id: "x", url: "https://example.com/p", ca: ".agent/certs/nope.pem" }, { instanceRoot: inst, env, skipCa: true }).error === undefined, "skipCa checks the CA path without opening the file");
  const d = feedsMod.describeSnapshot({ url: "https://h/", headers: [], caBytes: Buffer.from(""), caSha256: "0", caPath: "a\nFAKE LINE\u001b[2J" });
  ok(!/[\n\u001b]/.test(d.ca.path), "the CA path shown in the approval preview carries no control character");
  const roots = feedsMod.defaultTrustRoots();
  ok(roots === null || (Array.isArray(roots) && roots.length > 0), `without a CA file: built-in roots plus the system store when available (${roots === null ? "built-in only" : roots.length + " roots"})`);
  // answers are asked for uncompressed; a compressed one is refused with a fixed phrase
  let askedEnc = null;
  const gz = https.createServer({ cert: good.cert, key: good.key }, (req, res) => {
    askedEnc = req.headers["accept-encoding"];
    res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
    res.end(gzipSync(JSON.stringify({ schema: "vortex-now/1" })));
  });
  await new Promise((r) => gz.listen(0, "127.0.0.1", r));
  const gsnap = buildSnapshot({ id: "g", url: `https://127.0.0.1:${gz.address().port}/x`, ca: ".agent/certs/test-ca.pem" }, { instanceRoot: inst, env: {} });
  let gerr = null;
  try { await feedsMod.sendSnapshot(gsnap).promise; } catch (e) { gerr = feedsMod.feedErrorText(e); }
  ok(askedEnc === "identity" && gerr === "compressed answer", `uncompressed asked for, a compressed answer refused (${askedEnc}, ${gerr})`);
  gz.closeAllConnections?.();
  await new Promise((r) => gz.close(r));
}

// ── servers ─────────────────────────────────────────────────────────────────
const hits = []; // every HTTP request any fake server received
let seq = 0;
const pending = []; // held /slow responses
let tlsConnA = 0;
const nowDoc = (resources) => JSON.stringify({ schema: "vortex-now/1", generatedAt: new Date().toISOString(), resources, items: [] });
function handler(name) {
  return (req, res) => {
    hits.push({ srv: name, path: req.url, auth: req.headers.authorization, cid: req.headers["x-client-id"], host: req.headers.host, ka: req.headers["keep-alive"] });
    if (req.url === "/slow") { pending.push(res); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(nowDoc([{ id: `${req.url.split("/").pop()}-${++seq}` }]));
  };
}
const srvA = https.createServer({ cert: good.cert, key: good.key }, handler("A"));
srvA.on("connection", () => { tlsConnA++; });
const srvS = https.createServer({ cert: good.cert, key: good.key }, handler("S"));
const srvP = http.createServer(handler("P"));
for (const s of [srvA, srvS, srvP]) await new Promise((r, j) => { s.once("error", j); s.listen(0, "127.0.0.1", r); });
const A = srvA.address().port, S = srvS.address().port, P = srvP.address().port;
const count = (srv, prefix) => hits.filter((h) => h.srv === srv && h.path.startsWith(prefix)).length;

// ── instance config ─────────────────────────────────────────────────────────
const feed = (id, url, extra = {}) => ({ id, label: id, url, tokenEnv: "FEED_TOKEN", ca: ".agent/certs/test-ca.pem", ...extra });
const baseCfg = () => ({ dashboard: { now: {
  sources: [
    { id: "open", label: "open", url: `http://127.0.0.1:${P}/open` },
    { id: "littok", url: `https://127.0.0.1:${A}/ok/littok`, token: LITERAL },
    { id: "srcauth", url: `https://127.0.0.1:${A}/ok/srcauth`, tokenEnv: "FEED_TOKEN", ca: ".agent/certs/test-ca.pem" },
    { id: "badhdr", url: `https://127.0.0.1:${A}/ok/badhdr`, headers: { "X-Bad": "FEED_BADVAL" }, ca: ".agent/certs/test-ca.pem" },
    { id: "hdrmiss", url: `https://127.0.0.1:${A}/ok/hdrmiss`, headers: { "X-Need": "FEED_UNSET" }, ca: ".agent/certs/test-ca.pem" },
    { id: "dupe", url: `http://127.0.0.1:${P}/dupe-src` },
  ],
  feeds: [
    feed("alpha", `https://127.0.0.1:${A}/ok/alpha`, { headers: { "X-Client-Id": "FEED_CID", Host: "FEED_CID", "Keep-Alive": "FEED_UNSET", "bad name": "FEED_CID" } }),
    feed("beta", `https://localhost:${A}/ok/beta`, { headers: { "X-Client-Id": "FEED_CID" } }),
    feed("swap", `https://127.0.0.1:${S}/ok/swap`),
    feed("plain", `http://127.0.0.1:${P}/plain`),
    feed("tlsplain", `https://127.0.0.1:${P}/tlsplain`),
    feed("query", `https://127.0.0.1:${A}/ok/query?x=1`),
    feed("slow", `https://127.0.0.1:${A}/slow`),
    feed("dupe", `https://127.0.0.1:${A}/ok/dupe-feed`),
  ],
} } });
let cfg = baseCfg();
const writeCfg = (c = cfg) => writeFileSync(join(inst, ".agent", "vortex.json"), JSON.stringify(c, null, 2));
writeCfg();

// ── dashboard and CLI processes ─────────────────────────────────────────────
const baseEnv = () => {
  const e = { ...process.env, HOME: home, USERPROFILE: home, FEED_TOKEN: TOKEN, FEED_CID: CID, FEED_CID2: CID, FEED_BADVAL: BADVAL, FEED_UNSET: "", VORTEX_DASHBOARD_TEST_NOW_TTL_MS: "300", VORTEX_DASHBOARD_TEST_NO_USER_ENV: "1" };
  delete e.NODE_TLS_REJECT_UNAUTHORIZED;
  delete e.VORTEX_DASHBOARD_TEST_KEEP_INFLIGHT;
  return e;
};
const [PORT_DASH] = await freePorts(1);
let dash = null;
let dashOut = "";
async function startDash(extraEnv = {}) {
  dash = spawn(process.execPath, [fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url)), "--port", String(PORT_DASH), "--data-dir", join(inst, "data")], { stdio: ["ignore", "pipe", "pipe"], env: { ...baseEnv(), ...extraEnv } });
  children.push(dash);
  dash.stdout.on("data", (c) => { dashOut += c; });
  dash.stderr.on("data", (c) => { dashOut += c; });
  let own = false;
  for (let i = 0; i < 60 && !own; i++) { await sleep(250); own = (await ownStatus(PORT_DASH, dash)) === "own"; }
  failUnlessOwn(own, PORT_DASH, dash);
}
async function stopDash() {
  if (!dash) return;
  const gone = dash.exitCode !== null || dash.signalCode !== null ? Promise.resolve() : new Promise((r) => { dash.once("exit", r); setTimeout(r, 5000); });
  dash.kill();
  await gone;
  dash = null;
}
const getNow = async () => {
  const st = await ownStatus(PORT_DASH, dash);
  if (st !== "own") failUnlessOwn(false, PORT_DASH, dash);
  return (await fetch(`http://127.0.0.1:${PORT_DASH}/api/now`, { signal: AbortSignal.timeout(4000) })).json();
};
const meta = (doc, id) => doc.sources.find((s) => s.id === id);
const resOf = (doc, id) => doc.resources.filter((r) => r.id.startsWith(id + ":"));
async function until(pred, ms = 8000) {
  const end = Date.now() + ms;
  let d;
  while (Date.now() < end) { d = await getNow(); if (pred(d)) return d; await sleep(150); }
  return d;
}
const runner = join(root, "cli-runner.mjs");
writeFileSync(runner, [
  "const [modUrl, instanceRoot, port, ...args] = process.argv.slice(2);",
  "const { runFeedsCli } = await import(modUrl);",
  "process.exitCode = await runFeedsCli(args, { instanceRoot, port: Number(port), out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) });",
].join("\n"));
const allCliOut = [];
function cli(args, extraEnv = {}) {
  return new Promise((resolveP) => {
    const c = spawn(process.execPath, [runner, pathToFileURL(fileURLToPath(new URL("../dashboard/now-feeds.mjs", import.meta.url))).href, inst, String(PORT_DASH), ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...baseEnv(), ...extraEnv } });
    children.push(c);
    let out = "", err = "";
    c.stdout.on("data", (d) => { out += d; });
    c.stderr.on("data", (d) => { err += d; });
    const t = setTimeout(() => c.kill(), 30_000);
    c.on("exit", (code) => { clearTimeout(t); allCliOut.push(out, err); resolveP({ code, out, err }); });
  });
}
const confirmCode = (r) => (r.out.match(/--confirm ([0-9a-f]{64})/) || [])[1];
async function approve(id, extraEnv) {
  const p = await cli(["approve", id], extraEnv);
  const code = confirmCode(p);
  if (!code) return { preview: p, done: null };
  return { preview: p, done: await cli(["approve", id, "--confirm", code], extraEnv) };
}
const paths = apprMod.approvalsPaths(inst, home);
const readRecords = () => JSON.parse(readFileSync(paths.file, "utf8"));
// the approval routes want the key from the owner-only lock file (what the CLI reads)
const lockKey = () => { try { return JSON.parse(readFileSync(paths.lock, "utf8")).nonce; } catch { return ""; } };
const post = (path, body, headers = { "x-vortex-dashboard": "1", "content-type": "application/json", "x-vortex-approval-key": lockKey() }, method = "POST") =>
  fetch(`http://127.0.0.1:${PORT_DASH}${path}`, { method, headers, body: method === "POST" ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
// counts must not move for this long while a source is refused (several 300 ms refresh rounds)
const QUIET_MS = 1500;
async function stays(srv, prefix) { const c1 = count(srv, prefix); await sleep(QUIET_MS); return { c1, c2: count(srv, prefix) }; }

try {
  // ── phase 0: no authenticated source → the approval store is never opened ─
  {
    const plainHome = join(root, "home-plain");
    mkdirSync(plainHome, { recursive: true });
    writeCfg({ dashboard: { now: { sources: [{ id: "open", label: "open", url: `http://127.0.0.1:${P}/open` }] } } });
    await startDash({ HOME: plainHome, USERPROFILE: plainHome });
    const d0 = await until((d) => meta(d, "open")?.ok === true);
    await sleep(QUIET_MS);
    await getNow();
    ok(meta(d0, "open")?.ok === true && !existsSync(join(plainHome, ".vortex")), "a dashboard without authenticated sources creates no approval files or lock in the home folder");
    const nk = await post("/api/now/feeds/approve", { id: "open" }, { "x-vortex-dashboard": "1", "content-type": "application/json" });
    ok(nk.status === 401 && !existsSync(join(plainHome, ".vortex")), `an approval request without a key is refused before any file is made (${nk.status})`);
    await stopDash();
    writeCfg();
  }

  // ── phase 1: dashboard running ──────────────────────────────────────────
  await startDash();
  let doc = await until((d) => ["alpha", "plain", "query", "littok", "badhdr", "hdrmiss", "open"].every((id) => meta(d, id) && meta(d, id).error !== "no report yet"));
  await sleep(QUIET_MS);
  doc = await getNow();
  ok(meta(doc, "alpha")?.error === "not approved" && meta(doc, "alpha")?.auth === true && meta(doc, "alpha")?.approval === null, `unapproved feed refused (error=${meta(doc, "alpha")?.error})`);
  ok(count("A", "/ok/") === 0 && count("A", "/slow") === 0, `no request reached the TLS server before any approval (${count("A", "/")})`);
  ok(meta(doc, "plain")?.error === "https required" && count("P", "/plain") === 0, `plaintext feed refused, 0 requests (error=${meta(doc, "plain")?.error})`);
  ok(meta(doc, "query")?.error === "query in url", `query refused (error=${meta(doc, "query")?.error})`);
  ok(meta(doc, "littok")?.error === "token in config is never sent" && count("A", "/ok/littok") === 0, `literal token never sent (error=${meta(doc, "littok")?.error})`);
  ok(meta(doc, "badhdr")?.error === "invalid header value" && meta(doc, "hdrmiss")?.error === "missing env FEED_UNSET", `header value problems are fixed phrases (${meta(doc, "badhdr")?.error}, ${meta(doc, "hdrmiss")?.error})`);
  ok(meta(doc, "srcauth")?.error === "not approved", "a credentialed `sources` entry needs approval too");
  ok(doc.sources.filter((s) => s.id === "dupe").length === 1 && meta(doc, "dupe")?.error === "duplicate id" && count("P", "/dupe") === 0 && count("A", "/ok/dupe") === 0, "a duplicate id is shown once as refused, nothing fetched");
  ok(meta(doc, "open")?.ok === true && count("P", "/open") > 0, "a credential-free source works as before (no approval, http allowed)");

  // approval preview: TLS only, nothing sent
  const tls0 = tlsConnA;
  const pv = await cli(["approve", "alpha"]);
  ok(pv.code === 0 && pv.out.includes(`https://127.0.0.1:${A}/ok/alpha`) && pv.out.includes("Authorization (value from $FEED_TOKEN)") && pv.out.includes("X-Client-Id (value from $FEED_CID)"), "preview shows destination, header names and variable names");
  ok(pv.out.includes(".agent/certs/test-ca.pem") && /sha256 [0-9a-f]{64}/.test(pv.out) && pv.out.includes("certificate for localhost") && pv.out.includes("issued by vortex feeds test CA"), "preview shows the CA file fingerprint and the server certificate seen over TLS");
  ok(!!confirmCode(pv) && tlsConnA > tls0 && count("A", "/ok/alpha") === 0, `preview made a TLS connection only (${tlsConnA - tls0} TLS, ${count("A", "/ok/alpha")} HTTP)`);
  const dn = await cli(["approve", "alpha", "--confirm", confirmCode(pv)]);
  ok(dn.code === 0 && /approved "alpha"/.test(dn.out), `confirm records the approval (${dn.out.trim() || dn.err.trim()})`);
  doc = await until((d) => resOf(d, "alpha").length > 0);
  const markAlpha = meta(doc, "alpha")?.approval;
  ok(meta(doc, "alpha")?.ok === true && /^[0-9a-f]{32}:\d+$/.test(markAlpha || ""), `approved feed fetched, /api/now carries its approval mark (${markAlpha})`);
  const h = hits.filter((x) => x.path === "/ok/alpha").at(-1);
  ok(h?.auth === "Bearer " + TOKEN && h?.cid === CID && h?.host === `127.0.0.1:${A}` && h?.ka === undefined, "headers come from the named variables; Host never overridden; denied names not sent");
  const recText = readFileSync(paths.file, "utf8");
  ok(!SECRETS.some((s) => recText.includes(s)) && !recText.includes(`127.0.0.1:${A}`), "the record file holds no credential value and no URL");
  const lk = JSON.parse(readFileSync(paths.lock, "utf8"));
  ok(lk.pid === dash.pid && lk.kind === "server" && lk.port === PORT_DASH, `the running server holds the records' lock and names its port (${JSON.stringify({ pid: lk.pid, kind: lk.kind, port: lk.port })})`);

  // preview, then a change before confirming → nothing recorded, nothing sent
  const pvb = await cli(["approve", "beta"]);
  cfg.dashboard.now.feeds.find((f) => f.id === "beta").headers = { "X-Client-Id": "FEED_CID2" };
  writeCfg();
  const cfb = await cli(["approve", "beta", "--confirm", confirmCode(pvb)]);
  ok(pvb.code === 0 && cfb.code === 1 && cfb.err.includes("changed since preview"), `a snapshot that changed between preview and confirm is not approved (${cfb.err.trim()})`);
  await sleep(QUIET_MS);
  ok(count("A", "/ok/beta") === 0, "and nothing was sent to it");
  cfg = baseCfg(); writeCfg();

  // after approval: any change of URL, header name, variable name or CA bytes stops new sends
  const changes = [
    ["url", (c) => { c.dashboard.now.feeds[0].url = `https://127.0.0.1:${A}/ok/alpha2`; }, "/ok/alpha2"],
    ["header name", (c) => { c.dashboard.now.feeds[0].headers = { "X-Client-Key": "FEED_CID" }; }, "/ok/alpha"],
    ["variable name", (c) => { c.dashboard.now.feeds[0].headers = { "X-Client-Id": "FEED_CID2", Host: "FEED_CID", "Keep-Alive": "FEED_UNSET", "bad name": "FEED_CID" }; }, "/ok/alpha"],
    ["CA bytes", null, "/ok/alpha"],
  ];
  for (const [what, mutate, prefix] of changes) {
    cfg = baseCfg();
    if (mutate) mutate(cfg); else writeFileSync(caFile, ca.cert + "\n");
    writeCfg();
    doc = await until((d) => meta(d, "alpha")?.error === "changed since approval");
    const { c1, c2 } = await stays("A", prefix);
    ok(meta(doc, "alpha")?.error === "changed since approval" && resOf(doc, "alpha").length === 0 && c1 === c2, `${what} changed after approval: refused, data gone, 0 new requests (${meta(doc, "alpha")?.error}, ${c1}->${c2})`);
    writeFileSync(caFile, ca.cert);
    cfg = baseCfg(); writeCfg();
    const before = count("A", "/ok/alpha");
    doc = await until((d) => meta(d, "alpha")?.ok === true && count("A", "/ok/alpha") > before);
    ok(meta(doc, "alpha")?.ok === true, `back to the approved snapshot after the ${what} change: sending again`);
  }

  // configuration unreadable: no new authenticated sends, credential-free sources keep their last list
  writeFileSync(join(inst, ".agent", "vortex.json"), "{ half written");
  doc = await until((d) => meta(d, "alpha")?.error === "config unreadable");
  const openBefore = count("P", "/open");
  const ro = await stays("A", "/ok/");
  doc = await getNow();
  ok(meta(doc, "alpha")?.error === "config unreadable" && resOf(doc, "alpha").length === 0 && ro.c1 === ro.c2, `config unreadable: authenticated sources stop (${ro.c1}->${ro.c2}) and show nothing`);
  ok(count("P", "/open") > openBefore && meta(doc, "open")?.ok === true, "a credential-free source keeps refreshing from the last applied list");
  const cu = await cli(["approve", "alpha"]);
  ok(cu.code === 1 && cu.err.includes("config unreadable"), "no approval while the config cannot be read");
  writeCfg();
  const beforeRe = count("A", "/ok/alpha");
  doc = await until((d) => meta(d, "alpha")?.ok === true && count("A", "/ok/alpha") > beforeRe);
  ok(meta(doc, "alpha")?.ok === true, "config readable again: approval re-checked, sending resumes");

  // endpoint protections
  ok((await post("/api/now/feeds/revoke", { id: "alpha" }, { "content-type": "application/json" })).status === 403, "approval routes need the dashboard header");
  ok((await post("/api/now/feeds/revoke", { id: "alpha" }, { "x-vortex-dashboard": "1", origin: "http://evil.example" })).status === 403, "approval routes refuse a foreign origin");
  ok((await post("/api/now/feeds/revoke", undefined, {}, "GET")).status === 405, "approval routes are POST only");
  ok((await post("/api/now/feeds/approve", { id: "../x" })).status === 400, "approval routes check the id");
  const noKey = await post("/api/now/feeds/revoke", { id: "alpha" }, { "x-vortex-dashboard": "1", "content-type": "application/json" });
  const badKey = await post("/api/now/feeds/approve", { id: "alpha" }, { "x-vortex-dashboard": "1", "content-type": "application/json", "x-vortex-approval-key": "0".repeat(32) });
  doc = await getNow();
  ok(noKey.status === 401 && badKey.status === 401 && meta(doc, "alpha")?.ok === true, "without the key from the owner-only lock file, the routes refuse (another account cannot revoke or approve)");

  // a server that lost its lock (another holder now) stops at once and shows nothing it fetched under approvals
  const realLock = readFileSync(paths.lock, "utf8");
  writeFileSync(paths.lock, JSON.stringify({ pid: process.pid, nonce: "e".repeat(32), kind: "cli" }));
  doc = await getNow();
  const lostA = meta(doc, "alpha");
  const lostSt = await stays("A", "/ok/");
  ok(resOf(doc, "alpha").length === 0 && lostA?.ok === false && lostSt.c1 === lostSt.c2, `lock lost: no data in the next answer, no request after (${lostA?.error}, ${lostSt.c1}->${lostSt.c2})`);
  rmSync(paths.lock, { force: true });
  const beforeBack = count("A", "/ok/alpha");
  doc = await until((d) => meta(d, "alpha")?.ok === true && count("A", "/ok/alpha") > beforeBack, 15_000);
  ok(meta(doc, "alpha")?.ok === true && readFileSync(paths.lock, "utf8") !== realLock, "the server takes the records again (new lock) and resumes");
  const dupA = await cli(["approve", "dupe"]);
  ok(dupA.code === 1 && dupA.err.includes("duplicate id") && count("A", "/ok/dupe") === 0, "the CLI cannot approve a duplicate id");

  // certificate checked on every send: another CA, then a wrong name → 0 HTTP requests reach the server
  const sw = await approve("swap");
  doc = await until((d) => resOf(d, "swap").length > 0);
  ok(sw.done?.code === 0 && meta(doc, "swap")?.ok === true, "swap approved and fetched with the right certificate");
  srvS.setSecureContext({ cert: foreign.cert, key: foreign.key });
  doc = await until((d) => meta(d, "swap")?.error === "certificate not trusted");
  let st = await stays("S", "/ok/swap");
  ok(meta(doc, "swap")?.error === "certificate not trusted" && st.c1 === st.c2, `server certificate from another CA: request not sent (${meta(doc, "swap")?.error}, ${st.c1}->${st.c2})`);
  srvS.setSecureContext({ cert: wrongName.cert, key: wrongName.key });
  doc = await until((d) => meta(d, "swap")?.error === "certificate name mismatch");
  st = await stays("S", "/ok/swap");
  ok(meta(doc, "swap")?.error === "certificate name mismatch" && st.c1 === st.c2, `certificate for another name: request not sent (${meta(doc, "swap")?.error}, ${st.c1}->${st.c2})`);
  const tp = await cli(["approve", "tlsplain"]);
  ok(tp.code === 1 && tp.err.includes("TLS check failed") && count("P", "/tlsplain") === 0, `https to a plaintext server: the TLS check fails, no approval, 0 requests (${tp.err.trim().split("\n")[0]})`);

  // revocation: once the CLI says revoked, /api/now has nothing of it and nothing more is sent
  const rv = await cli(["revoke", "alpha"]);
  doc = await getNow();
  ok(rv.code === 0 && /revoked "alpha"/.test(rv.out) && resOf(doc, "alpha").length === 0 && meta(doc, "alpha")?.revoked === true && meta(doc, "alpha")?.error === "revoked", `right after the revoke returns, /api/now holds none of its data (${meta(doc, "alpha")?.error})`);
  st = await stays("A", "/ok/alpha");
  ok(st.c1 === st.c2, `no request after revocation (${st.c1}->${st.c2})`);
  const rv2 = await cli(["revoke", "alpha"]);
  ok(rv2.code === 0 && rv2.out.includes("was not approved"), "revoking twice is harmless");

  // a request in flight at revocation is cut, and its late answer is never shown
  const sl = await approve("slow");
  for (let i = 0; i < 40 && pending.length === 0; i++) await sleep(100);
  const held = pending.shift();
  let closedEarly = false;
  held?.on("close", () => { closedEarly = true; });
  await cli(["revoke", "slow"]);
  await sleep(300);
  try { held.writeHead(200, { "content-type": "application/json" }); held.end(nowDoc([{ id: "late" }])); } catch { /* already closed */ }
  await sleep(QUIET_MS);
  doc = await getNow();
  ok(sl.done?.code === 0 && !!held && !resOf(doc, "slow").length && meta(doc, "slow")?.revoked === true, "a late answer to a request sent before revocation is not shown");
  ok(closedEarly, "the request in flight was cut at revocation");

  // concurrent changes while the server runs: none lost
  const pa = await cli(["approve", "alpha"]);
  const ps = await cli(["approve", "srcauth"]);
  const c0 = readRecords().counter;
  const [ra, rs] = await Promise.all([cli(["approve", "alpha", "--confirm", confirmCode(pa)]), cli(["approve", "srcauth", "--confirm", confirmCode(ps)])]);
  let rec = readRecords();
  ok(ra.code === 0 && rs.code === 0 && rec.counter === c0 + 2 && rec.entries.alpha?.state === "approved" && rec.entries.srcauth?.state === "approved" && rec.entries.alpha.counter !== rec.entries.srcauth.counter, `two approvals at once (server running): both recorded, counter +2 (${c0}->${rec.counter})`);
  const [x1, x2] = await Promise.all([cli(["revoke", "alpha"]), cli(["revoke", "srcauth"])]);
  rec = readRecords();
  ok(x1.code === 0 && x2.code === 0 && rec.counter === c0 + 4 && rec.entries.alpha.state === "revoked" && rec.entries.srcauth.state === "revoked", `two revocations at once (server running): both recorded (${rec.counter})`);

  // owner-only permissions on the records
  if (process.platform === "win32") {
    const sid = (execFileSync("whoami", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }).match(/"(S-1-[0-9-]+)"/) || [])[1];
    // Windows PowerShell 5.1 on purpose; a PSModulePath inherited from PowerShell 7 breaks its module loading
    const psEnv = { ...process.env };
    delete psEnv.PSModulePath;
    const ps1 = (p) => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `$a = Get-Acl -LiteralPath '${p.replace(/'/g, "''")}'; Write-Output ('protected=' + $a.AreAccessRulesProtected); foreach ($r in $a.Access) { Write-Output ($r.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value + '|' + $r.AccessControlType) }`],
      { encoding: "utf8", timeout: 30_000, env: psEnv }).trim().split(/\r?\n/);
    const d = ps1(paths.dir), f = ps1(paths.file);
    const sids = (lines) => lines.filter((l) => l.includes("|")).map((l) => l.split("|")[0]);
    ok(d[0] === "protected=True" && sids(d).length >= 1 && sids(d).every((s) => s === sid), `records folder: inheritance removed, only the current user (${d.join("; ")})`);
    ok(sids(f).length >= 1 && sids(f).every((s) => s === sid), `record file: only the current user (${f.join("; ")})`);
  } else {
    ok((statSync(paths.dir).mode & 0o777) === 0o700 && (statSync(paths.file).mode & 0o777) === 0o600, "records folder 0700, file 0600");
  }

  // ── phase 2: check 2 on its own (the in-flight request is NOT cut: test hook) ──
  await stopDash();
  pending.splice(0).forEach((r) => { try { r.destroy(); } catch { /* gone */ } });
  await startDash({ VORTEX_DASHBOARD_TEST_KEEP_INFLIGHT: "1" });
  const a2 = await approve("slow");
  for (let i = 0; i < 40 && pending.length === 0; i++) await sleep(100);
  const oldReq = pending.shift();
  // revoke, preview and re-approve back to back while the old request still waits
  const r1 = await post("/api/now/feeds/revoke", { id: "slow" });
  const pv2 = (await post("/api/now/feeds/approve", { id: "slow" })).body;
  const r2 = await post("/api/now/feeds/approve", { id: "slow", confirm: pv2?.confirm });
  const reuse = await post("/api/now/feeds/approve", { id: "slow", confirm: pv2?.confirm });
  ok(reuse.status === 409 && /used/.test(reuse.body?.error || ""), `a confirmation code works once (${reuse.body?.error})`);
  ok(a2.done?.code === 0 && !!oldReq && r1.body?.revoked === true && r2.body?.approved === true && r2.body.approval !== a2.done?.out.match(/approval ([0-9a-f:]+)/)?.[1], "revoked and re-approved while an old request was in flight (new mark)");
  oldReq.writeHead(200, { "content-type": "application/json" });
  oldReq.end(nowDoc([{ id: "late-old" }]));
  let sawOld = false;
  for (let i = 0; i < 10; i++) { doc = await getNow(); if (resOf(doc, "slow").some((r) => r.id === "slow:late-old")) sawOld = true; await sleep(150); }
  ok(!sawOld, "the old request's answer (earlier approval mark) is dropped at the cache, even after re-approval");
  for (let i = 0; i < 40 && pending.length === 0; i++) await sleep(100);
  const newReq = pending.shift();
  newReq?.writeHead(200, { "content-type": "application/json" });
  newReq?.end(nowDoc([{ id: "fresh" }]));
  doc = await until((d) => resOf(d, "slow").some((r) => r.id === "slow:fresh"));
  ok(resOf(doc, "slow").some((r) => r.id === "slow:fresh") && meta(doc, "slow")?.approval === r2.body?.approval, "the request made under the new approval is shown");
  await post("/api/now/feeds/revoke", { id: "slow" });

  // ── phase 3: the server's own environment differs from the approved snapshot ──
  const pa3 = await cli(["approve", "alpha"]);
  await cli(["approve", "alpha", "--confirm", confirmCode(pa3)]);
  doc = await until((d) => meta(d, "alpha")?.ok === true);
  await stopDash();
  await startDash({ FEED_TOKEN: "OTHER-EEEE5555-token" });
  let before3 = count("A", "/ok/alpha");
  doc = await until((d) => meta(d, "alpha")?.error === "changed since approval");
  st = await stays("A", "/ok/alpha");
  ok(meta(doc, "alpha")?.error === "changed since approval" && count("A", "/ok/alpha") === before3, `a different credential value in the server's environment is not sent (${meta(doc, "alpha")?.error})`);
  await stopDash();
  await startDash({ NODE_TLS_REJECT_UNAUTHORIZED: "0" });
  before3 = count("A", "/ok/");
  doc = await until((d) => meta(d, "alpha")?.error === "TLS verification disabled");
  st = await stays("A", "/ok/");
  ok(meta(doc, "alpha")?.error === "TLS verification disabled" && count("A", "/ok/") === before3, "TLS verification switched off process-wide: nothing authenticated is sent");
  // every authenticated source was refused before any approval decision, so this server has not opened the
  // records yet; the first approval request makes it take them (the stale key is refused), then the CLI asks it
  const firstAsk = await post("/api/now/feeds/approve", { id: "beta" });
  ok(firstAsk.status === 401, `a server that never needed the approval records takes them on the first approval request (${firstAsk.status})`);
  const tlsOff = await cli(["approve", "beta"]);
  ok(tlsOff.code === 1 && tlsOff.err.includes("TLS verification disabled"), "and nothing can be approved");
  await stopDash();

  // ── phase 4: no server — the CLI changes the records under the lock ──
  ok(existsSync(paths.lock), "a killed server leaves its lock behind (taken over below)");
  // something else answers on the dashboard's configured port, claiming this instance's data folder: the command
  // never believes it and never hands it a key (no lock holder = it changes the records itself)
  let impostorPosts = 0, impostorKey = false;
  const impostor = http.createServer((req, res) => {
    if (req.method === "POST") { impostorPosts++; if (req.headers["x-vortex-approval-key"]) impostorKey = true; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.method === "POST" ? { revoked: true, id: "srcauth" } : { server: { dataDir: join(inst, "data"), pid: 1 } }));
  });
  await new Promise((r, j) => { impostor.once("error", j); impostor.listen(PORT_DASH, "127.0.0.1", r); });
  const imp = await cli(["revoke", "srcauth"]);
  impostor.closeAllConnections?.();
  await new Promise((r) => impostor.close(r));
  ok(impostorPosts === 0 && !impostorKey && imp.code === 0, `another service on the configured port is never asked or given the key (${impostorPosts} posts, ${imp.out.trim() || imp.err.trim()})`);
  const d1 = await approve("beta");
  ok(d1.preview.code === 0 && d1.done?.code === 0, `approve without a server (stale lock taken over) (${d1.done?.out.trim() || d1.preview.err.trim()})`);
  ok(!existsSync(paths.lock), "the CLI releases the lock when done");
  const pvEnv = await cli(["approve", "srcauth"]);
  const cfEnv = await cli(["approve", "srcauth", "--confirm", confirmCode(pvEnv)], { FEED_TOKEN: "OTHER-EEEE5555-token" });
  ok(cfEnv.code === 1 && cfEnv.err.includes("changed since preview"), "a variable value changed between preview and confirm: not approved");
  const pq = await cli(["approve", "srcauth"]);
  const c4 = readRecords().counter;
  const [q1, q2] = await Promise.all([cli(["approve", "srcauth", "--confirm", confirmCode(pq)]), cli(["revoke", "beta"])]);
  rec = readRecords();
  ok(q1.code === 0 && q2.code === 0 && rec.counter === c4 + 2 && rec.entries.srcauth.state === "approved" && rec.entries.beta.state === "revoked", `approval and revocation at once without a server: both recorded (${c4}->${rec.counter})`);
  writeFileSync(paths.lock, JSON.stringify({ pid: process.pid, nonce: "x".repeat(32), kind: "cli" }));
  const busy = await cli(["revoke", "srcauth"]);
  ok(busy.code === 1 && busy.err.includes("busy"), "a live lock holder makes the CLI wait, then give up without changing anything");
  rmSync(paths.lock, { force: true });

  // ── phase 5: a broken record file gets a new epoch; nothing old becomes valid ──
  const pa5 = await cli(["approve", "alpha"]);
  await cli(["approve", "alpha", "--confirm", confirmCode(pa5)]);
  const oldRec = readRecords();
  const oldMark = `${oldRec.epoch}:${oldRec.entries.alpha.counter}`;
  writeFileSync(paths.file, "{ broken");
  await startDash();
  const before5 = count("A", "/ok/alpha");
  doc = await until((d) => meta(d, "alpha")?.error === "not approved");
  st = await stays("A", "/ok/alpha");
  ok(meta(doc, "alpha")?.error === "not approved" && count("A", "/ok/alpha") === before5, "after the record file broke: approvals are gone, nothing sent");
  const pa6 = await cli(["approve", "alpha"]);
  await cli(["approve", "alpha", "--confirm", confirmCode(pa6)]);
  doc = await until((d) => meta(d, "alpha")?.ok === true);
  const newRec = readRecords();
  ok(newRec.epoch !== oldRec.epoch && meta(doc, "alpha")?.approval !== oldMark && meta(doc, "alpha")?.approval?.startsWith(newRec.epoch + ":"), `new epoch, so the old mark can never match (${oldMark.slice(0, 8)}… → ${meta(doc, "alpha")?.approval?.slice(0, 8)}…)`);
  await stopDash();

  // ── no secret anywhere it could leak ──
  const everything = [dashOut, ...allCliOut, JSON.stringify(doc), readFileSync(paths.file, "utf8")].join("\n");
  ok(!SECRETS.some((s) => everything.includes(s)), "no credential value in /api/now, CLI output, server output or the record file");
} finally {
  await stopDash();
  for (const r of pending) { try { r.destroy(); } catch { /* gone */ } }
  for (const s of [srvA, srvS, srvP]) { s.closeAllConnections?.(); await new Promise((r) => s.close(r)); }
  try { rmSync(root, { recursive: true, force: true }); } catch { /* a child may still release files */ }
}
