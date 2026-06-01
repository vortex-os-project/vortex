import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModuleContext } from "@vortex-os/core";

/**
 * Read-only facts for a start-of-session report, gathered by the SessionStart
 * hook and rendered into the session context.
 *
 * This is the operational session ritual (auto, not proposed — see
 * `AGENT.md` "Default behaviors"). This collector is **read-only**: it counts
 * the data tree, finds the most recent worklog, lists recent worklog dates
 * (for gap detection), and accepts an optional environment label. `git` is
 * the hook's job (pull, and commit-day lookup for gap detection); this never
 * touches git or the network.
 */

const COUNTED_DIRS = ["_memory", "worklog", "decision-log"] as const;
const DEFAULT_GAP_WINDOW_DAYS = 30;

/**
 * Boot banner for the start-of-session report — a small cosmetic that gives the
 * session an "OS boot" feel while the lines below carry the real ritual report.
 * `String.raw` keeps the figlet backslashes literal. Rendered with figlet's
 * `Small` font ("VortEX"); the tagline is the project's one-liner from README.
 */
const BOOT_BANNER = String.raw`
 __   __       _   _____  __
 \ \ / ___ _ _| |_| __\ \/ /
  \ V / _ | '_|  _| _| >  <
   \_/\___|_|  \__|___/_/\_\
  Vortex absorbs context · EX executes it`;

export interface RecentWorklog {
  /** Path relative to the data directory (e.g. `worklog/2026/05/2026-05-30-foo.md`). */
  readonly path: string;
  /** First `# ` heading, else the filename without extension. */
  readonly title: string;
}

/** Outcome of the optional `git pull` the hook runs before reporting. */
export interface GitPullResult {
  readonly ran: boolean;
  readonly summary: string;
  /** True when the pull could not fast-forward (divergence / dirty tree). Never auto-resolved. */
  readonly conflict: boolean;
}

export interface SessionStartHookReport {
  readonly time: string;
  readonly repoRoot: string;
  readonly dataDir: string;
  readonly counts: Readonly<Record<string, number>>;
  readonly missing: readonly string[];
  readonly recentWorklog: RecentWorklog | null;
  /** Worklog dates (`YYYY-MM-DD`) present within the gap window — for backfill detection. */
  readonly recentWorklogDates: readonly string[];
  /** Resolved environment label (e.g. home/work), or null when none is configured. */
  readonly environment: string | null;
}

/**
 * Gather the read-only facts for a start-of-session report: data-dir counts,
 * the most recent worklog, recent worklog dates, and an optional environment
 * label. Mirrors the `/session-start` command's counting.
 */
export async function collectSessionStartReport(
  ctx: ModuleContext,
  opts?: { readonly now?: Date; readonly environment?: string | null; readonly gapWindowDays?: number },
): Promise<SessionStartHookReport> {
  const now = opts?.now ?? new Date();
  const counts: Record<string, number> = {};
  const missing: string[] = [];
  for (const name of COUNTED_DIRS) {
    const dir = join(ctx.dataDir, name);
    if (!existsSync(dir)) {
      missing.push(name);
      counts[name] = 0;
      continue;
    }
    counts[name] = await countMarkdown(dir, name === "worklog");
  }

  const { recent, dates } = await scanWorklog(ctx.dataDir);
  const cutoff = isoDate(addDays(now, -(opts?.gapWindowDays ?? DEFAULT_GAP_WINDOW_DAYS)));
  const recentWorklogDates = dates.filter((d) => d >= cutoff);

  return {
    time: now.toISOString(),
    repoRoot: ctx.repoRoot,
    dataDir: ctx.dataDir,
    counts,
    missing,
    recentWorklog: recent,
    recentWorklogDates,
    environment: opts?.environment ?? null,
  };
}

/**
 * Days that have commits but no worklog — backfill candidates. Pure set
 * difference (`commitDays` − `presentDates`), de-duplicated and sorted. The
 * hook supplies `commitDays` from git; the report supplies the present dates.
 */
export function detectWorklogGaps(
  commitDays: readonly string[],
  presentDates: readonly string[],
): string[] {
  const present = new Set(presentDates);
  return [...new Set(commitDays)].filter((d) => d && !present.has(d)).sort();
}

/**
 * Render a session-start report as a compact markdown block for a host hook
 * to inject as session context. A pull conflict and any worklog gaps are
 * surfaced as warnings (the agent acts on the gaps — see AGENT.md).
 */
export function renderSessionStartReport(
  report: SessionStartHookReport,
  extras?: {
    readonly git?: GitPullResult | null;
    readonly missingWorklogDays?: readonly string[];
    readonly catchUp?: {
      readonly ingestedLocal: number;
      readonly indexedPulled: number;
      readonly errors: number;
    };
    readonly vectorized?: {
      readonly memories: number;
      readonly sessionChunks: number;
    };
  },
): string {
  const lines: string[] = [BOOT_BANNER, ""];
  const env = report.environment ? ` · env: ${report.environment}` : "";
  lines.push(`- time: ${report.time}${env}`);

  const git = extras?.git;
  if (git?.ran) {
    lines.push(
      git.conflict
        ? `- git: ⚠️ ${git.summary} — resolve manually (not auto-resolved)`
        : `- git: ${git.summary}`,
    );
  }

  const countStr = COUNTED_DIRS.map((d) => `${d} ${report.counts[d] ?? 0}`).join(" · ");
  const miss = report.missing.length ? ` (missing: ${report.missing.join(", ")})` : "";
  lines.push(`- data: ${countStr}${miss}`);

  lines.push(
    report.recentWorklog
      ? `- last worklog: ${report.recentWorklog.title} (${report.recentWorklog.path})`
      : `- last worklog: none yet`,
  );

  const gaps = extras?.missingWorklogDays ?? [];
  if (gaps.length) {
    lines.push(`- ⚠️ work without a worklog: ${gaps.join(", ")} — backfill from that day's commits`);
  }

  const cu = extras?.catchUp;
  if (cu && (cu.ingestedLocal > 0 || cu.indexedPulled > 0 || cu.errors > 0)) {
    const parts: string[] = [];
    if (cu.ingestedLocal > 0) parts.push(`${cu.ingestedLocal} new`);
    if (cu.indexedPulled > 0) parts.push(`${cu.indexedPulled} pulled`);
    const n = cu.ingestedLocal + cu.indexedPulled;
    let line = `- caught up: archived ${parts.join(" + ")} conversation${n === 1 ? "" : "s"}`;
    if (cu.errors > 0) line += ` (${cu.errors} error${cu.errors === 1 ? "" : "s"})`;
    lines.push(line);
  }

  const vec = extras?.vectorized;
  if (vec && vec.sessionChunks > 0) {
    lines.push(`- indexed for search: ${vec.sessionChunks} new conversation chunk${vec.sessionChunks === 1 ? "" : "s"}`);
  }

  return lines.join("\n") + "\n";
}

async function countMarkdown(dir: string, recursive: boolean): Promise<number> {
  let total = 0;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    if (e.isFile()) {
      if (!e.name.endsWith(".md")) continue;
      if (e.name === "README.md" || e.name === "_INDEX.md" || e.name === "MEMORY.md") continue;
      if (e.name.startsWith("_TEMPLATE")) continue;
      total++;
    } else if (e.isDirectory() && recursive) {
      if (e.name.startsWith(".") || e.name.startsWith("_")) continue;
      total += await countMarkdown(join(dir, e.name), recursive);
    }
  }
  return total;
}

/**
 * One pass over `<dataDir>/worklog/` (`YYYY/MM/YYYY-MM-DD-*.md`): the most
 * recent entry (lexically-greatest relative path) and the set of dates seen.
 */
async function scanWorklog(
  dataDir: string,
): Promise<{ recent: RecentWorklog | null; dates: string[] }> {
  const root = join(dataDir, "worklog");
  if (!existsSync(root)) return { recent: null, dates: [] };
  let bestRel: string | null = null;
  const dates = new Set<string>();

  async function walk(absDir: string, rel: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        await walk(join(absDir, e.name), childRel);
      } else if (e.isFile()) {
        const m = e.name.match(/^(\d{4}-\d{2}-\d{2})-.+\.md$/);
        if (!m) continue;
        dates.add(m[1]!);
        if (bestRel === null || childRel > bestRel) bestRel = childRel;
      }
    }
  }

  await walk(root, "");
  const recent =
    bestRel === null
      ? null
      : { path: `worklog/${bestRel}`, title: await readTitle(join(root, bestRel)) };
  return { recent, dates: [...dates] };
}

async function readTitle(absPath: string): Promise<string> {
  try {
    const raw = await readFile(absPath, "utf8");
    const m = raw.match(/^#\s+(.+)$/m);
    if (m) return m[1]!.trim();
  } catch {
    // unreadable — fall through to filename
  }
  const base = absPath.replace(/\\/g, "/").split("/").pop() ?? absPath;
  return base.replace(/\.md$/, "");
}

function addDays(d: Date, n: number): Date {
  const out = new Date(d);
  out.setDate(out.getDate() + n);
  return out;
}

function isoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
