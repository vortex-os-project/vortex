// Tests for the dashboard "now" board recorder (src/now-board.ts).
// Payload shapes mirror real Claude Code hook inputs captured 2026-12-06.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyNowEvent, recordNowEvent, scrubLine, commandTitle, nowBoardDir, topicOf, PASTED_TOPIC, replaceFile } from "../dist/now-board.js";
import { ensureVortexHooks, NOW_RECORD_COMMAND } from "../dist/ensure-hooks.js";

const SID = "f590145d-cb63-471d-997a-2d3ba2c7b526";
const base = { session_id: SID, transcript_path: "/t/x.jsonl", cwd: "/inst/sub" };
const T0 = Date.parse("2026-12-06T08:00:00Z");
const ev = (o) => ({ ...base, ...o });
const run = (events, start = T0) => {
  let s = null;
  events.forEach((e, i) => {
    const r = applyNowEvent(s, e, "/inst", start + i * 1000);
    if (r) s = r;
  });
  return s;
};

test("prompt marks working with a scrubbed topic; harness turns keep the old topic", () => {
  const s = run([
    ev({ hook_event_name: "UserPromptSubmit", prompt: "대시보드 고쳐줘\n둘째 줄" }),
    ev({ hook_event_name: "UserPromptSubmit", prompt: "<task-notification>…</task-notification>" }),
  ]);
  assert.equal(s.state, "working");
  assert.equal(s.topic, "대시보드 고쳐줘");
  assert.equal(s.project, "inst");
  assert.equal(s.cwd, "sub");
});

test("ordinary foreground Bash never writes", () => {
  const r = applyNowEvent(null, ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "toolu_1", tool_input: { command: "ls" } }), "/inst", T0);
  assert.equal(r, null);
  const r2 = applyNowEvent(null, ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "toolu_1", tool_input: { command: "ls" }, tool_response: "{}" }), "/inst", T0);
  assert.equal(r2, null);
});

test("async agent: placeholder at Pre, re-keyed to agentId at Post, done at SubagentStop", () => {
  let s = run([
    ev({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_use_id: "toolu_A", tool_input: { description: "훅 확인용 짧은 작업" } }),
  ]);
  assert.equal(s.tasks["tu:toolu_A"].status, "running");
  s = applyNowEvent(s, ev({ hook_event_name: "PostToolUse", tool_name: "Agent", tool_use_id: "toolu_A", tool_input: { description: "훅 확인용 짧은 작업" },
    tool_response: JSON.stringify({ isAsync: true, status: "async_launched", agentId: "a15eca" }) }), "/inst", T0 + 1000);
  assert.equal(s.tasks["tu:toolu_A"], undefined);
  assert.equal(s.tasks.a15eca.status, "running");
  assert.equal(s.tasks.a15eca.title, "훅 확인용 짧은 작업");
  assert.equal(s.tasks.a15eca.startedAt, new Date(T0).toISOString(), "start time carried from the placeholder");
  s = applyNowEvent(s, ev({ hook_event_name: "SubagentStop", agent_id: "a15eca",
    background_tasks: [{ id: "a15eca", type: "subagent", status: "running", description: "훅 확인용 짧은 작업" }] }), "/inst", T0 + 2000);
  assert.equal(s.tasks.a15eca.status, "done");
});

test("foreground agent: Pre then Post marks done", () => {
  const s = run([
    ev({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_use_id: "toolu_F", tool_input: { description: "검토" } }),
    ev({ hook_event_name: "PostToolUse", tool_name: "Agent", tool_use_id: "toolu_F", tool_input: { description: "검토" }, tool_response: { content: [] } }),
  ]);
  assert.equal(s.tasks["tu:toolu_F"].status, "done");
});

test("late async Pre after its Post does not resurrect the task", () => {
  const s = run([
    ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "toolu_X", tool_input: { command: "codex exec -s read-only x", description: "교차 검토" }, tool_response: "{}" }),
    ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "toolu_X", tool_input: { command: "codex exec -s read-only x", description: "교차 검토" } }),
  ]);
  assert.equal(s?.tasks?.["tu:toolu_X"], undefined);
});

test("background shell appears at Post and ends when the Stop snapshot drops it", () => {
  let s = run([
    ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "toolu_B", tool_input: { command: "sleep 20", description: "기다리기", run_in_background: true },
      tool_response: JSON.stringify({ backgroundTaskId: "b3ey0k3y6" }) }),
  ]);
  assert.equal(s.tasks.b3ey0k3y6.type, "shell");
  assert.equal(s.tasks.b3ey0k3y6.status, "running");
  s = applyNowEvent(s, ev({ hook_event_name: "Stop", background_tasks: [] }), "/inst", T0 + 5000);
  assert.equal(s.tasks.b3ey0k3y6.status, "done");
  assert.equal(s.state, "idle");
});

test("snapshot status mapping and crons", () => {
  const s = run([
    ev({ hook_event_name: "Stop", background_tasks: [
      { id: "x1", type: "shell", status: "running", description: "멈춘 것" },
      { id: "x2", type: "subagent", status: "running", description: "실패" },
    ] }),
    ev({ hook_event_name: "Stop", background_tasks: [
      { id: "x1", type: "shell", status: "killed", description: "멈춘 것" },
      { id: "x2", type: "subagent", status: "failed", description: "실패" },
      { id: "x3", type: "shell", status: "running", command: "watch.sh" },
    ], session_crons: [{ id: "c1", cron: "*/5 * * * *", prompt: "확인" }] }),
  ]);
  assert.equal(s.tasks.x1.status, "stopped");
  assert.equal(s.tasks.x2.status, "failed");
  assert.equal(s.tasks.x3.title, "watch.sh");
  assert.equal(s.tasks["cron:c1"].type, "schedule");
  assert.match(s.tasks["cron:c1"].title, /\*\/5/);
});

test("finished tasks are pruned after 15 minutes", () => {
  let s = run([
    ev({ hook_event_name: "Stop", background_tasks: [{ id: "old", type: "shell", status: "running", description: "끝" }] }),
    ev({ hook_event_name: "Stop", background_tasks: [{ id: "old", type: "shell", status: "completed", description: "끝" }] }),
  ]);
  assert.equal(s.tasks.old.status, "done");
  s = applyNowEvent(s, ev({ hook_event_name: "UserPromptSubmit", prompt: "다음" }), "/inst", T0 + 16 * 60 * 1000);
  assert.equal(s.tasks.old, undefined);
});

test("scrubLine masks secret shapes and control bytes", () => {
  assert.equal(scrubLine("key tokq7Rm2Lp9Vz4Kt8Wn3Ys6Bd1Xc5"), "key …");
  assert.equal(scrubLine("password=hunter2 x"), "password=… x");
  assert.equal(scrubLine("a\u0007b\nc"), "a b c");
  assert.equal(scrubLine("gb10-busy 상태"), "gb10-busy 상태");
});

test("recordNowEvent writes per-session files, honors the off switch, removes on SessionEnd", async () => {
  const root = await mkdtemp(join(tmpdir(), "vx-now-"));
  try {
    await mkdir(join(root, ".agent"), { recursive: true });
    await writeFile(join(root, ".agent", "vortex.json"), "{}");
    assert.equal(recordNowEvent(root, JSON.stringify(ev({ hook_event_name: "UserPromptSubmit", prompt: "hi" }))), "written");
    const file = join(nowBoardDir(root), SID + ".json");
    assert.equal(JSON.parse(await readFile(file, "utf8")).state, "working");
    assert.equal(recordNowEvent(root, JSON.stringify(ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t", tool_input: { command: "ls" } }))), "skipped");
    assert.equal(recordNowEvent(root, "not json"), "error");
    assert.equal(recordNowEvent(root, JSON.stringify(ev({ session_id: "../evil", hook_event_name: "Stop" }))), "skipped");
    assert.equal(recordNowEvent(root, JSON.stringify(ev({ hook_event_name: "SessionEnd" }))), "written");
    assert.equal(JSON.parse(await readFile(file, "utf8")).state, "ended");
    await writeFile(join(root, ".agent", "vortex.json"), JSON.stringify({ dashboard: { nowBoard: false } }));
    assert.equal(recordNowEvent(root, JSON.stringify(ev({ hook_event_name: "UserPromptSubmit", prompt: "hi" }))), "skipped");
    assert.deepEqual((await readdir(nowBoardDir(root))).filter((f) => !f.endsWith(".lock")), [SID + ".json"]);
    assert.equal(JSON.parse(await readFile(file, "utf8")).state, "ended", "switched off: the record is left as it was");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("init wires the recorder async on every board event, idempotently; global-setup does not", () => {
  const r = ensureVortexHooks({}, { guard: true });
  for (const evn of ["UserPromptSubmit", "Stop", "StopFailure", "SubagentStop", "SessionEnd", "PreToolUse", "PostToolUse", "PostToolUseFailure"]) {
    const groups = r.settings.hooks[evn].filter((g) => g.hooks.some((h) => h.command === NOW_RECORD_COMMAND));
    assert.equal(groups.length, 1, evn);
    assert.equal(groups[0].hooks[0].async, true);
  }
  assert.equal(r.settings.hooks.PreToolUse.find((g) => g.hooks.some((h) => h.command === NOW_RECORD_COMMAND)).matcher, "Agent|Task|Bash|TaskStop");
  const again = ensureVortexHooks(r.settings, { guard: true });
  assert.equal(again.alreadyWired, true);
  const global = ensureVortexHooks({});
  assert.ok(!JSON.stringify(global.settings).includes("now-record"));
});

test("TaskStop marks the stopped task; unknown ids are ignored", () => {
  let s = run([
    ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "toolu_S", tool_input: { command: "node server.mjs", description: "서버", run_in_background: true },
      tool_response: JSON.stringify({ backgroundTaskId: "srv1" }) }),
  ]);
  s = applyNowEvent(s, ev({ hook_event_name: "PostToolUse", tool_name: "TaskStop", tool_use_id: "toolu_T", tool_input: { task_id: "srv1" }, tool_response: "{}" }), "/inst", T0 + 1000);
  assert.equal(s.tasks.srv1.status, "stopped");
  assert.equal(applyNowEvent(s, ev({ hook_event_name: "PostToolUse", tool_name: "TaskStop", tool_use_id: "toolu_U", tool_input: { task_id: "nope" } }), "/inst", T0 + 2000), null);
  assert.equal(applyNowEvent(null, ev({ hook_event_name: "PreToolUse", tool_name: "TaskStop", tool_use_id: "toolu_V", tool_input: { task_id: "srv1" } }), "/inst", T0), null);
});

test("out-of-order async hooks: a late Post cannot revive a finished sub-agent; a late Stop cannot idle a working session", () => {
  let s = run([ev({ hook_event_name: "UserPromptSubmit", prompt: "go" })]);
  // SubagentStop handled first (its hook started at T0+5s) …
  s = applyNowEvent(s, ev({ hook_event_name: "SubagentStop", agent_id: "a1", background_tasks: [{ id: "a1", type: "subagent", status: "running", description: "x" }] }), "/inst", T0 + 5000);
  assert.equal(s.tasks.a1.status, "done");
  // … then the Agent PostToolUse whose hook started earlier (T0+4s)
  const late = applyNowEvent(s, ev({ hook_event_name: "PostToolUse", tool_name: "Agent", tool_use_id: "toolu_L", tool_input: { description: "x" },
    tool_response: JSON.stringify({ isAsync: true, agentId: "a1" }) }), "/inst", T0 + 4000);
  assert.equal((late ?? s).tasks.a1.status, "done");
  // a new prompt at T0+10s, then the previous turn's Stop (started T0+9s) arrives
  s = applyNowEvent(s, ev({ hook_event_name: "UserPromptSubmit", prompt: "next" }), "/inst", T0 + 10000);
  s = applyNowEvent(s, ev({ hook_event_name: "Stop", background_tasks: [] }), "/inst", T0 + 9000) ?? s;
  assert.equal(s.state, "working");
  assert.equal(s.topic, "next");
});

test("SessionEnd marks ended; earlier stragglers do not revive it, a later resume does", () => {
  let s = run([ev({ hook_event_name: "UserPromptSubmit", prompt: "go" })]);
  s = applyNowEvent(s, ev({ hook_event_name: "SessionEnd" }), "/inst", T0 + 5000);
  assert.equal(s.state, "ended");
  assert.equal(applyNowEvent(s, ev({ hook_event_name: "Stop", background_tasks: [] }), "/inst", T0 + 4000), null);
  const back = applyNowEvent(s, ev({ hook_event_name: "UserPromptSubmit", prompt: "resumed" }), "/inst", T0 + 60000);
  assert.equal(back.state, "working");
});

test("over the cap, finished entries go first and a long-running task survives", () => {
  const tasks = [{ id: "longrun", type: "shell", status: "running", description: "watch" }];
  for (let i = 0; i < 59; i++) tasks.push({ id: "f" + i, type: "shell", status: "running", description: "f" });
  const doneLater = tasks.map((x) => (x.id === "longrun" ? x : { ...x, status: "completed" }));
  let s = run([ev({ hook_event_name: "Stop", background_tasks: tasks }), ev({ hook_event_name: "Stop", background_tasks: doneLater })]);
  s = applyNowEvent(s, ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "toolu_N", tool_input: { command: "x", run_in_background: true },
    tool_response: JSON.stringify({ backgroundTaskId: "newbg" }) }), "/inst", T0 + 1000);
  assert.equal(s.tasks.longrun.status, "running");
  assert.equal(s.tasks.newbg.status, "running");
  assert.equal(Object.keys(s.tasks).length, 60);
});

test("TaskStop reaches the stored task through recordNowEvent (no state-free pre-check drop)", async () => {
  const root = await mkdtemp(join(tmpdir(), "vx-now-"));
  try {
    await mkdir(join(root, ".agent"), { recursive: true });
    await writeFile(join(root, ".agent", "vortex.json"), "{}");
    recordNowEvent(root, JSON.stringify(ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "x", run_in_background: true }, tool_response: JSON.stringify({ backgroundTaskId: "srv1" }) })), T0);
    assert.equal(recordNowEvent(root, JSON.stringify(ev({ hook_event_name: "PostToolUse", tool_name: "TaskStop", tool_use_id: "t2", tool_input: { task_id: "srv1" } })), T0 + 1000), "written");
    const s = JSON.parse(await readFile(join(nowBoardDir(root), SID + ".json"), "utf8"));
    assert.equal(s.tasks.srv1.status, "stopped");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a recorder entry in a non-canonical shape is moved back to one async group", () => {
  const r = ensureVortexHooks({ hooks: { PreToolUse: [
    { matcher: "Agent", hooks: [{ type: "command", command: NOW_RECORD_COMMAND }, { type: "command", command: "other" }] },
  ] } }, { guard: true });
  const groups = r.settings.hooks.PreToolUse.filter((g) => g.hooks.some((h) => h.command === NOW_RECORD_COMMAND));
  assert.equal(groups.length, 1);
  assert.equal(groups[0].matcher, "Agent|Task|Bash|TaskStop");
  assert.equal(groups[0].hooks[0].async, true);
  assert.ok(r.settings.hooks.PreToolUse.some((g) => g.matcher === "Agent" && g.hooks.length === 1 && g.hooks[0].command === "other"), "the user hook stays");
});

test("round-2 ordering gaps: a task first seen in an event older than a snapshot that omitted it is done; an older SubagentStop cannot finish a newer run", () => {
  let s = run([ev({ hook_event_name: "Stop", background_tasks: [] })], T0 + 5000);
  s = applyNowEvent(s, ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "toolu_O", tool_input: { command: "sleep 1", run_in_background: true },
    tool_response: JSON.stringify({ backgroundTaskId: "b1" }) }), "/inst", T0 + 4000);
  assert.equal(s.tasks.b1.status, "done");
  // a fresh background task after the snapshot is running
  s = applyNowEvent(s, ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "toolu_P", tool_input: { command: "sleep 9", run_in_background: true },
    tool_response: JSON.stringify({ backgroundTaskId: "b2" }) }), "/inst", T0 + 6000);
  assert.equal(s.tasks.b2.status, "running");
  // a1 resumed and recorded at T0+30s; a stale SubagentStop from T0+20s arrives
  s = applyNowEvent(s, ev({ hook_event_name: "PostToolUse", tool_name: "Agent", tool_use_id: "toolu_Q", tool_input: { description: "a" },
    tool_response: JSON.stringify({ isAsync: true, agentId: "a1" }) }), "/inst", T0 + 30000);
  s = applyNowEvent(s, ev({ hook_event_name: "SubagentStop", agent_id: "a1", background_tasks: [{ id: "a1", type: "subagent", status: "running" }] }), "/inst", T0 + 20000) ?? s;
  assert.equal(s.tasks.a1.status, "running");
});

test("round-3: a late older snapshot cannot add tasks; pruned finished entries are not resurrected by later snapshots", () => {
  let s = run([ev({ hook_event_name: "Stop", background_tasks: [] })], T0 + 5000);
  s = applyNowEvent(s, ev({ hook_event_name: "SubagentStop", agent_id: "a1", background_tasks: [{ id: "b1", type: "shell", status: "running", command: "sleep 1" }] }), "/inst", T0 + 4000) ?? s;
  assert.equal(s.tasks.b1, undefined);
  // finished at T, pruned after 16 minutes, then listed again as completed at 17 minutes
  let u = run([
    ev({ hook_event_name: "Stop", background_tasks: [{ id: "c1", type: "shell", status: "running", description: "x" }] }),
    ev({ hook_event_name: "Stop", background_tasks: [{ id: "c1", type: "shell", status: "completed", description: "x" }] }),
  ]);
  u = applyNowEvent(u, ev({ hook_event_name: "UserPromptSubmit", prompt: "later" }), "/inst", T0 + 16 * 60_000);
  assert.equal(u.tasks.c1, undefined);
  u = applyNowEvent(u, ev({ hook_event_name: "Stop", background_tasks: [{ id: "c1", type: "shell", status: "completed", description: "x" }] }), "/inst", T0 + 17 * 60_000);
  assert.equal(u.tasks.c1, undefined);
});

test("round-4: a stopped task pruned after 15 minutes is not revived by a much-delayed older running snapshot", () => {
  let s = run([
    ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "x", run_in_background: true }, tool_response: JSON.stringify({ backgroundTaskId: "A" }) }),
  ], T0);
  s = applyNowEvent(s, ev({ hook_event_name: "PostToolUse", tool_name: "TaskStop", tool_use_id: "t2", tool_input: { task_id: "A" } }), "/inst", T0 + 2000);
  s = applyNowEvent(s, ev({ hook_event_name: "UserPromptSubmit", prompt: "next" }), "/inst", T0 + 16 * 60_000);
  assert.equal(s.tasks.A, undefined);
  s = applyNowEvent(s, ev({ hook_event_name: "Stop", background_tasks: [{ id: "A", type: "shell", status: "running" }] }), "/inst", T0 + 1000) ?? s;
  assert.equal(s.tasks.A, undefined);
  assert.equal(s.state, "working");
});

test("PostToolUseFailure closes the entry its PreToolUse opened (failed, or stopped when interrupted)", () => {
  let s = run([
    ev({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_use_id: "toolu_F1", tool_input: { description: "검토" } }),
    ev({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "toolu_F2", tool_input: { command: "codex exec -s read-only x", description: "교차 검토" } }),
  ]);
  s = applyNowEvent(s, ev({ hook_event_name: "PostToolUseFailure", tool_name: "Agent", tool_use_id: "toolu_F1", tool_input: { description: "검토" }, error: "boom" }), "/inst", T0 + 5000);
  s = applyNowEvent(s, ev({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_use_id: "toolu_F2", tool_input: { command: "codex exec -s read-only x" }, is_interrupt: true }), "/inst", T0 + 6000);
  assert.equal(s.tasks["tu:toolu_F1"].status, "failed");
  assert.equal(s.tasks["tu:toolu_F2"].status, "stopped");
  // a failed ordinary command never touches the board
  assert.equal(applyNowEvent(s, ev({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_use_id: "toolu_F3", tool_input: { command: "ls" } }), "/inst", T0 + 7000), null);
});

test("StopFailure (turn ended on an API error) marks the session idle", () => {
  const s = run([ev({ hook_event_name: "UserPromptSubmit", prompt: "go" }), ev({ hook_event_name: "StopFailure", error: "overloaded" })]);
  assert.equal(s.state, "idle");
});

test("the CLI reads a large hook payload whole (ids sit after a big tool_response)", async () => {
  const { spawnSync } = await import("node:child_process");
  const root = await mkdtemp(join(tmpdir(), "vx-now-cli-"));
  try {
    await mkdir(join(root, ".agent"), { recursive: true });
    await writeFile(join(root, ".agent", "vortex.json"), "{}");
    const cli = new URL("./vortex-cli.mjs", import.meta.url);
    const env = { ...process.env, CLAUDE_PROJECT_DIR: root, VORTEX_REPO_ROOT: root };
    const { fileURLToPath } = await import("node:url");
    const send = (p) => spawnSync(process.execPath, [fileURLToPath(cli), "now-record"], { input: JSON.stringify(p), env, encoding: "utf8" });
    send(ev({ cwd: root, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "toolu_BIG", tool_input: { command: "codex exec -s read-only x", description: "검토" } }));
    // key order as Claude Code sends it: tool_response BEFORE tool_use_id
    send({ ...base, cwd: root, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "codex exec -s read-only x" },
      tool_response: JSON.stringify({ stdout: "x".repeat(600 * 1024) }), tool_use_id: "toolu_BIG" });
    const s = JSON.parse(await readFile(join(nowBoardDir(root), SID + ".json"), "utf8"));
    assert.equal(s.tasks["tu:toolu_BIG"].status, "done");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a background task of another kind (e.g. workflow) closes when a fresh snapshot drops it", () => {
  const s = run([
    ev({ hook_event_name: "Stop", background_tasks: [{ id: "work-1", type: "workflow", status: "running", description: "w" }] }),
    ev({ hook_event_name: "Stop", background_tasks: [] }),
  ]);
  assert.equal(s.tasks["work-1"].type, "other");
  assert.equal(s.tasks["work-1"].status, "done");
});

test("lastRunningAt marks the last time a task was seen running and survives its closing", () => {
  const s = run([
    ev({ hook_event_name: "Stop", background_tasks: [{ id: "b9", type: "shell", status: "running", description: "x" }] }),
    ev({ hook_event_name: "Stop", background_tasks: [] }),
  ]);
  assert.equal(s.tasks.b9.status, "done");
  assert.equal(s.tasks.b9.lastRunningAt, new Date(T0).toISOString());
});

test("a background command without a description is titled by its program name only; credential options are masked", () => {
  assert.equal(commandTitle("curl -u admin:hunter2 https://example.test/x"), "curl …");
  assert.equal(commandTitle("API_KEY=abc123 /usr/local/bin/deploy --token xyz"), "command");
  assert.equal(commandTitle("watch.sh"), "watch.sh");
  const s = run([
    ev({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "toolu_C", tool_input: { command: "curl -u admin:hunter2 https://h/x", run_in_background: true },
      tool_response: JSON.stringify({ backgroundTaskId: "c1" }) }),
    ev({ hook_event_name: "Stop", background_tasks: [{ id: "c2", type: "shell", status: "running", command: "mysql --password=s3cret -h db" }] }),
  ]);
  assert.equal(s.tasks.c1.title, "curl …");
  assert.equal(s.tasks.c2.title, "mysql …");
  assert.ok(!JSON.stringify(s).includes("hunter2") && !JSON.stringify(s).includes("s3cret"));
  // descriptions keep their text but credential shapes inside them are masked
  assert.equal(scrubLine("call api with -u admin:pw and --token abc"), "call api with -u … and --token …");
  assert.equal(scrubLine("Authorization: Bearer abc.def"), "Authorization: …");
  assert.equal(scrubLine("fetch https://me:pw@host/x"), "fetch https://…@host/x");
});

test("round 6: quoted assignments are skipped whole, anything unparsed falls back to a fixed word, glued -u is masked", () => {
  assert.equal(commandTitle('DEPLOY_TOKEN="fixture markerABC" sleep 5'), "command");
  assert.equal(commandTitle("PW='a b' curl x"), "command");
  assert.equal(commandTitle('A="x \\" y" B=2 node run.js'), "command");
  assert.equal(commandTitle('"weird prog" arg'), "command");
  assert.equal(commandTitle("$(echo secret) go"), "command");
  assert.equal(commandTitle("TOKEN=abc"), "command");
  assert.equal(scrubLine("curl -ubuild:fixturepw https://e.test"), "curl -u… https://e.test");
  assert.equal(scrubLine("npm run build -- --use-x"), "npm run build -- --use-x");
});

test("a prompt queued while the previous turn finishes keeps the session working when that turn's late Stop arrives", () => {
  let s = run([ev({ hook_event_name: "UserPromptSubmit", prompt: "first", prompt_id: "p-1" })]);
  // the user queues a second prompt (its hook fires at submission)…
  s = applyNowEvent(s, ev({ hook_event_name: "UserPromptSubmit", prompt: "second", prompt_id: "p-2" }), "/inst", T0 + 10_000);
  // …then the FIRST turn ends; its Stop starts a second later and carries the first prompt's id
  s = applyNowEvent(s, ev({ hook_event_name: "Stop", prompt_id: "p-1", background_tasks: [{ id: "bg9", type: "shell", status: "running", description: "x" }] }), "/inst", T0 + 11_000);
  assert.equal(s.state, "working", "the queued prompt's turn is in progress");
  assert.equal(s.topic, "second");
  assert.equal(s.tasks.bg9.status, "running", "the late Stop's snapshot is still applied");
  // the second turn's own Stop does idle the session
  s = applyNowEvent(s, ev({ hook_event_name: "Stop", prompt_id: "p-2", background_tasks: [] }), "/inst", T0 + 20_000);
  assert.equal(s.state, "idle");
});

test("Stops without a prompt id, or with an unknown one, behave as before", () => {
  let s = run([ev({ hook_event_name: "UserPromptSubmit", prompt: "a", prompt_id: "p-1" })]);
  s = applyNowEvent(s, ev({ hook_event_name: "Stop", background_tasks: [] }), "/inst", T0 + 5_000);
  assert.equal(s.state, "idle");
  s = applyNowEvent(s, ev({ hook_event_name: "UserPromptSubmit", prompt: "b", prompt_id: "p-2" }), "/inst", T0 + 6_000);
  s = applyNowEvent(s, ev({ hook_event_name: "Stop", prompt_id: "p-notification-turn", background_tasks: [] }), "/inst", T0 + 7_000);
  assert.equal(s.state, "idle", "a turn we never saw start (e.g. a notification) still ends as idle");
  // the superseded list stays bounded
  for (let i = 3; i < 40; i++) s = applyNowEvent(s, ev({ hook_event_name: "UserPromptSubmit", prompt: "x", prompt_id: `p-${i}` }), "/inst", T0 + 10_000 + i);
  assert.ok(s.supersededPrompts.length <= 20);
  // odd-shaped ids are ignored
  s = applyNowEvent(s, ev({ hook_event_name: "UserPromptSubmit", prompt: "y", prompt_id: "../bad id" }), "/inst", T0 + 60_000);
  assert.ok(!s.supersededPrompts.some((x) => x.id === "../bad id") && s.promptId !== "../bad id");
});

test("a superseded Stop keeps the session working however late it comes (a blocking Stop hook can stretch the old turn)", () => {
  let s = run([ev({ hook_event_name: "UserPromptSubmit", prompt: "A", prompt_id: "p-A" })]);
  s = applyNowEvent(s, ev({ hook_event_name: "UserPromptSubmit", prompt: "B", prompt_id: "p-B" }), "/inst", T0 + 10_000);
  // the old turn ends 40 s later (another Stop hook made it rewrite its answer)
  s = applyNowEvent(s, ev({ hook_event_name: "Stop", prompt_id: "p-A", background_tasks: [] }), "/inst", T0 + 50_000);
  assert.equal(s.state, "working", "the queued prompt B is still to be answered");
  // B's own Stop ends the work (a merged turn that never sends B's Stop is caught by the
  // dashboard reading the transcript's end-of-turn record)
  s = applyNowEvent(s, ev({ hook_event_name: "Stop", prompt_id: "p-B", background_tasks: [] }), "/inst", T0 + 90_000);
  assert.equal(s.state, "idle");
});

test("topic: a prompt that starts with pasted content takes the user's own words; harness turns are skipped", () => {
  const P = '<pasted_content id="x1">\n| a | b |\n</pasted_content id="x1">';
  assert.equal(topicOf(P + "\n\nwhich step next"), "which step next");
  assert.equal(topicOf("look at this table\n" + P), "look at this table");
  assert.equal(topicOf(P), PASTED_TOPIC);
  assert.equal(topicOf("<task-notification>\n<task-id>x</task-id>\n</task-notification>"), undefined);
  assert.equal(topicOf("<system-reminder>x</system-reminder>"), undefined);
  assert.equal(topicOf("plain question"), "plain question");
  // a paste that itself contains a block: nothing inside the outer paste becomes the title
  const nested = '<pasted_content id="o">\nexample:\n<pasted_content id="i">x</pasted_content id="i">\nprivate note\n</pasted_content id="o">';
  assert.equal(topicOf(nested), PASTED_TOPIC);
  assert.equal(topicOf(nested + "\nmy ask"), "my ask");
  // an opening tag with no closing tag: only the text before it counts
  assert.equal(topicOf("before\n<pasted_content id=\"u\">\nsecret"), "before");
  // the user's words BETWEEN two pastes are kept
  assert.equal(topicOf(P + "\ncompare the two\n" + P.replace(/x1/g, "x2")), "compare the two");
  // a closing tag with ANOTHER id inside a paste does not end it early
  assert.equal(topicOf('<pasted_content id="outer">\n</pasted_content id="example">\nsample text\n</pasted_content id="outer">'), PASTED_TOPIC);
  assert.equal(topicOf('<pasted_content id="outer">\n</pasted_content id="example">\nsample\n</pasted_content id="outer">\nmine'), "mine");
  // a look-alike tag name is ordinary text, not a paste
  assert.equal(topicOf("Explain <pasted_content_example> in the docs"), "Explain <pasted_content_example> in the docs");
  // the outer block left open, an inner one closed: nothing after the inner close leaks
  assert.equal(topicOf('ask\n<pasted_content id="o">\n<pasted_content id="i">x</pasted_content id="i">\nsecret'), "ask");
  // a huge run of opening tags with no ">" is handled in linear time
  const t0 = Date.now();
  assert.equal(topicOf("hi " + "<pasted_content ".repeat(50_000)), "hi");
  assert.ok(Date.now() - t0 < 1000, "linear on a huge unclosed input");
  // a known wrapper name needs a boundary; a look-alike tag is not skipped as harness
  assert.equal(topicOf("<system-reminder-example> hi"), undefined);   // still starts with "<": not a title
  assert.equal(topicOf("<task-notification>\nx"), undefined);
  // a prompt submitted through the board: the paste no longer hides the topic
  let s = run([ev({ hook_event_name: "UserPromptSubmit", prompt: "first", prompt_id: "p-1" })]);
  s = applyNowEvent(s, ev({ hook_event_name: "UserPromptSubmit", prompt: P + "\n\nsecond", prompt_id: "p-2" }), "/inst", T0 + 5_000);
  assert.equal(s.topic, "second");
});

test("round 1: a malformed supersededPrompts field in the board file does not break recording", () => {
  const broken = { ...run([ev({ hook_event_name: "UserPromptSubmit", prompt: "A", prompt_id: "p-A" })]), supersededPrompts: "oops" };
  const s = applyNowEvent(broken, ev({ hook_event_name: "UserPromptSubmit", prompt: "B", prompt_id: "p-B" }), "/inst", T0 + 5_000);
  assert.equal(s.promptId, "p-B");
  assert.deepEqual(s.supersededPrompts.map((x) => x.id), ["p-A"]);
});

// ── which Claude Code process runs the session (host-process.ts) ──
import { findHost, parseWindowsRows, parsePosixRows, isClaudeHost, lookupHostProcess, linuxStartToken } from "../dist/host-process.js";
import { needsHostLookup } from "../dist/now-board.js";

test("host: the nearest Claude Code ancestor of the hook, with its start token", () => {
  // observed on Windows 2026-12-18: node.exe -> bash.exe x3 -> claude.exe -> pwsh.exe
  const rows = parseWindowsRows(JSON.stringify([
    { ProcessId: 50, ParentProcessId: 40, Name: "node.exe", CommandLine: "node vortex.mjs now-record", Start: "1" },
    { ProcessId: 40, ParentProcessId: 30, Name: "bash.exe", CommandLine: "bash -c x", Start: "2" },
    { ProcessId: 30, ParentProcessId: 20, Name: "claude.exe", CommandLine: "claude", Start: "134419979232364550" },
    { ProcessId: 20, ParentProcessId: 10, Name: "claude.exe", CommandLine: "claude", Start: "9" },
  ]));
  assert.deepEqual(findHost(rows, 40), { pid: 30, start: "134419979232364550" });
  // no Claude ancestor, a broken chain, or a cycle -> unknown
  assert.equal(findHost(rows.filter((r) => r.pid !== 30 && r.pid !== 20), 40), null);
  assert.equal(findHost(rows, 99), null);
  assert.equal(findHost([{ pid: 1, ppid: 2, name: "a", cmd: "", start: "" }, { pid: 2, ppid: 1, name: "b", cmd: "", start: "" }], 1), null);
  // a Claude process without a readable start time is unknown, not "found"
  assert.equal(findHost([{ pid: 1, ppid: 0, name: "claude.exe", cmd: "", start: "" }], 1), null);
  assert.equal(parseWindowsRows("not json"), null);
  assert.equal(parseWindowsRows(JSON.stringify([{ Name: "x" }])), null);
});

test("host: Claude Code is the native binary or node running the npm package", () => {
  const r = (name, cmd) => ({ pid: 1, ppid: 0, name, cmd, start: "s" });
  assert.ok(isClaudeHost(r("claude.exe", "")));
  assert.ok(isClaudeHost(r("claude", "claude --resume x")));
  assert.ok(isClaudeHost(r("2.1.0", "/Users/u/.local/share/claude/versions/2.1.0")));
  assert.ok(isClaudeHost(r("node.exe", "node C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js")));
  assert.ok(isClaudeHost(r("node", "node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js")));
  assert.ok(!isClaudeHost(r("node.exe", "node vortex.mjs now-record")));
  assert.ok(!isClaudeHost(r("bash", "bash -c claude")));
});

test("host: ps output (C locale) parses into rows with a whitespace-normalized lstart token", () => {
  const rows = parsePosixRows([
    "  501     1 Fri Dec  4 09:01:02 2026 /bin/zsh -l",
    "  777   501 Fri Dec 18 01:19:29 2026 claude --resume abc",
    "  900   777 Fri Dec 18 01:20:00 2026 node /x/vortex.mjs now-record",
    "garbage",
  ].join("\n"));
  assert.deepEqual(findHost(rows, 900), { pid: 777, start: "Fri Dec 18 01:19:29 2026" });
  assert.equal(rows[0].start, "Fri Dec 4 09:01:02 2026");
  assert.equal(parsePosixRows(""), null);
});

test("host: a failing or slow listing gives null, never an exception", () => {
  assert.equal(lookupHostProcess(() => { throw new Error("timeout"); }, "win32", 1), null);
  assert.equal(lookupHostProcess(() => "", "linux", 1), null);
  const out = JSON.stringify([{ ProcessId: 5, ParentProcessId: 4, Name: "claude.exe", CommandLine: "", Start: "77" }]);
  assert.deepEqual(lookupHostProcess(() => out, "win32", 5), { pid: 5, start: "77" });
});

test("host: recorded on creation, replaced on a resume, cleared when a lookup finds nothing", () => {
  const H = { pid: 30, start: "s1" };
  let s = applyNowEvent(null, ev({ hook_event_name: "UserPromptSubmit", prompt: "go" }), "/inst", T0, H);
  assert.equal(s.hostPid, 30);
  assert.equal(s.hostStart, "s1");
  // not looked up this time -> kept
  s = applyNowEvent(s, ev({ hook_event_name: "Stop" }), "/inst", T0 + 1000);
  assert.equal(s.hostPid, 30);
  // the window closed mid-turn, then the session was resumed in a new process: new host, idle
  s = applyNowEvent({ ...s, state: "working" }, ev({ hook_event_name: "SessionStart", source: "resume" }), "/inst", T0 + 2000, { pid: 31, start: "s2" });
  assert.equal(s.hostPid, 31);
  assert.equal(s.state, "idle");
  // compaction (which can run inside a turn) keeps the state
  s = applyNowEvent({ ...s, state: "working" }, ev({ hook_event_name: "SessionStart", source: "compact" }), "/inst", T0 + 3000, { pid: 31, start: "s2" });
  assert.equal(s.state, "working");
  // a lookup that found nothing must not leave a stale host behind
  s = applyNowEvent(s, ev({ hook_event_name: "SessionStart", source: "resume" }), "/inst", T0 + 4000, null);
  assert.equal(s.hostPid, undefined);
  assert.equal(s.hostStart, undefined);
  // an older lookup handled late does not overwrite a newer one
  s = applyNowEvent(s, ev({ hook_event_name: "SessionStart", source: "resume" }), "/inst", T0 + 6000, { pid: 40, start: "n" });
  s = applyNowEvent(s, ev({ hook_event_name: "UserPromptSubmit", prompt: "x" }), "/inst", T0 + 5000, { pid: 39, start: "o" });
  assert.equal(s.hostPid, 40);
  // SessionStart never creates a record
  assert.equal(applyNowEvent(null, ev({ hook_event_name: "SessionStart", source: "startup" }), "/inst", T0, H), null);
});

test("host: looked up only on the record's first event, a resume, or a prompt whose host is missing or gone", () => {
  const p = (e, o = {}) => ev({ hook_event_name: e, ...o });
  const rec = { hostPid: process.pid, hostStart: "s" };
  assert.equal(needsHostLookup(null, p("UserPromptSubmit")), true);
  assert.equal(needsHostLookup(null, p("PostToolUse")), true);
  assert.equal(needsHostLookup(null, p("SessionStart")), false);
  assert.equal(needsHostLookup(null, p("SessionEnd")), false);
  assert.equal(needsHostLookup(rec, p("SessionStart", { source: "resume" })), true);
  assert.equal(needsHostLookup(rec, p("UserPromptSubmit")), false);
  assert.equal(needsHostLookup(rec, p("Stop")), false);
  assert.equal(needsHostLookup({}, p("UserPromptSubmit")), true);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.equal(needsHostLookup({ hostPid: dead, hostStart: "s" }, p("UserPromptSubmit")), true);
});

test("host: recordNowEvent writes the looked-up host and looks up only when needed", async () => {
  const root = await mkdtemp(join(tmpdir(), "nowhost-"));
  try {
    let calls = 0;
    const lookupHost = () => { calls++; return { pid: process.pid, start: "tok" }; };
    assert.equal(recordNowEvent(root, JSON.stringify(ev({ hook_event_name: "UserPromptSubmit", prompt: "hi" })), T0, { lookupHost }), "written");
    assert.equal(recordNowEvent(root, JSON.stringify(ev({ hook_event_name: "Stop" })), T0 + 1000, { lookupHost }), "written");
    assert.equal(recordNowEvent(root, JSON.stringify(ev({ hook_event_name: "UserPromptSubmit", prompt: "again" })), T0 + 2000, { lookupHost }), "written");
    assert.equal(calls, 1);
    const s = JSON.parse(await readFile(join(nowBoardDir(root), SID + ".json"), "utf8"));
    assert.equal(s.hostPid, process.pid);
    assert.equal(s.hostStart, "tok");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("host (round 1): ps runs under the C locale and UTC, so a time zone change cannot alter the start token", () => {
  let seen;
  lookupHostProcess((cmd, args, opts) => { seen = { cmd, args, env: opts.env }; return ""; }, "darwin", 1);
  assert.equal(seen.cmd, "ps");
  assert.equal(seen.env.LC_ALL, "C");
  assert.equal(seen.env.TZ, "UTC");
});

test("host (round 2): on Linux the start token comes from /proc (stable under clock adjustments), not ps lstart", () => {
  const ps = "  777   501 Thu Dec 17 16:57:23 2026 claude\n  900   777 Thu Dec 17 16:57:30 2026 node hook\n";
  assert.deepEqual(lookupHostProcess(() => ps, "linux", 900, (pid) => (pid === 777 ? "proc:26681" : null)), { pid: 777, start: "proc:26681" });
  // an unreadable /proc entry: unknown rather than an lstart token that can drift
  assert.equal(lookupHostProcess(() => ps, "linux", 900, () => null), null);
  // macOS keeps the lstart text
  assert.deepEqual(lookupHostProcess(() => ps, "darwin", 900, () => "proc:1"), { pid: 777, start: "Thu Dec 17 16:57:23 2026" });
  const stat = "1 (sys temd) (x) S 0 1 1 0 -1 4194560 5315 59223 118 1263 10 17 49 43 20 0 1 0 26681 22417408 3068 18446744073709551615 1 1 0";
  assert.equal(linuxStartToken(1, () => stat), "proc:26681");
  assert.equal(linuxStartToken(1, () => { throw new Error("ENOENT"); }), null);
});

test("a rename refused while another process has the board open (Windows EPERM) is retried, not dropped", () => {
  const dir = mkdtempSync(join(tmpdir(), "vx-now-ren-"));
  try {
    const file = join(dir, "s.json"), tmp = file + ".1.tmp";
    writeFileSync(tmp, "new");
    let calls = 0;
    replaceFile(tmp, file, (a, b) => {
      if (++calls < 3) throw Object.assign(new Error("busy"), { code: "EPERM" });
      renameSync(a, b);
    });
    assert.equal(calls, 3);
    assert.equal(readFileSync(file, "utf8"), "new");
    // any other error is not retried, and the temporary file is not left behind
    writeFileSync(tmp, "x");
    let once = 0;
    assert.throws(() => replaceFile(tmp, file, () => { once++; throw Object.assign(new Error("gone"), { code: "ENOENT" }); }), { code: "ENOENT" });
    assert.equal(once, 1);
    assert.equal(existsSync(tmp), false);
    // contention that never clears: gives up after about a second, keeps the board as it was,
    // removes the temporary file and reports the failure (recordNowEvent returns "error")
    writeFileSync(tmp, "newer");
    const t = Date.now();
    assert.throws(() => replaceFile(tmp, file, () => { throw Object.assign(new Error("held"), { code: "EPERM" }); }), { code: "EPERM" });
    const took = Date.now() - t;
    assert.ok(took >= 900 && took < 3000, `gave up after ${took} ms`);
    assert.equal(readFileSync(file, "utf8"), "new");
    assert.equal(existsSync(tmp), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PostToolUse is recorded while a reader holds the board file open (the dashboard polling it)", async () => {
  const root = await mkdtemp(join(tmpdir(), "vx-now-hold-"));
  try {
    const launch = ev({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_use_id: "toolu_held", tool_input: { description: "묶음 4", run_in_background: true } });
    assert.equal(recordNowEvent(root, JSON.stringify(ev({ hook_event_name: "UserPromptSubmit", prompt: "x" })), T0, { lookupHost: () => null }), "written");
    assert.equal(recordNowEvent(root, JSON.stringify(launch), T0 + 1000), "written");
    const file = join(nowBoardDir(root), SID + ".json");
    // a separate process opens the board for reading and keeps it open for 300 ms
    const holder = spawn(process.execPath, ["-e", `const fs=require("fs");const fd=fs.openSync(${JSON.stringify(file)},"r");process.stdout.write("open\\n");setTimeout(()=>fs.closeSync(fd),300);`]);
    await new Promise((res) => holder.stdout.once("data", res));
    const post = ev({ hook_event_name: "PostToolUse", tool_name: "Agent", tool_use_id: "toolu_held", tool_input: launch.tool_input, tool_response: { isAsync: true, agentId: "aHeld1" } });
    assert.equal(recordNowEvent(root, JSON.stringify(post), T0 + 2000), "written");
    await new Promise((res) => holder.once("exit", res));
    const s = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(s.tasks["tu:toolu_held"], undefined);
    assert.equal(s.tasks.aHeld1?.status, "running");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
