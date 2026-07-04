/**
 * `vortex guard risky-action` — a PreToolUse(Bash) hook that, at the moment of
 * a RISKY shell action, surfaces the instance's accumulated failure-ledger
 * lessons and forces a USER confirmation (`permissionDecision: "ask"`), so the
 * knowledge the loop keeps accruing is consumed at the decision point instead
 * of just stored.
 *
 * Rules shipped (each config-gated, default ON):
 *  - `publish` — npm/pnpm/yarn publish. Releases are outward-facing and
 *    irreversible; policy is batch-validated changes with an explicit user
 *    go-ahead, never per-fix drive-by publishes.
 *  - `push` — git push. VortEX treats pushing as EXPLICIT (the archive
 *    auto-push opt-in is the one exception, and it never goes through a Bash
 *    call): the dialog is where "did the user actually ask for this?" gets
 *    answered. `--dry-run` is exempt.
 *
 * Mechanics (promoted 2026-07-04 from a maintainer-instance hook proven in
 * daily use since 2026-06-27, Codex-reviewed there):
 *  - segment-scoped matching (no whole-string `--dry-run` bypass, no
 *    `echo "npm publish"` false positive) — a guard is a tripwire, not a shell
 *    parser; exotic forms fall through to NOT firing, the safe direction;
 *  - "ask", never "deny": the user stays in the loop, a real go-ahead passes;
 *  - failure-ledger counts for the rule's related recurrence keys are shown
 *    when present (zero-count keys are omitted — an instance without those
 *    ledger entries just sees the checklist);
 *  - FAIL-OPEN everywhere: any parse/IO error → exit 0, never a blocked call.
 *
 * Config (`.agent/vortex.json`, read raw + fail-open so new keys need no core
 * schema change): `{ "guards": { "publishAsk": false, "pushAsk": false } }`
 * turns a rule off; absent keys mean ON.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readdirSync } from "node:fs";
import { resolveInstanceRoot } from "./guard.js";

/** Hook command + matcher `vortex init` wires (self-silencing like the others). */
export const GUARD_RISKY_ACTION_COMMAND = "npx --no-install vortex guard risky-action || exit 0";
export const GUARD_RISKY_ACTION_MATCHER = "Bash";

export interface RiskyRule {
  readonly id: "publish" | "push";
  readonly configKey: "publishAsk" | "pushAsk";
  readonly matchSegment: RegExp;
  readonly exemptSegment?: RegExp;
  readonly title: string;
  readonly policy: string;
  /** Failure-ledger recurrence keys whose open counts are surfaced when present. */
  readonly ledgerKeys: readonly string[];
  readonly checklist: readonly string[];
}

export const RISKY_RULES: readonly RiskyRule[] = [
  {
    id: "publish",
    configKey: "publishAsk",
    // Between tool and `publish`, allow ONLY: a VALUE-TAKING flag from the
    // known set (its space-separated value is consumed) OR any other flag as
    // valueless. Distinguishing the two is what stops a VALUELESS flag from
    // swallowing a following subcommand — `pnpm -r list publish` / `npm --color
    // view publish` must NOT fire (Codex round 3). The known set covers the
    // realistic pre-`publish` value flags (`--filter/--workspace/-w` selectors,
    // `--registry/--userconfig/--config/--cwd/--prefix/--dir` env). The literal
    // `npm` covers yarn berry (`yarn npm publish`). `publish` is a whole token
    // via `(?=\s|$)` so `npm run publish-docs` never fires.
    //   KNOWN LIMIT (Codex round 4, ACCEPTED): a regex cannot model arbitrary
    //   flag arity — an UNKNOWN value-taking flag before `publish` (its value
    //   token stops the prefix loop) yields a MISS, not a false fire. That is
    //   the correct bias for an ASK guard (a missed reminder is cheaper than
    //   nagging every harmless command), and the release stamp gate is the real
    //   mechanical block; this is defense-in-depth, not the sole gate.
    matchSegment:
      /^(?:npm|pnpm|yarn)\s+(?:(?:(?:--filter|--workspace|--registry|--userconfig|--config|--cwd|--prefix|--dir|-w|-C)\s+[^-\s]\S*|npm|-\S+)\s+)*publish(?=\s|$)/i,
    exemptSegment: /--dry-run\b/i,
    title: "package publish",
    policy:
      "Publishing is outward-facing and irreversible. Policy: batch validated changes and publish only on the user's explicit go-ahead — never per-fix without approval.",
    ledgerKeys: [
      "released-before-thorough-sweep-causing-churn",
      "release-artifacts-not-all-updated",
      "stale-version-strings-left-in-published-readme",
      "verified-against-wrong-directory",
      "publish-without-leak-scan",
    ],
    checklist: [
      "Did the user explicitly approve THIS publish? If not, deny and ask first.",
      "Were the local verification / release gates run from the CORRECT package directory?",
      "Are README / docs / CHANGELOG current, and did a leak scan pass?",
    ],
  },
  {
    id: "push",
    configKey: "pushAsk",
    // Value-taking git globals (`-C <path>`, `-c <name=value>`, …) consume
    // their value; every other flag is valueless — so a VALUELESS global does
    // not swallow a following subcommand (`git --no-pager log push` must NOT
    // fire, Codex round 3). A subcommand holding "push" as an ARGUMENT never
    // fires (`git log --grep push`). `push` a whole token via `(?=\s|$)`. Same
    // accepted arity limit as publish above (an unknown value-flag → miss).
    matchSegment:
      /^git\s+(?:(?:(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env)\s+[^-\s]\S*|-\S+)\s+)*push(?=\s|$)/i,
    exemptSegment: /--dry-run\b/i,
    title: "git push",
    policy:
      "Pushing publishes every unpushed commit on the branch. VortEX policy: a push happens because the user asked for it (the archive auto-push opt-in is the only exception, and it never runs through this tool).",
    ledgerKeys: ["published-outward-without-user-confirm"],
    checklist: [
      "Did the user ask for this push (this session, this branch)?",
      "Force/delete variants rewrite or remove remote history — is that intended and understood?",
    ],
  },
];

/**
 * Split a shell command into simple-command segments and test the rule against
 * each segment's COMMAND WORD (after optional `VAR=val` prefixes). Exported for
 * tests.
 */
export function riskyRuleFires(rule: Pick<RiskyRule, "matchSegment" | "exemptSegment">, cmd: string): boolean {
  const segments = cmd.split(/&&|\|\||[;\n|]/);
  for (const segRaw of segments) {
    const seg = segRaw.trim().replace(/^(?:[A-Za-z_]\w*=\S*\s+)*/, "");
    if (rule.matchSegment.test(seg) && !(rule.exemptSegment && rule.exemptSegment.test(seg))) {
      return true;
    }
  }
  return false;
}

/** Per-rule enablement from `.agent/vortex.json` → guards.<key> (absent = ON, fail-open). */
export function riskyRuleEnabled(configText: string | null, key: RiskyRule["configKey"]): boolean {
  if (!configText) return true;
  try {
    const cfg = JSON.parse(configText) as { guards?: Record<string, unknown> };
    return cfg?.guards?.[key] !== false;
  } catch {
    return true;
  }
}

/** Count open ledger entries per recurrence key (anchored filename parse). */
function countFailures(dataDir: string, keys: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const k of keys) counts[k] = 0;
  let files: string[];
  try {
    files = readdirSync(join(dataDir, "_failures"));
  } catch {
    return counts;
  }
  const re = /^\d{4}-\d{2}-\d{2}(?:_\d{4})?-(.+)\.md$/;
  for (const f of files) {
    const m = re.exec(f);
    if (m && Object.prototype.hasOwnProperty.call(counts, m[1])) counts[m[1]]++;
  }
  return counts;
}

/** Build the "ask" reason for a fired rule (pure; exported for tests). */
export function buildRiskyAskReason(rule: RiskyRule, counts: Record<string, number>): string {
  const lines = [`🛑 Risky-action guard — about to run: ${rule.title}`, rule.policy];
  const hits = Object.keys(counts)
    .filter((k) => counts[k] > 0)
    .sort((a, b) => counts[b] - counts[a]);
  if (hits.length) {
    lines.push("Related recurring failures on this instance (open ledger entries):");
    for (const k of hits) lines.push(`  · ${k} ×${counts[k]}`);
  }
  lines.push("Checklist before allowing:");
  for (const c of rule.checklist) lines.push(`  - ${c}`);
  lines.push("Allow only with the boxes checked and a real go-ahead; otherwise deny and confirm with the user first.");
  return lines.join("\n");
}

/**
 * Hook body: read the PreToolUse payload from stdin, emit an "ask" decision
 * when a rule fires. Always exits 0 (fail-open).
 */
export function runRiskyActionGuard(out: (s: string) => void): number {
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(readFileSync(0, "utf8") || "{}") as Record<string, unknown>;
  } catch {
    return 0;
  }
  if (payload.tool_name !== "Bash") return 0;
  const toolInput = payload.tool_input as { command?: unknown } | undefined;
  const cmd = toolInput && typeof toolInput.command === "string" ? toolInput.command : "";
  if (!cmd) return 0;

  const startDir =
    process.env.CLAUDE_PROJECT_DIR || (typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd());
  const root = resolveInstanceRoot(startDir);
  let configText: string | null = null;
  if (root) {
    try {
      configText = readFileSync(join(root, ".agent", "vortex.json"), "utf8");
    } catch {
      configText = null;
    }
  }

  for (const rule of RISKY_RULES) {
    let fired = false;
    try {
      fired = riskyRuleEnabled(configText, rule.configKey) && riskyRuleFires(rule, cmd);
    } catch {
      continue; // a bad rule never breaks the guard
    }
    if (!fired) continue;
    const counts = root ? countFailures(join(root, "data"), rule.ledgerKeys) : {};
    try {
      out(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "ask",
            permissionDecisionReason: buildRiskyAskReason(rule, counts),
          },
        }) + "\n",
      );
    } catch {
      /* broken pipe → fail open */
    }
    return 0; // first firing rule wins — one dialog, not a stack
  }
  return 0;
}
