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

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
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

// ── `vortex guard failure-admission` — Stop-hook nudge ──────────────────────
// When the model's final message admits its OWN mistake but no `vortex failure
// record` ran in the same turn, block the turn-end ONCE and nudge to record it —
// so a self-corrected failure still accumulates a recurrence count and links to a
// covering rule (otherwise the self-improvement ladder can never escalate it). One
// hook covers BOTH "the user pushed back (and I answered with an admission)" and "I
// quietly self-corrected". A NUDGE, not an auto-record: a regex cannot pick the
// recurrence_key, and "admitting MY error" vs "discussing errors" cannot be decided
// mechanically — the AGENT judges whether it is a real ledgerable failure.
//
// i18n: framework content is English, so base ships ENGLISH admission patterns only.
// An instance adds its own language's patterns via `.agent/vortex.json` →
// `failureAdmissionGuard.extraPatterns` (and can disable with `enabled: false`).
// Fail-open everywhere (any error → exit 0, never bricks the turn); loop-safe via
// `stop_hook_active`; blocks at most once per turn.

/** The Stop hook command `vortex init` wires (direct-node-first for per-turn speed; self-silencing). */
export const GUARD_FAILURE_ADMISSION_COMMAND =
  'node "node_modules/@vortex-os/base/bin/vortex.mjs" guard failure-admission || npx --no-install vortex guard failure-admission || exit 0';

/** English self-admission patterns (committal first-person). Author-controlled → safe to compile as regex. */
const DEFAULT_ADMISSION_PATTERNS: readonly string[] = [
  "\\b(?:my mistake|i was wrong|i made (?:a|an) (?:mistake|error)|my error\\b|i misjudged|i incorrectly\\b|i overlooked\\b|i missed\\b|i forgot\\b|i failed to\\b|i got (?:that|this) wrong|i stand corrected)\\b",
];

// Bounds (defensive — a base Stop hook runs every turn; user config is trusted but a typo must
// never hang or starve the hook): instance config file size, extra-pattern count/length, stdin
// payload size. The transcript is separately tail-bounded in the CLI below.
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_EXTRA_PATTERNS = 64;
const MAX_PATTERN_LEN = 256;
const MAX_STDIN_BYTES = 4 * 1024 * 1024;

/** A `[npx] vortex failure record` at a command boundary — best-effort, NOT a shell parse (a heredoc /
 *  multiline body line could still match). Enough to stop `echo`/`grep`/comment mentions from counting
 *  as "recorded this turn" (Codex r1 MED); the agent's own judgment is the real backstop. */
const RECORD_INVOCATION = /(?:^|[\n;&|])\s*(?:npx\s+(?:--no-install\s+)?)?vortex\s+failure\s+record\b/i;

/** Agent-facing nudge reason (English — read by the agent, not localized for a human). */
const FAILURE_ADMISSION_REASON = [
  "VortEX guard: you acknowledged your own mistake this turn, but no `vortex failure record` ran.",
  "A self-corrected failure that is not logged never accumulates a recurrence count and never links to a covering rule — the self-improvement ladder cannot escalate it.",
  'If this is a real, ledgerable failure, record it now: `npx vortex failure record --key <root-cause-kebab> --what "<one line>" --signal self_detected|user_pushback [--rule <covering-memory-slug>]`.',
  "If it is a false positive (discussing mistakes, a quote, a trivial typo), just finish again — this guard blocks at most once per turn.",
].join("\n");

/** Compiled admission matchers: base English regexes + instance LITERAL substrings (lower-cased). */
export interface AdmissionMatchers {
  readonly regexes: readonly RegExp[];
  readonly substrings: readonly string[];
}

/** Read at most `max` bytes from a REGULAR file (tail for transcripts, head for config). Returns null
 *  when the path is missing / not a regular file (FIFO/device/dir) or on any IO error — so a hostile or
 *  malformed path never blocks the read (Codex r2). */
function readRegularFile(path: string, max: number, fromTail: boolean): string | null {
  try {
    if (!existsSync(path)) return null;
    const st = statSync(path);
    if (!st.isFile()) return null;
    if (st.size <= max) return readFileSync(path, "utf8");
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(max);
      const n = readSync(fd, buf, 0, max, fromTail ? st.size - max : 0);
      return buf.toString("utf8", 0, n);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Read stdin with a HARD byte cap, bounded AS IT READS (never buffers the whole stream first), so an
 *  oversized payload can't exhaust memory before a length check would (Codex r2 HIGH). Returns null on
 *  oversize or any error → caller fails open. */
function readStdinCapped(maxBytes: number): string | null {
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.alloc(65536);
    for (;;) {
      let n: number;
      try {
        n = readSync(0, buf, 0, buf.length, null);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EAGAIN") continue; // non-blocking stdin not ready yet
        break; // EOF surfaces as a throw on some platforms
      }
      if (n === 0) break;
      if (total + n > maxBytes) return null; // oversized → fail open
      chunks.push(Buffer.from(buf.subarray(0, n)));
      total += n;
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Resolve enabled flag + admission matchers. Base defaults are REGEX (author-controlled, safe).
 * Instance `extraPatterns` are matched as LITERAL case-insensitive substrings — NOT compiled as
 * regex — so a non-expert's config can never introduce catastrophic backtracking that hangs the
 * per-turn Stop hook (Codex r1 HIGH). The config is read as a bounded regular file. On ANY problem
 * the result is the English defaults with the guard ENABLED — fail-SAFE (degrade to the base guard),
 * NOT fail-open (the only way to disable is an explicit `enabled: false`).
 */
function loadAdmissionGuardConfig(startDir: string): { enabled: boolean; matchers: AdmissionMatchers } {
  const regexes: RegExp[] = [];
  for (const src of DEFAULT_ADMISSION_PATTERNS) {
    try {
      regexes.push(new RegExp(src, "i"));
    } catch {
      /* a broken default would be a base bug; skip rather than throw */
    }
  }
  const substrings: string[] = [];
  let enabled = true;
  try {
    const root = resolveInstanceRoot(startDir);
    if (root) {
      const cfgText = readRegularFile(join(root, ".agent", "vortex.json"), MAX_CONFIG_BYTES, false);
      if (cfgText !== null) {
        const raw = JSON.parse(cfgText) as Record<string, unknown>;
        const g = raw.failureAdmissionGuard;
        if (g && typeof g === "object" && !Array.isArray(g)) {
          const gg = g as Record<string, unknown>;
          if (gg.enabled === false) enabled = false;
          if (Array.isArray(gg.extraPatterns)) {
            for (const p of gg.extraPatterns) {
              if (typeof p === "string" && p.length > 0 && p.length <= MAX_PATTERN_LEN) {
                substrings.push(p.toLowerCase());
                if (substrings.length >= MAX_EXTRA_PATTERNS) break;
              }
            }
          }
        }
      }
    }
  } catch {
    /* fail-safe: English defaults, guard stays enabled */
  }
  return { enabled, matchers: { regexes, substrings } };
}

interface TranscriptEntry {
  readonly type?: string;
  readonly message?: { readonly content?: unknown };
}

/** Final assistant text + this-turn Bash/PowerShell commands + whether ANY tool ran this turn;
 *  turnStart not found → blank (skip). `hadToolUse` is the verification signal for the
 *  unverified-assertion guard: a turn with no tool call at all is a memory-only assertion. */
export function lastAssistantTextAndCommands(entries: readonly TranscriptEntry[]): {
  text: string;
  commands: string;
  hadToolUse: boolean;
} {
  let turnStart = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e && e.type === "user") {
      const c = e.message?.content;
      const isToolResult =
        Array.isArray(c) &&
        c.some((p) => p && typeof p === "object" && (p as Record<string, unknown>).type === "tool_result");
      if (!isToolResult) {
        turnStart = i;
        break;
      }
    }
  }
  if (turnStart < 0) return { text: "", commands: "", hadToolUse: false };
  let text = "";
  let commands = "";
  let hadToolUse = false;
  for (const e of entries.slice(turnStart)) {
    if (!e || e.type !== "assistant") continue;
    const content = e.message?.content;
    if (typeof content === "string") {
      text = content;
      continue;
    }
    if (!Array.isArray(content)) continue;
    text = content
      .filter(
        (p) =>
          p &&
          typeof p === "object" &&
          (p as Record<string, unknown>).type === "text" &&
          typeof (p as Record<string, unknown>).text === "string",
      )
      .map((p) => (p as Record<string, unknown>).text as string)
      .join("\n");
    for (const p of content) {
      if (!p || typeof p !== "object") continue;
      const part = p as Record<string, unknown>;
      if (part.type === "tool_use") {
        hadToolUse = true;
        if (part.name === "Bash" || part.name === "PowerShell") {
          const input = part.input as Record<string, unknown> | undefined;
          if (input && typeof input.command === "string") commands += "\n" + input.command;
        }
      }
    }
  }
  return { text, commands, hadToolUse };
}

/**
 * Pure decision: given the final assistant text, the turn's shell commands, and the resolved
 * matchers, return the block-decision JSON when a self-admission is present and no failure was
 * recorded this turn, else null. Exported so the behavior is unit-testable (Codex r1 MED).
 */
export function failureAdmissionDecision(
  text: string,
  commands: string,
  matchers: AdmissionMatchers,
): string | null {
  if (!text || !text.trim()) return null;
  const lower = text.toLowerCase();
  const hit =
    matchers.regexes.some((re) => re.test(text)) || matchers.substrings.some((s) => lower.includes(s));
  if (!hit) return null;
  if (RECORD_INVOCATION.test(commands)) return null; // an actual record invocation this turn → exempt
  return JSON.stringify({ decision: "block", reason: FAILURE_ADMISSION_REASON });
}

/**
 * CLI entry — `vortex guard failure-admission` (stdin: Stop payload JSON). Blocks the
 * turn-end ONCE (decision JSON on stdout) when a self-admission is present and no
 * `vortex failure record` ran this turn. Always exits 0; any error is fail-open silent.
 */
async function runFailureAdmissionGuard(
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  if (process.stdin.isTTY) {
    err("[vortex] guard failure-admission reads a Claude Code Stop payload from stdin — it is wired by `vortex init` as a hook, not run by hand.\n");
    return 0;
  }
  const rawPayload = readStdinCapped(MAX_STDIN_BYTES);
  if (rawPayload === null) return 0; // oversized / unreadable stdin → fail-open
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawPayload || "{}") as Record<string, unknown>;
  } catch {
    return 0;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return 0;
  if (payload.stop_hook_active === true) return 0; // loop guard: a prior block drove this continuation
  const tp = payload.transcript_path;
  if (typeof tp !== "string" || !tp) return 0;

  const cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();
  const cfg = loadAdmissionGuardConfig(cwd);
  if (!cfg.enabled || (cfg.matchers.regexes.length === 0 && cfg.matchers.substrings.length === 0)) return 0;

  // Transcript: only the last 2MB of a regular file (a torn first line just fails JSON.parse and is
  // dropped). A missing / non-regular / unreadable path → fail-open.
  const rawText = readRegularFile(tp, 2 * 1024 * 1024, true);
  if (rawText === null) return 0;

  const entries: TranscriptEntry[] = [];
  for (const line of rawText.split("\n")) {
    if (!line) continue;
    try {
      entries.push(JSON.parse(line) as TranscriptEntry);
    } catch {
      /* skip a torn/malformed JSONL line, keep going */
    }
  }
  if (entries.length === 0) return 0;

  const { text, commands } = lastAssistantTextAndCommands(entries);
  const decision = failureAdmissionDecision(text, commands, cfg.matchers);
  if (decision) out(decision + "\n");
  return 0;
}

// ── `vortex guard unverified-assertion` — Stop-hook nudge ─────────────────────
// The "unverified-mechanism-asserted-as-fact" failure (a CHECKABLE current state — a
// version, a repo's visibility, what a tool does — asserted as fact from a secondary
// source without verifying against the PRIMARY source this turn) recurred 9× with a
// covering rule but no mechanical defense: a judgment slip, not a syntax one, so a
// write-boundary check cannot catch it. This is the narrowest mechanical nudge that
// fits — fire ONLY when the final message (1) makes a committal checkable claim, (2)
// does NOT hedge, and (3) the turn used NO tool at all (a memory-only assertion). The
// no-tool gate is the precision lever: real work turns (which read/run things to verify)
// never trip it, so it lands on pure-conversation turns that assert from memory — exactly
// the recurring shape. A NUDGE, not a block; once per turn; fail-open. i18n like
// failure-admission: English defaults here; Korean claim/hedge substrings via instance config.

/** The Stop hook command `vortex init` wires (direct-node-first for per-turn speed; self-silencing). */
export const GUARD_UNVERIFIED_ASSERTION_COMMAND =
  'node "node_modules/@vortex-os/base/bin/vortex.mjs" guard unverified-assertion || npx --no-install vortex guard unverified-assertion || exit 0';

/** Committal CHECKABLE-state claims (author-controlled regex). Deliberately narrow — the
 *  recurring categories only: repo/package visibility, "latest/current/installed … is vX.Y",
 *  and a tool/version SUPPORT/compatibility claim tied to a version or "only works with X".
 *  A flat "in fact / actually" pattern was dropped as too broad (Codex r1): it tripped on
 *  ordinary conversational corrections with no checkable state. The state-correction intent
 *  is covered per-instance via the Korean `extraPatterns` substring (e.g. "실제로는"). */
const DEFAULT_UNVERIFIED_PATTERNS: readonly string[] = [
  "\\b(?:repo|repository|package|project)\\b[^.\\n]{0,40}\\b(?:is|are|stays?|remains?)\\b[^.\\n]{0,12}\\b(?:public|private)\\b",
  "\\b(?:latest|current|installed|published|newest)\\b[^.\\n]{0,24}\\bis\\b[^.\\n]{0,16}\\bv?\\d+\\.\\d+",
  "\\b(?:does(?: not|n['o]t) support|only (?:works|runs) (?:on|with)|requires? (?:at least )?v?\\d|supported (?:since|from|in) v?\\d|is (?:fully )?supported (?:since|from))\\b",
];

/** Hedges that EXEMPT a claim — the rule explicitly allows a hedged claim. Author regex. */
const DEFAULT_HEDGE_PATTERNS: readonly string[] = [
  "\\b(?:i think|i believe|likely|probably|presumably|appears? to|seems? to|may be|might be|could be|not (?:sure|verified|confirmed|checked)|unverified|to my knowledge|if i recall|afaik)\\b",
];

/** Agent-facing nudge reason (English — read by the agent, not localized for a human). */
const UNVERIFIED_ASSERTION_REASON = [
  "VortEX guard: this turn states a CHECKABLE fact (a version, a repo's visibility, what a tool does/supports) as fact — with no hedge and no tool call this turn to verify it.",
  "This is the recurring 'unverified-mechanism-asserted-as-fact' miss. Confirm it against the PRIMARY source this session (the code, the live state, authoritative docs) — a handoff / memory / earlier summary is a LEAD, not evidence.",
  "If you verified it another way, or it is reversible chit-chat, just finish again (blocks at most once per turn). If you CANNOT verify now, hedge it explicitly ('appears / likely — not verified') and name what you'd check.",
].join("\n");

/** Compiled claim + hedge matchers (each: base English regexes + instance LITERAL substrings). */
export interface UnverifiedMatchers {
  readonly claims: AdmissionMatchers;
  readonly hedges: AdmissionMatchers;
}

/**
 * Resolve enabled flag + claim/hedge matchers, mirroring `loadAdmissionGuardConfig`:
 * base defaults are author REGEX; instance `extraPatterns` (claims) and `extraHedges`
 * (hedges) are LITERAL case-insensitive substrings (never compiled — no ReDoS from a
 * non-expert's config). Any problem → English defaults, guard ENABLED (fail-SAFE; the
 * only way off is an explicit `enabled: false`).
 */
function loadUnverifiedGuardConfig(startDir: string): { enabled: boolean; matchers: UnverifiedMatchers } {
  const compile = (sources: readonly string[]): RegExp[] => {
    const out: RegExp[] = [];
    for (const src of sources) {
      try {
        out.push(new RegExp(src, "i"));
      } catch {
        /* a broken default would be a base bug; skip rather than throw */
      }
    }
    return out;
  };
  const claimRegexes = compile(DEFAULT_UNVERIFIED_PATTERNS);
  const hedgeRegexes = compile(DEFAULT_HEDGE_PATTERNS);
  const claimSubs: string[] = [];
  const hedgeSubs: string[] = [];
  let enabled = true;
  const collect = (arr: unknown, into: string[]): void => {
    if (!Array.isArray(arr)) return;
    for (const p of arr) {
      if (typeof p === "string" && p.length > 0 && p.length <= MAX_PATTERN_LEN) {
        into.push(p.toLowerCase());
        if (into.length >= MAX_EXTRA_PATTERNS) break;
      }
    }
  };
  try {
    const root = resolveInstanceRoot(startDir);
    if (root) {
      const cfgText = readRegularFile(join(root, ".agent", "vortex.json"), MAX_CONFIG_BYTES, false);
      if (cfgText !== null) {
        const raw = JSON.parse(cfgText) as Record<string, unknown>;
        const g = raw.unverifiedAssertionGuard;
        if (g && typeof g === "object" && !Array.isArray(g)) {
          const gg = g as Record<string, unknown>;
          if (gg.enabled === false) enabled = false;
          collect(gg.extraPatterns, claimSubs);
          collect(gg.extraHedges, hedgeSubs);
        }
      }
    }
  } catch {
    /* fail-safe: English defaults, guard stays enabled */
  }
  return {
    enabled,
    matchers: {
      claims: { regexes: claimRegexes, substrings: claimSubs },
      hedges: { regexes: hedgeRegexes, substrings: hedgeSubs },
    },
  };
}

/** Does any matcher (regex or literal substring) hit this fragment? */
function matchesAny(m: AdmissionMatchers, fragment: string, fragmentLower: string): boolean {
  return m.regexes.some((re) => re.test(fragment)) || m.substrings.some((s) => fragmentLower.includes(s));
}

/**
 * Pure decision: nudge when the turn used NO tool (nothing could have verified) AND some
 * SENTENCE makes a committal checkable claim with NO hedge IN THAT SAME SENTENCE. Hedge is
 * matched per-sentence, not globally, so an unrelated hedge elsewhere ("The repo is private.
 * I think the next step is…") no longer exempts an unhedged claim (Codex r1). Exported for tests.
 */
export function unverifiedAssertionDecision(
  text: string,
  hadToolUse: boolean,
  matchers: UnverifiedMatchers,
): string | null {
  if (!text || !text.trim()) return null;
  if (hadToolUse) return null; // a tool ran this turn → verification was possible; stay quiet
  // Sentence-local: split on sentence enders (Latin + Korean '。') and newlines. A claim is
  // only exempt by a hedge sharing its sentence.
  for (const sentence of text.split(/(?<=[.!?。])\s+|\n+/)) {
    if (!sentence.trim()) continue;
    const lower = sentence.toLowerCase();
    if (!matchesAny(matchers.claims, sentence, lower)) continue;
    if (!matchesAny(matchers.hedges, sentence, lower)) {
      return JSON.stringify({ decision: "block", reason: UNVERIFIED_ASSERTION_REASON });
    }
  }
  return null;
}

/**
 * CLI entry — `vortex guard unverified-assertion` (stdin: Stop payload JSON). Same shape
 * as the failure-admission guard: loop-safe via `stop_hook_active`, transcript tail-bounded,
 * always exits 0 (any error → fail-open silent).
 */
async function runUnverifiedAssertionGuard(
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  if (process.stdin.isTTY) {
    err("[vortex] guard unverified-assertion reads a Claude Code Stop payload from stdin — it is wired by `vortex init` as a hook, not run by hand.\n");
    return 0;
  }
  const rawPayload = readStdinCapped(MAX_STDIN_BYTES);
  if (rawPayload === null) return 0;
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawPayload || "{}") as Record<string, unknown>;
  } catch {
    return 0;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return 0;
  if (payload.stop_hook_active === true) return 0;
  const tp = payload.transcript_path;
  if (typeof tp !== "string" || !tp) return 0;

  const cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();
  const cfg = loadUnverifiedGuardConfig(cwd);
  if (!cfg.enabled) return 0;

  const rawText = readRegularFile(tp, 2 * 1024 * 1024, true);
  if (rawText === null) return 0;
  const entries: TranscriptEntry[] = [];
  for (const line of rawText.split("\n")) {
    if (!line) continue;
    try {
      entries.push(JSON.parse(line) as TranscriptEntry);
    } catch {
      /* skip torn line */
    }
  }
  if (entries.length === 0) return 0;

  const { text, hadToolUse } = lastAssistantTextAndCommands(entries);
  const decision = unverifiedAssertionDecision(text, hadToolUse, cfg.matchers);
  if (decision) out(decision + "\n");
  return 0;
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
  if (argv[0] === "failure-admission") return runFailureAdmissionGuard(out, err);
  if (argv[0] === "unverified-assertion") return runUnverifiedAssertionGuard(out, err);
  if (argv[0] === "risky-action") {
    const { runRiskyActionGuard } = await import("./guard-risky.js");
    return runRiskyActionGuard(out);
  }
  if (argv[0] === "memory-router") {
    const { runMemoryRouter } = await import("./prompt-router.js");
    return runMemoryRouter(out);
  }
  if (argv[0] !== "write") {
    err(
      "[vortex] guard subcommands: write (PreToolUse control-byte deny) · risky-action (PreToolUse publish/push ask) · memory-router (UserPromptSubmit records-first routing) · failure-admission (Stop self-admission nudge) · unverified-assertion (Stop checkable-claim nudge) — hook bodies that read the payload JSON from stdin.\n",
    );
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
