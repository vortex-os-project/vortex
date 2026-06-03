// Generate per-folder _INDEX.md files within a target tree, rather than
// one giant flat _INDEX.md at the root.
//
// Why this exists: a flat `_INDEX.md` for a 178-entry directory is too
// long to be useful for browsing. This script walks a tree, finds every
// directory that contains at least one indexable .md file, and writes
// a per-folder _INDEX.md scoped to that folder's direct contents.
//
// Targets are hard-coded for now to the directories where the flat mode
// produced unwieldy output. Tune the TARGETS list as the data shape
// evolves.
//
// Flags:
//   --dry-run    Render but do not write. Print what would change.
//   --target X   Only process target named X (default: all).
//
// Run from the repository root:
//   npm run generate-nested --workspace=@vortex-os/index-generator
//   npm run generate-nested --workspace=@vortex-os/index-generator -- --dry-run
//   npm run generate-nested --workspace=@vortex-os/index-generator -- --target projects

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  findIndexableDirs,
  renderIndex,
  scanDirectory,
} from "@vortex-os/index-generator";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const dataRoot = join(repoRoot, "data");

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const targetArgIdx = args.indexOf("--target");
const onlyTarget = targetArgIdx >= 0 ? args[targetArgIdx + 1] : undefined;

const log = (...a) => console.log("[generate-nested-index]", ...a);

const TARGETS = [
  {
    name: "projects",
    privacy: "internal",
    skipPrefixes: [],
    titleFor: (relPath) =>
      relPath === "" ? "Projects" : `Projects · ${relPath}`,
    descriptionFor: (relPath) =>
      relPath === ""
        ? "Active and completed projects. This _INDEX lists only top-level entry points — each subfolder has its own _INDEX.md."
        : `Documents under project \`${relPath}\`.`,
  },
  {
    name: "reference",
    privacy: "internal",
    skipPrefixes: [],
    titleFor: (relPath) =>
      relPath === "" ? "Reference" : `Reference · ${relPath}`,
    descriptionFor: (relPath) =>
      relPath === ""
        ? "Reference material — rules, cheat-sheets, and other look-ups."
        : `Reference material for the \`${relPath}\` area.`,
  },
  {
    name: "worklog",
    privacy: "internal",
    skipPrefixes: [],
    titleFor: (relPath) =>
      relPath === "" ? "Worklog" : `Worklog · ${relPath}`,
    descriptionFor: (relPath) =>
      relPath === ""
        ? "Daily work log. Year/month subfolders each have their own _INDEX.md."
        : `Worklog entries for the \`${relPath}\` period.`,
  },
  {
    name: "personal-records",
    privacy: "personal",
    skipPrefixes: [],
    titleFor: (relPath) =>
      relPath === "" ? "Personal Records" : `Personal Records · ${relPath}`,
    descriptionFor: (relPath) =>
      relPath === ""
        ? "Personal records. All entries are personal privacy."
        : `Personal records for the \`${relPath}\` area.`,
  },
];

log("data root:", dataRoot, dryRun ? "(dry-run)" : "");

let written = 0;
let unchanged = 0;
let skippedTargets = 0;

for (const t of TARGETS) {
  if (onlyTarget && t.name !== onlyTarget) continue;
  const targetRoot = join(dataRoot, t.name);
  if (!existsSync(targetRoot)) {
    log(`  ${t.name}: directory missing — skipped`);
    skippedTargets++;
    continue;
  }

  const dirs = await findIndexableDirs(targetRoot, {
    minEntries: 1,
    skipPrefixes: t.skipPrefixes,
  });
  log(`  ${t.name}: ${dirs.length} directories with indexable content`);

  for (const dir of dirs) {
    const relPath = relative(targetRoot, dir).split(/[\\/]/).join("/");
    const entries = await scanDirectory(dir, {
      recursive: false,
      skipPrefixes: t.skipPrefixes,
    });
    const body = renderIndex({
      title: t.titleFor(relPath),
      description: t.descriptionFor(relPath),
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
      unchanged++;
      continue;
    }
    if (dryRun) {
      log(
        `    ${relPath || "<root>"}: would write _INDEX.md (${entries.length} entries, ${body.length} chars)${existing === undefined ? " — new" : ""}`,
      );
    } else {
      await writeFile(target, body, "utf8");
      log(
        `    ${relPath || "<root>"}: wrote _INDEX.md (${entries.length} entries, ${body.length} chars)${existing === undefined ? " — new" : ""}`,
      );
      written++;
    }
  }
}

log(
  `done — written=${written} unchanged=${unchanged} skipped=${skippedTargets}${dryRun ? " (dry-run)" : ""}`,
);
