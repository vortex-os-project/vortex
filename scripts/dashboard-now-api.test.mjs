// Dashboard "running now": end-to-end checks of /api/now against a temporary instance and local fake sources.
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import http from "node:http";
import { spawn } from "node:child_process";
import { readFileSync, rmSync, mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = mkdtempSync(join(tmpdir(), "vx-nowsrv-"));
mkdirSync(join(root, ".agent"), { recursive: true });
mkdirSync(join(root, "data", "_indexes", "now", "sessions"), { recursive: true });
const PORT_SRC = 7781, PORT_DASH = 7782;
writeFileSync(join(root, ".agent", "vortex.json"), JSON.stringify({ dashboard: { now: { sources: [
  { id: "huge", label: "huge", url: `http://127.0.0.1:${PORT_SRC}/huge` },
  { id: "slots", label: "slots", url: `http://127.0.0.1:${PORT_SRC}/slots` },
  // a token with a line break makes the request header invalid; the error must not quote it
  { id: "badtok", label: "badtok", url: `http://127.0.0.1:${PORT_SRC}/slots`, token: "abc" + String.fromCharCode(10) + "SECRETVALUE" },
  { id: "moved", label: "moved", url: `http://127.0.0.1:${PORT_SRC}/slots` },
  { id: "objid", label: "objid", url: `http://127.0.0.1:${PORT_SRC}/objid` },
] } } }));
const t0 = Date.now() - 60_000;
const iso = (ms) => new Date(ms).toISOString();
const transcript = join(root, "t.jsonl");
const lines = [
  // quoted inside a user message → must be ignored
  { type: "user", timestamp: iso(t0 + 20_000), message: { role: "user", content: "<task-notification><task-id>quoted1</task-id><status>completed</status></task-notification>" } },
  // the harness's own queue record → counts
  { type: "queue-operation", operation: "enqueue", timestamp: iso(t0 + 20_000), content: "<task-notification>\n<task-id>real1</task-id>\n<status>completed</status>\n</task-notification>" },
  { type: "queue-operation", operation: "enqueue", timestamp: iso(t0 + 30_000), content: "<task-notification>\n<task-id>failedThenDone</task-id>\n<status>failed</status>\n</task-notification>" },
  { type: "queue-operation", operation: "enqueue", timestamp: iso(t0 + 30_000), content: "<task-notification>\n<task-id>onlyDone</task-id>\n<status>failed</status>\n</task-notification>" },
  { type: "queue-operation", operation: "enqueue", timestamp: iso(t0 + 30_000), content: "<task-notification>\n<task-id>resumedDone</task-id>\n<status>failed</status>\n</task-notification>" },
  // an old notice for a task the board updated later (resumed sub-agent) → must not win
  { type: "queue-operation", operation: "enqueue", timestamp: iso(t0 + 1_000), content: "<task-notification>\n<task-id>resumed1</task-id>\n<status>completed</status>\n</task-notification>" },
];
writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
const task = (id, type, updatedMs) => ({ id, type, title: id, status: "running", startedAt: iso(t0), updatedAt: iso(updatedMs) });
writeFileSync(join(root, "data", "_indexes", "now", "sessions", "s1.json"), JSON.stringify({
  v: 1, host: "claude-code", sessionId: "sess-live", project: "p", cwd: "p", transcriptPath: transcript,
  state: "working", since: iso(t0), updatedAt: iso(Date.now()), tasks: {
    quoted1: task("quoted1", "shell", t0), real1: task("real1", "shell", t0), resumed1: task("resumed1", "subagent", t0 + 5_000),
    oldDone: { ...task("oldDone", "shell", Date.now() - 20 * 60_000), status: "done", endedAt: iso(Date.now() - 20 * 60_000) },
    late1: task("late1", "shell", t0),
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
writeFileSync(join(root, "data", "_indexes", "now", "sessions", "s2.json"), JSON.stringify({
  v: 1, host: "claude-code", sessionId: "sess-ended", project: "p", cwd: "p", state: "ended", since: iso(t0), updatedAt: iso(Date.now()), tasks: {}, ended: {}, at: {},
}));

let hugeBytesSent = 0;
const src = http.createServer((req, res) => {
  if (req.url === "/objid") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ schema: "vortex-now/1", generatedAt: new Date().toISOString(), resources: [{ id: { toString: null } }, { id: "ok1", kind: "constructor" }], items: [{ id: { toString: null }, title: "x" }] }));
  }
  if (req.url === "/missing") { res.writeHead(404); return res.end(); }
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
}).listen(PORT_SRC, "127.0.0.1");

const dash = spawn(process.execPath, [fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url)), "--port", String(PORT_DASH), "--data-dir", join(root, "data")], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let doc;
for (let i = 0; i < 40; i++) {
  await sleep(250);
  try { doc = await (await fetch(`http://127.0.0.1:${PORT_DASH}/api/now`)).json(); break; } catch { /* not up yet */ }
}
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
ok(st("failedThenDone") === "failed", `failure notice outranks a later snapshot "done" (state=${st("failedThenDone")})`);
ok(st("onlyDone") === "failed", `notices are read even when every task of a session is already closed (state=${st("onlyDone")})`);
ok(st("resumedDone") === "done", `an older failure notice does not touch a task that ran again after it (state=${st("resumedDone")})`);
// 2 MB of other records (incl. a multi-byte filler) then the notice — beyond any small tail window
const NL = String.fromCharCode(10);
const filler = JSON.stringify({ type: "assistant", timestamp: iso(Date.now()), message: { content: "가나다".repeat(300) } }) + NL;
let blob = ""; while (blob.length < 2 * 1024 * 1024) blob += filler;
const notice = ["<task-notification>", "<task-id>late1</task-id>", "<status>killed</status>", "</task-notification>"].join(NL);
appendFileSync(transcript, blob + JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: iso(Date.now()), content: notice }) + NL + blob);
doc = await (await fetch(`http://127.0.0.1:${PORT_DASH}/api/now`)).json();
ok(st("late1") === "stopped", `notice after 2 MB appended, followed by 2 MB more, still found (state=${st("late1")})`);
ok(st("real1") === "done", "earlier notice still remembered after incremental reads");
const raw = JSON.stringify(doc);
ok(srcMeta("objid")?.ok === true && doc.resources.some((r) => r.id === "objid:ok1") && !doc.items.some((i) => i.id.startsWith("objid:")), "object-valued ids are dropped without breaking the source");
ok(srcMeta("badtok")?.error === "invalid token header" && !raw.includes("SECRETVALUE"), `token never echoed in a source error (error=${srcMeta("badtok")?.error})`);
ok(doc.resources.some((r) => r.id === "moved:r"), "moved source shows its data before the address changes");
// change the address of an existing source to one that fails: the old address's data must not stay
const cfg = JSON.parse(readFileSync(join(root, ".agent", "vortex.json"), "utf8"));
cfg.dashboard.now.sources.find((x) => x.id === "moved").url = `http://127.0.0.1:${PORT_SRC}/missing`;
writeFileSync(join(root, ".agent", "vortex.json"), JSON.stringify(cfg));
doc = await (await fetch(`http://127.0.0.1:${PORT_DASH}/api/now`)).json();
ok(!doc.resources.some((r) => r.id === "moved:r") && srcMeta("moved")?.ok === false, `after an address change that fails, old data is gone (error=${srcMeta("moved")?.error})`);
dash.kill();
src.closeAllConnections();
// no process.exit(): on Windows it can abort inside libuv while fetch sockets close;
// with both servers closed the process ends by itself, keeping process.exitCode
src.close(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* dashboard child still releasing files */ } });
