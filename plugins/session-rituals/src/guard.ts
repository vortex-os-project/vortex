/**
 * `vortex guard` — deterministic write-time guards, wired as Claude Code hooks.
 *
 * `guard write` is a PreToolUse hook for the file-writing tools
 * (Write / Edit / MultiEdit / NotebookEdit). It reads the hook payload JSON
 * from stdin and DENIES the call when the NEW text contains a literal control
 * character (anything below U+0020 except tab/LF/CR, or U+007F) — the
 * documented repeat-failure class where escape notation was intended but the
 * raw byte got written into source files.
 *
 * Why a hook and not (another) rule: the failure happens precisely when the
 * model's active context is saturated with the offending bytes, i.e. when
 * memory-based discipline is weakest. A deterministic check at the write
 * boundary does not depend on recall. This is the "3rd occurrence → promote to
 * a deterministic guard" rung of the failure-ledger ladder, shipped as a
 * framework default because the class has zero legitimate uses in text writes
 * (escape notation is always available).
 *
 * Contract (mirrors the statusline renderer's "never break the host"):
 *  - only the NEW text is scanned (`content`, `new_string`, `edits[].new_string`,
 *    `new_source`) — `old_string` is deliberately NOT scanned, so cleaning an
 *    already-polluted file stays possible;
 *  - a clean payload produces NO output (exit 0) — the normal permission flow
 *    proceeds untouched;
 *  - a malformed payload, an unexpected tool, or any internal error is
 *    FAIL-OPEN: exit 0, no output, never a blocked write from a guard bug.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadVortexConfig, makeContext } from "@vortex-os/core";

/** The PreToolUse hook command `vortex init` wires (self-silencing like the session hooks). */
export const GUARD_WRITE_COMMAND = "npx --no-install vortex guard write || exit 0";

/** Tool-name matcher for the guard's hook group. */
export const GUARD_WRITE_MATCHER = "Write|Edit|MultiEdit|NotebookEdit";

/** A literal control character found in to-be-written text. */
export interface GuardFinding {
  /** Which payload field carried it (e.g. `content`, `edits[2].new_string`). */
  readonly field: string;
  /** Character offset within that field. */
  readonly index: number;
  readonly codePoint: number;
}

/** Control characters that are NEVER legitimate in tool-written text (tab/LF/CR excluded). */
function isForbidden(codePoint: number): boolean {
  if (codePoint === 9 || codePoint === 10 || codePoint === 13) return false;
  return codePoint < 32 || codePoint === 127;
}

/** First forbidden control character in `text`, or null. */
export function findControlChar(text: string): { index: number; codePoint: number } | null {
  for (let i = 0; i < text.length; i++) {
    const cp = text.charCodeAt(i);
    if (isForbidden(cp)) return { index: i, codePoint: cp };
  }
  return null;
}

const CONTROL_NAMES: Record<number, string> = {
  0: "NUL",
  7: "BEL",
  8: "BS",
  11: "VT",
  12: "FF",
  27: "ESC",
  127: "DEL",
};

function describeCodePoint(cp: number): string {
  const hex = cp.toString(16).toUpperCase().padStart(4, "0");
  const name = CONTROL_NAMES[cp];
  return `U+${hex}${name ? ` (${name})` : ""}`;
}

/**
 * Scan a PreToolUse `tool_input` for forbidden control characters in every
 * NEW-text field. Returns the first finding, or null when clean.
 */
export function scanToolInput(toolInput: Record<string, unknown>): GuardFinding | null {
  const check = (field: string, value: unknown): GuardFinding | null => {
    if (typeof value !== "string") return null;
    const hit = findControlChar(value);
    return hit ? { field, index: hit.index, codePoint: hit.codePoint } : null;
  };

  const direct =
    check("content", toolInput.content) ??
    check("new_string", toolInput.new_string) ??
    check("new_source", toolInput.new_source);
  if (direct) return direct;

  const edits = toolInput.edits;
  if (Array.isArray(edits)) {
    for (let i = 0; i < edits.length; i++) {
      const e = edits[i];
      if (e && typeof e === "object") {
        const hit = check(`edits[${i}].new_string`, (e as Record<string, unknown>).new_string);
        if (hit) return hit;
      }
    }
  }
  return null;
}

/** Build the PreToolUse deny JSON for a finding. */
export function buildDenyDecision(finding: GuardFinding): string {
  const reason =
    `VortEX guard: literal control character ${describeCodePoint(finding.codePoint)} at offset ${finding.index} of ${finding.field} — ` +
    `control bytes are never written literally into text files. Re-issue the write using escape notation for that character ` +
    `(e.g. \\x1b / \\u001b in code or regexes, the two-character sequence backslash+x, not the raw byte). ` +
    `If you are CLEANING an already-polluted file: old_string is not scanned — keep the raw byte only on the old_string side and put escape notation in the new text.`;
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  });
}

/** The tools this guard understands. Anything else is out of scope → silent. */
const GUARDED_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** Out-of-scope tool? (A named tool that is not one of ours — e.g. a custom matcher routed `Task` here.) */
function toolOutOfScope(payload: Record<string, unknown>): boolean {
  const name = payload.tool_name;
  return typeof name === "string" && name.length > 0 && !GUARDED_TOOLS.has(name);
}

/**
 * Decide on a raw PreToolUse payload. Returns the hook's stdout JSON (a deny
 * decision) when a forbidden character is found, or null to stay silent
 * (allow / not applicable / out-of-scope tool / unparseable — fail-open by design).
 */
export function guardWriteDecision(payloadText: string): string | null {
  try {
    const payload = JSON.parse(payloadText) as Record<string, unknown>;
    if (toolOutOfScope(payload)) return null;
    const toolInput = payload.tool_input;
    if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return null;
    const finding = scanToolInput(toolInput as Record<string, unknown>);
    return finding ? buildDenyDecision(finding) : null;
  } catch {
    return null; // fail-open: a guard bug must never block a write
  }
}

/**
 * CLI entry — `vortex guard write` (stdin: PreToolUse payload JSON).
 * Always exits 0: a deny is expressed via the JSON decision on stdout, and
 * everything else stays silent so the hook's `|| exit 0` wrapper never fires.
 */
export async function runGuardCli(
  argv: readonly string[],
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  if (argv[0] !== "write") {
    err("[vortex] guard subcommands: write — PreToolUse hook body, reads the payload JSON from stdin.\n");
    return 0;
  }
  if (process.stdin.isTTY) {
    err("[vortex] guard write reads a Claude Code PreToolUse payload from stdin — it is wired by `vortex init` as a hook, not run by hand.\n");
    return 0;
  }
  let raw = "";
  try {
    raw = readFileSync(0, "utf8");
  } catch {
    return 0;
  }

  // Parse once: the decision needs tool_input, the self-recording needs cwd +
  // file_path for an honest ledger line. Any parse problem → fail-open silent.
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return 0;
  }
  if (toolOutOfScope(payload)) return 0;
  const toolInput = payload.tool_input;
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return 0;
  const finding = scanToolInput(toolInput as Record<string, unknown>);
  if (!finding) return 0;
  out(buildDenyDecision(finding) + "\n");

  // Self-record the denial into the failure ledger (VortEX instances only) so
  // recurrence counting never depends on the agent noticing its own miss.
  // Best-effort: a ledger problem must never affect the deny above. The
  // instance root is resolved upward from the hook's cwd (Claude may have
  // `cd`-ed into a subfolder), and `autoRecord.failures: false` turns
  // self-recording off along with the rest of the loop.
  try {
    const cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();
    const root = resolveInstanceRoot(cwd);
    if (root) {
      const ctx = makeContext(root);
      if (loadVortexConfig(ctx).autoRecord.failures) {
        const filePath = (toolInput as Record<string, unknown>).file_path;
        const fileNote = typeof filePath === "string" && filePath ? ` (target: ${filePath})` : "";
        const { recordGuardDenial } = await import("./failures.js");
        await recordGuardDenial(
          ctx.dataDir,
          `write guard denied a literal control character in ${finding.field}${fileNote}`,
        );
      }
    }
  } catch {
    // best-effort only
  }
  return 0;
}

/**
 * Nearest VortEX instance root at or above `startDir` (marker:
 * `.agent/vortex.json`), preferring an explicit `VORTEX_REPO_ROOT`, then the
 * host-provided `CLAUDE_PROJECT_DIR` — each honored only when it actually IS
 * an instance. Bounded walk; null when nothing matches (not an instance —
 * the guard still denies, it just has no ledger to count into).
 */
export function resolveInstanceRoot(startDir: string): string | null {
  const isInstance = (d: string): boolean => existsSync(join(d, ".agent", "vortex.json"));
  const envRoot = process.env.VORTEX_REPO_ROOT?.trim();
  if (envRoot && isInstance(envRoot)) return envRoot;
  const projectDir = process.env.CLAUDE_PROJECT_DIR?.trim();
  if (projectDir && isInstance(projectDir)) return projectDir;
  let dir = resolve(startDir);
  for (let i = 0; i < 16; i++) {
    if (isInstance(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}
