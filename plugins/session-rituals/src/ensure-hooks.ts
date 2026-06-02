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
export const SESSION_START_COMMAND = "npx --no-install -p @vortex-os/base vortex session-start";
export const SESSION_END_COMMAND = "npx --no-install -p @vortex-os/base vortex session-end";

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

// ── statusLine (Claude Code) ──────────────────────────────────────────────
//
// Claude Code allows exactly ONE `statusLine` command, in project OR global
// settings.json (project overrides global). So the VortEX statusLine install
// must DETECT an existing one and ask before changing it — these pure helpers
// do the read/merge; the command does the file I/O and the consent gating.

/** The instance-relative location of the installed VortEX statusLine script. */
export const STATUSLINE_SCRIPT_REL = ".claude/vortex-statusline.sh";
/** The `statusLine.command` that runs the installed VortEX script. */
export const VORTEX_STATUSLINE_COMMAND = "bash .claude/vortex-statusline.sh";

interface StatusLineConfig {
  readonly type?: string;
  readonly command?: string;
  readonly [key: string]: unknown;
}

export interface StatusLineState {
  /** True when a `statusLine` is already configured here. */
  readonly present: boolean;
  /** The configured command string, if any. */
  readonly command: string | null;
  /** True when the configured command is already the VortEX one. */
  readonly isVortex: boolean;
}

/** Inspect a settings object's `statusLine` without mutating it. */
export function detectStatusLine(settings: ClaudeSettings | null | undefined): StatusLineState {
  const sl = settings?.statusLine as StatusLineConfig | undefined;
  if (!sl || typeof sl !== "object") {
    return { present: false, command: null, isVortex: false };
  }
  const command = typeof sl.command === "string" ? sl.command : null;
  // Match OUR exact install command, optionally with trailing args (e.g. the
  // `lite` flag). A foreign `~/bin/vortex-statusline.sh`, `…/my-vortex-statusline.sh`,
  // or another project's absolute `…/.claude/vortex-statusline.sh` must NOT be
  // mistaken for the VortEX bar — that would skip consent and treat a user-owned
  // bar as already-installed.
  const isVortex =
    command !== null &&
    (command === VORTEX_STATUSLINE_COMMAND ||
      command.startsWith(VORTEX_STATUSLINE_COMMAND + " "));
  return { present: true, command, isVortex };
}

/**
 * Return a copy of `settings` with the VortEX `statusLine` set (does not mutate
 * the input). Every other field — hooks, permissions, etc. — is preserved.
 */
export function setVortexStatusLine(existing: ClaudeSettings | null | undefined): ClaudeSettings {
  const base: ClaudeSettings = existing && typeof existing === "object" ? existing : {};
  return { ...base, statusLine: { type: "command", command: VORTEX_STATUSLINE_COMMAND } };
}
