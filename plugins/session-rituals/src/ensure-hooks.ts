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
// has no monorepo checkout — but it does have `@vortex-os/base` on disk with the
// `vortex` bin, so `npx --no-install -p @vortex-os/base vortex session-{start,end}`
// runs that exact package's CLI. Two deliberate hardening choices:
//   • `--no-install` — a SessionStart/End hook fires automatically; bare
//     `npx vortex` would silently install an arbitrary `vortex` package from the
//     network on a cache miss. `--no-install` fails closed instead.
//   • `-p @vortex-os/base` — pins resolution to the intended package (and runs
//     its `vortex` bin) so a same-named bin elsewhere on PATH cannot shadow it.
//     The explicit `-p` matters: `npx <pkg> vortex …` (without `-p`) treats the
//     package id as the command to run, not the package to resolve.
// These map to the `session-start` / `session-end` subcommands of the CLI.
//
// The trailing `|| exit 0` makes the hook SELF-SILENCING: when the same hook is
// installed GLOBALLY (`vortex global-setup`) it fires in every folder, but
// `npx --no-install` fails in folders where `@vortex-os/base` is not installed —
// and Claude Code surfaces a non-zero SessionStart hook as a "hook error" to the
// user. `|| exit 0` swallows that (exit 0 → no error notice; stderr not injected)
// so non-VortEX folders stay quiet. In the instance folder the package resolves,
// so the report runs normally and `|| exit 0` never triggers. `||` + `exit 0` are
// valid in both cmd.exe (the default Windows child-process shell) and POSIX sh.
// Keeping the per-instance and global commands BYTE-IDENTICAL is what lets Claude
// Code dedup them (no double session-start in the instance folder).
export const SESSION_START_COMMAND =
  "npx --no-install -p @vortex-os/base vortex session-start || exit 0";
export const SESSION_END_COMMAND =
  "npx --no-install -p @vortex-os/base vortex session-end || exit 0";

// Pre-self-silencing forms (no `|| exit 0`). An instance wired before this change
// carries these; `ensureVortexHooks` migrates them to the new commands in place,
// so the per-instance hook keeps matching the global one (and stays dedup-able).
const LEGACY_COMMANDS: Record<"SessionStart" | "SessionEnd", string> = {
  SessionStart: "npx --no-install -p @vortex-os/base vortex session-start",
  SessionEnd: "npx --no-install -p @vortex-os/base vortex session-end",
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
  readonly added: readonly ("SessionStart" | "SessionEnd")[];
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
 */
export function ensureVortexHooks(existing: ClaudeSettings | null | undefined): EnsureHooksResult {
  const base: ClaudeSettings = existing && typeof existing === "object" ? existing : {};
  const hooks = { ...(base.hooks ?? {}) };
  const added: ("SessionStart" | "SessionEnd")[] = [];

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
        const migrated = h.command === legacy;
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

  const settings: ClaudeSettings = { ...base, hooks };
  return { settings, added, alreadyWired: added.length === 0 };
}

/** Serialize settings the way Claude writes them (2-space, trailing newline). */
export function serializeSettings(settings: ClaudeSettings): string {
  return JSON.stringify(settings, null, 2) + "\n";
}
