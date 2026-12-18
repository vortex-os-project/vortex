/**
 * Hook wiring for `/vortex init`: make sure the instance's
 * `.claude/settings.json` registers the VortEX SessionStart / SessionEnd hooks,
 * so the boot report + worklog-net fire automatically without the user knowing
 * any command. NON-DESTRUCTIVE — like the MCP install merge, this preserves
 * every other hook and top-level field and only adds our two entries if absent.
 *
 * Pure functions here (parse / merge / detect); the command does the actual
 * file read/write around them. Keeping them pure makes the merge unit-testable
 * and the "writes only what's missing" guarantee verifiable.
 */

// Hook commands invoke the published CLI via `npx`, NOT checkout-relative
// `node plugins/...` paths. An npm-installed instance (`npm i @vortex-os/base`)
// has no monorepo checkout — but it does have the `vortex` bin on disk (the
// instance's local `node_modules/.bin`, or the global npm bin on PATH), so
// `npx --no-install vortex session-{start,end}` runs it. Two deliberate choices:
//   • `--no-install` — a SessionStart/End hook fires automatically; bare
//     `npx vortex` would silently install an arbitrary `vortex` package from the
//     network on a cache miss. `--no-install` fails closed instead.
//   • Resolve by BIN NAME (no `-p @vortex-os/base`) — npx searches the current
//     folder's `node_modules/.bin` FIRST, then PATH, which includes a global
//     `npm i -g @vortex-os/base`. This is what makes `vortex global-setup` fire in
//     EVERY folder: a `-p <pkg>` form (this command's earlier shape) resolves only
//     a LOCAL install and ignores the global one — so the GLOBAL hook silently
//     no-opped everywhere except the instance folder, defeating global-setup's one
//     job. Resolving the bin instead keeps "local install wins" (so the instance's
//     pinned version still runs there) while letting the global bin cover all other
//     folders. The cost: a same-named `vortex` bin earlier on PATH/local could
//     shadow ours — but `--no-install` still blocks the network-install case and a
//     colliding bin is unlikely, an acceptable trade for the any-folder guarantee.
// These map to the `session-start` / `session-end` subcommands of the CLI.
//
// The DIRECT `node node_modules/...` invocation comes FIRST (0.14.4): npx bin
// resolution costs ~0.5-1s of startup, and at SessionEnd that time is taken
// straight out of the short, undocumented grace the host gives the hook before
// killing it at exit (field-measured 2026-06-12: one machine's exit window was
// ~1s too short for the commit with the npx path). In an instance folder the
// direct call hits the local install immediately; anywhere else (global-setup
// folders) the file is absent, node fails, and the npx fallback resolves the
// bin exactly as before — same semantics, faster where it matters. The same
// chain shape is already proven by the statusLine command.
//
// The trailing `|| $(exit 0)` makes the hook SELF-SILENCING: the global hook fires in
// every folder, but the chain still fails where NO `vortex` is resolvable
// (no local install AND nothing on PATH) — and Claude Code surfaces a non-zero
// SessionStart hook as a "hook error" to the user. `|| $(exit 0)` swallows that
// (exit 0 → no error notice; stderr not injected) so such folders stay quiet.
// Claude Code runs a hook command with sh on macOS/Linux and, on Windows, with
// Git Bash when installed, otherwise PowerShell (not cmd.exe); `||` + `$(exit 0)`
// work in all of them (PowerShell 7 rejects a bare `exit 0` there: hook-command.ts). Keeping the per-instance and global commands
// BYTE-IDENTICAL is what lets Claude Code dedup them (no double session-start in
// the instance). Every hook now leads with a CLAUDE_PROJECT_DIR leg so a session
// that moved to another folder still runs THIS instance's hooks — see hook-command.ts.
export const SESSION_START_COMMAND = vortexHookCommand("session-start");
export const SESSION_END_COMMAND = vortexHookCommand("session-end");

// Mid-session archive streaming (opt-in, `autoRecord.archiveTickMinutes` > 0):
// a Stop hook that fires after every assistant turn. Direct-node only as the
// primary leg (same rationale as above), `async: true` in the hook entry so
// the user never waits on it, and the same self-silencing tail. Wired by
// init/update ONLY when the instance config enables ticks, and removed when
// it is disabled again — never part of global-setup (the feature is
// instance-scoped; the global file has no instance config to consult).
export const SESSION_TICK_COMMAND = vortexHookCommand("session-tick");

// PreToolUse guard wired by `vortex init` (NOT global-setup — see
// `ensureVortexHooks`): denies literal control bytes in to-be-written text.
// Same conventions as the session hooks: bare bin name, `--no-install`
// fail-closed, `|| $(exit 0)` self-silencing (a deny is JSON on stdout, exit 0,
// so the wrapper never masks it). Kept in sync with guard.ts.
import { vortexHookCommand, legacyHookCommands } from "./hook-command.js";
export {
  GUARD_WRITE_COMMAND,
  GUARD_WRITE_MATCHER,
  GUARD_FAILURE_ADMISSION_COMMAND,
  GUARD_UNVERIFIED_ASSERTION_COMMAND,
} from "./guard.js";
export { GUARD_RISKY_ACTION_COMMAND, GUARD_RISKY_ACTION_MATCHER } from "./guard-risky.js";
export { MEMORY_ROUTER_COMMAND } from "./prompt-router.js";
import {
  GUARD_WRITE_COMMAND,
  GUARD_WRITE_MATCHER,
  GUARD_FAILURE_ADMISSION_COMMAND,
  GUARD_UNVERIFIED_ASSERTION_COMMAND,
} from "./guard.js";
import { GUARD_RISKY_ACTION_COMMAND, GUARD_RISKY_ACTION_MATCHER } from "./guard-risky.js";
import { MEMORY_ROUTER_COMMAND } from "./prompt-router.js";
import {
  NOW_RECORD_COMMAND,
  NOW_RECORD_EVENTS,
  NOW_RECORD_TOOL_EVENTS,
  NOW_RECORD_TOOL_MATCHER,
} from "./now-board.js";
export { NOW_RECORD_COMMAND } from "./now-board.js";

// Older command shapes a prior `init`/`global-setup` may have written. On the next
// `ensureVortexHooks` run each migrates IN PLACE to the current command, so the
// per-instance hook keeps matching the global one (and stays dedup-able). Covers
// the `-p @vortex-os/base` form (self-silencing and its pre-`|| exit 0` variant)
// that this command carried before resolution moved to the bare bin name, and the
// npx-only bin-name form (≤0.14.3) from before the direct-node fast path.
const LEGACY_COMMANDS: Record<"SessionStart" | "SessionEnd", readonly string[]> = {
  SessionStart: [
    "npx --no-install vortex session-start || exit 0",
    "npx --no-install -p @vortex-os/base vortex session-start || exit 0",
    "npx --no-install -p @vortex-os/base vortex session-start",
  ],
  SessionEnd: [
    "npx --no-install vortex session-end || exit 0",
    "npx --no-install -p @vortex-os/base vortex session-end || exit 0",
    "npx --no-install -p @vortex-os/base vortex session-end",
  ],
};

interface HookCommand {
  readonly type: "command";
  readonly command: string;
  /** Claude Code async hook — returns immediately, completes in background. */
  readonly async?: boolean;
}
interface HookGroup {
  readonly hooks: readonly HookCommand[];
  readonly matcher?: string;
}
export interface ClaudeSettings {
  hooks?: {
    SessionStart?: HookGroup[];
    SessionEnd?: HookGroup[];
    [event: string]: HookGroup[] | undefined;
  };
  [key: string]: unknown;
}

export interface EnsureHooksResult {
  readonly settings: ClaudeSettings;
  /**
   * Hook events that CHANGED — a VortEX entry was added, or a legacy one was
   * migrated/de-duplicated in place (empty when nothing changed). Callers should
   * key "did we need to write?" off `alreadyWired`, not the name "added".
   */
  readonly added: readonly string[];
  /** True when nothing changed — every VortEX hook was already present. */
  readonly alreadyWired: boolean;
}

/**
 * Parse existing settings.json text. Empty/whitespace → `{}` (fresh). Throws on
 * malformed JSON so the caller aborts rather than clobbering a hand-edited file.
 */
export function parseSettings(text: string | null | undefined): ClaudeSettings {
  const trimmed = (text ?? "").trim();
  if (trimmed.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    throw new Error(
      `.claude/settings.json is not valid JSON — refusing to overwrite. Fix or remove it first. (${(e as Error).message})`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(".claude/settings.json is not a JSON object — refusing to overwrite.");
  }
  return parsed as ClaudeSettings;
}

/**
 * Merge the VortEX hooks into an existing settings object WITHOUT mutating the
 * input. A hook event is left untouched if it already references our command
 * (idempotent); otherwise our group is appended alongside any existing groups.
 *
 * `opts.guard` additionally wires the PreToolUse control-byte guard
 * (`vortex guard write`) for the file-writing tools. It is requested by
 * `vortex init` (instance settings) but NOT by `vortex global-setup`: a
 * machine-global deny hook would fire in every project on the machine, which
 * is a stronger default than "the instance opted into VortEX conventions".
 */
/**
 * Migrate/dedup one hook event's groups. Legacy VortEX commands are rewritten
 * to `command` IN PLACE (preserving the group's other hooks and `matcher`);
 * duplicates of `command` collapse to one. `appendIfMissing` is the difference
 * between ENSURE (instance/global-setup: wire it if absent) and MIGRATE-ONLY
 * (foreign settings files: never add what the user didn't opt into).
 */
function migrateEvent(
  src: readonly HookGroup[] | undefined,
  event: "SessionStart" | "SessionEnd",
  command: string,
  appendIfMissing: boolean,
): { groups: HookGroup[]; changed: boolean } {
  const legacy = LEGACY_COMMANDS[event];
  let changed = false;
  let kept = false; // already retained one entry with the current command?
  const groups: HookGroup[] = [];
  for (const g of src ?? []) {
    const hookList: HookCommand[] = [];
    for (const h of g.hooks ?? []) {
      const migrated = legacy.includes(h.command);
      const cmd = migrated ? command : h.command;
      if (cmd === command) {
        if (kept) {
          changed = true; // drop a duplicate VortEX hook (e.g. legacy + current)
          continue;
        }
        kept = true;
        if (migrated) changed = true;
        hookList.push(migrated ? { ...h, command } : h);
      } else {
        hookList.push(h);
      }
    }
    if (hookList.length > 0) groups.push({ ...g, hooks: hookList });
    else changed = true; // group held only legacy/duplicate VortEX hooks → drop it
  }
  if (!kept && appendIfMissing) {
    groups.push({ hooks: [{ type: "command", command }] });
    changed = true;
  }
  return { groups, changed };
}

/** Every VortEX hook subcommand whose command shape is built by vortexHookCommand(). */
const VORTEX_HOOK_SUBCOMMANDS = [
  "session-start",
  "session-end",
  "session-tick",
  "guard write",
  "guard failure-admission",
  "guard unverified-assertion",
  "guard risky-action",
  "guard memory-router",
  "now-record",
] as const;
const LEGACY_TO_CURRENT: ReadonlyMap<string, string> = new Map(
  VORTEX_HOOK_SUBCOMMANDS.flatMap((sub) => legacyHookCommands(sub).map((old) => [old, vortexHookCommand(sub)] as const)),
);
const CURRENT_COMMANDS: ReadonlySet<string> = new Set(VORTEX_HOOK_SUBCOMMANDS.map((sub) => vortexHookCommand(sub)));

/**
 * Rewrite every earlier spelling of a VortEX hook command to the current one IN
 * PLACE (matcher, async and the group's other hooks are kept), then drop
 * duplicates of a current command within the same event — so an upgraded
 * settings file never runs a hook twice under an old and a new spelling.
 * Returns the events it changed. Exported for tests.
 */
export function migrateLegacyHookCommands(src: ClaudeSettings["hooks"] | undefined): {
  hooks: NonNullable<ClaudeSettings["hooks"]>;
  changedEvents: string[];
} {
  const out: NonNullable<ClaudeSettings["hooks"]> = {};
  const changedEvents: string[] = [];
  for (const [event, groupsIn] of Object.entries(src ?? {})) {
    if (!Array.isArray(groupsIn)) {
      out[event] = groupsIn;
      continue;
    }
    let changed = false;
    const seen = new Set<string>();
    const groups: HookGroup[] = [];
    for (const g of groupsIn) {
      // a malformed entry (null, no hooks array) is left exactly as it is — never
      // let one bad group stop the migration of the rest
      if (!g || typeof g !== "object" || !Array.isArray(g.hooks)) {
        groups.push(g);
        continue;
      }
      const list: HookCommand[] = [];
      for (const h of g.hooks) {
        if (!h || typeof h !== "object" || typeof h.command !== "string") {
          list.push(h);
          continue;
        }
        const now = LEGACY_TO_CURRENT.get(h.command);
        const cmd = now ?? h.command;
        if (now) changed = true;
        if (CURRENT_COMMANDS.has(cmd)) {
          // a duplicate is the same command with the SAME settings under the same
          // matcher; the same hook registered for different tools (matcher "Write"
          // and "Edit") or with a different `if` / `timeout` / `async` is kept
          const { command: _c, ...rest } = h as HookCommand & Record<string, unknown>;
          const opts = JSON.stringify(Object.keys(rest).sort().map((k) => [k, (rest as Record<string, unknown>)[k]]));
          const key = `${g.matcher ?? ""}\u0000${cmd}\u0000${opts}`;
          if (seen.has(key)) {
            changed = true; // a second copy of the same VortEX hook in this event
            continue;
          }
          seen.add(key);
        }
        list.push(now ? { ...h, command: cmd } : h);
      }
      if (list.length > 0) groups.push(list.length === g.hooks.length && list.every((h, i) => h === g.hooks[i]) ? g : { ...g, hooks: list });
      else changed = true;
    }
    out[event] = groups;
    if (changed) changedEvents.push(event);
  }
  return { hooks: out, changedEvents };
}

export function ensureVortexHooks(
  existing: ClaudeSettings | null | undefined,
  opts?: {
    readonly guard?: boolean;
    /**
     * Mid-session tick (Stop hook): `true` wires it, `false` REMOVES our
     * entry (config turned back off), `undefined` leaves the Stop event
     * completely untouched — global-setup and any caller without access to
     * the instance config must not unwire what init/update manage.
     */
    readonly tick?: boolean;
  },
): EnsureHooksResult {
  const base: ClaudeSettings = existing && typeof existing === "object" ? existing : {};
  const migrated = migrateLegacyHookCommands(base.hooks);
  const hooks = { ...migrated.hooks };
  const added: string[] = [...migrated.changedEvents];

  const wire = (event: "SessionStart" | "SessionEnd", command: string) => {
    const r = migrateEvent(hooks[event], event, command, true);
    hooks[event] = r.groups;
    if (r.changed) added.push(event);
  };

  wire("SessionStart", SESSION_START_COMMAND);
  wire("SessionEnd", SESSION_END_COMMAND);

  // Stop-hook tick — see opts.tick. Idempotency is by COMMAND (like the
  // guard); a user-customized group carrying our command counts as wired and
  // is left exactly as the user shaped it.
  if (opts?.tick === true) {
    const src = hooks.Stop ?? [];
    const wired = src.some((g) => (g.hooks ?? []).some((h) => h.command === SESSION_TICK_COMMAND));
    if (!wired) {
      hooks.Stop = [
        ...src,
        { hooks: [{ type: "command", command: SESSION_TICK_COMMAND, async: true }] },
      ];
      added.push("Stop");
    }
  } else if (opts?.tick === false) {
    const src = hooks.Stop ?? [];
    let changed = false;
    const groups: HookGroup[] = [];
    for (const g of src) {
      const kept = (g.hooks ?? []).filter((h) => h.command !== SESSION_TICK_COMMAND);
      if (kept.length !== (g.hooks ?? []).length) changed = true;
      if (kept.length > 0) groups.push(kept.length === (g.hooks ?? []).length ? g : { ...g, hooks: kept });
    }
    if (changed) {
      if (groups.length > 0) hooks.Stop = groups;
      else delete hooks.Stop;
      added.push("Stop");
    }
  }

  // PreToolUse control-byte guard (matcher-scoped to the file-writing tools).
  // Idempotency is by COMMAND: if any PreToolUse group already carries our
  // command — even under a user-customized matcher — it counts as wired and is
  // left exactly as the user shaped it.
  if (opts?.guard) {
    const src = hooks.PreToolUse ?? [];
    const wired = src.some((g) => (g.hooks ?? []).some((h) => h.command === GUARD_WRITE_COMMAND));
    if (!wired) {
      hooks.PreToolUse = [
        ...src,
        { matcher: GUARD_WRITE_MATCHER, hooks: [{ type: "command", command: GUARD_WRITE_COMMAND }] },
      ];
      added.push("PreToolUse");
    }
  }

  // PreToolUse risky-action guard (Bash matcher: publish/push → "ask" with the
  // instance's failure-ledger context). Default ON per rule, runtime-gated by
  // `.agent/vortex.json → guards.{publishAsk,pushAsk}` (the HOOK stays wired;
  // the body no-ops when a rule is off). Same idempotency-by-command shape.
  if (opts?.guard) {
    const src = hooks.PreToolUse ?? [];
    const wired = src.some((g) => (g.hooks ?? []).some((h) => h.command === GUARD_RISKY_ACTION_COMMAND));
    if (!wired) {
      hooks.PreToolUse = [
        ...src,
        {
          matcher: GUARD_RISKY_ACTION_MATCHER,
          hooks: [{ type: "command", command: GUARD_RISKY_ACTION_COMMAND }],
        },
      ];
      added.push("PreToolUse");
    }
  }

  // UserPromptSubmit memory router (records-first forcing function for
  // decision-why / recurrence-why / past-record asks). Same shape.
  if (opts?.guard) {
    const src = hooks.UserPromptSubmit ?? [];
    const wired = src.some((g) => (g.hooks ?? []).some((h) => h.command === MEMORY_ROUTER_COMMAND));
    if (!wired) {
      hooks.UserPromptSubmit = [...src, { hooks: [{ type: "command", command: MEMORY_ROUTER_COMMAND }] }];
      added.push("UserPromptSubmit");
    }
  }

  // Stop-hook self-admission nudge — BLOCKING/synchronous (no `async`), so it can return a
  // decision that holds the turn-end once. Same `opts.guard` gate as the write-guard (init
  // wires it; global-setup does not — it's instance-scoped). Idempotent by command, appended
  // alongside any tick group already on Stop.
  if (opts?.guard) {
    const src = hooks.Stop ?? [];
    const wired = src.some((g) =>
      (g.hooks ?? []).some((h) => h.command === GUARD_FAILURE_ADMISSION_COMMAND),
    );
    if (!wired) {
      hooks.Stop = [
        ...src,
        { hooks: [{ type: "command", command: GUARD_FAILURE_ADMISSION_COMMAND }] },
      ];
      added.push("Stop");
    }
  }

  // Stop-hook unverified-assertion nudge — same BLOCKING/synchronous shape and `opts.guard`
  // gate as the self-admission nudge above; idempotent by command, appended alongside any
  // tick / self-admission group already on Stop.
  if (opts?.guard) {
    const src = hooks.Stop ?? [];
    const wired = src.some((g) =>
      (g.hooks ?? []).some((h) => h.command === GUARD_UNVERIFIED_ASSERTION_COMMAND),
    );
    if (!wired) {
      hooks.Stop = [
        ...src,
        { hooks: [{ type: "command", command: GUARD_UNVERIFIED_ASSERTION_COMMAND }] },
      ];
      added.push("Stop");
    }
  }

  // Dashboard "now" board recorder — async (never delays a turn or a tool
  // call), instance-scoped like the guards. Idempotent by command per event;
  // runtime-gated by `dashboard.nowBoard` (the hook stays wired, the body no-ops).
  if (opts?.guard) {
    const wireNow = (event: string, matcher?: string) => {
      const src = hooks[event] ?? [];
      // Exactly one canonical entry: our own group, the right matcher, async. A
      // recorder entry in any other shape (a narrowed matcher, a synchronous
      // hook that could hold a tool call on the board lock) is moved back to it.
      const canonical = (g: HookGroup) =>
        (g.matcher ?? undefined) === matcher &&
        g.hooks.length === 1 &&
        g.hooks[0].command === NOW_RECORD_COMMAND &&
        g.hooks[0].async === true;
      const ours = src.filter((g) => (g.hooks ?? []).some((h) => h.command === NOW_RECORD_COMMAND));
      if (ours.length === 1 && canonical(ours[0])) return;
      const rest: HookGroup[] = [];
      for (const g of src) {
        const kept = (g.hooks ?? []).filter((h) => h.command !== NOW_RECORD_COMMAND);
        if (kept.length === (g.hooks ?? []).length) rest.push(g);
        else if (kept.length > 0) rest.push({ ...g, hooks: kept });
      }
      const group: HookGroup = {
        ...(matcher ? { matcher } : {}),
        hooks: [{ type: "command", command: NOW_RECORD_COMMAND, async: true }],
      };
      hooks[event] = [...rest, group];
      if (!added.includes(event)) added.push(event);
    };
    for (const ev of NOW_RECORD_EVENTS) wireNow(ev);
    for (const ev of NOW_RECORD_TOOL_EVENTS) wireNow(ev, NOW_RECORD_TOOL_MATCHER);
  }

  const settings: ClaudeSettings = { ...base, hooks };
  return { settings, added, alreadyWired: added.length === 0 };
}

/**
 * Migrate-only variant for settings files OUTSIDE the instance — the global
 * `~/.claude/settings.json` that `vortex global-setup` may have written.
 * Legacy VortEX session-hook commands are rewritten in place so the global
 * entries stay BYTE-IDENTICAL with the instance hooks: Claude Code dedups
 * identical commands, so a version skew between the two files would make
 * every session hook double-fire in the instance folder — at SessionEnd that
 * burns the very exit grace the direct-node command exists to recover.
 * Nothing is ever ADDED here: a machine that never ran global-setup has no
 * VortEX entries in this file and must stay that way.
 */
export function migrateVortexHookCommands(existing: ClaudeSettings | null | undefined): {
  settings: ClaudeSettings;
  changed: boolean;
} {
  const base: ClaudeSettings = existing && typeof existing === "object" ? existing : {};
  const migrated = migrateLegacyHookCommands(base.hooks);
  const hooks = { ...migrated.hooks };
  let changed = migrated.changedEvents.length > 0;
  for (const event of ["SessionStart", "SessionEnd"] as const) {
    const command = event === "SessionStart" ? SESSION_START_COMMAND : SESSION_END_COMMAND;
    const r = migrateEvent(hooks[event], event, command, false);
    if (r.changed) {
      hooks[event] = r.groups;
      changed = true;
    }
  }
  return { settings: { ...base, hooks }, changed };
}

/** Serialize settings the way Claude writes them (2-space, trailing newline). */
export function serializeSettings(settings: ClaudeSettings): string {
  return JSON.stringify(settings, null, 2) + "\n";
}
