import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModuleContext } from "@vortex-os/core";

/**
 * Read-only facts for a start-of-session report, gathered by the SessionStart
 * hook and rendered into the session context.
 *
 * This is the operational session ritual (auto, not proposed — see
 * `AGENT.md` "Default behaviors"). This slice is **read-only**: it counts the
 * data tree, finds the most recent worklog, and accepts an optional
 * environment label. Auto *writes* — worklog backfill / session-end flush —
 * are a later slice and live elsewhere. `git pull` is run by the hook script
 * (a side effect) and its result is passed to {@link renderSessionStartReport};
 * this collector never touches git or the network.
 */

const COUNTED_DIRS = ["_memory", "worklog", "decision-log"] as const;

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
  /** Resolved environment label (e.g. home/work), or null when none is configured. */
  readonly environment: string | null;
}

/**
 * Gather the read-only facts for a start-of-session report: data-dir counts,
 * the most recent worklog, and an optional environment label. Mirrors the
 * `/session-start` command's counting so the hook and the command agree.
 */
export async function collectSessionStartReport(
  ctx: ModuleContext,
  opts?: { readonly now?: Date; readonly environment?: string | null },
): Promise<SessionStartHookReport> {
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
  const recentWorklog = await findRecentWorklog(ctx.dataDir);
  return {
    time: (opts?.now ?? new Date()).toISOString(),
    repoRoot: ctx.repoRoot,
    dataDir: ctx.dataDir,
    counts,
    missing,
    recentWorklog,
    environment: opts?.environment ?? null,
  };
}

/**
 * Render a session-start report as a compact markdown block for a host hook
 * to inject as session context. Accepts the optional git-pull result the hook
 * computed; a conflict is surfaced as a warning, never silently resolved.
 */
export function renderSessionStartReport(
  report: SessionStartHookReport,
  extras?: { readonly git?: GitPullResult | null },
): string {
  const lines: string[] = ["## VortEX — session start", ""];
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
 * Find the most recent worklog under `<dataDir>/worklog/`
 * (`YYYY/MM/YYYY-MM-DD-*.md`). The embedded date sorts lexically, so the
 * lexically-greatest matching relative path is the newest. Null when empty.
 */
async function findRecentWorklog(dataDir: string): Promise<RecentWorklog | null> {
  const root = join(dataDir, "worklog");
  if (!existsSync(root)) return null;
  let best: string | null = null; // path relative to the worklog root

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
      } else if (e.isFile() && e.name.endsWith(".md") && /^\d{4}-\d{2}-\d{2}-/.test(e.name)) {
        if (best === null || childRel > best) best = childRel;
      }
    }
  }

  await walk(root, "");
  if (best === null) return null;
  const title = await readTitle(join(root, best));
  return { path: `worklog/${best}`, title };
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
