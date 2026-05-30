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
// has no monorepo checkout — but it does have the `vortex` bin on its path, so
// `npx vortex session-{start,end}` resolves from `node_modules/.bin`. These map
// to the `session-start` / `session-end` subcommands of the canonical CLI.
export const SESSION_START_COMMAND = "npx vortex session-start";
export const SESSION_END_COMMAND = "npx vortex session-end";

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
  /** Which hook events we added a VortEX entry to (empty if already wired). */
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

function hasCommand(groups: HookGroup[] | undefined, command: string): boolean {
  if (!groups) return false;
  return groups.some((g) => g.hooks?.some((h) => h.command === command));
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
    const groups = hooks[event] ? [...hooks[event]!] : [];
    if (hasCommand(groups, command)) return;
    groups.push({ hooks: [{ type: "command", command }] });
    hooks[event] = groups;
    added.push(event);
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
