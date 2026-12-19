/**
 * `vortex now-record` — the local "now" board: what each AI session on THIS
 * machine is doing right now, written by Claude Code hooks so the dashboard's
 * "now" slot can show it without anyone asking "how is it going?".
 *
 * One small JSON file per session under `data/_indexes/now/sessions/`
 * (machine-local, never synced — `_indexes` is ignored). The hook body is
 * deliberately tiny and FAIL-OPEN: any parse/IO problem exits 0 silently, so
 * a broken board can never block a turn.
 *
 * What feeds it (verified against live Claude Code hook payloads):
 *  - UserPromptSubmit → the session is working (a short, scrubbed topic line).
 *  - Stop             → the session is idle; carries `background_tasks`
 *                       (subagents and background shells with their status)
 *                       and `session_crons`, which replace our view of them.
 *  - SubagentStop     → same snapshot; the stopping agent itself is marked done.
 *  - PreToolUse/PostToolUse (Agent, Task, Bash) → a subagent or background
 *    command appears the moment it starts; a foreground `codex exec`
 *    cross-check shows while it runs. Other Bash calls return before any IO.
 *  - SessionEnd       → the session is marked ended.
 *  - SessionStart     → only for a session already on the board (a resume):
 *                       which process runs it now; a resumed session is idle.
 *
 * Which Claude Code process runs the session (`hostPid` + `hostStart`,
 * host-process.ts) is looked up when the record is created, on SessionStart,
 * and on a prompt when the recorded one is gone — so the dashboard can drop a
 * session whose window closed mid-turn instead of showing it "working" for hours.
 *
 * Config: `.agent/vortex.json → dashboard.nowBoard: false` turns recording off
 * (the hook stays wired and no-ops).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { vortexHookCommand } from "./hook-command.js";
import { lookupHostProcess, type HostProcess } from "./host-process.js";

/** Hook command (instance-relative via CLAUDE_PROJECT_DIR so a session that `cd`s elsewhere still records here). */
export const NOW_RECORD_COMMAND = vortexHookCommand("now-record");
export const NOW_RECORD_TOOL_MATCHER = "Agent|Task|Bash|TaskStop";
/** Events wired without a matcher. */
export const NOW_RECORD_EVENTS = ["UserPromptSubmit", "Stop", "StopFailure", "SubagentStop", "SessionEnd", "SessionStart"] as const;
/** Events wired with NOW_RECORD_TOOL_MATCHER. */
export const NOW_RECORD_TOOL_EVENTS = ["PreToolUse", "PostToolUse", "PostToolUseFailure"] as const;

export type TaskStatus = "running" | "done" | "failed" | "stopped";
export interface NowTask {
  id: string;
  type: "subagent" | "shell" | "review" | "schedule" | "other";
  title: string;
  status: TaskStatus;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  /** last time the task was seen running — lets the dashboard apply a later failure notice */
  lastRunningAt?: string;
}
export interface NowSession {
  v: 1;
  host: "claude-code";
  sessionId: string;
  project: string;
  cwd: string;
  transcriptPath?: string;
  state: "working" | "idle" | "ended";
  since: string;
  updatedAt: string;
  topic?: string;
  tasks: Record<string, NowTask>;
  /** tool_use ids whose Post already arrived — a late async Pre must not resurrect them. */
  ended: Record<string, string>;
  /** per key ("state", "crons", task id): start time of the hook process whose change it reflects */
  at: Record<string, number>;
  /** the prompt the session is currently working on (Claude Code's prompt_id) */
  promptId?: string;
  /** earlier prompt ids replaced by a newer prompt, with when that happened — a Stop of
   *  theirs arriving afterwards must not idle the session */
  supersededPrompts?: { id: string; at: number }[];
  /** the Claude Code process running the session and its start token (host-process.ts); absent = unknown */
  hostPid?: number;
  hostStart?: string;
}

const KEEP_FINISHED_MS = 15 * 60 * 1000;
const SUPERSEDED_MAX = 20;
function supersededList(s: NowSession): { id: string; at: number }[] {
  const v = s.supersededPrompts;
  return Array.isArray(v) ? v.filter((x) => x && typeof x.id === "string" && typeof x.at === "number") : [];
}
/** Claude Code's prompt_id (a short opaque id), or "" when absent or odd-shaped. */
function promptIdOf(p: Record<string, unknown>): string {
  const v = p.prompt_id;
  return typeof v === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(v) ? v : "";
}
const MAX_TASKS = 60;
const TITLE_MAX = 90;
/** scrubLine works on at most this many characters (it only ever keeps a short line). */
const SCRUB_INPUT_MAX = 1000;

/** Short, single-line, with obvious secret shapes masked. Exported for tests. */
export function scrubLine(s: unknown, max = TITLE_MAX): string {
  if (typeof s !== "string") return "";
  let t = s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  // Only a short line is ever kept, so cut BEFORE the patterns run: a pasted
  // multi-kilobyte word must not make a hook spin (and hold the board lock).
  const cut = t.length > SCRUB_INPUT_MAX;
  if (cut) t = t.slice(0, SCRUB_INPUT_MAX);
  // user:pass@host in URLs first — the password itself may contain "name=" shapes
  t = t.replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, "//…@");
  // A value is either quoted (escaped quotes and spaces allowed inside, closing
  // quote optional) or a bare run of non-space characters.
  // long opaque tokens (keys, hashes, JWT pieces)
  t = t.replace(/\b(?=[A-Za-z0-9_\-]*\d)(?=[A-Za-z0-9_\-]*[A-Za-z])[A-Za-z0-9_\-]{24,}\b/g, "…");
  // NAME=value / NAME: value where the name contains a secret word (DEPLOY_TOKEN=…, db_password: …)
  t = t.replace(/([A-Za-z0-9_-]{0,40}(?:pass(?:word|wd)?|secret|token|api[_-]?key|credential)[A-Za-z0-9_-]{0,40})\s*[:=]\s*(?:"(?:[^"\\]|\\.)*"?|'[^']*'?|\S+)/gi, "$1=…");
  // credential-carrying options: separated (--token x, --password="a b") or glued (-uuser:pw, -u"a b")
  t = t.replace(/(^|\s)(-u|--user|--password|--passwd|--token|--api-key|--auth)(\s+|=)(?:"(?:[^"\\]|\\.)*"?|'[^']*'?|\S+)/gi, "$1$2$3…");
  t = t.replace(/(^|\s)-u(?=[^\s-])(?:"(?:[^"\\]|\\.)*"?|'[^']*'?|\S+)/g, "$1-u…");
  // headers: everything after "Authorization:" is a credential; Bearer/Basic take the next word
  t = t.replace(/\b(authorization)\s*:.*$/gi, "$1: …");
  t = t.replace(/\b(bearer|basic)\s+\S+/gi, "$1 …");
  if (cut) t += "…";
  if (t.length > max) t = t.slice(0, max - 1) + "…";
  return t;
}

/**
 * Title for a background command that came without a description: only the
 * program's name, never the raw command line (it can carry credentials that no
 * pattern list would recognise). Exported for tests.
 */
export const COMMAND_FALLBACK_TITLE = "command";
export function commandTitle(cmd: unknown): string {
  if (typeof cmd !== "string" || !cmd.trim()) return "";
  const words = cmd.trim().split(/\s+/);
  const first = words[0];
  // Fail closed, no shell parsing: a command that starts with an assignment
  // (NAME=…), a quote, a substitution or anything but a plain program name gets
  // the fixed word. Only a plain name (optionally with a path) is ever shown.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) return COMMAND_FALLBACK_TITLE;
  if (!/^[A-Za-z0-9._+\/\\-]+$/.test(first)) return COMMAND_FALLBACK_TITLE;
  const prog = first.split(/[\/\\]/).pop() ?? "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/.test(prog)) return COMMAND_FALLBACK_TITLE;
  return words.length > 1 ? `${prog} …` : prog;
}

// Harness-injected turns are not the user's topic. Only these known wrappers are skipped: a
// prompt that merely STARTS with pasted content is still the user's own request.
const HARNESS_TURN = /^<(task-notification|agent-handback|local-command-[a-z]+|command-name|command-message|system-reminder)[\s>]/;
// An opening paste tag: the exact name followed by whitespace or ">" (a look-alike such as
// <pasted_content_example> is ordinary text), with its attributes (the host gives each paste
// a random id and closes it with the same attributes). An opening tag with no ">" runs to the end.
const PASTE_OPEN_TAG = /<pasted_content(?=[\s>])([^>]*)(>?)/y;
export const PASTED_TOPIC = "(pasted content)";
/** The prompt with every pasted block removed: a block runs from its opening tag to the
 *  closing tag with the SAME attributes (id), so tags quoted inside a paste never end it
 *  early. Text outside the blocks is kept (also text BETWEEN two blocks); a block with no
 *  matching close drops the rest. Every search moves forward, so it is linear. */
function withoutPastes(s: string): { own: string; pasted: boolean } {
  let own = "", pos = 0, pasted = false;
  for (;;) {
    const at = s.indexOf("<pasted_content", pos);
    if (at < 0) break;
    PASTE_OPEN_TAG.lastIndex = at;
    const m = PASTE_OPEN_TAG.exec(s);
    if (!m) { own += s.slice(pos, at + 1); pos = at + 1; continue; }   // a look-alike: plain text
    pasted = true;
    own += s.slice(pos, at) + "\n";
    if (!m[2]) { pos = s.length; break; }   // the opening tag never closes
    const close = "</pasted_content" + m[1] + ">";
    const end = s.indexOf(close, at + m[0].length);
    if (end < 0) { pos = s.length; break; }
    pos = end + close.length;
    own += "\n";
  }
  own += s.slice(pos);
  return { own, pasted };
}
export function topicOf(prompt: unknown): string | undefined {
  if (typeof prompt !== "string") return undefined;
  const first = prompt.trim();
  if (!first || HARNESS_TURN.test(first)) return undefined;
  // the user's own words around pasted blocks are the topic; a paste alone gets a fixed label
  const { own: rest, pasted } = withoutPastes(first);
  const own = rest.trim();
  if (pasted && !own) return PASTED_TOPIC;
  const line = own.split(/\r?\n/).find((l) => l.trim()) ?? "";
  if (line.trim().startsWith("<")) return undefined;
  return scrubLine(line, 80) || undefined;
}

function mapStatus(s: unknown): TaskStatus {
  const v = String(s ?? "").toLowerCase();
  if (v === "running" || v === "pending" || v === "in_progress") return "running";
  if (v === "failed" || v === "error") return "failed";
  if (v === "killed" || v === "stopped" || v === "cancelled" || v === "canceled") return "stopped";
  return "done";
}

function mapType(s: unknown): NowTask["type"] {
  const v = String(s ?? "").toLowerCase();
  if (v === "subagent" || v === "agent") return "subagent";
  if (v === "shell" || v === "bash") return "shell";
  return "other";
}

const isCrossCheck = (cmd: string) => /(^|[\s;&|(])codex(\.cmd|\.exe)?\s+exec\b/.test(cmd);

function emptySession(p: Record<string, unknown>, root: string, now: string): NowSession {
  return {
    v: 1,
    host: "claude-code",
    sessionId: String(p.session_id),
    project: basename(root),
    cwd: typeof p.cwd === "string" ? basename(p.cwd) : "",
    transcriptPath: typeof p.transcript_path === "string" ? p.transcript_path : undefined,
    state: "idle",
    since: now,
    updatedAt: now,
    tasks: {},
    ended: {},
    at: {},
  };
}

function upsert(s: NowSession, t: Omit<NowTask, "startedAt" | "updatedAt"> & { startedAt?: string }, now: string): void {
  const prev = s.tasks[t.id];
  const next: NowTask = {
    ...prev,
    ...t,
    title: t.title || prev?.title || "",
    startedAt: prev?.startedAt ?? t.startedAt ?? now,
    updatedAt: now,
  };
  if (next.status === "running") {
    delete next.endedAt;
    next.lastRunningAt = now;
  }
  else next.endedAt = prev && prev.status !== "running" && prev.endedAt ? prev.endedAt : now;
  s.tasks[t.id] = next;
}

function finish(s: NowSession, id: string, status: TaskStatus, now: string): void {
  const t = s.tasks[id];
  if (!t || t.status !== "running") return;
  t.status = status;
  t.endedAt = now;
  t.updatedAt = now;
}

/**
 * Async hooks are separate processes and can be handled out of order, so every
 * change is stamped with the time its hook process started and a change older
 * than what a key already reflects is dropped (an Agent's late PostToolUse must
 * not turn a finished sub-agent back to running; a previous turn's late Stop
 * must not mark a working session idle).
 */
function newer(s: NowSession, key: string, ms: number): boolean {
  if ((s.at[key] ?? 0) > ms) return false;
  s.at[key] = ms;
  return true;
}

function applySnapshot(s: NowSession, p: Record<string, unknown>, now: string, ms: number): void {
  const list = p.background_tasks;
  if (Array.isArray(list)) {
    // An older snapshot (handled late) may still correct tasks the board already
    // knows, but must not add tasks or declare absent ones finished.
    const fresh = newer(s, "snapshot", ms);
    const seen = new Set<string>();
    for (const raw of list) {
      if (!raw || typeof raw !== "object") continue;
      const r = raw as Record<string, unknown>;
      const id = typeof r.id === "string" ? r.id.slice(0, 80) : "";
      if (!id) continue;
      seen.add(id);
      const status = mapStatus(r.status);
      // Only RUNNING work is news when the board does not know it: a finished entry we
      // never saw (or already pruned after its 15 minutes) is not resurrected.
      if (!s.tasks[id] && (!fresh || status !== "running")) continue;
      if (!newer(s, id, ms)) continue;
      upsert(s, { id, type: mapType(r.type), title: r.description != null ? scrubLine(r.description) : commandTitle(r.command), status }, now);
    }
    // a background task we knew as running that the harness no longer lists has ended
    if (fresh) for (const t of Object.values(s.tasks)) {
      if (t.status !== "running" || seen.has(t.id) || t.id.startsWith("tu:")) continue;
      // every background kind except scheduled prompts (those come from session_crons)
      if (t.type !== "schedule" && newer(s, t.id, ms)) finish(s, t.id, "done", now);
    }
  }
  const crons = p.session_crons;
  if (Array.isArray(crons) && newer(s, "crons", ms)) {
    for (const t of Object.values(s.tasks)) if (t.type === "schedule") delete s.tasks[t.id];
    crons.slice(0, 20).forEach((raw, i) => {
      if (!raw || typeof raw !== "object") return;
      const r = raw as Record<string, unknown>;
      const id = "cron:" + String(r.id ?? i).slice(0, 60);
      const label = scrubLine(r.description ?? r.prompt ?? r.cron ?? "");
      const when = typeof r.cron === "string" ? ` (${scrubLine(r.cron, 30)})` : "";
      upsert(s, { id, type: "schedule", title: (label || "scheduled") + when, status: "running" }, now);
    });
  }
}

function prune(s: NowSession, nowMs: number): void {
  for (const [id, t] of Object.entries(s.tasks)) {
    if (t.status !== "running" && t.endedAt && nowMs - Date.parse(t.endedAt) > KEEP_FINISHED_MS) {
      delete s.tasks[id];
    }
  }
  const byAge = (a: string, b: string) => Date.parse(s.tasks[a].updatedAt) - Date.parse(s.tasks[b].updatedAt);
  // over the cap, drop finished entries first (oldest first); running ones only if they alone exceed it
  let ids = Object.keys(s.tasks);
  if (ids.length > MAX_TASKS) {
    const finished = ids.filter((id) => s.tasks[id].status !== "running").sort(byAge);
    for (const id of finished.slice(0, ids.length - MAX_TASKS)) delete s.tasks[id];
    ids = Object.keys(s.tasks);
    if (ids.length > MAX_TASKS) for (const id of ids.sort(byAge).slice(0, ids.length - MAX_TASKS)) delete s.tasks[id];
  }
  for (const [id, at] of Object.entries(s.ended)) if (nowMs - Date.parse(at) > KEEP_FINISHED_MS) delete s.ended[id];
  // A pruned task keeps its ordering stamp for a day, so a hook handled very late
  // cannot bring it back as new; bounded so the file stays small.
  const AT_KEEP_MS = 24 * 3600_000, AT_MAX = 500;
  const fixedKeys = new Set(["state", "crons", "snapshot"]);
  for (const key of Object.keys(s.at)) {
    if (!fixedKeys.has(key) && !s.tasks[key] && nowMs - s.at[key] > AT_KEEP_MS) delete s.at[key];
  }
  const loose = Object.keys(s.at).filter((k) => !fixedKeys.has(k) && !s.tasks[k]);
  if (loose.length > AT_MAX) loose.sort((x, y) => s.at[x] - s.at[y]).slice(0, loose.length - AT_MAX).forEach((k) => delete s.at[k]);
}

/**
 * Register a background task first heard of through a tool event. If a later
 * snapshot has already been applied and the task is not on the board, that
 * snapshot did not list it — it had already finished, so it is recorded as done.
 */
function registerTask(s: NowSession, t: Omit<NowTask, "startedAt" | "updatedAt" | "status"> & { startedAt?: string }, now: string, ms: number): void {
  if (!newer(s, t.id, ms)) return;
  const finished = !s.tasks[t.id] && (s.at.snapshot ?? 0) > ms;
  upsert(s, { ...t, status: finished ? "done" : "running" }, now);
}

/** Whether a payload can never change the board, judged WITHOUT the stored state (cheap pre-check). */
export function nowEventIrrelevant(p: Record<string, unknown>): boolean {
  if (typeof p.session_id !== "string" || !p.session_id) return true;
  const ev = String(p.hook_event_name ?? "");
  if (!["UserPromptSubmit", "Stop", "StopFailure", "SubagentStop", "SessionEnd", "SessionStart", "PreToolUse", "PostToolUse", "PostToolUseFailure"].includes(ev)) return true;
  if (ev !== "PreToolUse" && ev !== "PostToolUse" && ev !== "PostToolUseFailure") return false;
  const tool = String(p.tool_name ?? "");
  const input = (p.tool_input && typeof p.tool_input === "object" ? p.tool_input : {}) as Record<string, unknown>;
  if (tool === "Agent" || tool === "Task") return false;
  if (tool === "TaskStop") return ev !== "PostToolUse";
  if (tool === "Bash") {
    const bg = input.run_in_background === true;
    // a failed background launch never produced a task; a failed cross-check closes its entry
    if (ev === "PostToolUseFailure") return bg || !isCrossCheck(String(input.command ?? ""));
    if (bg) return ev === "PreToolUse"; // the id arrives with Post
    return !isCrossCheck(String(input.command ?? ""));
  }
  return true;
}

/**
 * Pure state transition: apply one hook payload (handled at `nowMs`, the hook
 * process's start time) to a session record. Returns `null` when nothing
 * changes, else the updated record. SessionEnd marks the record ended rather
 * than deleting it, so a straggling earlier event cannot recreate the session.
 * Exported for tests.
 */
export function applyNowEvent(
  prev: NowSession | null,
  p: Record<string, unknown>,
  root: string,
  nowMs: number,
  host?: HostProcess | null,
): NowSession | null {
  if (nowEventIrrelevant(p)) return null;
  // SessionStart never creates a record: a new session appears with its first prompt
  if (String(p.hook_event_name ?? "") === "SessionStart" && !prev) return null;
  const ev = String(p.hook_event_name ?? "");
  const now = new Date(nowMs).toISOString();
  const tool = String(p.tool_name ?? "");
  const input = (p.tool_input && typeof p.tool_input === "object" ? p.tool_input : {}) as Record<string, unknown>;
  const tuid = typeof p.tool_use_id === "string" ? p.tool_use_id.slice(0, 80) : "";

  const s: NowSession = prev
    ? { ...prev, tasks: { ...prev.tasks }, ended: { ...(prev.ended ?? {}) }, at: { ...(prev.at ?? {}) } }
    : emptySession(p, root, now);
  // an ended session only comes back for an event that happened after its end (a resume)
  if (s.state === "ended" && (s.at.state ?? 0) > nowMs) return null;
  if (typeof p.cwd === "string") s.cwd = basename(p.cwd);
  if (typeof p.transcript_path === "string") s.transcriptPath = p.transcript_path;
  // host: a lookup result replaces the stored one (null = looked up, not found -> unknown);
  // undefined = not looked up this time, keep what is stored
  if (host !== undefined && newer(s, "host", nowMs)) {
    if (host) {
      s.hostPid = host.pid;
      s.hostStart = host.start;
    } else {
      delete s.hostPid;
      delete s.hostStart;
    }
  }
  const setState = (st: NowSession["state"]) => {
    if (!newer(s, "state", nowMs)) return;
    if (s.state !== st) s.since = now;
    s.state = st;
  };

  if (ev === "SessionEnd") {
    setState("ended");
  } else if (ev === "SessionStart") {
    // a resumed session waits for input (its record may still say "working" from a window
    // that closed mid-turn); startup/clear/compact leave the state alone (compaction can
    // run inside a turn)
    if (p.source === "resume") setState("idle");
  } else if (ev === "UserPromptSubmit") {
    setState("working");
    const topic = topicOf(p.prompt);
    if (topic && s.at.state === nowMs) s.topic = topic;
    // Remember which prompt is current. A prompt the user QUEUES while the previous
    // turn is still finishing fires this hook before that turn's Stop; the earlier
    // prompt id is kept as superseded so its late Stop does not mark us idle.
    const pid = promptIdOf(p);
    if (pid && s.at.state === nowMs) {
      if (s.promptId && s.promptId !== pid) {
        const prev = s.promptId;
        s.supersededPrompts = [...supersededList(s).filter((x) => x.id !== prev), { id: prev, at: nowMs }].slice(-SUPERSEDED_MAX);
      }
      s.promptId = pid;
    }
  } else if (ev === "Stop" || ev === "StopFailure") {
    // StopFailure: the turn ended on an API error — the session is no longer working.
    // A Stop that belongs to a turn already superseded by a newer prompt is the previous
    // turn's late finish, not the end of the current work: keep "working", still take its
    // snapshot. No time window: another Stop hook can block the turn end and stretch the
    // old turn for minutes. If the host merged the queued prompt into that turn (so no later
    // Stop comes), the dashboard sees the transcript's end-of-turn record and shows idle.
    const pid = promptIdOf(p);
    const sup = pid ? supersededList(s).find((x) => x.id === pid) : undefined;
    const lateFinish = !!sup && nowMs >= sup.at;
    if (!lateFinish) setState("idle");
    applySnapshot(s, p, now, nowMs);
  } else if (ev === "SubagentStop") {
    applySnapshot(s, p, now, nowMs);
    if (typeof p.agent_id === "string" && newer(s, p.agent_id, nowMs)) finish(s, p.agent_id, "done", now);
  } else if (ev === "PreToolUse") {
    if (!tuid || s.ended[tuid]) return null;
    const id = "tu:" + tuid;
    if (!newer(s, id, nowMs)) return null;
    if (tool === "Bash") upsert(s, { id, type: "review", title: scrubLine(input.description) || "codex exec", status: "running" }, now);
    else upsert(s, { id, type: "subagent", title: scrubLine(input.description), status: "running" }, now);
    setState("working");
  } else if (ev === "PostToolUseFailure") {
    // the tool call failed or was interrupted: close the entry its PreToolUse opened
    if (tuid) s.ended[tuid] = now;
    const id = "tu:" + tuid;
    if (!tuid || !s.tasks[id] || !newer(s, id, nowMs)) return null;
    finish(s, id, p.is_interrupt === true ? "stopped" : "failed", now);
  } else {
    // PostToolUse
    if (tuid) s.ended[tuid] = now;
    // a tool result means the turn is in progress (the first event after wiring may be this one)
    setState("working");
    const resp = parseResponse(p.tool_response);
    const phId = "tu:" + tuid;
    const placeholder = tuid ? s.tasks[phId] : undefined;
    if (tool === "Agent" || tool === "Task") {
      const agentId = typeof resp.agentId === "string" ? resp.agentId.slice(0, 80) : "";
      const isAsync = resp.isAsync === true || resp.status === "async_launched";
      if (placeholder) delete s.tasks[phId];
      if (isAsync && agentId) {
        registerTask(
          s,
          { id: agentId, type: "subagent", title: placeholder?.title || scrubLine(input.description), startedAt: placeholder?.startedAt },
          now,
          nowMs,
        );
      } else if (placeholder) {
        s.tasks[phId] = placeholder;
        finish(s, phId, "done", now);
      }
    } else if (tool === "TaskStop") {
      const id = String(input.task_id ?? input.shell_id ?? "");
      if (!id || !s.tasks[id] || !newer(s, id, nowMs)) return null;
      finish(s, id, "stopped", now);
    } else {
      // Bash
      const bgId = typeof resp.backgroundTaskId === "string" ? resp.backgroundTaskId.slice(0, 80) : "";
      if (bgId) {
        registerTask(s, { id: bgId, type: "shell", title: input.description != null ? scrubLine(input.description) : commandTitle(input.command) }, now, nowMs);
      } else if (placeholder) {
        finish(s, phId, resp.interrupted === true ? "stopped" : "done", now);
      }
    }
  }
  s.updatedAt = now;
  prune(s, nowMs);
  return s;
}

function parseResponse(r: unknown): Record<string, unknown> {
  if (r && typeof r === "object") return r as Record<string, unknown>;
  if (typeof r === "string") {
    try {
      const j = JSON.parse(r);
      if (j && typeof j === "object") return j as Record<string, unknown>;
    } catch {
      /* not JSON */
    }
  }
  return {};
}

export function nowBoardDir(root: string): string {
  return join(root, "data", "_indexes", "now", "sessions");
}

function safeId(id: string): string | null {
  return /^[A-Za-z0-9_-]{1,80}$/.test(id) ? id : null;
}

export function nowBoardEnabled(root: string): boolean {
  try {
    const j = JSON.parse(readFileSync(join(root, ".agent", "vortex.json"), "utf8"));
    return j?.dashboard?.nowBoard !== false;
  } catch {
    return true;
  }
}

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
/** Block this (short-lived hook) process for `ms` without burning CPU while it waits. */
function pause(ms: number): void {
  Atomics.wait(sleepCell, 0, 0, ms);
}

/**
 * Replace `file` with `tmp`. On Windows a rename onto a file another process has open
 * (the dashboard reading the board) fails with EPERM/EACCES/EBUSY for a moment; retry
 * for up to a second instead of dropping the event. The hooks run async, so the wait
 * never holds up the session. Exported for tests (`renameFn` injects the failure).
 */
export function replaceFile(tmp: string, file: string, renameFn: (a: string, b: string) => void = renameSync): void {
  const deadline = Date.now() + 1000;
  for (;;) {
    try {
      renameFn(tmp, file);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (!(code === "EPERM" || code === "EACCES" || code === "EBUSY") || Date.now() > deadline) {
        try {
          rmSync(tmp, { force: true });
        } catch {
          /* best effort: report the rename's own error */
        }
        throw e;
      }
      pause(20);
    }
  }
}

/** Short exclusive lock (mkdir), so two async hooks of one session never lose an update. */
function withLock<T>(lockDir: string, fn: () => T): T | null {
  // longer than a holder's worst case (a second of rename retries), shorter than the 5 s stale-lock age
  const deadline = Date.now() + 4000;
  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch {
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > 5000) rmdirSync(lockDir);
      } catch {
        /* raced */
      }
      if (Date.now() > deadline) return null;
      pause(25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      rmdirSync(lockDir);
    } catch {
      /* already gone */
    }
  }
}

/**
 * Remove board files nobody will read again: an ended session after an hour,
 * anything untouched for a day. Runs only on SessionEnd / UserPromptSubmit, so
 * ordinary tool events never pay for a directory scan.
 */
function sweepBoard(dir: string, keep: string, nowMs: number): void {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(".json") || name === keep) continue;
    const f = join(dir, name);
    try {
      const age = nowMs - statSync(f).mtimeMs;
      if (age > 24 * 3600_000) rmSync(f, { force: true });
      else if (age > 3600_000 && (JSON.parse(readFileSync(f, "utf8")) as NowSession).state === "ended") rmSync(f, { force: true });
    } catch {
      /* raced or unreadable — leave it */
    }
  }
}

/**
 * Apply one payload to the on-disk board. `nowMs` should be the hook process's
 * START time (the CLI passes `performance.timeOrigin`), which orders events that
 * the async hooks hand over out of order. Never throws.
 */
/** Whether a pid names no process at all (ESRCH). Alive, or not allowed to ask (EPERM), is false. */
function pidGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "ESRCH";
  }
}

/**
 * Whether this event should (re)learn which process runs the session — a process
 * listing costs about half a second on Windows, so only: the record's first event,
 * a SessionStart of a known session (resume: a new process), and a prompt whose
 * recorded host is missing or gone (a record written before this field existed,
 * or a session continued in a new window without SessionStart reaching us).
 */
export function needsHostLookup(prev: NowSession | null, p: Record<string, unknown>): boolean {
  const ev = String(p.hook_event_name ?? "");
  if (ev === "SessionEnd") return false;
  if (ev === "SessionStart") return !!prev;
  if (!prev) return true;
  if (ev !== "UserPromptSubmit") return false;
  return !Number.isInteger(prev.hostPid) || !prev.hostStart || pidGone(prev.hostPid as number);
}

export interface RecordOptions {
  /** the host lookup (tests inject one); default host-process.ts */
  lookupHost?: () => HostProcess | null;
}

export function recordNowEvent(root: string, payload: string, nowMs = Date.now(), opts: RecordOptions = {}): "skipped" | "written" | "error" {
  try {
    const p = JSON.parse(payload) as Record<string, unknown>;
    const sid = safeId(String(p.session_id ?? ""));
    if (!sid) return "skipped";
    if (nowEventIrrelevant(p)) return "skipped"; // cheap: no IO for ordinary tool calls
    if (!nowBoardEnabled(root)) return "skipped";
    const dir = nowBoardDir(root);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, sid + ".json");
    // the lookup runs OUTSIDE the lock (it can take a second); the record read here only decides
    // whether to look, the locked read below is the one applied
    let host: HostProcess | null | undefined;
    let peek: NowSession | null = null;
    try {
      peek = JSON.parse(readFileSync(file, "utf8")) as NowSession;
    } catch {
      peek = null;
    }
    if (needsHostLookup(peek, p)) host = (opts.lookupHost ?? lookupHostProcess)();
    const res = withLock(file + ".lock", () => {
      let prev: NowSession | null = null;
      if (existsSync(file)) {
        try {
          prev = JSON.parse(readFileSync(file, "utf8")) as NowSession;
        } catch {
          prev = null;
        }
      }
      const next = applyNowEvent(prev, p, root, nowMs, host);
      if (next === null) return "skipped" as const;
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(next), "utf8");
      replaceFile(tmp, file);
      return "written" as const;
    });
    const ev = p.hook_event_name;
    if (ev === "SessionEnd" || ev === "UserPromptSubmit") sweepBoard(dir, sid + ".json", Date.now());
    return res ?? "error";
  } catch {
    return "error";
  }
}
