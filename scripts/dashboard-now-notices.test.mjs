// Dashboard "running now": checks of the transcript notice reader nowTaskNotices (lifted from dashboard/server.mjs).
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import { rmSync, readFileSync, writeFileSync, appendFileSync, statSync, openSync, readSync, closeSync, mkdtempSync, fstatSync, constants as fsConstants } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const src = readFileSync(fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url)), "utf8");
const a = src.indexOf("const NOW_FIRST_READ_BYTES");
const b = src.indexOf("const NOW_NOTICE_STATUS =");
const body = src.slice(a, b) + "\nreturn { nowTaskNotices, nowNoticeCache };";
const { nowTaskNotices, nowNoticeCache } = new Function("statSync", "openSync", "readSync", "closeSync", "Buffer", "fstatSync", "fsConstants", body)(statSync, openSync, readSync, closeSync, Buffer, fstatSync, fsConstants);

const dir = mkdtempSync(join(tmpdir(), "vx-notices-"));
const NL = "\n";
const N = (id, s = "", ts = new Date().toISOString()) => JSON.stringify({
  type: "queue-operation", operation: "enqueue", timestamp: ts, sessionId: "x",
  content: `<task-notification>${NL}<task-id>${id}</task-id>${NL}<status>completed</status>${NL}<summary>${s}</summary>${NL}</task-notification>`,
}) + NL;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) process.exitCode = 1; };

// 1. first read starting exactly on a line boundary keeps that line
{
  const f = join(dir, "t1.jsonl");
  const tail = N("a");
  const pad = 8 * 1024 * 1024 - Buffer.byteLength(tail);
  // one filler line of exactly `pad` bytes: '{"c":"' + z… + '"}' + LF
  const padLine = '{"c":"' + "z".repeat(pad - 9) + '"}' + NL;
  writeFileSync(f, "{}" + NL + tail + padLine);
  const size = statSync(f).size;
  ok(size - 8 * 1024 * 1024 === 3, `fixture: 8 MiB window starts exactly at the notice (offset ${size - 8 * 1024 * 1024})`);
  ok(nowTaskNotices(f).has("a"), "notice on the first line of the window is kept");
}
// 2. a 5 MiB notice whose newline arrives in a later call is still read
{
  const f = join(dir, "t2.jsonl");
  writeFileSync(f, "");
  nowTaskNotices(f);
  const line = N("b", "x".repeat(5 * 1024 * 1024));
  appendFileSync(f, line.slice(0, -1));
  nowTaskNotices(f);
  appendFileSync(f, NL);
  ok(nowTaskNotices(f).has("b"), "long notice split across calls is found");
}
// 3. the map is bounded
{
  const f = join(dir, "t3.jsonl");
  writeFileSync(f, "");
  nowTaskNotices(f);
  for (let r = 0; r < 5; r++) {
    let s = ""; for (let i = 0; i < 1000; i++) s += N(`t${r}_${i}`);
    appendFileSync(f, s);
    nowTaskNotices(f);
  }
  const m = nowTaskNotices(f);
  ok(m.size === 4000 && m.has("t4_999") && !m.has("t0_0"), `map capped at 4000, newest kept (size ${m.size})`);
}
// a notice naming its launching tool call is also kept under "tu:<tool_use_id>" (a board placeholder
// whose PostToolUse was lost); a <tool-use-id> quoted in the free-form body is not the header's
{
  const f = join(dir, "t8.jsonl");
  const rec = (content) => JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: new Date().toISOString(), content }) + NL;
  writeFileSync(f,
    rec(`<task-notification>${NL}<task-id>aAgent1</task-id>${NL}<tool-use-id>toolu_launch1</tool-use-id>${NL}<status>completed</status>${NL}</task-notification>`) +
    rec(`<task-notification>${NL}<task-id>aAgent2</task-id>${NL}<status>completed</status>${NL}<result>see <tool-use-id>toolu_other</tool-use-id></result>${NL}</task-notification>`));
  const m = nowTaskNotices(f);
  ok(m.has("aAgent1") && m.get("tu:toolu_launch1")?.status === "completed", "header <tool-use-id> also keys the notice as tu:<id>");
  ok(m.has("aAgent2") && !m.has("tu:toolu_other"), "a <tool-use-id> quoted in the body is ignored");
}
// 4. regressions: quoted text ignored, multi-byte content across read steps, partial first line skipped
{
  const f = join(dir, "t4.jsonl");
  const quoted = JSON.stringify({ type: "user", message: { content: "<task-notification><task-id>q</task-id><status>completed</status></task-notification>" } }) + NL;
  const mb = JSON.stringify({ type: "assistant", message: { content: "가나다".repeat(400000) } }) + NL; // > 1 MiB, multi-byte
  writeFileSync(f, quoted + mb + N("c") + mb);
  const m = nowTaskNotices(f);
  ok(!m.has("q") && m.has("c"), "quoted ignored; notice between >1 MiB multi-byte lines found");
  const f2 = join(dir, "t5.jsonl");
  const big = N("cut", "w".repeat(9 * 1024 * 1024)); // starts before the 8 MiB window
  writeFileSync(f2, big + N("d"));
  const m2 = nowTaskNotices(f2);
  ok(!m2.has("cut") && m2.has("d"), "line cut by the window start is skipped, the next one read");
}
// round 7: nested "content" is not the record's; eviction by time
{
  const ts = new Date().toISOString();
  const notice = "<task-notification><task-id>nest</task-id><status>completed</status></task-notification>";
  const f = join(dir, "t6.jsonl");
  writeFileSync(f, JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: ts, metadata: { content: notice }, content: "ordinary", pad: "x".repeat(5 * 1024 * 1024) }) + NL);
  ok(!nowTaskNotices(f).has("nest"), "nested content in a long line is not taken for a notice");
  const f2 = join(dir, "t7.jsonl");
  const T = Date.now();
  let s = ""; for (let i = 0; i < 4000; i++) s += N(`n${i}`, "", new Date(T - i).toISOString());
  writeFileSync(f2, s);
  nowTaskNotices(f2);
  appendFileSync(f2, N("old", "", new Date(T - 3600_000).toISOString()));
  const m = nowTaskNotices(f2);
  ok(m.size === 4000 && m.has("n0") && !m.has("old"), `over the cap the OLDEST by time is dropped (size ${m.size}, n0 ${m.has("n0")}, old ${m.has("old")})`);
}

rmSync(dir, { recursive: true, force: true });
