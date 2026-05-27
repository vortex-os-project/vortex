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
        ? "진행 중·완료 프로젝트 모음. 본 _INDEX는 최상위 진입점만 나열 — 각 하위 폴더에 별도 _INDEX.md가 있다."
        : `프로젝트 \`${relPath}\` 산하 문서 모음.`,
  },
  {
    name: "reference",
    privacy: "internal",
    skipPrefixes: [],
    titleFor: (relPath) =>
      relPath === "" ? "Reference" : `Reference · ${relPath}`,
    descriptionFor: (relPath) =>
      relPath === ""
        ? "AI 규칙·기술 치트시트·장비·스킬 등 레퍼런스 자료 (AI-Rules·Games·Gear·Infra·Org·Skills·Tech)."
        : `\`${relPath}\` 영역의 레퍼런스 자료.`,
  },
  {
    name: "worklog",
    privacy: "internal",
    skipPrefixes: [],
    titleFor: (relPath) =>
      relPath === "" ? "Worklog" : `Worklog · ${relPath}`,
    descriptionFor: (relPath) =>
      relPath === ""
        ? "날짜별 작업 기록. 하위 연·월 폴더에 별도 _INDEX.md가 있다."
        : `\`${relPath}\` 기간의 worklog 항목.`,
  },
  {
    name: "personal-records",
    privacy: "personal",
    skipPrefixes: [],
    titleFor: (relPath) =>
      relPath === "" ? "Personal Records" : `Personal Records · ${relPath}`,
    descriptionFor: (relPath) =>
      relPath === ""
        ? "개인 기록 (Employment·Equity·Certificates·Digital-Self/Life-Archive 등). 모두 personal privacy."
        : `\`${relPath}\` 영역의 개인 기록.`,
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
