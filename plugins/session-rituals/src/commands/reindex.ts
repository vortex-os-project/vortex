import { existsSync, readdirSync } from "node:fs";
import { readFile, writeFile, utimes } from "node:fs/promises";
import { join } from "node:path";
import { renderIndex, scanDirectory } from "@vortex-os/index-generator";
import type { Command, CommandInput } from "@vortex-os/slash-commands";
import type { ModuleContext } from "@vortex-os/core";
import { generateAlwaysOnBundle } from "../always-on-bundle.js";

interface ReindexTarget {
  readonly dir: string;
  readonly title: string;
  readonly description: string;
  readonly privacy: "internal" | "personal";
  readonly recursive: boolean;
  readonly skipPrefixes: readonly string[];
  readonly skipFilenames: readonly string[];
}

const TARGETS: readonly ReindexTarget[] = [
  {
    dir: "_memory",
    title: "Memory",
    description:
      "Persistent memory entries shared across sessions — curated; loaded in two tiers.",
    privacy: "internal",
    recursive: false,
    skipPrefixes: [],
    skipFilenames: ["MEMORY.md"],
  },
  {
    dir: "_guides",
    title: "User Guides",
    description:
      "Your own procedures and methods, read when their situation comes up — `<domain>/*.md`; folders under `coding/` are packs.",
    privacy: "internal",
    recursive: true,
    skipPrefixes: [],
    skipFilenames: [],
  },
  {
    dir: "worklog",
    title: "Worklog",
    description: "Daily work log. Structure: `YYYY/MM/YYYY-MM-DD-keyword.md`.",
    privacy: "internal",
    recursive: true,
    skipPrefixes: [],
    skipFilenames: [],
  },
  {
    dir: "decision-log",
    title: "Decision Log",
    description: "Decision records — why a choice was made over the alternatives.",
    privacy: "personal",
    recursive: false,
    skipPrefixes: ["_TEMPLATE"],
    skipFilenames: [],
  },
  {
    dir: "runbooks",
    title: "Runbooks",
    description: "Incident-response and routine-maintenance procedures; `last_tested` tracks freshness.",
    privacy: "internal",
    recursive: false,
    skipPrefixes: [],
    skipFilenames: [],
  },
  {
    dir: "hubs",
    title: "Hubs",
    description: "Topic landing pages — index pages that gather related material in one place.",
    privacy: "internal",
    recursive: false,
    skipPrefixes: [],
    skipFilenames: [],
  },
  {
    dir: "projects",
    title: "Projects",
    description: "Active and completed projects.",
    privacy: "internal",
    recursive: true,
    skipPrefixes: [],
    skipFilenames: [],
  },
  {
    dir: "reference",
    title: "Reference",
    description: "Reference material — rules, cheat-sheets, and other look-ups.",
    privacy: "internal",
    recursive: true,
    skipPrefixes: [],
    skipFilenames: [],
  },
  {
    dir: "reports",
    title: "Reports",
    description: "Shareable reports and write-ups.",
    privacy: "internal",
    recursive: true,
    skipPrefixes: [],
    skipFilenames: [],
  },
  {
    dir: "tools",
    title: "Tools",
    description: "Scripts and small tools the user keeps.",
    privacy: "internal",
    recursive: true,
    skipPrefixes: [],
    skipFilenames: [],
  },
  {
    dir: "personal-records",
    title: "Personal Records",
    description: "Personal life/admin records (credentials, employment, certs).",
    privacy: "personal",
    recursive: true,
    skipPrefixes: [],
    skipFilenames: [],
  },
  {
    dir: "inbox",
    title: "Inbox",
    description: "Unfiled scratch notes, ideas, and backlog.",
    privacy: "internal",
    recursive: true,
    skipPrefixes: [],
    skipFilenames: [],
  },
  {
    dir: "_templates",
    title: "Templates",
    description: "Reusable document templates.",
    privacy: "internal",
    recursive: true,
    skipPrefixes: [],
    skipFilenames: [],
  },
];

/**
 * Resolve a target dir under `dataDir`, matching case-INSENSITIVELY. Targets are
 * lowercase (`tools`, `personal-records`, …) but a user-created or imported vault
 * may capitalize them (`Tools/`, `Personal-Records/`). On a case-insensitive FS
 * (Windows/macOS) the exact join happens to match; on Linux it would not, so a
 * capitalized bucket would silently never get an `_INDEX.md`. Prefer the exact
 * path; else scan for a directory whose name lowercases to the target. Returns
 * the actual path, or null when no such dir exists.
 */
function resolveDataDir(dataDir: string, name: string): string | null {
  const exact = join(dataDir, name);
  if (existsSync(exact)) return exact;
  try {
    const lower = name.toLowerCase();
    // DETERMINISTIC: if a (degenerate) FS holds several dirs that differ only in
    // case, sort and take the first rather than trusting readdir order, so the
    // same dir is chosen every run.
    const matches = readdirSync(dataDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.toLowerCase() === lower)
      .map((e) => e.name)
      .sort();
    return matches.length > 0 ? join(dataDir, matches[0]) : null;
  } catch {
    return null;
  }
}

export interface ReindexResult {
  readonly dir: string;
  readonly status: "written" | "unchanged" | "missing" | "not-refreshed";
  readonly entries: number;
  readonly bytes: number;
  /** Things the caller should relay (only the always-on bundle row sets this). */
  readonly notes?: readonly string[];
}

/**
 * The always-on bundle (`data/_indexes/always-on.md`) is not a `TARGETS` entry —
 * it is not an `_INDEX.md`. It is built from `_memory` and `_guides` (plus the
 * coding settings in `.agent/vortex.json`), so it is rebuilt whenever one of
 * those — or everything — is reindexed, and on its own with `reindex always-on`.
 * Its outcome comes back as one extra result row.
 */
const ALWAYS_ON_TARGET = "always-on";
const BUNDLE_SOURCES: readonly string[] = ["_memory", "_guides", ALWAYS_ON_TARGET];

/**
 * `/reindex [dir]` — Regenerate `_INDEX.md` for one or all known data
 * directories. When called with no argument, processes all targets;
 * when called with a directory name, processes only that target.
 *
 * Returns a list of results so the host can summarize. Unchanged
 * indexes are reported as `unchanged` (no write performed); missing
 * directories are reported as `missing` (no write attempted).
 */
export const reindexCommand: Command<readonly ReindexResult[]> = {
  name: "reindex",
  description:
    "Regenerate _INDEX.md for any configured target directory (or all targets when called with no argument), and rebuild the always-on bundle (data/_indexes/always-on.md) when its sources are among them. Idempotent — unchanged files are not rewritten.",
  args: [
    {
      name: "dir",
      description: "Optional directory name. Omit to reindex all targets.",
    },
  ],
  handler: async (input: CommandInput): Promise<readonly ReindexResult[]> => {
    const requested = input.args.dir;
    // Normalize a requested target to its logical category name. The CLI takes
    // category names (`projects`, `_memory`, `decision-log`, …), but a user
    // naturally passes a folder case or a path (`Projects`, `data/_memory/`);
    // without this those error as "Unknown reindex target" even though the
    // category exists. Lowercase and take the path basename so they resolve.
    const normalizeTarget = (s: string): string => {
      const base = s.trim().replace(/[/\\]+$/, "").split(/[/\\]/).pop() ?? s;
      return base.toLowerCase();
    };
    // A missing or blank arg means "reindex all" (unchanged behavior). But a
    // NON-blank arg that normalizes to empty (e.g. "/", "///") is a real request
    // that matches no category — it must hit the unknown-target error, not fall
    // through to reindexing everything. So distinguish `undefined` (all) from a
    // defined-but-empty normalized target (unknown).
    const requestedNorm =
      requested !== undefined && requested.trim() !== ""
        ? normalizeTarget(requested)
        : undefined;
    const targets =
      requestedNorm === undefined
        ? TARGETS
        : TARGETS.filter((t) => t.dir.toLowerCase() === requestedNorm);
    const withBundle = requestedNorm === undefined || BUNDLE_SOURCES.includes(requestedNorm);

    if (requestedNorm !== undefined && targets.length === 0 && !withBundle) {
      throw new Error(
        `Unknown reindex target: "${requested}". Known: ${[...TARGETS.map((t) => t.dir), ALWAYS_ON_TARGET].join(", ")}`,
      );
    }

    const results: ReindexResult[] = [];
    for (const t of targets) {
      const dir = resolveDataDir(input.context.dataDir, t.dir);
      if (!dir) {
        results.push({ dir: t.dir, status: "missing", entries: 0, bytes: 0 });
        continue;
      }

      const entries = await scanDirectory(dir, {
        recursive: t.recursive,
        skipPrefixes: t.skipPrefixes,
        skipFilenames: t.skipFilenames,
      });
      const body = renderIndex({
        title: t.title,
        description: t.description,
        entries,
        privacy: t.privacy,
      });

      const target = join(dir, "_INDEX.md");
      let existing;
      try {
        existing = await readFile(target, "utf8");
      } catch {
        existing = undefined;
      }
      if (existing === body) {
        results.push({
          dir: t.dir,
          status: "unchanged",
          entries: entries.length,
          bytes: body.length,
        });
        continue;
      }

      await writeFile(target, body, "utf8");
      results.push({
        dir: t.dir,
        status: "written",
        entries: entries.length,
        bytes: body.length,
      });
    }
    if (withBundle) {
      // Best-effort like the indexes above: a bundle that cannot be built must
      // not lose the index results — it is reported in its own row.
      try {
        const b = await generateAlwaysOnBundle(input.context);
        if (b) {
          results.push({
            dir: b.relPath,
            status: b.notRefreshed ? "not-refreshed" : b.changed ? "written" : "unchanged",
            entries: b.bodies,
            bytes: b.charsUsed,
            notes: [
              b.notRefreshed
                ? `NOT refreshed — ${b.notRefreshed}. Nothing was changed, and the file does not hold the current rules. To fix it: ${b.notRefreshedFix}.`
                : `always-on rev ${b.rev}: ${b.bodies - b.truncated} rule(s) in full, ${b.truncated} truncated, ${b.nameOnly} by name only${b.roleOmitted > 0 ? `, ${b.roleOmitted} left out for role ${b.role}` : ""}, ${b.charsUsed}/${b.budget} chars`,
              ...b.warnings,
              ...b.codingFallbacks,
              ...b.codingPartial,
            ],
          });
        }
      } catch (e) {
        results.push({
          dir: "data/_indexes/always-on.md",
          status: "missing",
          entries: 0,
          bytes: 0,
          notes: [`could not build the always-on bundle: ${(e as Error)?.message ?? e}`],
        });
      }
    }
    return results;
  },
};

/**
 * Auto-reindex `_memory/_INDEX.md` at session start (gated by
 * `autoRecord.reindex`). Mechanical and idempotent: it rewrites the index only
 * when the rendered content changes, then refreshes the index file's mtime so
 * the stale flag — newest `_memory/*.md` mtime > `_INDEX.md` mtime, see
 * `scanMemoryTiers` — clears even when the content was unchanged (a memory's
 * BODY changed but its one-line index row did not). Touching identical content
 * changes only mtime, so there is no git churn. Best-effort: any error returns
 * `"error"` and never blocks session start.
 */
export async function autoReindexMemory(
  ctx: ModuleContext,
): Promise<ReindexResult["status"] | "error"> {
  try {
    const target = TARGETS.find((t) => t.dir === "_memory");
    if (!target) return "missing";
    const dir = join(ctx.dataDir, target.dir);
    if (!existsSync(dir)) return "missing";
    const entries = await scanDirectory(dir, {
      recursive: target.recursive,
      skipPrefixes: target.skipPrefixes,
      skipFilenames: target.skipFilenames,
    });
    const body = renderIndex({
      title: target.title,
      description: target.description,
      entries,
      privacy: target.privacy,
    });
    const indexPath = join(dir, "_INDEX.md");
    let existing: string | undefined;
    try {
      existing = await readFile(indexPath, "utf8");
    } catch {
      existing = undefined;
    }
    // Compare IGNORING the frontmatter `updated:` date. `renderIndex` stamps it
    // with today by default, so an unchanged listing on a new day would otherwise
    // re-render to different bytes and rewrite the file EVERY day — daily git
    // churn. We only rewrite when the actual listing changes (and let that write
    // carry today's date); an unchanged listing keeps its file (and its date) and
    // we just refresh the mtime below.
    const sameListing =
      existing !== undefined && stripIndexDate(existing) === stripIndexDate(body);
    let status: ReindexResult["status"];
    if (sameListing) {
      status = "unchanged";
    } else {
      await writeFile(indexPath, body, "utf8");
      status = "written";
    }
    // Refresh the index mtime so `memoryIndexStale` clears even when the listing
    // was unchanged (content identical → git sees no diff, only the mtime moves).
    if (existsSync(indexPath)) {
      const now = new Date();
      await utimes(indexPath, now, now);
    }
    return status;
  } catch {
    return "error";
  }
}

/**
 * Drop the volatile frontmatter `updated:` line so an index whose listing is
 * unchanged is not treated as different just because `renderIndex` stamped a new
 * date. Only the top-level frontmatter line starts with `updated: ` at column 0;
 * the per-entry "Updated" column lives inside `| … |` table rows, so it is left
 * intact (a changed entry date is a real content change worth recording).
 */
function stripIndexDate(body: string): string {
  return body.replace(/^updated: .*$/m, "updated:");
}
