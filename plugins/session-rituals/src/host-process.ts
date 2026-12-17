/**
 * Which Claude Code process is running this hook — so the dashboard can tell a
 * session whose window was closed mid-turn (no SessionEnd, no Stop) from one
 * that is still working.
 *
 * A hook runs as a descendant of the Claude Code process (observed on Windows
 * 2026-12-18: node.exe → bash.exe ×3 → claude.exe). We list the processes once,
 * walk up from our parent, and take the NEAREST Claude Code ancestor. With its
 * pid we keep a start-time token, so a pid the OS later hands to another
 * process never passes for the host:
 *  - Windows: Win32_Process.CreationDate as a FILETIME string (exact; the same
 *    value the dashboard's process snapshot reads).
 *  - Linux: `proc:<starttime>` from /proc/<pid>/stat (clock ticks since boot).
 *    Not `ps` lstart: that is boot time + uptime, recomputed on every read, and
 *    it moves by seconds when the wall clock is adjusted (NTP, WSL resync) —
 *    measured 2026-12-18 in WSL: four values for one live process in 90 s.
 *  - macOS: `ps` lstart under LC_ALL=C and TZ=UTC (the text depends on the
 *    locale and the time zone, so both sides pin them and compare the text,
 *    never parse it). Not verified on a Mac.
 *
 * Anything unexpected (no Claude ancestor, a failed or slow listing) gives
 * `null`: the session then keeps the dashboard's time-based fallback.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export interface HostProcess {
  pid: number;
  start: string;
}

export interface ProcRow {
  pid: number;
  ppid: number | null;
  name: string;
  cmd: string;
  start: string;
}

const LIST_TIMEOUT_MS = 5000;
const LIST_MAX_BYTES = 16 * 1024 * 1024;

export const WINDOWS_LIST_SCRIPT =
  "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
  "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -ErrorAction Stop | " +
  "Select-Object ProcessId,ParentProcessId,Name,CommandLine," +
  "@{n='Start';e={if($_.CreationDate){$_.CreationDate.ToFileTimeUtc().ToString()}else{''}}})";

/** PowerShell JSON → rows; null when it is not a process list. */
export function parseWindowsRows(text: string): ProcRow[] | null {
  let v: unknown;
  try {
    v = JSON.parse(String(text || "").trim());
  } catch {
    return null;
  }
  if (v && !Array.isArray(v) && typeof v === "object") v = [v];
  if (!Array.isArray(v)) return null;
  const rows: ProcRow[] = [];
  for (const r of v as Record<string, unknown>[]) {
    if (!r || typeof r !== "object" || !Number.isInteger(r.ProcessId)) return null;
    rows.push({
      pid: r.ProcessId as number,
      ppid: Number.isInteger(r.ParentProcessId) ? (r.ParentProcessId as number) : null,
      name: typeof r.Name === "string" ? r.Name : "",
      cmd: typeof r.CommandLine === "string" ? r.CommandLine : "",
      start: typeof r.Start === "string" ? r.Start : "",
    });
  }
  return rows;
}

/** `ps -A -o pid=,ppid=,lstart=,args=` (C locale: lstart is five words) → rows. */
export function parsePosixRows(text: string): ProcRow[] | null {
  const rows: ProcRow[] = [];
  for (const line of String(text || "").split("\n")) {
    const w = line.trim().split(/\s+/);
    if (w.length < 7) continue;
    const pid = Number(w[0]);
    const ppid = Number(w[1]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    const args = w.slice(7).join(" ");
    const exe = (w[7] ?? "").split("/").pop() ?? "";
    rows.push({ pid, ppid, name: exe, cmd: args, start: posixStartToken(w.slice(2, 7).join(" ")) });
  }
  return rows.length ? rows : null;
}

/** The comparable form of a `ps` lstart value (whitespace runs collapsed). */
export function posixStartToken(lstart: string): string {
  return String(lstart || "").trim().split(/\s+/).join(" ");
}

const NODE_CLAUDE = /node_modules[\\/](?:@anthropic-ai[\\/])?claude/i;
/** A Claude Code process: the native binary, or node running the npm package. */
export function isClaudeHost(r: ProcRow): boolean {
  const name = r.name.toLowerCase();
  if (name === "claude.exe" || name === "claude") return true;
  // the native macOS/Linux install runs ~/.local/share/claude/versions/<version>
  if (/[\\/]claude[\\/]versions[\\/][^\\/\s]+$/.test(r.cmd.split(/\s+/)[0] ?? "")) return true;
  return (name === "node.exe" || name === "node") && NODE_CLAUDE.test(r.cmd);
}

/** Nearest Claude Code ancestor of `fromPid` (inclusive), or null. */
export function findHost(rows: ProcRow[], fromPid: number): HostProcess | null {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const seen = new Set<number>();
  let pid: number | null = fromPid;
  while (pid && !seen.has(pid)) {
    seen.add(pid);
    const r = byPid.get(pid);
    if (!r) return null;
    if (isClaudeHost(r)) return r.start ? { pid: r.pid, start: r.start } : null;
    pid = r.ppid;
  }
  return null;
}

/**
 * Linux start token of a pid: field 22 (starttime) of /proc/<pid>/stat, read after
 * the last ")" because the command name in field 2 may hold spaces and parentheses.
 */
export function linuxStartToken(pid: number, read: (p: string) => string = (p) => readFileSync(p, "utf8")): string | null {
  try {
    const s = read(`/proc/${pid}/stat`);
    const v = s.slice(s.lastIndexOf(")") + 2).split(" ")[19];
    return /^\d+$/.test(v ?? "") ? "proc:" + v : null;
  } catch {
    return null;
  }
}

type Run = (cmd: string, args: string[], opts: Record<string, unknown>) => string;
const defaultRun: Run = (cmd, args, opts) => execFileSync(cmd, args, opts) as unknown as string;

/** The Claude Code process this hook runs under, or null. Never throws. */
export function lookupHostProcess(
  run: Run = defaultRun,
  platform: string = process.platform,
  fromPid: number = process.ppid,
  linuxStart: (pid: number) => string | null = linuxStartToken,
): HostProcess | null {
  try {
    const opts = { encoding: "utf8", timeout: LIST_TIMEOUT_MS, maxBuffer: LIST_MAX_BYTES, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] };
    const rows =
      platform === "win32"
        ? parseWindowsRows(run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_LIST_SCRIPT], opts))
        : parsePosixRows(run("ps", ["-A", "-ww", "-o", "pid=,ppid=,lstart=,args="], { ...opts, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }));
    const host = rows ? findHost(rows, fromPid) : null;
    if (!host || platform !== "linux") return host;
    const start = linuxStart(host.pid);
    return start ? { pid: host.pid, start } : null;
  } catch {
    return null;
  }
}
