/**
 * Failure ledger (`data/_failures/`) — the evidence store of the
 * self-improvement loop.
 *
 * The problem this solves: behavioral rules live in `data/_memory/`, but a rule
 * loaded at session start is *passive knowledge* — at action time the model's
 * active context is full of the task and the rule slips. The documented result
 * is the same failure recurring despite a registered rule. The fix is not
 * another rule; it is a LEDGER that makes recurrence countable by a machine,
 * plus an escalation ladder that turns counts into stronger defenses:
 *
 *   1st occurrence  → record (append-only file, one per occurrence)
 *   2nd (rule held) → the rule's write-time gate becomes MANDATORY
 *   3rd+            → propose promoting to a deterministic guard (hook /
 *                     pre-commit / wrapper) — always a PROPOSAL; the user
 *                     approves, nothing self-installs
 *
 * Design notes:
 *  - One markdown file per occurrence (`YYYY-MM-DD_HHMM-<key>.md`), frontmatter
 *    carries the machine-read fields; the body is for humans. Append-only —
 *    resolving a pattern flips `status` on its entries, never deletes.
 *  - `recurrence_key` is the grouping identity: a stable kebab-case name for
 *    the ROOT CAUSE (e.g. `literal-control-bytes`), not the symptom of the day.
 *    Same cause → same key, that is what makes counting honest.
 *  - Recording is an agent ritual (auto, append-only, one-line note to the
 *    user — `.agent/guides/records.md`); deterministic guards may also append
 *    here directly so counting never depends on the failing agent noticing.
 *  - The session-start report surfaces groups at 2+ open occurrences with their
 *    ladder stage, so escalation never depends on human memory either.
 */

import { assertNoEntryAt } from "@vortex-os/core";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "@vortex-os/core";

/** Directory name under `data/` holding the ledger. */
export const FAILURES_DIR = "_failures";

/** Ladder stages by open-occurrence count. */
export type LadderStage = "recorded" | "gate" | "promote";

/**
 * Stage for a given ESCALATION count (1 → recorded, 2 → gate, 3+ → promote).
 * The escalation count excludes `guard_denied` entries: those record a guard
 * BLOCKING the mistake — the defense working — so counting them toward "propose
 * a deterministic guard" inverts the signal (the better a guard works, the
 * louder the ladder would demand one; observed with literal-control-bytes,
 * idea-backlog 2026-06-19, fixed 2026-07-10). Blocked attempts stay visible in
 * the total count and per-group `guardDenied`, they just don't escalate.
 */
export function ladderStage(count: number): LadderStage {
  if (count >= 3) return "promote";
  if (count === 2) return "gate";
  return "recorded";
}

/** One ledger entry (one occurrence), as read back from disk. */
export interface FailureEntry {
  /** Path relative to the data dir (`_failures/2026-06-11_0210-….md`). */
  readonly relPath: string;
  readonly key: string;
  readonly title: string;
  readonly signal: string;
  readonly severity: string;
  readonly status: "open" | "resolved";
  /** `YYYY-MM-DD` from frontmatter `created` (falls back to the filename). */
  readonly date: string;
  /** Related rule (memory slug) named at record time, or null. */
  readonly rule: string | null;
}

/** All occurrences sharing a recurrence key, with the derived ladder stage. */
export interface FailureGroup {
  readonly key: string;
  /** OPEN occurrences only — resolved history no longer escalates. */
  readonly count: number;
  /** Of `count`, entries with signal `guard_denied` (a defense BLOCKED the
   *  mistake). Shown for visibility but excluded from ladder escalation. */
  readonly guardDenied: number;
  /** Derived from `count - guardDenied` (see ladderStage). */
  readonly stage: LadderStage;
  readonly lastDate: string;
  /** First non-null rule named across the group's entries. */
  readonly rule: string | null;
  readonly titles: readonly string[];
  readonly entries: readonly FailureEntry[];
}

export interface FailureScan {
  /** Open groups, most occurrences first (ties: most recent first). */
  readonly groups: readonly FailureGroup[];
  readonly totalOpen: number;
  readonly totalResolved: number;
}

export interface RecordFailureInput {
  /** Stable kebab-case root-cause key (`[a-z0-9-]`, 3..64 chars). */
  readonly key: string;
  /** One-line description of what happened. */
  readonly what: string;
  /** Signal class — free short token; conventional values: user_pushback, tool_error, test_failure, cross_check_miss, guard_denied, self_detected. */
  readonly signal?: string;
  /** low | medium | high (free token, those are the conventional values). */
  readonly severity?: string;
  /** Memory slug of the rule that already covered this (if any). */
  readonly rule?: string;
  /** Evidence pointers (paths, links) — recorded as a list in the body. */
  readonly evidence?: readonly string[];
}

export interface RecordFailureResult {
  readonly path: string;
  readonly relPath: string;
  readonly key: string;
  /** Open occurrences for this key AFTER this record (i.e. includes it). */
  readonly count: number;
  /** Of `count`, guard-denied blocks (excluded from ladder escalation). */
  readonly guardDenied: number;
  readonly stage: LadderStage;
  /** Agent-facing one-liner explaining the ladder consequence of this count. */
  readonly note: string;
}

const KEY_RE = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;

/** Validate a recurrence key: stable kebab-case, filename-safe by construction. */
export function isValidFailureKey(key: string): boolean {
  return KEY_RE.test(key) && !key.includes("--");
}

/** Strip control chars / newlines and collapse whitespace so a value can sit in frontmatter or a filename-adjacent field. */
function cleanLine(s: string, max = 200): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > max ? cleaned.slice(0, max - 1) + "…" : cleaned;
}

/** Conservative token cleaner for signal/severity/rule fields. */
function cleanToken(s: string | undefined, fallback: string, max = 40): string {
  if (!s) return fallback;
  const t = cleanLine(s, max).toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return t.length > 0 ? t : fallback;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** English ordinal (1st/2nd/3rd/4th…, teens stay -th). */
function ordinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

function isoDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * Append one occurrence to the ledger. Creates `data/_failures/` on first use.
 * Never overwrites: a same-minute collision for the same key gets a numeric
 * suffix. Returns the post-write open count + ladder stage for the key so the
 * caller (agent) can relay "this is the Nth time" in its one-line note.
 */
export async function recordFailure(
  dataDir: string,
  input: RecordFailureInput,
  now: Date = new Date(),
): Promise<RecordFailureResult> {
  const key = (input.key ?? "").trim().toLowerCase();
  if (!isValidFailureKey(key)) {
    throw new Error(
      `invalid recurrence key ${JSON.stringify(input.key)} — use stable kebab-case ([a-z0-9-], 3..64 chars), named after the ROOT CAUSE so repeats share the key.`,
    );
  }
  const what = cleanLine(input.what ?? "");
  if (!what) {
    throw new Error("`--what` is required — one line describing what failed.");
  }
  const signal = cleanToken(input.signal, "self_detected");
  const severity = cleanToken(input.severity, "medium");
  const rule = input.rule ? cleanToken(input.rule, "", 80) : "";
  const evidence = (input.evidence ?? []).map((e) => cleanLine(e, 300)).filter((e) => e.length > 0);

  const dir = join(dataDir, FAILURES_DIR);
  await mkdir(dir, { recursive: true });

  const date = isoDate(now);
  const hhmm = `${pad2(now.getHours())}${pad2(now.getMinutes())}`;

  const fmLines = [
    "---",
    "type: failure",
    `recurrence_key: ${key}`,
    `signal: ${signal}`,
    `severity: ${severity}`,
    "status: open",
    `created: ${date}`,
    ...(rule ? [`rule: ${rule}`] : []),
    "---",
    "",
    `# ${what}`,
    "",
  ];
  if (evidence.length > 0) {
    fmLines.push("## Evidence", "");
    for (const e of evidence) fmLines.push(`- ${e}`);
    fmLines.push("");
  }

  // Exclusive create (`wx`) with a suffix-retry loop: two same-minute records
  // can race past an exists-check, so the CHECK IS the write — EEXIST never
  // overwrites, it just moves to the next suffix.
  let name = "";
  let path = "";
  for (let i = 1; ; i++) {
    name = i === 1 ? `${date}_${hhmm}-${key}.md` : `${date}_${hhmm}-${key}-${i}.md`;
    path = join(dir, name);
    try {
      assertNoEntryAt(path);
      await writeFile(path, fmLines.join("\n"), { encoding: "utf8", flag: "wx" });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || i >= 99) throw e;
    }
  }

  const scan = await scanFailures(dataDir);
  const group = scan.groups.find((g) => g.key === key);
  const count = group?.count ?? 1;
  const guardDenied = group?.guardDenied ?? (signal === "guard_denied" ? 1 : 0);
  // Escalation excludes guard-denied blocks (defense working ≠ defense missing).
  const escalation = count - guardDenied;
  const stage = ladderStage(escalation);
  const blockedSuffix = guardDenied > 0 ? ` (+${guardDenied} guard-blocked, not escalating)` : "";
  const note =
    signal === "guard_denied" && stage === "recorded"
      ? `guard denial recorded for "${key}" — ${ordinal(guardDenied)} blocked attempt; the defense held. Blocked attempts don't escalate the ladder.`
      : stage === "promote"
        ? `${ordinal(escalation)} open occurrence of "${key}"${blockedSuffix} — ladder stage PROMOTE: propose a deterministic guard to the user (hook / pre-commit / wrapper). Never self-install.`
        : stage === "gate"
          ? group?.rule
            ? `2nd open occurrence of "${key}"${blockedSuffix} — ladder stage GATE: the covering rule's write-time gate is now mandatory (rule: ${group.rule}).`
            : `2nd open occurrence of "${key}"${blockedSuffix} — recurring with no covering rule named yet: link one with --rule, or propose a new memory rule, before this escalates further.`
          : `first open occurrence of "${key}" recorded.`;
  return { path, relPath: `${FAILURES_DIR}/${name}`, key, count, guardDenied, stage, note };
}

/**
 * Read the whole ledger and group open occurrences by recurrence key.
 * Tolerant by design: a malformed file is skipped (the ledger must never make
 * session start fail), and an empty/missing directory is an empty scan.
 */
/** Scan bounds: the session-start hook runs this — a huge ledger must not slow it. */
const MAX_SCAN_ENTRIES = 2000;
const MAX_ENTRY_BYTES = 64 * 1024;

export async function scanFailures(dataDir: string): Promise<FailureScan> {
  const dir = join(dataDir, FAILURES_DIR);
  if (!existsSync(dir)) return { groups: [], totalOpen: 0, totalResolved: 0 };

  let names: string[];
  try {
    // Newest first BEFORE the cap (filenames sort chronologically), so a huge
    // ledger drops the oldest entries — never the current recurrence or the
    // entry recordFailure() just wrote.
    names = (await readdir(dir))
      .filter((n) => n.endsWith(".md") && !n.startsWith("_"))
      .sort((a, b) => b.localeCompare(a))
      .slice(0, MAX_SCAN_ENTRIES);
  } catch {
    return { groups: [], totalOpen: 0, totalResolved: 0 };
  }

  const entries: FailureEntry[] = [];
  let resolved = 0;
  for (const name of names) {
    try {
      if ((await stat(join(dir, name))).size > MAX_ENTRY_BYTES) continue; // not a ledger entry
      const raw = await readFile(join(dir, name), "utf8");
      const fm = parseFrontmatter(raw)?.frontmatter as Record<string, unknown> | undefined;
      const key = typeof fm?.recurrence_key === "string" ? fm.recurrence_key.trim().toLowerCase() : "";
      if (!isValidFailureKey(key)) continue;
      const statusRaw = typeof fm?.status === "string" ? fm.status.trim().toLowerCase() : "open";
      const status: FailureEntry["status"] = statusRaw === "resolved" ? "resolved" : "open";
      if (status === "resolved") {
        resolved++;
        continue;
      }
      const title = cleanLine(raw.split(/\r?\n/).find((l) => l.startsWith("# "))?.slice(2) ?? name, 120);
      const created = typeof fm?.created === "string" ? fm.created.trim() : "";
      const date = /^\d{4}-\d{2}-\d{2}/.test(created) ? created.slice(0, 10) : (name.match(/^(\d{4}-\d{2}-\d{2})/)?.[1] ?? "");
      entries.push({
        relPath: `${FAILURES_DIR}/${name}`,
        key,
        title,
        signal: cleanToken(typeof fm?.signal === "string" ? fm.signal : undefined, "self_detected"),
        severity: cleanToken(typeof fm?.severity === "string" ? fm.severity : undefined, "medium"),
        status,
        date,
        rule: typeof fm?.rule === "string" && fm.rule.trim() ? cleanToken(fm.rule, "", 80) || null : null,
      });
    } catch {
      // unreadable entry — skip; the ledger stays best-effort readable
    }
  }

  const byKey = new Map<string, FailureEntry[]>();
  for (const e of entries) {
    const list = byKey.get(e.key) ?? [];
    list.push(e);
    byKey.set(e.key, list);
  }
  const groups: FailureGroup[] = [...byKey.entries()].map(([key, list]) => {
    const sorted = [...list].sort((a, b) => a.relPath.localeCompare(b.relPath));
    const guardDenied = sorted.filter((e) => e.signal === "guard_denied").length;
    return {
      key,
      count: sorted.length,
      guardDenied,
      stage: ladderStage(sorted.length - guardDenied),
      lastDate: sorted[sorted.length - 1]!.date,
      rule: sorted.find((e) => e.rule)?.rule ?? null,
      titles: sorted.map((e) => e.title),
      entries: sorted,
    };
  });
  groups.sort((a, b) => b.count - a.count || b.lastDate.localeCompare(a.lastDate) || a.key.localeCompare(b.key));
  return { groups, totalOpen: entries.length, totalResolved: resolved };
}

/** Compact, report-ready view: groups needing attention (2+ open occurrences). */
export interface FailureReportSlice {
  readonly warnings: readonly {
    readonly key: string;
    readonly count: number;
    readonly guardDenied: number;
    readonly stage: LadderStage;
    readonly rule: string | null;
    readonly lastDate: string;
  }[];
  readonly totalOpen: number;
  readonly omitted: number;
}

const MAX_REPORT_WARNINGS = 4;

/** Slice a scan down to what the session-start report shows (stage gate/promote only, capped).
 *  "Hot" is judged on the ESCALATION count (guard-denied blocks excluded) — a key whose
 *  open entries are all successful guard blocks is a defense holding, not a warning. */
export function failureReportSlice(scan: FailureScan): FailureReportSlice {
  const hot = scan.groups.filter((g) => g.count - g.guardDenied >= 2);
  return {
    warnings: hot.slice(0, MAX_REPORT_WARNINGS).map((g) => ({
      key: g.key,
      count: g.count,
      guardDenied: g.guardDenied,
      stage: g.stage,
      rule: g.rule,
      lastDate: g.lastDate,
    })),
    totalOpen: scan.totalOpen,
    omitted: Math.max(0, hot.length - MAX_REPORT_WARNINGS),
  };
}

// ---------------------------------------------------------------------------
// Guard-originated entries — deterministic denials record themselves.
// ---------------------------------------------------------------------------

/** The fixed recurrence key for write-guard denials (one failure class → one key). */
export const GUARD_DENIAL_KEY = "literal-control-bytes";

/** Denials within this window count as ONE incident (the model retrying), not new occurrences. */
const GUARD_DEDUP_MINUTES = 10;

/**
 * Record a write-guard denial into the ledger — called by the guard itself, so
 * counting NEVER depends on the failing agent noticing and self-reporting
 * (the documented stall mode of self-report-only ledgers). Best-effort and
 * silent: returns null when skipped (recent same-incident entry, or any
 * error) — a ledger problem must never affect the deny itself.
 */
export async function recordGuardDenial(
  dataDir: string,
  what: string,
  now: Date = new Date(),
): Promise<RecordFailureResult | null> {
  try {
    const dir = join(dataDir, FAILURES_DIR);
    if (existsSync(dir)) {
      const names = (await readdir(dir)).filter(
        (n) => n.endsWith(".md") && n.includes(`-${GUARD_DENIAL_KEY}`),
      );
      for (const n of names) {
        const m = n.match(/^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})/);
        if (!m) continue;
        const t = new Date(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!);
        if (Math.abs(now.getTime() - t.getTime()) < GUARD_DEDUP_MINUTES * 60_000) {
          return null; // same incident, retried — already counted
        }
      }
    }
    return await recordFailure(
      dataDir,
      { key: GUARD_DENIAL_KEY, what, signal: "guard_denied" },
      now,
    );
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// CLI entry — `vortex failure record|list`
// ---------------------------------------------------------------------------

/** Parse `--flag value` argv into the record input (`--evidence` repeats). */
function parseRecordArgs(args: readonly string[]): RecordFailureInput {
  let key = "";
  let what = "";
  let signal: string | undefined;
  let severity: string | undefined;
  let rule: string | undefined;
  const evidence: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!;
    const next = (): string => {
      if (i + 1 >= args.length) throw new Error(`missing value after ${t}`);
      return args[++i]!;
    };
    switch (t) {
      case "--key":
        key = next();
        break;
      case "--what":
        what = next();
        break;
      case "--signal":
        signal = next();
        break;
      case "--severity":
        severity = next();
        break;
      case "--rule":
        rule = next();
        break;
      case "--evidence":
        evidence.push(next());
        break;
      default:
        throw new Error(`unknown flag ${JSON.stringify(t)} — see \`vortex failure\` usage.`);
    }
  }
  return { key, what, signal, severity, rule, evidence };
}

const FAILURE_USAGE =
  "[vortex] failure — the failure ledger (data/_failures/), evidence store of the self-improvement loop.\n" +
  "  vortex failure record --key <root-cause-kebab-key> --what \"<one line>\"\n" +
  "                        [--signal user_pushback|tool_error|test_failure|cross_check_miss|guard_denied|self_detected]\n" +
  "                        [--severity low|medium|high] [--rule <memory-slug>] [--evidence <path-or-link>]...\n" +
  "  vortex failure list   — open groups by recurrence key with ladder stage (recorded → gate → promote)\n";

/**
 * Run the failure-ledger CLI. `record` appends one occurrence and reports the
 * post-write count + ladder stage (so the agent can relay "Nth time"); `list`
 * prints the grouped open ledger. Results are JSON on stdout.
 */
export async function runFailureCli(
  argv: readonly string[],
  dataDir: string,
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const sub = argv[0];
  if (sub === "record") {
    const input = parseRecordArgs(argv.slice(1));
    const result = await recordFailure(dataDir, input);
    out(JSON.stringify(result, null, 2) + "\n");
    return 0;
  }
  if (sub === "list") {
    const scan = await scanFailures(dataDir);
    const view = {
      totalOpen: scan.totalOpen,
      totalResolved: scan.totalResolved,
      groups: scan.groups.map((g) => ({
        key: g.key,
        count: g.count,
        guardDenied: g.guardDenied,
        stage: g.stage,
        lastDate: g.lastDate,
        rule: g.rule,
        entries: g.entries.map((e) => ({ relPath: e.relPath, date: e.date, title: e.title, signal: e.signal, severity: e.severity })),
      })),
    };
    out(JSON.stringify(view, null, 2) + "\n");
    return 0;
  }
  err(FAILURE_USAGE);
  return sub === undefined || sub === "--help" ? 0 : 1;
}
