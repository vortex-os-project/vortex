// Dashboard "running now": end-to-end checks of /api/now against a temporary instance and local fake sources.
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import { visibleCodexItems, linuxStartToken } from "../dashboard/procs.mjs";
import http from "node:http";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createCodexBoard } from "../dashboard/now-codex.mjs";
import { openSync, utimesSync, readFileSync, rmSync, mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freePorts, listenEphemeral, cleanupOnExit, ownStatus, isOwnServer, failUnlessOwn } from "./lib/free-port.mjs";

const root = mkdtempSync(join(tmpdir(), "vx-nowsrv-"));
mkdirSync(join(root, ".agent"), { recursive: true });
mkdirSync(join(root, "data", "_indexes", "now", "sessions"), { recursive: true });
const { server: srcServer, port: PORT_SRC } = await listenEphemeral();
const [PORT_DASH] = await freePorts(1);
const children = [];
cleanupOnExit({ children, dirs: [root] });
writeFileSync(join(root, ".agent", "vortex.json"), JSON.stringify({ dashboard: { now: { sources: [
  { id: "huge", label: "huge", url: `http://127.0.0.1:${PORT_SRC}/huge` },
  { id: "slots", label: "slots", url: `http://127.0.0.1:${PORT_SRC}/slots` },
  // a source with credentials over plain http is refused before anything is sent (dashboard-now-feeds.test.mjs
  // covers the authenticated path); the refusal must not quote the token
  { id: "badtok", label: "badtok", url: `http://127.0.0.1:${PORT_SRC}/slots`, token: "abc" + String.fromCharCode(10) + "SECRETVALUE" },
  { id: "moved", label: "moved", url: `http://127.0.0.1:${PORT_SRC}/slots` },
  { id: "objid", label: "objid", url: `http://127.0.0.1:${PORT_SRC}/objid` },
  { id: "hdr", label: "hdr", url: `http://127.0.0.1:${PORT_SRC}/hdr`, headers: { "CF-Access-Client-Id": "NOW_TEST_CFID" } },
  { id: "rich", label: "rich", url: `http://127.0.0.1:${PORT_SRC}/rich` },
] } } }));
const t0 = Date.now() - 60_000;
const iso = (ms) => new Date(ms).toISOString();
const transcript = join(root, "t.jsonl");
const lines = [
  // the session's model and effort come from its last assistant record
  { type: "assistant", effort: "high", timestamp: iso(t0), message: { model: "claude-opus-5-5", role: "assistant", content: "x" } },
  // quoted inside a user message → must be ignored
  { type: "user", timestamp: iso(t0 + 20_000), message: { role: "user", content: "<task-notification><task-id>quoted1</task-id><status>completed</status></task-notification>" } },
  // the harness's own queue record → counts
  { type: "queue-operation", operation: "enqueue", timestamp: iso(t0 + 20_000), content: "<task-notification>\n<task-id>real1</task-id>\n<status>completed</status>\n</task-notification>" },
  { type: "queue-operation", operation: "enqueue", timestamp: iso(t0 + 30_000), content: "<task-notification>\n<task-id>failedThenDone</task-id>\n<status>failed</status>\n</task-notification>" },
  { type: "queue-operation", operation: "enqueue", timestamp: iso(t0 + 30_000), content: "<task-notification>\n<task-id>onlyDone</task-id>\n<status>failed</status>\n</task-notification>" },
  { type: "queue-operation", operation: "enqueue", timestamp: iso(t0 + 30_000), content: "<task-notification>\n<task-id>resumedDone</task-id>\n<status>failed</status>\n</task-notification>" },
  // an old notice for a task the board updated later (resumed sub-agent) → must not win
  { type: "queue-operation", operation: "enqueue", timestamp: iso(t0 + 1_000), content: "<task-notification>\n<task-id>resumed1</task-id>\n<status>completed</status>\n</task-notification>" },
  // a background sub-agent whose PostToolUse was lost: the board only has its "tu:<tool_use_id>"
  // placeholder; the notice names the launching call in <tool-use-id> → the placeholder closes
  { type: "queue-operation", operation: "enqueue", timestamp: iso(t0 + 30_000), content: "<task-notification>\n<task-id>aLostAgent</task-id>\n<tool-use-id>toolu_lostPost</tool-use-id>\n<status>completed</status>\n</task-notification>" },
  { type: "queue-operation", operation: "enqueue", timestamp: iso(t0 + 30_000), content: "<task-notification>\n<task-id>aLostAlone</task-id>\n<tool-use-id>toolu_lostAlone</tool-use-id>\n<status>completed</status>\n</task-notification>" },
];
writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
// a sub-agent's own transcript sits at <session>/subagents/agent-<id>.jsonl
mkdirSync(join(root, "t", "subagents"), { recursive: true });
writeFileSync(join(root, "t", "subagents", "agent-resumed1.jsonl"), JSON.stringify({ type: "assistant", effort: "medium", message: { model: "claude-sonnet-5-5", role: "assistant", content: "x" } }) + "\n");
const task = (id, type, updatedMs) => ({ id, type, title: id, status: "running", startedAt: iso(t0), updatedAt: iso(updatedMs) });
writeFileSync(join(root, "data", "_indexes", "now", "sessions", "s1.json"), JSON.stringify({
  v: 1, host: "claude-code", sessionId: "sess-live", project: "p", cwd: "p", transcriptPath: transcript,
  state: "working", since: iso(t0), updatedAt: iso(Date.now()), tasks: {
    quoted1: task("quoted1", "shell", t0), real1: task("real1", "shell", t0), resumed1: task("resumed1", "subagent", t0 + 5_000),
    oldDone: { ...task("oldDone", "shell", Date.now() - 20 * 60_000), status: "done", endedAt: iso(Date.now() - 20 * 60_000) },
    late1: task("late1", "shell", t0),
    "tu:toolu_lostPost": task("tu:toolu_lostPost", "subagent", t0),
    "tu:toolu_stillRunning": task("tu:toolu_stillRunning", "subagent", t0),
    // closed as done by a snapshot AFTER it had failed (failure notice at t0+30s, last seen running t0+10s)
    failedThenDone: { ...task("failedThenDone", "shell", t0 + 40_000), status: "done", endedAt: iso(t0 + 40_000), lastRunningAt: iso(t0 + 10_000) },
    // resumed sub-agent: an old failure notice (t0+30s) predates its last run (t0+50s) → stays done
    resumedDone: { ...task("resumedDone", "subagent", t0 + 55_000), status: "done", endedAt: iso(t0 + 55_000), lastRunningAt: iso(t0 + 50_000) },
    newDone: { ...task("newDone", "shell", Date.now() - 2 * 60_000), status: "done", endedAt: iso(Date.now() - 2 * 60_000) },
  }, ended: {}, at: {},
}));
writeFileSync(join(root, "data", "_indexes", "now", "sessions", "s3.json"), JSON.stringify({
  v: 1, host: "claude-code", sessionId: "sess-closed", project: "p", cwd: "p", transcriptPath: transcript,
  state: "idle", since: iso(t0), updatedAt: iso(Date.now()), tasks: {
    onlyDone: { id: "onlyDone", type: "shell", title: "onlyDone", status: "done", startedAt: iso(t0), updatedAt: iso(t0 + 40_000), endedAt: iso(t0 + 40_000), lastRunningAt: iso(t0 + 10_000) },
  }, ended: {}, at: {},
}));
// only a lost-PostToolUse placeholder is left on this board: notices are still read for it
writeFileSync(join(root, "data", "_indexes", "now", "sessions", "s4.json"), JSON.stringify({
  v: 1, host: "claude-code", sessionId: "sess-orphan", project: "p", cwd: "p", transcriptPath: transcript,
  state: "working", since: iso(t0), updatedAt: iso(Date.now()), tasks: {
    "tu:toolu_lostAlone": { id: "tu:toolu_lostAlone", type: "subagent", title: "alone", status: "running", startedAt: iso(t0), updatedAt: iso(t0) },
  }, ended: {}, at: {},
}));
writeFileSync(join(root, "data", "_indexes", "now", "sessions", "s2.json"), JSON.stringify({
  v: 1, host: "claude-code", sessionId: "sess-ended", project: "p", cwd: "p", state: "ended", since: iso(t0), updatedAt: iso(Date.now()), tasks: {}, ended: {}, at: {},
}));
// end-of-turn safety net: a "working" board whose transcript's last conversation record is a
// turn end written AFTER the board went working shows idle ("waiting"); an older turn end does not
const turnT = join(root, "turn.jsonl");
const nowMs0 = Date.now();
writeFileSync(turnT, [
  { type: "user", timestamp: iso(nowMs0 - 60_000), message: { role: "user", content: "q" } },
  { type: "assistant", timestamp: iso(nowMs0 - 50_000), message: { content: "a" } },
  { type: "system", subtype: "stop_hook_summary", timestamp: iso(nowMs0 - 31_000) },
  { type: "system", subtype: "turn_duration", timestamp: iso(nowMs0 - 30_000) },
  { type: "queue-operation", operation: "dequeue", timestamp: iso(nowMs0 - 29_000) },
].map((l) => JSON.stringify(l)).join("\n") + "\n");
const workingBoard = (sessionId, transcriptPath, at) => JSON.stringify({
  v: 1, host: "claude-code", sessionId, project: "p", cwd: "p", transcriptPath,
  state: "working", since: iso(nowMs0 - 120_000), updatedAt: iso(nowMs0), tasks: {}, ended: {}, at,
});
const boards = join(root, "data", "_indexes", "now", "sessions");
writeFileSync(join(boards, "t1.json"), workingBoard("turnendA", turnT, { state: nowMs0 - 40_000 }));
writeFileSync(join(boards, "t2.json"), workingBoard("turnendB", turnT, { state: nowMs0 - 20_000 }));
// the Claude Code process recorded on the board (hostPid + hostStart): a window closed mid-turn leaves the
// board "working" with no SessionEnd. Gone pid -> hidden at once; the pid held by another process (another
// start time) -> hidden; the recorded process itself -> shown; no fields -> the time rules as before (s1).
const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
const ownStart = process.platform === "linux" ? linuxStartToken(process.pid) : process.platform === "win32"
  ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${process.pid}").CreationDate.ToFileTimeUtc().ToString()`], { encoding: "utf8" }).trim()
  : execFileSync("ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).trim().split(/\s+/).join(" ");
const hostBoard = (sessionId, hostPid, hostStart) => JSON.stringify({ ...JSON.parse(workingBoard(sessionId, turnT, { state: nowMs0 }) ), hostPid, hostStart,
  tasks: { ["sub-" + sessionId]: { id: "sub-" + sessionId, type: "subagent", title: "s", status: "running", startedAt: iso(nowMs0), updatedAt: iso(nowMs0) } } });
// a start token in THIS platform's form that is not our own (another form reads "unknown": a board from another system)
const otherStart = process.platform === "win32" ? "132000000000000000" : process.platform === "linux" ? "proc:1" : "Thu Jan 1 00:00:00 1970";
writeFileSync(join(boards, "h1.json"), hostBoard("hostdead", deadPid, otherStart));
writeFileSync(join(boards, "h2.json"), hostBoard("hostreus", process.pid, otherStart));
writeFileSync(join(boards, "h3.json"), hostBoard("hostlive", process.pid, ownStart));
// a session the host continued under a NEW session id: its transcript ends with a "continued-in"
// record and no SessionEnd ever comes for the old id, so its board file stays behind ("working",
// a sub-agent still "running"). The session is over: hidden, with its tasks, as long as no conversation
// follows the record in the transcript (a late hook that touches the board file does not bring it back).
const contRec = { type: "continued-in", timestamp: iso(nowMs0 - 10_000), sessionId: "contold1", continuedInSessionId: "contnew1" };
const contHead = [
  { type: "user", timestamp: iso(nowMs0 - 70_000), message: { role: "user", content: "q" } },
  { type: "assistant", timestamp: iso(nowMs0 - 65_000), message: { content: "a" } },
  { type: "attachment", timestamp: iso(nowMs0 - 11_000) },
  { type: "cost-state", sessionId: "contold1" },
];
const jsonl = (recs) => recs.map((l) => JSON.stringify(l)).join("\n") + "\n";
// Codex threads created close together can share the first eight UUID digits.
const codexStamp = iso(t0).slice(0, 19).replaceAll(":", "-");
const codexDir = join(root, "home", ".codex", "sessions", ...codexStamp.slice(0, 10).split("-"));
mkdirSync(codexDir, { recursive: true });
const mainId = "019abcde-1000-7000-8000-000000000001";
function startCodex(id, cwd, source = "vscode") {
  const path = join(codexDir, `rollout-${codexStamp}-${id}.jsonl`);
  writeFileSync(path, jsonl([
    { timestamp: iso(t0), type: "session_meta", payload: { id, cwd, originator: "codex-tui", source } },
    { timestamp: iso(t0 + 1000), type: "event_msg", payload: { type: "task_started" } },
    { timestamp: iso(t0 + 2000), type: "event_msg", payload: { type: "user_message", message: "private-codex-prompt" } },
    { timestamp: iso(t0 + 3000), type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: '{"cmd":"private-codex-argument"}' } },
  ]));
  return path;
}
startCodex("019abcde-4000-7000-8000-000000000005", root, "exec");
const mainPath = startCodex(mainId, root);
// On Windows an open log can grow while its modification time stays at creation.
const frozen = new Date(t0 - 13 * 3600000);
utimesSync(mainPath, frozen, frozen);
const childId = "019abcde-2000-7000-8000-000000000002";
const childPath = startCodex(childId, root,
  { subagent: { thread_spawn: { parent_thread_id: mainId, agent_nickname: "Scout" } } });
utimesSync(childPath, new Date(t0 - 2 * 3600000), new Date(t0 - 2 * 3600000));
startCodex("019abcde-3000-7000-8000-000000000003", root);
startCodex("019abcdf-4000-7000-8000-000000000004", root + "-other");
const contT = join(root, "cont.jsonl");
writeFileSync(contT, jsonl([...contHead, contRec, { type: "data-flow-records", v: 1, records: [] }]));
// resumed under the same id afterwards: new conversation after the record → shown
const contResumedT = join(root, "cont-resumed.jsonl");
writeFileSync(contResumedT, jsonl([...contHead, contRec, { type: "user", timestamp: iso(nowMs0 - 5_000), message: { role: "user", content: "q2" } }]));
// a torn last line that merely looks like the record → not trusted, shown as before
const contTornT = join(root, "cont-torn.jsonl");
writeFileSync(contTornT, jsonl(contHead) + '{"type":"continued-in","timestamp":"' + iso(nowMs0 - 10_000));
const contBoard = (sessionId, transcriptPath, state, updatedMs) => JSON.stringify({
  v: 1, host: "claude-code", sessionId, project: "p", cwd: "p", transcriptPath,
  state, since: iso(nowMs0 - 120_000), updatedAt: iso(updatedMs), ended: {}, at: { state: nowMs0 - 120_000 },
  tasks: { ["sub-" + sessionId]: { id: "sub-" + sessionId, type: "subagent", title: "t", status: "running", startedAt: iso(nowMs0 - 100_000), updatedAt: iso(updatedMs) } },
});
writeFileSync(join(boards, "c1.json"), contBoard("contwork", contT, "working", nowMs0 - 60_000));
writeFileSync(join(boards, "c2.json"), contBoard("contidle", contT, "idle", nowMs0 - 60_000));
writeFileSync(join(boards, "c3.json"), contBoard("contresu", contResumedT, "working", nowMs0 - 60_000));
writeFileSync(join(boards, "c4.json"), contBoard("contlate", contT, "working", nowMs0));     // a late hook updated the board after the record
writeFileSync(join(boards, "c5.json"), contBoard("conttorn", contTornT, "working", nowMs0 - 60_000));
writeFileSync(join(boards, "c6.json"), contBoard("contgone", join(root, "missing.jsonl"), "working", nowMs0 - 60_000));
// a transcript path that is not a regular file (a FIFO on POSIX would block the open) is never opened
writeFileSync(join(boards, "t3.json"), workingBoard("dirpath1", root, { state: nowMs0 - 40_000 }));
// a malformed timestamp in the board file does not break the whole response
writeFileSync(join(boards, "t4.json"), workingBoard("badat001", turnT, { state: { toString: null } }));
// POSIX: a real FIFO with no writer as the transcript path must not hang /api/now
let fifoMade = false;
if (process.platform !== "win32") {
  try {
    execFileSync("mkfifo", [join(root, "fifo.jsonl")]);
    writeFileSync(join(boards, "t5.json"), workingBoard("fifopath", join(root, "fifo.jsonl"), { state: nowMs0 - 40_000 }));
    fifoMade = true;
  } catch { /* no mkfifo: covered by the directory case */ }
}

// a stand-in ontos add-on whose extraction run marker the test controls: { live: true } = a live run,
// { live: false } = the marker is still on disk but no longer live (the runner did not end cleanly)
const fakeOntos = join(root, "node_modules", "@vortex-os", "ontos");
mkdirSync(join(fakeOntos, "dist"), { recursive: true });
writeFileSync(join(fakeOntos, "package.json"), JSON.stringify({ name: "@vortex-os/ontos", type: "module" }));
writeFileSync(join(fakeOntos, "dist", "index.js"), [
  'import { readFileSync } from "node:fs";',
  'import { join } from "node:path";',
  'const runPath = (d) => join(d, "_indexes", "ontos-extract-run.json");',
  'export const enrich = { extractionRunPath: runPath, readExtractionRun(d) { try { const r = JSON.parse(readFileSync(runPath(d), "utf8")); return r.live ? r : null; } catch { return null; } } };',
].join("\n"));
const runMarker = join(root, "data", "_indexes", "ontos-extract-run.json");
const writeRun = (extra) => writeFileSync(runMarker, JSON.stringify({ live: true, kind: "worklog", pid: process.pid, total: 72, done: 10, backend: "codex", model: "gpt-6-luna", startedAt: iso(Date.now() - 60_000), updatedAt: iso(Date.now()), note: "dashboard batch", ...extra }));
writeRun();

let hugeBytesSent = 0, hdrSeen = null;
const src = srcServer.on("request", (req, res) => {
  if (req.url === "/objid") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ schema: "vortex-now/1", generatedAt: new Date().toISOString(), resources: [{ id: { toString: null } }, { id: "ok1", kind: "constructor" }], items: [{ id: { toString: null }, title: "x" }] }));
  }
  if (req.url === "/missing") { res.writeHead(404); return res.end(); }
  if (req.url === "/hdr") {
    hdrSeen = { id: req.headers["cf-access-client-id"], sec: req.headers["cf-access-client-secret"], host: req.headers.host, lit: req.headers["x-lit"], need: req.headers["x-need"] };
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ schema: "vortex-now/1", generatedAt: new Date().toISOString(), resources: [{ id: "h" }], items: [] }));
  }
  if (req.url === "/rich") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ schema: "vortex-now/1", generatedAt: new Date().toISOString(),
      resources: [{ id: "g", slots: 2,
        lanes: [{ id: "1", label: "Tier 1" }, { id: { x: 1 } }, ...Array.from({ length: 9 }, (_, i) => ({ id: "x" + i, label: "L" }))],
        reserved: [{ slot: 2, label: "Tier 1" }, { slot: 0 }, { slot: 1.5 }, { slot: 99 }, { slot: "2" }],
        meters: [{ label: "Temp", value: 87, max: 100, unit: "C", warn: 85, crit: "90" }],
        counts: [{ label: "checked", value: 12, level: "warn" }, { label: "odd", value: 1, level: "<b>" }, { label: "nan", value: "x" }, { value: 3 }] }],
      items: [{ id: "q", resource: "g", state: "queued", lane: "1", title: "waiting" }, { id: "q2", resource: "g", state: "queued", lane: { bad: 1 }, title: "w2" }] }));
  }
  if (req.url === "/slots") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ schema: "vortex-now/1", generatedAt: new Date().toISOString(), resources: [{ id: "r", slots: 1e9 }, { id: "f", slots: 2.5 }], items: [] }));
  }
  // chunked, no Content-Length, 64 MiB unless the client hangs up
  res.writeHead(200, { "content-type": "application/json" });
  const chunk = Buffer.alloc(64 * 1024, 0x20);
  let left = 1024;
  const pump = () => {
    while (left > 0) {
      left--; hugeBytesSent += chunk.length;
      if (!res.write(chunk)) return res.once("drain", pump);
    }
    res.end();
  };
  res.on("close", () => { left = 0; });
  pump();
});

// HOME / USERPROFILE: a temporary home, so no approval record of this machine is read or written
const dash = spawn(process.execPath, [fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url)), "--port", String(PORT_DASH), "--data-dir", join(root, "data")], { stdio: "ignore", env: { ...process.env, HOME: join(root, "home"), USERPROFILE: join(root, "home"), NOW_TEST_CFID: "cfid-123", VORTEX_DASHBOARD_TEST_NO_USER_ENV: "1" } });
children.push(dash);
try {
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let doc;
let own = false;
// every /api/now request re-verifies that the answering server is still our own child
// A transient miss (timeout, refused) is retried up to 3 times; a foreign pid or a dead child fails at once.
const getNow = async () => {
  let st = "unknown";
  for (let i = 0; i < 3 && st !== "own"; i++) {
    st = await ownStatus(PORT_DASH, dash);
    if (st === "foreign" || st === "exited") break;
    if (st !== "own") await sleep(200 * (i + 1));
  }
  if (st !== "own") failUnlessOwn(false, PORT_DASH, dash);
  return (await fetch(`http://127.0.0.1:${PORT_DASH}/api/now`, { signal: AbortSignal.timeout(3000) })).json();
};
// sources are refreshed in the background: after a config change, poll until the wanted state shows
const nowUntil = async (pred) => { let d; for (let i = 0; i < 60; i++) { d = await getNow(); if (pred(d)) return d; await sleep(250); } return d; };
for (let i = 0; i < 40; i++) {
  await sleep(250);
  // start wait: plain retries; nothing here can fail the test except never confirming our own server
  try { if (!(await isOwnServer(PORT_DASH, dash))) continue; doc = await (await fetch(`http://127.0.0.1:${PORT_DASH}/api/now`, { signal: AbortSignal.timeout(3000) })).json(); own = true; break; } catch { /* not up yet */ }
}
failUnlessOwn(own, PORT_DASH, dash);
// every configured source must have left "no report yet" before anything is asserted
doc = await nowUntil((d) => d.sources.filter((x) => x.id !== "local").every((x) => x.error !== "no report yet"));
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) process.exitCode = 1; };
const st = (id) => doc.items.find((i) => i.id === "local:t:" + id)?.state;
const srcMeta = (id) => doc.sources.find((s) => s.id === id);
ok(srcMeta("huge")?.error === "too large", `oversized chunked body rejected (error=${srcMeta("huge")?.error})`);
ok(hugeBytesSent < 8 * 1024 * 1024, `stopped reading early: source wrote ${(hugeBytesSent / 1048576).toFixed(1)} MiB of 64`);
const rs = doc.resources.filter((r) => r.id.startsWith("slots:"));
ok(rs.find((r) => r.id === "slots:r")?.slots === 32, `slots 1e9 clamped to ${rs.find((r) => r.id === "slots:r")?.slots}`);
ok(rs.find((r) => r.id === "slots:f")?.slots === undefined, "fractional slots dropped");
ok(st("quoted1") === "running", `quoted notification ignored (state=${st("quoted1")})`);
ok(st("real1") === "done", `real queue notification applied (state=${st("real1")})`);
ok(st("resumed1") === "running", `older notice does not finish a task updated later (state=${st("resumed1")})`);
ok(!doc.items.some((i) => i.id.includes("sess-end")), "ended session hidden");
ok(st("oldDone") === undefined && st("newDone") === "done", `finished 20 min ago hidden, 2 min ago shown (${st("oldDone")}, ${st("newDone")})`);
ok(st("late1") === "running", "late1 running before its notice");
ok(st("tu:toolu_lostPost") === "done", `orphaned "tu:" placeholder closed by the notice's <tool-use-id> (state=${st("tu:toolu_lostPost")})`);
ok(st("tu:toolu_lostAlone") === "done", `a session holding only a "tu:" placeholder still reads notices (state=${st("tu:toolu_lostAlone")})`);
ok(st("tu:toolu_stillRunning") === "running", `a "tu:" placeholder without a notice stays running (state=${st("tu:toolu_stillRunning")})`);
const itm = (id) => doc.items.find((i) => i.id === id);
ok(itm("local:s:sess-liv")?.model === "claude-opus-5-5" && itm("local:s:sess-liv")?.effort === "high", "session item carries model and effort from its transcript");
ok(itm("local:t:resumed1")?.model === "claude-sonnet-5-5" && itm("local:t:resumed1")?.effort === "medium", "sub-agent item carries model and effort from its own transcript");
ok(itm("local:t:real1")?.model === undefined && itm("local:t:real1")?.effort === undefined, "a shell task has no model or effort");
const sst = (sid) => doc.items.find((i) => i.id === "local:s:" + sid)?.state;
ok(sst("turnendA") === "waiting", `a turn end written after the board went working shows idle (state=${sst("turnendA")})`);
{
  const d = await nowUntil((x) => !x.items.some((i) => i.id === "local:s:hostreus") && x.items.some((i) => i.id === "local:s:hostlive"));
  const has = (id) => d.items.some((i) => i.id === id);
  ok(!has("local:s:hostdead") && !has("local:t:sub-hostdead"), "a session whose recorded Claude Code process is gone is hidden with its running sub-agent");
  ok(!has("local:s:hostreus") && !has("local:t:sub-hostreus"), "a recorded pid now held by another process (another start time) is hidden");
  ok(d.items.find((i) => i.id === "local:s:hostlive")?.state === "running" && has("local:t:sub-hostlive"), "a session whose recorded process still runs is shown as before");
}
ok(sst("turnendB") === "running", `a turn end older than the board's working mark does not (state=${sst("turnendB")})`);
ok(sst("dirpath1") === "running", `a non-file transcript path is not opened and does not break the board (state=${sst("dirpath1")})`);
if (fifoMade) ok(sst("fifopath") === "running", `a FIFO transcript path does not hang the board (state=${sst("fifopath")})`);
else console.log("SKIP FIFO case (no mkfifo on this platform)");
for (const sid of ["contwork", "contidle", "contlate"]) {
  ok(!doc.items.some((i) => i.id === "local:s:" + sid || i.id === "local:t:sub-" + sid), `a session continued under a new id is hidden with its running sub-agent (${sid})`);
}
ok(sst("contresu") === "running" && st("sub-contresu") === "running", `new conversation after the continued-in record: shown as before (state=${sst("contresu")})`);
ok(sst("conttorn") === "running", `a torn line that only looks like the record does not hide the session (state=${sst("conttorn")})`);
ok(sst("contgone") === "running", `a missing transcript leaves the session as before (state=${sst("contgone")})`);
ok(sst("badat001") === "waiting",`a malformed timestamp falls back to "since" instead of failing (state=${sst("badat001")})`);
ok(st("failedThenDone") === "failed", `failure notice outranks a later snapshot "done" (state=${st("failedThenDone")})`);
ok(st("onlyDone") === "failed", `notices are read even when every task of a session is already closed (state=${st("onlyDone")})`);
ok(st("resumedDone") === "done", `an older failure notice does not touch a task that ran again after it (state=${st("resumedDone")})`);
const mains = doc.items.filter((i) => i.kind === "session" && i.owner?.startsWith("Codex "));
const child = doc.items.find((i) => i.kind === "subagent" && mains.some((m) => m.id === i.parent));
ok(mains.length === 2 && mains.every((m) => m.resource === "local" && m.state === "running") && sst("sess-liv") === "running",
  "only this project's two Codex sessions run alongside Claude");
ok(child?.state === "running" && new Set([...mains, child].map((i) => i.id)).size === 3,
  "Codex sub-agent linked to a session, with distinct IDs despite the common UUID prefix");
ok(!JSON.stringify(doc).includes("private-codex-"), "Codex prompts and tool arguments stay private");
ok(mains.some(m => m.id.endsWith(mainId) && m.updatedAt === iso(t0 + 3000)) &&
  child?.updatedAt === iso(t0 + 3000), "recent Codex activity survives frozen mtimes past both expiry thresholds");
{
  const board = createCodexBoard(path => openSync(path, "r"));
  const observe = (now, path = mainPath) => {
    const out = { items: [], quiet: 0 };
    board(out, [{ path }], root, now,
      { keep: 15 * 60000, quiet: 30 * 60000, lost: 3600000, drop: 43200000 }, () => ({}));
    return out.items[0];
  };
  const later = t0 + 2 * 3600000;
  ok(observe(later)?.state === "unknown", "an old unfinished turn remains unconfirmed on first read");
  utimesSync(mainPath, new Date(later), new Date(later));
  ok(observe(later)?.state === "unknown", "touching an old Codex log does not resume its turn");
  const event = jsonl([{ timestamp: iso(later), type: "event_msg", payload: { type: "token_count" } }]);
  appendFileSync(mainPath, event);
  utimesSync(mainPath, frozen, frozen);
  // A record can arrive between capturing the poll time and reading the file.
  observe(later - 5);
  const resumed = observe(later + 1000);
  ok(resumed?.state === "running" && resumed.startedAt === iso(t0 + 1000) &&
    Date.parse(resumed.updatedAt) >= later - 5 && Date.parse(resumed.updatedAt) <= later,
    "new activity on a long turn refreshes its age without changing its start");
  appendFileSync(mainPath, jsonl([{ timestamp: iso(later + 86400000), type: "event_msg", payload: { type: "token_count" } }]));
  utimesSync(mainPath, frozen, frozen);
  ok(observe(later + 3600001)?.state === "unknown" && !observe(later + 43200001),
    "future timestamps and repeated reads do not keep the turn alive");

  // A complete result straddles the 8 MiB window while the next line is still
  // being written. A fixed overlap can miss the result on both reads.
  const boundary = join(root, "boundary.jsonl");
  const result = { timestamp: iso(later), type: "response_item", payload: { output: "x".repeat(1024 * 1024) } };
  writeFileSync(boundary, jsonl([
    { timestamp: iso(t0), type: "session_meta", payload: { id: mainId, cwd: root, source: "cli" } },
    { timestamp: iso(t0), type: "event_msg", payload: { type: "task_started" } },
    result,
  ]) + '{"type":"response_item","text":"' + "y".repeat(7.5 * 1024 * 1024));
  utimesSync(boundary, frozen, frozen);
  observe(later, boundary);
  appendFileSync(boundary, "more");
  utimesSync(boundary, frozen, frozen);
  const across = observe(later, boundary);
  ok(across?.state === "running" && across.updatedAt === iso(later),
    "a complete Codex result across the scan boundary keeps its timestamp on the next poll");
  appendFileSync(boundary, '"}\n');
  utimesSync(boundary, frozen, frozen);
  ok(observe(later + 1000, boundary)?.state === "running",
    "finishing the large line retains the recovered turn");
}
for (const path of [childPath, mainPath]) {
  appendFileSync(path, jsonl([{ timestamp: iso(Date.now()), type: "event_msg", payload: { type: "task_complete", last_agent_message: "private-codex-answer" } }]));
}
doc = await nowUntil((d) => d.items.some((i) => i.id === child?.id && i.state === "done") &&
  d.items.some((i) => i.id === child?.parent && i.state === "waiting"));
ok(itm(child?.id)?.state === "done" && itm(child?.parent)?.state === "waiting" &&
  mains.some((m) => m.id !== child?.parent && itm(m.id)?.state === "running"),
  "Codex completion finishes the child and leaves only its parent waiting");
ok(!JSON.stringify(doc).includes("private-codex-"), "Codex completion text stays private");
{
  const at = Date.now() + 30000;
  const native = cmd => ({ name: "codex.exe", cmd });
  const waiting = doc.items.find(i => i.id === child.parent);
  const visible = (rows, stamp = at, items = [waiting]) => {
    const snap = rows && { rows, at: stamp, takenAt: stamp };
    return visibleCodexItems(items, snap, at).includes(waiting);
  };
  const other = "019abcde-3000-7000-8000-000000000003";
  ok(!visible([]), "no Codex process removes a waiting session before 30 minutes");
  ok(visible([native("codex resume " + other)]), "the user may switch threads after resume");
  ok(!visible([native("codex exec review")]) && !visible([], at - 15001),
    "noninteractive reviews and a normal refresh do not bring closed sessions back");
  const done = { ...itm(child.id) };
  ok(visibleCodexItems([waiting, done], { rows: [], at, takenAt: at }, at).length === 1 &&
    !done.parent, "a finished child remains without a dangling parent");
  ok(visible([native("codex resume " + mainId)]) &&
    visible([native("codex resume " + other), native("codex")]) &&
    visible([{ name: "node.exe", cmd: "node @openai/codex/bin/codex.js" }]),
    "matching resume and unidentified new launches keep the waiting session");
  ok(visible(null) && visible([], at - 60000) && visibleCodexItems([waiting], { rows: [], at, takenAt: Date.parse(waiting.updatedAt) - 1 }, at).length === 1 &&
    visible([native("")]), "missing, stale, pre-activity or incomplete evidence keeps the session");
  ok(!visible([], at, [waiting, child]) && visibleCodexItems([waiting, child], { rows: [], at, takenAt: at }, at).length === 0,
    "with no Codex process a running child closed mid-turn goes with its parent");
  const busy = { ...child, updatedAt: new Date(at + 1000).toISOString() };
  ok(visible([], at, [waiting, busy]), "a running child active after the list keeps its waiting parent");
  const lone = { ...waiting, state: "running" };
  ok(visibleCodexItems([lone], { rows: [], at, takenAt: at }, at).length === 0 &&
    visibleCodexItems([{ ...lone, state: "unknown" }], { rows: [], at, takenAt: at }, at).length === 0 &&
    visibleCodexItems([lone], { rows: [native("codex")], at, takenAt: at }, at).length === 1 &&
    visibleCodexItems([lone], { rows: [], at, takenAt: Date.parse(lone.updatedAt) - 1 }, at).length === 1,
    "a working session closed mid-turn is dropped only when no interactive Codex runs and the list is newer");
}
const oldMain = new Date(Date.now() - 31 * 60000);
// Both the file and the last event must be old for this fixture to be idle.
writeFileSync(mainPath, jsonl([
  { timestamp: oldMain.toISOString(), type: "session_meta", payload: { id: mainId, cwd: root, source: "cli" } },
  { timestamp: oldMain.toISOString(), type: "event_msg", payload: { type: "task_complete" } },
]));
utimesSync(mainPath, oldMain, oldMain);
doc = await getNow();
ok(!itm(child.parent) && itm(child.id)?.state === "done" && !itm(child.id)?.parent,
  "a recent completion stays visible without keeping an idle main or a dangling parent");
const start = jsonl([{ timestamp: iso(Date.now()), type: "event_msg", payload: { type: "task_started" } }]);
appendFileSync(childPath, start.slice(0, -4));
doc = await getNow();
ok(itm(child.id)?.state === "done", "partial line does not reopen a completed agent");
appendFileSync(childPath, start.slice(-4) + ('{"type":"other","text":"' + "x".repeat(1024) + '"}\n').repeat(9000));
doc = await nowUntil((d) => d.items.some((i) => i.id === child.id && i.state === "running"));
ok(itm(child.parent)?.state === "waiting" && itm(child.id)?.parent === child.parent, "a resumed child restores its idle parent");
ok(itm(child.id)?.state === "running", "a resumed agent remains visible with over 8 MiB of output after its start");
appendFileSync(childPath, jsonl([{ timestamp: iso(Date.now()), type: "event_msg", payload: { type: "turn_aborted" } }]));
doc = await getNow();
ok(itm(child.id)?.state === "stopped", "an interrupted agent is stopped");
// Advance a separate reader past the child's retention window while its child is still working.
{
  const nested = startCodex("019abcde-6000-7000-8000-000000000006", root,
    { subagent: { thread_spawn: { parent_thread_id: childId } } });
  const out = { items: [], quiet: 0 };
  createCodexBoard(path => openSync(path, "r"))(out, [mainPath, childPath, nested].map(path => ({ path })),
    root, Date.now() + 16 * 60000, { keep: 15 * 60000, quiet: 30 * 60000, lost: 3600000, drop: 43200000 }, () => ({}));
  ok(out.items.length === 2 && out.items.some(i => i.id === child.parent && i.state === "waiting") &&
    out.items.some(i => i.state === "running" && !i.parent), "a live descendant keeps its main visible after the intermediate agent expires");
  rmSync(nested);
}
// 2 MB of other records (incl. a multi-byte filler) then the notice — beyond any small tail window
const NL = String.fromCharCode(10);
const filler = JSON.stringify({ type: "assistant", timestamp: iso(Date.now()), message: { content: "가나다".repeat(300) } }) + NL;
let blob = ""; while (blob.length < 2 * 1024 * 1024) blob += filler;
const notice = ["<task-notification>", "<task-id>late1</task-id>", "<status>killed</status>", "</task-notification>"].join(NL);
appendFileSync(transcript, blob + JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: iso(Date.now()), content: notice }) + NL + blob);
doc = await getNow();
ok(st("late1") === "stopped", `notice after 2 MB appended, followed by 2 MB more, still found (state=${st("late1")})`);
ok(st("real1") === "done", "earlier notice still remembered after incremental reads");
const raw = JSON.stringify(doc);
ok(srcMeta("objid")?.ok === true && doc.resources.some((r) => r.id === "objid:ok1") && !doc.items.some((i) => i.id.startsWith("objid:")), "object-valued ids are dropped without breaking the source");
ok(srcMeta("badtok")?.error === "token in config is never sent" && srcMeta("badtok")?.auth === true && !raw.includes("SECRETVALUE"), `a literal token is never sent nor echoed (error=${srcMeta("badtok")?.error})`);
ok(doc.resources.some((r) => r.id === "moved:r"), "moved source shows its data before the address changes");
ok(srcMeta("hdr")?.error === "https required" && hdrSeen === null, `credential headers over plain http: refused, nothing sent (error=${srcMeta("hdr")?.error})`);
ok(!raw.includes("cfid-123"), "header values never appear in /api/now");
const rich = doc.resources.find((r) => r.id === "rich:g");
ok(rich?.lanes?.length === 6 && rich.lanes[0].label === "Tier 1" && rich.lanes.every((l) => typeof l.id === "string" && l.id), `lanes clamped to 6, object ids dropped (${rich?.lanes?.length})`);
ok(JSON.stringify(rich?.reserved) === JSON.stringify([{ slot: 2, label: "Tier 1" }]), `only whole slot numbers 1..32 are reserved (${JSON.stringify(rich?.reserved)})`);
ok(rich?.counts?.length === 2 && rich.counts[1].level === "info" && rich.counts[0].level === "warn", `counts need a label and a number; unknown levels become info (${JSON.stringify(rich?.counts)})`);
ok(rich?.meters?.[0]?.warn === 85 && rich.meters[0].crit === undefined, `meter thresholds kept only as numbers (${JSON.stringify(rich?.meters?.[0])})`);
ok(doc.items.find((i) => i.id === "rich:q")?.lane === "1" && doc.items.find((i) => i.id === "rich:q2")?.lane === undefined, "item lane kept as text, object lane dropped");
// the dashboard's own extraction batch (its run marker) is a "This PC" item
const ext = () => doc.items.find((i) => i.id === "local:extract");
ok(ext()?.state === "running" && ext().kind === "extract" && ext().resource === "local" && ext().progress?.done === 10 && ext().progress?.total === 72 && ext().model === "gpt-6-luna" && ext().detail === "codex",
  `a live extraction run shows as a running local item with progress (${JSON.stringify(ext())})`);
writeRun({ live: false, done: 11 });
doc = await nowUntil((d) => d.items.find((i) => i.id === "local:extract")?.state !== "running");
ok(ext()?.state === "stopped" && ext().progress?.done === 10 && typeof ext().endedAt === "string", `a marker left behind but no longer live: stopped, last progress seen (${ext()?.state})`);
writeRun({ done: 71, startedAt: iso(Date.now()) });
doc = await nowUntil((d) => d.items.find((i) => i.id === "local:extract")?.state === "running");
ok(ext()?.progress?.done === 71, "a new run replaces the stopped one");
rmSync(runMarker, { force: true });
doc = await nowUntil((d) => d.items.find((i) => i.id === "local:extract")?.state !== "running");
ok(ext()?.state === "done" && ext().progress === undefined && typeof ext().endedAt === "string", `the runner removed its marker: kept as done (${ext()?.state})`);
// change the address of an existing source to one that fails: the old address's data must not stay
const cfg = JSON.parse(readFileSync(join(root, ".agent", "vortex.json"), "utf8"));
cfg.dashboard.now.sources.find((x) => x.id === "moved").url = `http://127.0.0.1:${PORT_SRC}/missing`;
writeFileSync(join(root, ".agent", "vortex.json"), JSON.stringify(cfg));
doc = await nowUntil((d) => d.sources.find((x) => x.id === "moved")?.error === "HTTP 404");
ok(!doc.resources.some((r) => r.id === "moved:r") && srcMeta("moved")?.ok === false, `after an address change that fails, old data is gone (error=${srcMeta("moved")?.error})`);
// (variable-name rules for credential headers: dashboard-now-feeds.test.mjs)
} finally {
  const dashGone = (dash.exitCode !== null || dash.signalCode !== null) ? Promise.resolve() : new Promise((r) => { dash.once("exit", r); setTimeout(r, 3000); });
  dash.kill();
  src.closeAllConnections();
  // no process.exit(): on Windows it can abort inside libuv while fetch sockets close;
  // with both servers closed the process ends by itself, keeping process.exitCode
  await new Promise((r) => src.close(r));
  await dashGone;
  try { rmSync(root, { recursive: true, force: true }); } catch { /* dashboard child still releasing files */ }
}
