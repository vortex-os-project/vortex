// One shared snapshot of the processes the dashboard asks about (Windows), and the counts read from it.
//
// Until 2026-12-12 every count ran its own PowerShell + `Get-CimInstance Win32_Process` (about seven scripts, each
// refreshed every 2 s), so each /api/status started several powershell.exe at once: PowerShell start-up plus the
// WMI provider made the CPU jump every few seconds. Now ONE filtered query feeds every count:
// - at most one refresh in flight, started at most every PROC_SNAPSHOT_MS; a caller never waits for it (it gets the
//   last good snapshot, or null before the first one: "unknown", which the callers already show as 0);
// - a failed refresh keeps the last good snapshot for PROC_RETAIN_MS, then the answer becomes null;
// - fresh() is the waiting form for the auto-exit check, which must never take an old or failed probe for "no session".
// Command lines stay in this process's memory: they are matched here and never logged or sent anywhere.

import { readFileSync } from "node:fs";

export const PROC_NAMES = ["claude.exe", "node.exe", "npm.exe", "codex.exe", "pwsh.exe", "powershell.exe"];
export const PROC_SNAPSHOT_MS = 15_000;
export const PROC_RETAIN_MS = 60_000;
export const PROC_TIMEOUT_MS = 10_000;
export const PROC_MAX_BYTES = 8 * 1024 * 1024;
// UTF-8 output so a command line with non-ASCII paths matches as written; -InputObject keeps a one-row answer an
// array; -ErrorAction Stop makes a failed WMI query exit non-zero instead of printing an empty list (which would
// read as "no sessions" and could let auto-exit stop the dashboard)
export const PROC_SCRIPT =
  "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
  "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -ErrorAction Stop -Filter \"" +
  PROC_NAMES.map((n) => `Name='${n}'`).join(" OR ") +
  "\" | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine," +
  // start time as an exact FILETIME string (a number would lose digits in JSON); compared with the token a
  // Claude Code session's board records for its own process (session-rituals host-process.ts)
  "@{n='Start';e={if($_.CreationDate){$_.CreationDate.ToFileTimeUtc().ToString()}else{''}}})";

// PowerShell's JSON → [{ pid, ppid, name, path, cmd }], or null when it is not a list of processes (blank output,
// not JSON, or any row without a numeric ProcessId: a malformed answer is a failed probe, never an empty list)
export function parseProcRows(text) {
  let v;
  const s = String(text || "").trim();
  if (!s) return null;
  try { v = JSON.parse(s); } catch { return null; }
  if (v && !Array.isArray(v) && typeof v === "object") v = [v];
  if (!Array.isArray(v) || !v.every((r) => r && typeof r === "object" && Number.isInteger(r.ProcessId))) return null;
  const str = (x) => (typeof x === "string" ? x : "");
  return v.map((r) => ({ pid: r.ProcessId, ppid: Number.isInteger(r.ParentProcessId) ? r.ParentProcessId : null, name: str(r.Name), path: str(r.ExecutablePath), cmd: str(r.CommandLine), start: str(r.Start) }));
}

// run = child_process.execFile (or a test double); now = clock
export function createProcessSnapshot({ run, platform = process.platform, now = Date.now, command = "powershell.exe" } = {}) {
  let rows = null, at = 0, takenAt = 0, triedAt = -Infinity, flight = null;
  function refresh() {
    if (flight) return flight;
    const started = now();
    triedAt = started;
    let resolve;
    const mine = new Promise((r) => { resolve = r; });
    flight = mine; // set before the probe starts, so an answer that arrives at once (or a throw) still clears it
    // the next probe is due PROC_SNAPSHOT_MS after this one ENDS, so a slow probe never runs back to back
    const done = (ok) => { if (flight === mine) flight = null; triedAt = now(); resolve(ok ? { rows, at, takenAt } : null); };
    try {
      run(command, ["-NoProfile", "-NonInteractive", "-Command", PROC_SCRIPT],
        { timeout: PROC_TIMEOUT_MS, maxBuffer: PROC_MAX_BYTES, encoding: "utf8", windowsHide: true },
        (err, stdout) => {
          const parsed = err ? null : parseProcRows(stdout);
          if (parsed) { rows = parsed; at = now(); takenAt = started; }
          done(!!parsed);
        });
    } catch { done(false); }
    return mine;
  }
  return {
    // the snapshot to use now ({ rows, at, takenAt }) or null; starts a background refresh when one is due
    get() {
      if (platform !== "win32") return null;
      if (!flight && now() - triedAt >= PROC_SNAPSHOT_MS) refresh();
      return rows && now() - at <= PROC_RETAIN_MS ? { rows, at, takenAt } : null;
    },
    // a snapshot younger than maxAgeMs, waiting for a refresh when needed; null when the probe fails
    async fresh(maxAgeMs = PROC_SNAPSHOT_MS) {
      if (platform !== "win32") return null;
      if (rows && now() - at < maxAgeMs) return { rows, at, takenAt };
      return refresh(); // a refresh already in flight is joined, not doubled
    },
  };
}

// ── counts (the filters of the former per-count PowerShell scripts; -match / -ieq are case-insensitive) ──
const isName = (r, n) => r.name.toLowerCase() === n;
const NOT_EXEC = /\sexec(\s|$)/i;
const CODEX_JS = /@openai[\\/]codex[\\/]bin[\\/]codex\.js/i;
// Claude Code: native claude.exe (minus the Desktop app's install and its Electron --type= children) or the npm
// node.exe wrapper
export function claudeProcs(rows) {
  return rows.filter((r) =>
    (isName(r, "claude.exe") && !/AnthropicClaude/i.test(r.path) && !/--type=/i.test(r.cmd)) ||
    (isName(r, "node.exe") && /node_modules[\\/](?:@anthropic-ai[\\/])?claude/i.test(r.cmd)));
}
// Codex: native codex.exe, else node.exe running @openai/codex/bin/codex.js; interactive = without `exec`
export function codexCount(rows, { interactive = false } = {}) {
  const keep = (r) => !interactive || !NOT_EXEC.test(r.cmd);
  const native = rows.filter((r) => isName(r, "codex.exe") && keep(r)).length;
  return native > 0 ? native : rows.filter((r) => isName(r, "node.exe") && CODEX_JS.test(r.cmd) && keep(r)).length;
}
// Linux start token: "proc:" + field 22 (starttime, clock ticks since boot) of /proc/<pid>/stat, read after the
// last ")" (the command name may hold spaces and parentheses). Unlike `ps` lstart it does not move when the wall
// clock is adjusted. Same form as session-rituals host-process.ts linuxStartToken. null when unreadable.
export function linuxStartToken(pid, read = (p) => readFileSync(p, "utf8")) {
  try {
    const s = read(`/proc/${pid}/stat`);
    const v = s.slice(s.lastIndexOf(")") + 2).split(" ")[19];
    return /^\d+$/.test(v ?? "") ? "proc:" + v : null;
  } catch { return null; }
}

// FILETIME (100 ns since 1601, as a decimal string) -> epoch ms, or NaN
export function filetimeMs(s) {
  if (typeof s !== "string" || !/^\d{1,20}$/.test(s)) return NaN;
  return Number(BigInt(s) / 10000n) - 11644473600000;
}

// Is the Claude Code process recorded on a session's board (hostPid + hostStart, written by the session's own
// hooks) still the one running it? "alive" | "gone" | "unknown". Only "gone" changes what the board shows.
// - gone(pid): true when no process has that pid at all (ESRCH), false when one does, null when unknown.
// - Windows: the shared snapshot lists every claude.exe and node.exe with its start time. A snapshot taken after
//   the host started that lacks the pid, or holds it with another start time (the pid was reused), means gone.
// - elsewhere: posixStart(pid) = the pid's current start token in the recorder's form, null when unknown
//   (Linux: linuxStartToken below; macOS: `ps` lstart under LC_ALL=C, TZ=UTC).
// A record without these fields (older recorder, lookup failed) is "unknown": the time-based rules apply. So is a
// record written on another system (a WSL board read by a Windows dashboard, or the reverse): its pid belongs to
// another process table, so its start token must be in this platform's form before the pid is looked at.
const START_FORMS = {
  win32: /^\d{1,20}$/,
  linux: /^proc:\d+$/,
  other: /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/, // ps lstart, LC_ALL=C (macOS)
};
export function sessionHostState(rec, { snapshot = null, now = Date.now(), gone = () => null, posixStart = null, platform = process.platform } = {}) {
  const pid = rec && rec.hostPid, start = rec && rec.hostStart;
  if (!Number.isInteger(pid) || pid <= 0 || typeof start !== "string" || !start) return "unknown";
  if (!(START_FORMS[platform] ?? START_FORMS.other).test(start)) return "unknown";
  if (gone(pid) === true) return "gone";
  if (posixStart) {
    const cur = posixStart(pid);
    return typeof cur === "string" && cur ? (cur === start ? "alive" : "gone") : "unknown";
  }
  const startMs = filetimeMs(start);
  if (!snapshot || now - snapshot.at > PROC_SNAPSHOT_MS + PROC_TIMEOUT_MS || !(snapshot.takenAt > startMs)) return "unknown";
  const row = snapshot.rows.find((r) => r.pid === pid);
  if (!row) return "gone";
  if (!row.start) return "unknown";
  return row.start === start ? "alive" : "gone";
}

// Called before other hosts are added. Only a fresh, unambiguous process list
// can shorten the board's timeouts. Never infer identity from prompt text.
// With no interactive Codex process at all, no Codex thread can be waiting or
// working: such items whose last activity is older than the list are dropped
// (a window closed mid-turn otherwise shows "running", then "unknown", for hours).
export function visibleCodexItems(items, snapshot, now) {
  // Allow the previous answer during a normal asynchronous refresh.
  if (!snapshot || now - snapshot.at > PROC_SNAPSHOT_MS + PROC_TIMEOUT_MS) return items;
  for (const { name, cmd } of snapshot.rows) {
    if (!name || (/^node\.exe$/i.test(name) && !cmd)) return items;
    // Even an explicit resume ID only identifies the initial thread. A user
    // can switch threads inside the same process without changing its argv.
    if (/^codex\.exe$/i.test(name) && !/^(?:"[^"]+"|\S+)\s+exec(?:\s|$)/.test(cmd)) return items;
    if (/^node\.exe$/i.test(name) && CODEX_JS.test(cmd) &&
        !/^(?:"[^"]+"|\S+)\s+(?:"[^"]*codex\.js"|\S*codex\.js)\s+exec(?:\s|$)/i.test(cmd)) return items;
  }

  const stale = (i) => Date.parse(i.updatedAt) < snapshot.takenAt;
  const byId = new Map(items.map(i => [i.id, i]));
  const parents = new Set();
  for (const item of items) {
    if ((item.state !== "running" && item.state !== "unknown") || stale(item)) continue;
    let id = item.parent;
    while (id && !parents.has(id)) {
      parents.add(id);
      id = byId.get(id)?.parent;
    }
  }
  const removed = new Set();
  const visible = items.filter(i => {
    if (!["waiting", "running", "unknown"].includes(i.state) || parents.has(i.id) || !stale(i)) return true;
    removed.add(i.id);
    return false;
  });
  for (const item of visible) if (removed.has(item.parent)) delete item.parent;
  return visible;
}

// Human sessions per host: no extraction workers (VORTEX_ONTOS_WORKER), no Claude Code infrastructure (the
// background daemon, its pty host, and any Claude process whose parent is a Claude process)
export function agentCounts(rows) {
  const cl = claudeProcs(rows);
  const ids = new Set(cl.map((r) => r.pid));
  const claude = cl.filter((r) => !ids.has(r.ppid) && !/VORTEX_ONTOS_WORKER/i.test(r.cmd) && !/\sdaemon\s+run|--bg-pty-host/i.test(r.cmd)).length;
  return { "claude-code": claude, codex: codexCount(rows) };
}
// auto-exit: every Claude and Codex process, extraction workers included (a running extraction keeps the dashboard up)
export function agentSessionTotal(rows) {
  return claudeProcs(rows).length + codexCount(rows);
}
// extraction workers: the claude.exe processes that carry the worker marker (their wrappers are not claude.exe)
export function extractionWorkerPids(rows) {
  return rows.filter((r) => isName(r, "claude.exe") && /VORTEX_ONTOS_WORKER/i.test(r.cmd)).map((r) => r.pid);
}
// extraction runs started by node or npm: pid and kind
export function extractionRuns(rows) {
  return rows.filter((r) => (isName(r, "node.exe") || isName(r, "npm.exe")) && /enrich-conversation|enrich-ontos|vortex catch-up/i.test(r.cmd))
    .map((r) => ({ pid: r.pid, kind: /enrich-conversation/i.test(r.cmd) ? "enrich-conversation" : /vortex catch-up/i.test(r.cmd) ? "vortex catch-up" : "enrich-ontos" }));
}
