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
// The trailing `|| exit 0` makes the hook SELF-SILENCING: the global hook fires in
// every folder, but `npx --no-install` still fails where NO `vortex` is resolvable
// (no local install AND nothing on PATH) — and Claude Code surfaces a non-zero
// SessionStart hook as a "hook error" to the user. `|| exit 0` swallows that
// (exit 0 → no error notice; stderr not injected) so such folders stay quiet.
// `||` + `exit 0` are valid in both cmd.exe (the default Windows child-process
// shell) and POSIX sh. Keeping the per-instance and global commands BYTE-IDENTICAL
// is what lets Claude Code dedup them (no double session-start in the instance).
export const SESSION_START_COMMAND =
  "npx --no-install vortex session-start || exit 0";
export const SESSION_END_COMMAND =
  "npx --no-install vortex session-end || exit 0";

// PreToolUse guard wired by `vortex init` (NOT global-setup — see
// `ensureVortexHooks`): denies literal control bytes in to-be-written text.
// Same conventions as the session hooks: bare bin name, `--no-install`
// fail-closed, `|| exit 0` self-silencing (a deny is JSON on stdout, exit 0,
// so the wrapper never masks it). Kept in sync with guard.ts.
export { GUARD_WRITE_COMMAND, GUARD_WRITE_MATCHER } from "./guard.js";
import { GUARD_WRITE_COMMAND, GUARD_WRITE_MATCHER } from "./guard.js";

// Older command shapes a prior `init`/`global-setup` may have written. On the next
// `ensureVortexHooks` run each migrates IN PLACE to the current command, so the
// per-instance hook keeps matching the global one (and stays dedup-able). Covers
// the `-p @vortex-os/base` form (self-silencing and its pre-`|| exit 0` variant)
// that this command carried before resolution moved to the bare bin name.
const LEGACY_COMMANDS: Record<"SessionStart" | "SessionEnd", readonly string[]> = {
  SessionStart: [
    "npx --no-install -p @vortex-os/base vortex session-start || exit 0",
    "npx --no-install -p @vortex-os/base vortex session-start",
  ],
  SessionEnd: [
    "npx --no-install -p @vortex-os/base vortex session-end || exit 0",
    "npx --no-install -p @vortex-os/base vortex session-end",
  ],
};

interface HookCommand {
  readonly type: "command";
  readonly command: string;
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
export function ensureVortexHooks(
  existing: ClaudeSettings | null | undefined,
  opts?: { readonly guard?: boolean },
): EnsureHooksResult {
  const base: ClaudeSettings = existing && typeof existing === "object" ? existing : {};
  const hooks = { ...(base.hooks ?? {}) };
  const added: string[] = [];

  const wire = (event: "SessionStart" | "SessionEnd", command: string) => {
    const legacy = LEGACY_COMMANDS[event];
    const src = hooks[event] ?? [];
    let changed = false;
    let kept = false; // already retained one entry with the current command?
    const groups: HookGroup[] = [];
    for (const g of src) {
      const hookList: HookCommand[] = [];
      for (const h of g.hooks ?? []) {
        // Migrate a LEGACY VortEX command to the current one (in place, so the
        // group's other hooks and its `matcher` are preserved).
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
    if (!kept) {
      groups.push({ hooks: [{ type: "command", command }] });
      changed = true;
    }
    hooks[event] = groups;
    if (changed) added.push(event);
  };

  wire("SessionStart", SESSION_START_COMMAND);
  wire("SessionEnd", SESSION_END_COMMAND);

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

  const settings: ClaudeSettings = { ...base, hooks };
  return { settings, added, alreadyWired: added.length === 0 };
}

/** Serialize settings the way Claude writes them (2-space, trailing newline). */
export function serializeSettings(settings: ClaudeSettings): string {
  return JSON.stringify(settings, null, 2) + "\n";
}
