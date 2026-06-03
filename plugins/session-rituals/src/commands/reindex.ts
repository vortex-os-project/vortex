import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderIndex, scanDirectory } from "@vortex-os/index-generator";
import type { Command, CommandInput } from "@vortex-os/slash-commands";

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

export interface ReindexResult {
  readonly dir: string;
  readonly status: "written" | "unchanged" | "missing";
  readonly entries: number;
  readonly bytes: number;
}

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
    "Regenerate _INDEX.md for any configured target directory (or all targets when called with no argument). Idempotent — unchanged indexes are not rewritten.",
  args: [
    {
      name: "dir",
      description: "Optional directory name. Omit to reindex all targets.",
    },
  ],
  handler: async (input: CommandInput): Promise<readonly ReindexResult[]> => {
    const requested = input.args.dir;
    const targets = requested
      ? TARGETS.filter((t) => t.dir === requested)
      : TARGETS;

    if (requested && targets.length === 0) {
      throw new Error(
        `Unknown reindex target: "${requested}". Known: ${TARGETS.map((t) => t.dir).join(", ")}`,
      );
    }

    const results: ReindexResult[] = [];
    for (const t of targets) {
      const dir = join(input.context.dataDir, t.dir);
      if (!existsSync(dir)) {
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
    return results;
  },
};
