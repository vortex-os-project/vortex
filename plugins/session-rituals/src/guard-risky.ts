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

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { resolveInstanceRoot } from "./guard.js";
import { vortexHookCommand } from "./hook-command.js";

/** Hook command + matcher `vortex init` wires (self-silencing like the others). */
export const GUARD_RISKY_ACTION_COMMAND = vortexHookCommand("guard risky-action");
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

/** Knowledge-graph context enablement (`guards.graphContext`; absent = ON, fail-open). */
export function graphContextEnabled(configText: string | null): boolean {
  if (!configText) return true;
  try {
    const cfg = JSON.parse(configText) as { guards?: Record<string, unknown> };
    return cfg?.guards?.graphContext !== false;
  } catch {
    return true;
  }
}

/** One failure class the knowledge graph knows recurs, with the remedies it carries. */
export interface GraphGuardHit {
  readonly key: string;
  readonly recurrence: number;
  /** Labels of rules covering the class (may be empty). */
  readonly coveredBy: readonly string[];
  /** Labels of actions/guards that resolved the class (may be empty). */
  readonly resolvedBy: readonly string[];
}

/** Minimal structural view of the optional ontos add-on (never a hard dependency). */
type OntosOpenReadonly = (dbPath: string) => { close?: () => void };
type OntosGuardFn = (
  store: unknown,
  failureId: string,
  threshold?: number,
) => { recurrence?: unknown; coveredBy?: unknown; resolvedBy?: unknown } | null;
interface OntosModuleShape {
  /** The shipped barrel shape: namespaced sub-modules. */
  sqlite?: { OntosStore?: { openReadonly?: OntosOpenReadonly } };
  actions?: { recurringFailureGuard?: OntosGuardFn };
  /** Flat fallbacks, in case a future ontos flattens its barrel. */
  OntosStore?: { openReadonly?: OntosOpenReadonly };
  recurringFailureGuard?: OntosGuardFn;
}

/**
 * Remedy label list out of an unknown-shaped hit field (old ontos → absent → []).
 * Labels come from the sqlite index (user-curated records), so they are sanitized
 * for a one-line dialog: control chars stripped, whitespace collapsed, length capped
 * — a bad graph row must not inject extra lines into the permission reason.
 */
function remedyLabels(field: unknown): string[] {
  if (!Array.isArray(field)) return [];
  const CONTROL_CHARS = new RegExp("[\\u0000-\\u001f\\u007f]+", "g");
  const out: string[] = [];
  for (const r of field) {
    const raw = (r as { label?: unknown; id?: unknown })?.label ?? (r as { id?: unknown })?.id;
    if (typeof raw !== "string") continue;
    const clean = raw.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim().slice(0, 80);
    if (clean) out.push(clean);
  }
  return out;
}

/**
 * Ask the OPTIONAL ontos knowledge graph what it knows about the rule's failure
 * classes: recurrence over the trusted graph + the covering rule / resolving
 * defense ("you've hit this before, and it's guarded by X") — consumed here, at
 * the decision point, instead of just stored.
 *
 * Strictly best-effort at hook latency: runs only AFTER a rule fired; requires
 * the index file to already exist; opens it READ-ONLY via the add-on's
 * `OntosStore.openReadonly` (never creates the db or its -wal/-shm sidecars,
 * never waits on a writer — an older ontos without that API is skipped rather
 * than opened writable); resolves the add-on from the INSTANCE root first
 * (`createRequire(<root>/package.json)`) with the bare specifier as fallback;
 * and every layer fails open to [] so the dialog simply shows what it shows
 * today when the graph is unavailable.
 */
export async function graphGuardContext(
  root: string | null,
  keys: readonly string[],
): Promise<GraphGuardHit[]> {
  if (!root || keys.length === 0) return [];
  const dbPath = join(root, "data", "_indexes", "ontos.sqlite");
  if (!existsSync(dbPath)) return [];
  let ontos: OntosModuleShape;
  try {
    let spec = "@vortex-os/ontos";
    try {
      spec = pathToFileURL(createRequire(join(root, "package.json")).resolve("@vortex-os/ontos")).href;
    } catch {
      /* fall back to bare-specifier resolution from this module */
    }
    ontos = (await import(spec)) as OntosModuleShape;
  } catch {
    return [];
  }
  const openReadonly = ontos?.sqlite?.OntosStore?.openReadonly ?? ontos?.OntosStore?.openReadonly;
  const guardFn = ontos?.actions?.recurringFailureGuard ?? ontos?.recurringFailureGuard;
  if (typeof openReadonly !== "function" || typeof guardFn !== "function") return [];
  let store: { close?: () => void };
  try {
    store = openReadonly(dbPath);
  } catch {
    return []; // locked by a writer / missing file race / old schema — fail open
  }
  const hits: GraphGuardHit[] = [];
  try {
    for (const key of keys) {
      try {
        const hit = guardFn(store, `problem:failure:${key}`, 2);
        if (!hit || typeof hit.recurrence !== "number") continue;
        hits.push({
          key,
          recurrence: hit.recurrence,
          coveredBy: remedyLabels(hit.coveredBy),
          resolvedBy: remedyLabels(hit.resolvedBy),
        });
      } catch {
        /* one bad key never drops the others */
      }
    }
  } finally {
    try {
      store.close?.();
    } catch {
      /* cleanup failure must not surface */
    }
  }
  // Deterministic display order: recurrence desc, then key asc.
  hits.sort((a, b) => b.recurrence - a.recurrence || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return hits;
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

/** Cap + join remedy labels for one dialog line (top 2, "…" marks the rest). */
function formatRemedies(labels: readonly string[]): string {
  return labels.slice(0, 2).join(", ") + (labels.length > 2 ? " …" : "");
}

/** Build the "ask" reason for a fired rule (pure; exported for tests). */
export function buildRiskyAskReason(
  rule: RiskyRule,
  counts: Record<string, number>,
  graphHits: readonly GraphGuardHit[] = [],
): string {
  const lines = [`🛑 Risky-action guard — about to run: ${rule.title}`, rule.policy];
  const hits = Object.keys(counts)
    .filter((k) => counts[k] > 0)
    .sort((a, b) => counts[b] - counts[a]);
  if (hits.length) {
    lines.push("Related recurring failures on this instance (open ledger entries):");
    for (const k of hits) lines.push(`  · ${k} ×${counts[k]}`);
  }
  // Knowledge-graph block: recurrence + the remedy the graph carries. The graph
  // is a session-start snapshot (rebuilt from records), so its counts may lag
  // the live ledger counts above — labelled as such rather than merged.
  const shown = graphHits.slice(0, 3);
  if (shown.length) {
    lines.push("Knowledge graph (this instance's history; snapshot from the last rebuild):");
    for (const h of shown) {
      let line = `  · ${h.key} — recurred ×${h.recurrence}`;
      if (h.coveredBy.length) line += `; covering rule: ${formatRemedies(h.coveredBy)}`;
      if (h.resolvedBy.length) line += `; defense: ${formatRemedies(h.resolvedBy)}`;
      lines.push(line);
    }
    lines.push(
      shown.some((h) => h.coveredBy.length)
        ? "A covering rule exists for this failure class — verify it was APPLIED to this command before allowing."
        : "This failure class has recurred before — verify this command addresses the prior failure mode.",
    );
  }
  lines.push("Checklist before allowing:");
  for (const c of rule.checklist) lines.push(`  - ${c}`);
  lines.push("Allow only with the boxes checked and a real go-ahead; otherwise deny and confirm with the user first.");
  return lines.join("\n");
}

/**
 * Hook body: read the PreToolUse payload from stdin, emit an "ask" decision
 * when a rule fires. Always exits 0 (fail-open). Async only for the optional
 * knowledge-graph lookup, which itself runs only after a rule fired.
 */
export async function runRiskyActionGuard(out: (s: string) => void): Promise<number> {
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
    let graphHits: GraphGuardHit[] = [];
    if (graphContextEnabled(configText)) {
      try {
        graphHits = await graphGuardContext(root, rule.ledgerKeys);
      } catch {
        graphHits = []; // the graph is context, never a blocker
      }
    }
    try {
      out(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "ask",
            permissionDecisionReason: buildRiskyAskReason(rule, counts, graphHits),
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
