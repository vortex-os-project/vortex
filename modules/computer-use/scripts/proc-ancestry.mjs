// computer-use — process table + ancestor chains (shared by mcp-stdio.mjs and speak-reply-hook.mjs).
//
// WHY: the reply-voice Stop hook runs as a SEPARATE process and must find the TTS settings of ITS OWN session's
// MCP server among several live ones. Both descend from the same AI-host process (Claude/Codex/…), so the server
// publishes its ancestor PID chain and the hook picks the publisher sharing the NEAREST common ancestor with
// itself (owner-approved fix 2026-07-21 for the "second session steals the first session's reading voice"
// collision — the old file was keyed by cwd, so same-dir sessions overwrote each other).
//
// Nearest-common-ancestor DEPTH, not mere intersection (Codex r1 #1): two sessions launched from one terminal
// share every ancestor from the terminal up (explorer/systemd/…), so "any common pid" would match both. The
// hook's own session server intersects its chain at the AI-host hop (depth 1-2); a sibling session only meets
// at the terminal or deeper — the smallest intersection index wins, and a TIE is ambiguity, never a pick.
// Known structural limit (Codex r1 #5, documented): a host shape where ONE long-lived process parents every
// session's server AND hook gives all candidates identical depth — that tie resolves to silence; only a
// host-provided session id could do better, and none is passed to MCP servers today.
//
// Everything is derived from ONE process-table snapshot per call (Windows: a single PowerShell/CIM query;
// POSIX: /proc scan, then one `ps -eo`), so a chain walk costs one subprocess spawn total, not one per hop
// (Codex r1 #7). The table also carries each pid's creation time, letting callers detect PID REUSE — a
// recorded (pid, created) pair identifies a process instance, `kill(pid, 0)` alone does not (Codex r1 #4).
// All best-effort: on failure the chain degrades to [ppid] and created to null — callers must treat missing
// data as "unknown", never as "not my session".

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const MAX_DEPTH = 32;

// created: whole seconds since the Unix epoch, or null when the platform couldn't say. Tolerance for equality
// checks (POSIX derives it from `etimes`, which can wobble a second between snapshots; CIM is exact).
export const CREATED_TOLERANCE_S = 5;

function winTable() {
  const map = new Map();
  const script =
    `$e=[datetime]'1970-01-01 00:00:00Z';Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate|ForEach-Object{` +
    `$c='';if($_.CreationDate){$c=[int64]($_.CreationDate.ToUniversalTime()-$e).TotalSeconds};` +
    `[Console]::Out.WriteLine("$($_.ProcessId)|$($_.ParentProcessId)|$c")}`;
  try {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    for (const line of String(r.stdout || '').split(/\r?\n/)) {
      const [pid, ppid, created] = line.trim().split('|');
      const p = parseInt(pid, 10);
      if (!Number.isInteger(p) || p <= 0) continue;
      map.set(p, { ppid: parseInt(ppid, 10) || 0, created: created ? parseInt(created, 10) : null });
    }
  } catch {}
  return map;
}

// ps `etime` ([[dd-]hh:]mm:ss) → elapsed seconds; null on anything unparseable. Exported for its unit tests.
export function parseEtime(s) {
  const m = String(s || '').trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  return (parseInt(m[1] || '0', 10) * 86400) + (parseInt(m[2] || '0', 10) * 3600) + (parseInt(m[3], 10) * 60) + parseInt(m[4], 10);
}

function posixTable() {
  const map = new Map();
  const now = Math.floor(Date.now() / 1000);
  try {   // /proc first: no subprocess at all. `created` is the kernel starttime in clock ticks — an OPAQUE
    // per-boot instance token, not epoch seconds; sameInstance only ever compares tokens from the same source
    // on the same machine, so units never mix (Codex r2 #1: a null here disabled PID-reuse detection on Linux).
    for (const n of readdirSync('/proc')) {
      if (!/^\d+$/.test(n)) continue;
      try {
        const stat = readFileSync(`/proc/${n}/stat`, 'utf8');
        const f = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);   // f[0] = field 3 (state) … starttime = field 22 → f[19]
        const st = parseInt(f[19], 10);
        map.set(parseInt(n, 10), { ppid: parseInt(f[1], 10) || 0, created: Number.isInteger(st) ? st : null });
      } catch {}
    }
    if (map.size) return map;
  } catch {}
  // No /proc (macOS): GNU-only `etimes` first, then portable `etime` parsed by hand (Codex r2 #2 — Darwin ps
  // has no `etimes`, and an empty table here would push every lookup into the degraded unverified mode).
  // absolute path: an inherited PATH must not substitute ps
  // A run that did not finish cleanly is refused at the door (psStdoutOrThrow): its partial stdout never becomes a table.
  return posixTableFromPs((col) => psStdoutOrThrow(spawnSync(existsSync('/bin/ps') ? '/bin/ps' : 'ps', ['-eo', `pid=,ppid=,${col}`], { encoding: 'utf8', timeout: 5000 })));
}

// The door for a `ps` run: only a run that EXITED by itself is accepted. A spawn error or timeout (`error`) and a
// run killed by a signal (`signal` set, no `error` — PR #33 r3, reproduced) both mean partial output. A non-zero
// exit STATUS is fine: Darwin ps exits 1 on the unknown `etimes` keyword yet prints a usable pid/ppid table.
export function psStdoutOrThrow(r) {
  if (!r || r.error) throw (r && r.error) || new Error('ps did not run');
  if (r.signal) throw new Error(`ps killed by ${r.signal}`);
  return String(r.stdout || '');
}

// The `ps` half of posixTable, with the command injected (`runPs(col)` → stdout, or throws) so the pass logic is
// testable without a real process table. Darwin ps does NOT fail on the unknown `etimes` keyword: it warns on
// stderr and still prints pid/ppid with an EMPTY time column. Accepting that table left every `created` null on
// macOS (PID-reuse detection off, measured 2026-12-10), so a pass with no times at all falls through to the
// portable `etime` — but its pid/ppid rows are kept, so a failing second pass can't throw the ancestry away.
// `now` is taken AFTER each pass returns (a number fixes it, for tests): a first pass that hung for seconds must
// not skew the second pass's creation times past the 5 s tolerance (PR #33 r4).
export function posixTableFromPs(runPs, now = () => Math.floor(Date.now() / 1000)) {
  const nowFn = typeof now === 'function' ? now : () => now;
  let untimed = null;
  for (const col of ['etimes=', 'etime=']) {
    const map = new Map();
    let timed = 0;
    try {
      const out = String(runPs(col) || '');
      const t = nowFn();
      for (const line of out.split(/\n/)) {
        const [pid, ppid, et] = line.trim().split(/\s+/);
        const p = parseInt(pid, 10);
        if (!Number.isInteger(p) || p <= 0) continue;
        const e = col === 'etimes=' ? (/^\d+$/.test(et || '') ? parseInt(et, 10) : null) : parseEtime(et);
        if (e != null) timed++;
        map.set(p, { ppid: parseInt(ppid, 10) || 0, created: e != null ? t - e : null });
      }
    } catch { continue; }
    if (map.size && (timed > 0 || col === 'etime=')) return map;
    if (map.size && !untimed) untimed = map;
  }
  return untimed || new Map();
}

// One snapshot of the live process table: Map<pid, {ppid, created|null}>. Empty map on total failure.
export function procTable() {
  return process.platform === 'win32' ? winTable() : posixTable();
}

// Ancestor PIDs of `pid` (nearest first: [parent, grandparent, …]) read from a snapshot. Pure — no I/O.
export function chainFromTable(table, pid = process.pid) {
  const out = [];
  const seen = new Set([Number(pid)]);
  let cur = table instanceof Map ? table.get(Number(pid)) : null;
  for (let i = 0; i < MAX_DEPTH && cur; i++) {
    const pp = Number(cur.ppid);
    if (!Number.isInteger(pp) || pp <= 0 || seen.has(pp)) break;   // seen-guard: PID-reuse can fabricate cycles
    out.push(pp); seen.add(pp);
    cur = table.get(pp);
  }
  // Guarantee at least the direct parent when the table had nothing for us (masked /proc, CIM failure).
  if (!out.length && Number(pid) === process.pid && Number.isInteger(process.ppid) && process.ppid > 0) out.push(process.ppid);
  return out;
}

// Convenience: chain for this process from a fresh snapshot (one spawn).
export function ancestorChain(pid = process.pid) {
  return chainFromTable(procTable(), pid);
}

// Does a recorded (pid, created) still name the SAME process instance in this snapshot? `true` needs the pid
// present AND, when both sides know a creation time, agreement within tolerance. A side that doesn't know
// (null) can't veto — pid presence then decides (best-effort floor, same as the old kill(pid,0) probe).
export function sameInstance(table, pid, created) {
  const row = table instanceof Map ? table.get(Number(pid)) : null;
  if (!row) return false;
  if (created != null && row.created != null) return Math.abs(Number(created) - Number(row.created)) <= CREATED_TOLERANCE_S;
  return true;
}

// Index into `myChain` of the NEAREST ancestor also present in `theirHosts` (Infinity when disjoint).
export function nearestCommonDepth(myChain, theirHosts) {
  if (!Array.isArray(myChain) || !Array.isArray(theirHosts) || !theirHosts.length) return Infinity;
  const theirs = new Set(theirHosts.map(Number));
  for (let i = 0; i < myChain.length; i++) if (theirs.has(Number(myChain[i]))) return i;
  return Infinity;
}
