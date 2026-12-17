// Dashboard process snapshot (procs.mjs): one shared, filtered process list replaces the per-count PowerShell
// scripts. Checks that every count equals what the former scripts computed, that at most one PowerShell runs per
// 15 s however often the page asks, and the auto-exit rule (a failed or old probe is never "no session").
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import { readFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { sessionHostState, filetimeMs, linuxStartToken } from "../dashboard/procs.mjs";
import { PROC_NAMES, PROC_SCRIPT, PROC_SNAPSHOT_MS, PROC_RETAIN_MS, PROC_MAX_BYTES, PROC_TIMEOUT_MS, parseProcRows, createProcessSnapshot, agentCounts, agentSessionTotal, codexCount, extractionWorkerPids, extractionRuns } from "../dashboard/procs.mjs";

const serverSrc = readFileSync(fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url)), "utf8");
let fails = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  " + String(detail).slice(0, 400)}`); if (!ok) fails++; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- reference: the former PowerShell filters, transcribed (-ieq / -match are case-insensitive; a missing
// CommandLine or ExecutablePath is $null: -match is false and -notmatch is true). They ran over ALL processes.
const m = (s, re) => s != null && new RegExp(re, "i").test(s);
const nm = (s, re) => !m(s, re);
const ieq = (a, b) => String(a).toLowerCase() === b;
const ref = {
  cl: (p) => p.filter((x) => (ieq(x.Name, "claude.exe") && nm(x.ExecutablePath, "AnthropicClaude") && nm(x.CommandLine, "--type=")) ||
    (ieq(x.Name, "node.exe") && m(x.CommandLine, "node_modules[\\\\/](?:@anthropic-ai[\\\\/])?claude"))),
  codex(p, interactive) {
    const notExec = (x) => !interactive || nm(x.CommandLine, "\\sexec(\\s|$)");
    const native = p.filter((x) => ieq(x.Name, "codex.exe") && notExec(x)).length;
    return native > 0 ? native : p.filter((x) => ieq(x.Name, "node.exe") && m(x.CommandLine, "@openai[\\\\/]codex[\\\\/]bin[\\\\/]codex\\.js") && notExec(x)).length;
  },
  agent(p) {
    const cl = ref.cl(p), ids = cl.map((x) => x.ProcessId);
    const claude = cl.filter((x) => !ids.includes(x.ParentProcessId) && nm(x.CommandLine, "VORTEX_ONTOS_WORKER") && nm(x.CommandLine, "\\sdaemon\\s+run|--bg-pty-host")).length;
    return { "claude-code": claude, codex: ref.codex(p, false) };
  },
  total: (p) => ref.cl(p).length + ref.codex(p, false),
  workers: (p) => p.filter((x) => ieq(x.Name, "claude.exe") && m(x.CommandLine, "VORTEX_ONTOS_WORKER")).map((x) => x.ProcessId),
  runs: (p) => p.filter((x) => (ieq(x.Name, "node.exe") || ieq(x.Name, "npm.exe")) && m(x.CommandLine, "enrich-conversation|enrich-ontos|vortex catch-up"))
    .map((x) => ({ pid: x.ProcessId, kind: m(x.CommandLine, "enrich-conversation") ? "enrich-conversation" : m(x.CommandLine, "vortex catch-up") ? "vortex catch-up" : "enrich-ontos" })),
};
const P = (ProcessId, ParentProcessId, Name, CommandLine, ExecutablePath = null) => ({ ProcessId, ParentProcessId, Name, CommandLine, ExecutablePath });
const base = [
  P(4, 0, "System", null),
  P(100, 1, "explorer.exe", "C:\\Windows\\explorer.exe"),
  P(200, 100, "WindowsTerminal.exe", "wt.exe"),
  P(300, 200, "claude.exe", "\"C:\\Users\\u\\.local\\bin\\claude.exe\"", "C:\\Users\\u\\.local\\bin\\claude.exe"),            // a human session
  P(301, 200, "CLAUDE.EXE", "claude --resume", "C:\\Users\\u\\.local\\bin\\claude.exe"),                                           // upper-case name
  P(310, 300, "claude.exe", "claude.exe --print x", "C:\\Users\\u\\.local\\bin\\claude.exe"),                                      // parent is claude: a helper
  P(320, 1, "claude.exe", "claude.exe daemon run", "C:\\Users\\u\\.local\\bin\\claude.exe"),                                       // background daemon
  P(321, 320, "claude.exe", "claude.exe --bg-pty-host 5", "C:\\Users\\u\\.local\\bin\\claude.exe"),                                // pty host
  P(330, 1, "claude.exe", null, null),                                                                                                // access denied: no command line
  P(340, 1, "claude.exe", "claude.exe", "C:\\Users\\u\\AppData\\Local\\AnthropicClaude\\app-1\\claude.exe"),                      // Desktop app
  P(341, 340, "claude.exe", "claude.exe --type=renderer", "C:\\Users\\u\\AppData\\Local\\AnthropicClaude\\app-1\\claude.exe"),   // Electron child
  P(342, 1, "claude.exe", "claude.exe --TYPE=gpu-process", "D:\\x\\claude.exe"),                                                  // --type= in other case
  P(350, 900, "claude.exe", "claude.exe -p \"VORTEX_ONTOS_WORKER chunk\"", "C:\\Users\\u\\.local\\bin\\claude.exe"),               // extraction worker
  P(351, 900, "cmd.exe", "cmd /c claude VORTEX_ONTOS_WORKER"),                                                                      // its wrapper (not claude.exe)
  P(360, 200, "node.exe", "node C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js"),           // npm wrapper
  P(361, 200, "node.exe", "node /usr/lib/node_modules/claude/cli.js"),                                                              // other wrapper path
  P(362, 360, "node.exe", "node C:\\x\\node_modules\\@anthropic-ai\\claude-code\\mcp.js"),                                         // child of the wrapper
  P(370, 1, "node.exe", "node C:\\proj\\server.js"),                                                                                 // unrelated node
  P(380, 1, "node.exe", "node C:\\inst\\node_modules\\@vortex-os\\ontos\\scripts\\enrich-conversation.mjs"),                       // extraction run
  P(381, 1, "npm.exe", "npm exec vortex catch-up"),
  P(382, 1, "Node.exe", "node enrich-ontos.mjs --all"),
  P(383, 1, "python.exe", "python enrich-conversation.py"),                                                                         // not node/npm
  P(900, 1, "pwsh.exe", "pwsh -File C:\\inst\\.codex\\ontos-autopilot.ps1 -IntervalMinutes 30"),
];
const codexNative = [
  P(500, 200, "codex.exe", "codex"),
  P(501, 1, "codex.exe", "codex exec --json review"),
  P(502, 1, "codex.exe", "codex.exe exec"),
  P(503, 1, "codex.exe", null),
  P(504, 1, "node.exe", "node C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js"),
];
const codexNode = [
  P(600, 200, "node.exe", "node C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js"),
  P(601, 1, "node.exe", "node C:/npm/node_modules/@openai/codex/bin/codex.js exec --full-auto"),
  P(602, 1, "NODE.EXE", "node C:\\npm\\node_modules\\@OpenAI\\Codex\\bin\\codex.js resume"),
];
const onlyExec = [P(700, 1, "codex.exe", "codex exec x"), P(701, 1, "node.exe", "node node_modules/@openai/codex/bin/codex.js")];
// what the filtered snapshot query returns: only the listed process names (Win32_Process Name compares without case)
const snapshotOf = (all) => parseProcRows(JSON.stringify(all.filter((x) => PROC_NAMES.includes(String(x.Name).toLowerCase()))));

for (const [label, all] of [["no codex", base], ["native codex", [...base, ...codexNative]], ["codex via node", [...base, ...codexNode]], ["only codex exec", [...base, ...onlyExec]], ["nothing", []]]) {
  const rows = snapshotOf(all);
  check(`${label}: human sessions per host equal the former script`, same(agentCounts(rows), ref.agent(all)), `${JSON.stringify(agentCounts(rows))} vs ${JSON.stringify(ref.agent(all))}`);
  check(`${label}: auto-exit total equals the former script (workers included)`, agentSessionTotal(rows) === ref.total(all), `${agentSessionTotal(rows)} vs ${ref.total(all)}`);
  check(`${label}: interactive codex count equals the former script`, codexCount(rows, { interactive: true }) === ref.codex(all, true), `${codexCount(rows, { interactive: true })} vs ${ref.codex(all, true)}`);
  check(`${label}: extraction worker pids equal the former script`, same(extractionWorkerPids(rows), ref.workers(all)));
  check(`${label}: extraction runs (pid and kind) equal the former script`, same(extractionRuns(rows), ref.runs(all)), JSON.stringify(extractionRuns(rows)));
}
{
  const rows = snapshotOf(base);
  check("the fixture really exercises the exclusions (1 human claude via exe, 2 upper/no-cmd, 2 node wrappers)", same(agentCounts(rows), { "claude-code": 5, codex: 0 }) && extractionWorkerPids(rows).join() === "350", JSON.stringify(agentCounts(rows)));
  check("codex: native codex.exe wins over node; interactive drops `exec`", codexCount(snapshotOf(codexNative)) === 4 && codexCount(snapshotOf(codexNative), { interactive: true }) === 2 && codexCount(snapshotOf(codexNode), { interactive: true }) === 2);
}

// ---- the query and its parsing
check("the query asks only for the process names the counts use, with the fields they need", PROC_NAMES.every((n) => PROC_SCRIPT.includes(`Name='${n}'`)) && /Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine/.test(PROC_SCRIPT) && /ConvertTo-Json -Compress -InputObject @\(/.test(PROC_SCRIPT) && /OutputEncoding=\[Text\.Encoding\]::UTF8/.test(PROC_SCRIPT));
check("the query fails (non-zero exit) on a WMI error instead of printing an empty list", /\$ErrorActionPreference='Stop'/.test(PROC_SCRIPT) && /Get-CimInstance Win32_Process -ErrorAction Stop/.test(PROC_SCRIPT));
check("parse: one process (an object, not a list), an empty list, and garbage",
  parseProcRows('{"ProcessId":5,"ParentProcessId":1,"Name":"claude.exe","ExecutablePath":null,"CommandLine":null}')?.[0]?.cmd === "" && same(parseProcRows("[]"), []) && parseProcRows("oops") === null && parseProcRows('"x"') === null);
check("parse: blank output or a row without a numeric ProcessId is a failed probe, not an empty list",
  parseProcRows("") === null && parseProcRows("  \r\n") === null && parseProcRows("{}") === null && parseProcRows('[{"ProcessId":"7"},{"ProcessId":8,"Name":"node.exe"}]') === null);

// ---- the runner: at most one PowerShell per 15 s, one at a time, never waited for
{
  let clock = 1_000_000;
  const calls = [];
  const run = (cmd, args, opts, cb) => { calls.push({ cmd, args, opts, cb }); };
  const snap = createProcessSnapshot({ run, platform: "win32", now: () => clock });
  const answer = (i, rows, err = null) => calls[i].cb(err, err ? "" : JSON.stringify(rows));
  check("before the first answer: null (unknown), one probe started", snap.get() === null && calls.length === 1);
  check("the probe has a timeout, an output cap and no window", calls[0].opts.timeout === PROC_TIMEOUT_MS && calls[0].opts.maxBuffer === PROC_MAX_BYTES && calls[0].opts.windowsHide === true && calls[0].cmd === "powershell.exe" && calls[0].args.at(-1) === PROC_SCRIPT);
  clock += 20_000; snap.get(); snap.get();
  check("while a probe is in flight no second one starts (even past 15 s)", calls.length === 1);
  answer(0, [P(1, 0, "claude.exe", "claude")]);
  check("the answer is used at once", snap.get()?.rows.length === 1 && calls.length === 1);
  // a page polling every 3 s for 60 s
  for (let t = 0; t < 60_000; t += 3000) { clock += 3000; snap.get(); if (calls.length && calls.at(-1).cb && !calls.at(-1).done) { calls.at(-1).done = true; calls.at(-1).cb(null, "[]"); } }
  check(`20 status calls over 60 s start at most 4 probes (one per ${PROC_SNAPSHOT_MS / 1000} s)`, calls.length - 1 <= 4 && calls.length - 1 >= 3, String(calls.length - 1));
  // failures keep the last good list for a minute, then the answer is unknown
  const good = snap.get();
  clock += PROC_SNAPSHOT_MS; snap.get(); calls.at(-1).cb(new Error("boom"), "");
  check("a failed refresh keeps the last good list", snap.get() === good || same(snap.get()?.rows, good?.rows));
  clock += PROC_RETAIN_MS + 1;
  const n0 = calls.length;
  check("... but not longer than a minute: then unknown (null)", snap.get() === null && calls.length === n0 + 1);
  calls.at(-1).cb(null, "not json");
  check("an unreadable answer counts as a failure", snap.get() === null);
}
{
  // auto-exit's waiting form
  let clock = 5_000_000;
  const calls = [];
  const snap = createProcessSnapshot({ run: (c, a, o, cb) => calls.push(cb), platform: "win32", now: () => clock });
  const p1 = snap.fresh(), p2 = snap.fresh();
  check("fresh(): concurrent callers share one probe", calls.length === 1);
  calls[0](null, JSON.stringify([P(1, 0, "codex.exe", "codex")]));
  const [s1, s2] = await Promise.all([p1, p2]);
  check("fresh(): both get the new list", s1?.rows.length === 1 && s2 === s1 || same(s2, s1));
  clock += 5000;
  const s3 = await snap.fresh();
  check("fresh(): a list under 15 s old is reused without a probe", s3?.rows.length === 1 && calls.length === 1);
  clock += PROC_SNAPSHOT_MS;
  const p4 = snap.fresh();
  check("fresh(): an older list is not trusted: a new probe starts", calls.length === 2);
  calls[1](new Error("timeout"), "");
  check("fresh(): a failed probe is null (unknown), never an old list taken for the present", (await p4) === null);
  const off = createProcessSnapshot({ run: () => { throw new Error("must not run"); }, platform: "linux" });
  check("not Windows: no probe, null", off.get() === null && (await off.fresh()) === null);
  let throws = 0;
  const throwing = createProcessSnapshot({ run: () => { throws++; throw new Error("spawn failed"); }, platform: "win32", now: () => clock });
  check("a probe that cannot start is a failure, not a crash", throwing.get() === null && (await throwing.fresh()) === null);
  clock += PROC_SNAPSHOT_MS;
  throwing.get();
  check("... and does not block later probes", throws === 3, String(throws));
  let sync = 0;
  const instant = createProcessSnapshot({ run: (c, a, o, cb) => { sync++; cb(null, "[]"); }, platform: "win32", now: () => clock });
  instant.get(); clock += PROC_SNAPSHOT_MS; instant.get();
  check("an answer that arrives at once does not block later probes", sync === 2, String(sync));
}

// ---- the server uses the snapshot everywhere
{
  check("server: no per-count PowerShell process query is left (Win32_Process only in procs.mjs)", !/Win32_Process/.test(serverSrc) && !/function psOutput/.test(serverSrc));
  check("server: auto-exit reads the shared snapshot's waiting form and keeps null for a failed probe", /procSnapshot\.fresh\(\)\.then\(\(s\) => resolve\(s \? agentSessionTotal\(s\.rows\) : null\), \(\) => resolve\(null\)\)/.test(serverSrc));
  // the autopilot check: a live pid missing from a snapshot taken after the pid file was written is another process
  const a = serverSrc.indexOf("function autopilotProcByPid("), b = serverSrc.indexOf("function readAutopilot(");
  let snapNow = null;
  const fn = new Function("procSnapshot", "join", "INSTANCE_ROOT", "process", serverSrc.slice(a, b) + "\nreturn autopilotProcByPid;")(
    // win32.join: the faked win32 platform must not take the host's separator (PR #63 round 1: failed on Linux)
    { get: () => snapNow }, win32.join, "C:\\inst", { platform: "win32" });
  const rows = parseProcRows(JSON.stringify([P(900, 1, "pwsh.exe", "pwsh -NoProfile -File C:\\inst\\.codex\\ontos-autopilot.ps1 -IntervalMinutes 30 -HostName gb10 -Model m1"), P(901, 1, "pwsh.exe", "pwsh -File D:\\other\\.codex\\ontos-autopilot.ps1"), P(902, 1, "node.exe", "node x")]));
  check("autopilot: no snapshot yet is inconclusive", fn(900, 1000) === null);
  snapNow = { rows, at: 2000, takenAt: 2000 };
  check("autopilot: our pwsh with its interval, host and model", same(fn(900, 1000), { ours: true, intervalMinutes: 30, host: "gb10", model: "m1" }));
  check("autopilot: another instance's autopilot or another program is not ours", same(fn(901, 1000), { ours: false }) && same(fn(902, 1000), { ours: false }));
  check("autopilot: a pid missing from a snapshot taken after the pid file is not ours", same(fn(999, 1000), { ours: false }));
  check("autopilot: a snapshot older than the pid file (or a file of unknown age) says nothing, found or not", fn(999, 3000) === null && fn(999, Infinity) === null && fn(902, 3000) === null && fn(900, 3000) === null);
}

// ---- a session's recorded Claude Code process (hostPid + hostStart) against the snapshot ----
{
  check("snapshot carries each process's exact start time as a string", /CreationDate\.ToFileTimeUtc\(\)\.ToString\(\)/.test(PROC_SCRIPT) &&
    parseProcRows(JSON.stringify([{ ProcessId: 7, Name: "claude.exe", Start: "134419979232364550" }]))[0].start === "134419979232364550" &&
    parseProcRows(JSON.stringify([{ ProcessId: 7, Name: "claude.exe" }]))[0].start === "");
  const START = "134419979232364550", startMs = filetimeMs(START);
  check("FILETIME string -> epoch ms", startMs === Date.UTC(2026, 11, 17, 16, 18, 43, 236) && Number.isNaN(filetimeMs("x")) && Number.isNaN(filetimeMs(5)));
  const rec = { hostPid: 30, hostStart: START };
  const snap = (rows, takenAt = startMs + 60_000) => ({ rows, at: takenAt, takenAt });
  const row = (pid, start) => ({ pid, ppid: 1, name: "claude.exe", path: "", cmd: "", start });
  // the Windows path by default: the checks must not depend on the platform the test runs on (CI runs Linux)
  const st = (r, o) => sessionHostState(r, { now: startMs + 61_000, gone: () => false, platform: "win32", ...o });
  check("host: the recorded process in a newer snapshot is alive", st(rec, { snapshot: snap([row(30, START)]) }) === "alive");
  check("host: a pid with no process at all is gone, with or without a snapshot", st(rec, { gone: () => true }) === "gone");
  check("host: a newer snapshot without the pid is gone", st(rec, { snapshot: snap([row(31, START)]) }) === "gone");
  check("host: the pid held by a process started at another time is gone (reuse)", st(rec, { snapshot: snap([row(30, "134419979232364551")]) }) === "gone");
  check("host: no snapshot, an old one, one taken before the host started, or an unreadable start time is unknown",
    st(rec, {}) === "unknown" && st(rec, { snapshot: snap([], startMs + 60_000 - PROC_SNAPSHOT_MS - PROC_TIMEOUT_MS - 2_000) }) === "unknown" &&
    st(rec, { snapshot: snap([], startMs - 1) }) === "unknown" && st(rec, { snapshot: snap([row(30, "")]) }) === "unknown" &&
    st(rec, { gone: () => null }) === "unknown");
  check("host: a record without the fields (older recorder, failed lookup) is unknown",
    st({}, { gone: () => true }) === "unknown" && st({ hostPid: 30 }, { gone: () => true }) === "unknown" && st({ hostPid: "30", hostStart: START }, { gone: () => true }) === "unknown");
  const tok = "Fri Dec 18 01:19:29 2026";
  check("host (macOS/Linux): ps lstart equal -> alive, different -> gone, unknown -> unknown",
    st({ hostPid: 30, hostStart: tok }, { platform: "darwin", posixStart: () => tok }) === "alive" &&
    st({ hostPid: 30, hostStart: tok }, { platform: "darwin", posixStart: () => "Fri Dec 18 01:19:30 2026" }) === "gone" &&
    st({ hostPid: 30, hostStart: tok }, { platform: "darwin", posixStart: () => null }) === "unknown");
  // PR #74 bot round 1: a board written on another system (WSL vs Windows) names a pid of another process table
  const dead = { gone: () => true, posixStart: () => "x", snapshot: snap([]) };
  check("host: a start token of another platform's form is unknown, before the pid is looked at",
    st({ hostPid: 26681, hostStart: "proc:123" }, { ...dead, platform: "win32" }) === "unknown" &&
    st({ hostPid: 30, hostStart: tok }, { ...dead, platform: "win32" }) === "unknown" &&
    st({ hostPid: 30, hostStart: START }, { ...dead, platform: "linux" }) === "unknown" &&
    st({ hostPid: 30, hostStart: tok }, { ...dead, platform: "linux" }) === "unknown" &&
    st({ hostPid: 30, hostStart: "proc:123" }, { ...dead, platform: "darwin" }) === "unknown" &&
    st({ hostPid: 30, hostStart: START }, { ...dead, platform: "darwin" }) === "unknown");
  check("host: this platform's own form still reaches the pid check",
    st({ hostPid: 30, hostStart: START }, { ...dead, platform: "win32" }) === "gone" &&
    st({ hostPid: 30, hostStart: "proc:123" }, { ...dead, platform: "linux" }) === "gone" &&
    st({ hostPid: 30, hostStart: tok }, { ...dead, platform: "darwin" }) === "gone");
}

{
  // Linux start token from /proc/<pid>/stat (fixture: a real WSL line, 2026-12-18; starttime stayed 26681 while
  // `ps` lstart of the same process took four values in 90 s)
  const stat = "1 (systemd) S 0 1 1 0 -1 4194560 5315 59223 118 1263 10 17 49 43 20 0 1 0 26681 22417408 3068 18446744073709551615 1 1 0 0 0 0 671173123 4096 1260 0 0 0 17 2 0 0 0 0 0 0 0 0 0 0 0 0 0";
  const odd = "777 (we ird) (x) S 1 777 777 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 99123 1 1 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 2 0 0 0 0 0";
  check("linux: start token is /proc stat field 22, also with spaces and parentheses in the name",
    linuxStartToken(1, () => stat) === "proc:26681" && linuxStartToken(777, () => odd) === "proc:99123");
  check("linux: an unreadable or malformed stat gives null (unknown)",
    linuxStartToken(1, () => { throw new Error("ENOENT"); }) === null && linuxStartToken(1, () => "1 (x) S") === null);
  const rec = { hostPid: 1, hostStart: "proc:26681" };
  const L = { platform: "linux", gone: () => false };
  check("linux: same token alive, another token gone, unreadable unknown",
    sessionHostState(rec, { ...L, posixStart: (p) => linuxStartToken(p, () => stat) }) === "alive" &&
    sessionHostState(rec, { ...L, posixStart: (p) => linuxStartToken(p, () => odd) }) === "gone" &&
    sessionHostState(rec, { ...L, posixStart: () => null }) === "unknown");
}

console.log(fails ? `\n${fails} FAIL` : "\nall PASS");
process.exitCode = fails ? 1 : 0;
