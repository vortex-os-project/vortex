// Generate _INDEX.md files for the canonical data directories
// (memory, worklog, decision-log) by writing them to disk.
//
// This is the side-effectful counterpart to verify.mjs. The generator
// module itself is read-only by design; this script is a thin caller that
// chooses where to write.
//
// Flags:
//   --dry-run    Render but do not write. Print what would change.
//
// Run from the repository root:
//   npm run generate --workspace=@vortex-os/index-generator
//   npm run generate --workspace=@vortex-os/index-generator -- --dry-run
// Or directly:
//   node modules/index-generator/scripts/generate.mjs [--dry-run]

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scanDirectory, renderIndex } from "@vortex-os/index-generator";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const dataRoot = join(repoRoot, "data");
const dryRun = process.argv.includes("--dry-run");

const log = (...a) => console.log("[generate-index]", ...a);

const targets = [
  {
    dir: "_memory",
    title: "Memory",
    description: "Persistent memory entries shared across sessions — curated; loaded in two tiers.",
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

log("data root:", dataRoot, dryRun ? "(dry-run)" : "");

let written = 0;
let unchanged = 0;
let skipped = 0;

for (const t of targets) {
  const dir = join(dataRoot, t.dir);
  if (!existsSync(dir)) {
    log(`  ${t.dir}: directory missing — skipped`);
    skipped++;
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

  const changed = existing !== body;
  if (!changed) {
    log(`  ${t.dir}: _INDEX.md unchanged (${entries.length} entries)`);
    unchanged++;
    continue;
  }

  if (dryRun) {
    log(
      `  ${t.dir}: would write _INDEX.md (${entries.length} entries, ${body.length} chars)${existing === undefined ? " — new file" : ""}`,
    );
  } else {
    await writeFile(target, body, "utf8");
    log(
      `  ${t.dir}: wrote _INDEX.md (${entries.length} entries, ${body.length} chars)${existing === undefined ? " — new file" : ""}`,
    );
    written++;
  }
}

log(`done — written=${written} unchanged=${unchanged} skipped=${skipped}${dryRun ? " (dry-run)" : ""}`);
