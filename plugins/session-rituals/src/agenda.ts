import { WorklogStore, type WorklogEntry } from "@vortex-os/worklog";
import { DecisionStore, type DecisionEntry } from "@vortex-os/decision-log";
import type { ModuleContext } from "@vortex-os/core";

/**
 * "What should I do today?" — a read-only synthesis over existing records
 * (worklog + decision-log + open `- [ ]` checkboxes), the P2 work-management
 * surface. No new store: it reads what's already written and answers
 * "what were you doing, what's open, what's next" from it.
 *
 * Design goal (operator, 2026-05-30): adapt to EVERY data state — a brand-new
 * user with nothing, a partly-used instance, and a rich history must each get a
 * sensible report. So the collector returns a structured, presence-flagged
 * shape and the renderer branches on what's actually there rather than assuming
 * any section exists.
 */

/** An unchecked `- [ ]` item lifted from a recent worklog body. */
export interface OpenTask {
  readonly text: string;
  /** Worklog date the task was found in (`YYYY-MM-DD`). */
  readonly fromDate: string;
}

export interface OpenDecision {
  readonly title: string;
  readonly date: string;
  readonly slug: string;
}

export interface AgendaReport {
  /** Most recent worklog (what you were last doing), or null if none. */
  readonly lastWorklog: { readonly date: string; readonly title: string; readonly path: string } | null;
  /**
   * "Next up" lines lifted from the most recent worklog's hand-off section
   * (`## 다음 작업` / `## Next` / a `📋`-marked heading) — the planned-work
   * pointer, mirroring the vault TIL hand-off block. Empty if none.
   */
  readonly nextUp: readonly string[];
  /** Date of the worklog the nextUp lines came from (or null). */
  readonly nextUpFrom: string | null;
  /** Unchecked checkboxes from recent worklogs, newest first, capped. */
  readonly openTasks: readonly OpenTask[];
  /** Active (non-archived) decisions, newest first, capped. */
  readonly openDecisions: readonly OpenDecision[];
  /** Total worklog / decision counts — used to distinguish "new" from "quiet". */
  readonly worklogCount: number;
  readonly decisionCount: number;
  /** True when there is essentially nothing yet (brand-new instance). */
  readonly isEmpty: boolean;
  /** True when there are records but nothing actionable surfaced. */
  readonly nothingOpen: boolean;
}

export interface CollectAgendaOptions {
  /** How many recent worklogs to scan for open tasks. Default 7. */
  readonly recentWorklogs?: number;
  /** Max open tasks / decisions to surface. Default 8 each. */
  readonly maxTasks?: number;
  readonly maxDecisions?: number;
}

const DEFAULT_RECENT = 7;
const DEFAULT_MAX = 8;

/** First `# ` heading of a worklog body, else its keyword/filename stem. */
function worklogTitle(entry: WorklogEntry): string {
  const m = entry.body.match(/^#\s+(.+)$/m);
  if (m) return m[1]!.trim();
  return entry.keyword || entry.date;
}

/**
 * Pull unchecked GitHub-style checkboxes (`- [ ]` / `* [ ]`, any indent) from a
 * worklog body. Checked items (`- [x]`) are ignored. Returns the trimmed label.
 */
/**
 * Lift the "next up / hand-off" section from a worklog body — the planned-work
 * pointer the agent leaves at wind-down (mirrors the vault's TIL `## 📋 다음
 * 작업` block). Matches a heading whose text contains any of: "다음 작업",
 * "다음 세션", "next", "next up", "todo", "후속", "📋". Returns the section's
 * content lines (bullets de-marked, blanks dropped), capped. Empty if no such
 * section. Stops at the next heading of the same-or-higher level.
 */
export function extractNextUp(body: string, max = 8): string[] {
  const lines = body.split(/\r?\n/);
  const headingRe = /^(#{1,6})\s+(.*)$/;
  const cueRe = /(다음\s*작업|다음\s*세션|후속|next\s*up|next|todo|to-do|📋)/i;
  let collecting = false;
  let startLevel = 0;
  const out: string[] = [];
  for (const line of lines) {
    const h = line.match(headingRe);
    if (h) {
      const level = h[1]!.length;
      if (collecting && level <= startLevel) break; // end of section
      if (!collecting && cueRe.test(h[2]!)) {
        collecting = true;
        startLevel = level;
        continue;
      }
      continue;
    }
    if (!collecting) continue;
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith(">")) continue; // skip callout/quote framing
    // De-mark common bullet / numbered / checkbox prefixes for a clean line.
    const cleaned = trimmed
      .replace(/^[-*]\s+\[[ xX]\]\s+/, "")
      .replace(/^[-*]\s+/, "")
      .replace(/^\d+[.)]\s+/, "")
      .trim();
    if (cleaned.length === 0) continue;
    out.push(cleaned);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Pull unchecked GitHub-style checkboxes (`- [ ]` / `* [ ]`, any indent) from a
 * worklog body. Checked items (`- [x]`) are ignored. Returns the trimmed label.
 */
export function extractOpenTasks(body: string): string[] {
  const out: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const m = line.match(/^\s*[-*]\s+\[\s\]\s+(.+\S)\s*$/);
    if (m) out.push(m[1]!.trim());
  }
  return out;
}

/**
 * Collect the agenda inputs. Read-only; tolerant of missing dirs (both stores
 * return empty rather than throwing), so a brand-new instance yields an empty —
 * but well-formed — report.
 */
export async function collectAgenda(
  ctx: ModuleContext,
  opts?: CollectAgendaOptions,
): Promise<AgendaReport> {
  const recentN = opts?.recentWorklogs ?? DEFAULT_RECENT;
  const maxTasks = opts?.maxTasks ?? DEFAULT_MAX;
  const maxDecisions = opts?.maxDecisions ?? DEFAULT_MAX;

  // WorklogStore's root is the worklog/ folder itself (it walks YYYY/MM under it);
  // DecisionStore's root is the decision-log/ folder. Both live under dataDir.
  const worklogStore = new WorklogStore(`${ctx.dataDir}/worklog`);
  const decisionStore = new DecisionStore(joinDecisionRoot(ctx));

  const allWorklogs = await worklogStore.list();
  // `list()` order is not guaranteed sorted; sort by date desc for "recent".
  const sortedWorklogs = [...allWorklogs].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const recent = sortedWorklogs.slice(0, recentN);

  const lastWorklog = sortedWorklogs[0]
    ? { date: sortedWorklogs[0].date, title: worklogTitle(sortedWorklogs[0]), path: sortedWorklogs[0].path }
    : null;

  const openTasks: OpenTask[] = [];
  for (const wl of recent) {
    for (const text of extractOpenTasks(wl.body)) {
      openTasks.push({ text, fromDate: wl.date });
      if (openTasks.length >= maxTasks) break;
    }
    if (openTasks.length >= maxTasks) break;
  }

  // Planned work: the hand-off section of the MOST RECENT worklog (only — older
  // worklogs' "next up" are superseded). Mirrors the vault TIL hand-off block.
  const newest = sortedWorklogs[0];
  const nextUp = newest ? extractNextUp(newest.body, maxTasks) : [];
  const nextUpFrom = newest && nextUp.length > 0 ? newest.date : null;

  const allDecisions = await decisionStore.list();
  const active = allDecisions.filter((d: DecisionEntry) => {
    const s = (d.frontmatter?.status ?? "active").toLowerCase();
    return s !== "archived" && s !== "template";
  });
  const sortedDecisions = [...active].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const openDecisions: OpenDecision[] = sortedDecisions.slice(0, maxDecisions).map((d) => ({
    title: decisionTitle(d),
    date: d.date,
    slug: d.slug,
  }));

  const worklogCount = allWorklogs.length;
  const decisionCount = allDecisions.length;
  const isEmpty = worklogCount === 0 && decisionCount === 0;
  const nothingOpen =
    !isEmpty && openTasks.length === 0 && openDecisions.length === 0 && nextUp.length === 0;

  return {
    lastWorklog,
    nextUp,
    nextUpFrom,
    openTasks,
    openDecisions,
    worklogCount,
    decisionCount,
    isEmpty,
    nothingOpen,
  };
}

function joinDecisionRoot(ctx: ModuleContext): string {
  // DecisionStore takes the decision-log root directly.
  return `${ctx.dataDir}/decision-log`;
}

function decisionTitle(d: DecisionEntry): string {
  const m = (d.body ?? "").match(/^#\s+(.+)$/m);
  if (m) return m[1]!.trim();
  return d.slug;
}

/**
 * Render the agenda as a compact markdown block. Branches on data state so the
 * output is sensible whether the instance is brand-new, quiet, or busy:
 *   - brand-new (no records)     → a short "getting started" nudge
 *   - records but nothing open   → "you're clear" + last activity
 *   - open tasks / decisions     → an actionable list
 */
export function renderAgenda(report: AgendaReport): string {
  const lines: string[] = ["## What should I do today?", ""];

  if (report.isEmpty) {
    lines.push("- No worklog or decisions yet — this looks like a fresh instance.");
    lines.push("- Start with `/vortex init` (if you haven't), then `/log <one-line update>` as you work.");
    lines.push("- A worklog entry per working day is the seed; everything else grows from it.");
    return lines.join("\n") + "\n";
  }

  if (report.lastWorklog) {
    lines.push(`- last active: ${report.lastWorklog.date} — ${report.lastWorklog.title}`);
  }

  // Planned work first — it's the explicit hand-off of "what's next".
  if (report.nextUp.length > 0) {
    lines.push(`- next up (planned, from ${report.nextUpFrom}):`);
    for (const n of report.nextUp) {
      lines.push(`  - ${n}`);
    }
  }

  if (report.openTasks.length > 0) {
    lines.push(`- open tasks (${report.openTasks.length}):`);
    for (const t of report.openTasks) {
      lines.push(`  - [ ] ${t.text}  (${t.fromDate})`);
    }
  }

  if (report.openDecisions.length > 0) {
    lines.push(`- open decisions (${report.openDecisions.length}):`);
    for (const d of report.openDecisions) {
      lines.push(`  - ${d.title}  (${d.date})`);
    }
  }

  if (report.nothingOpen) {
    lines.push(
      `- nothing open in recent worklogs — you're clear. ${report.worklogCount} worklog(s), ${report.decisionCount} decision(s) on record.`,
    );
    lines.push(
      "- Leave a `## 다음 작업` (or `## Next`) section in a worklog, or `- [ ] <task>` lines, to have them surface here next time.",
    );
  }

  return lines.join("\n") + "\n";
}
