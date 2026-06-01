// Verify the index-generator: scan known data directories, render indexes
// in memory, assert the output shape is correct. Does NOT write _INDEX.md
// files to disk — verification is non-destructive.
//
// Safe to run on an empty repo: directories that don't exist are reported
// as such and the run still passes overall (the module is functional even
// if there is no data yet).
//
// Run from the repository root:
//   npm run verify --workspace=@vortex-os/index-generator
// Or directly:
//   node modules/index-generator/scripts/verify.mjs

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { scanDirectory, renderIndex } from "@vortex-os/index-generator";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const dataRoot = join(repoRoot, "data");

let failed = false;
const log = (...a) => console.log("[verify-index-generator]", ...a);
const fail = (...a) => {
  console.error("[verify-index-generator] FAIL —", ...a);
  failed = true;
};

log("data root:", dataRoot);

const targets = [
  {
    dir: "_memory",
    title: "Memory",
    description: "Persistent memory entries surfaced across sessions.",
    privacy: "internal",
    recursive: false,
    skipPrefixes: [],
    // MEMORY.md is the generated index of this directory — skip it so
    // the scan does not count the index alongside the entries it indexes.
    skipFilenames: ["MEMORY.md"],
  },
  {
    dir: "worklog",
    title: "Worklog",
    description: "Daily work-log entries by date.",
    privacy: "internal",
    recursive: true,
    skipPrefixes: [],
  },
  {
    dir: "decision-log",
    title: "Decision Log",
    description: "개인 의사결정 기록 — 왜 그걸 골랐는지를 남긴다.",
    privacy: "personal",
    recursive: false,
    skipPrefixes: ["_TEMPLATE"],
  },
];

let scanned = 0;
for (const t of targets) {
  const dir = join(dataRoot, t.dir);
  if (!existsSync(dir)) {
    log(`  ${t.dir}: directory missing — skipped`);
    continue;
  }

  const entries = await scanDirectory(dir, {
    recursive: t.recursive,
    skipPrefixes: t.skipPrefixes,
    skipFilenames: t.skipFilenames,
  });
  log(`  ${t.dir}: ${entries.length} entries scanned`);
  scanned++;

  const body = renderIndex({
    title: t.title,
    description: t.description,
    entries,
    privacy: t.privacy,
    updated: "2026-05-25",
  });

  if (!body.startsWith("---\ntype: index\n")) {
    fail(`${t.dir}: rendered index does not start with type:index frontmatter`);
    continue;
  }
  if (!body.includes(`# ${t.title}`)) {
    fail(`${t.dir}: rendered index missing H1 "${t.title}"`);
    continue;
  }
  if (!body.includes(`## 항목 (${entries.length})`)) {
    fail(`${t.dir}: rendered index missing entry count header`);
    continue;
  }
  if (entries.length > 0) {
    const firstName = entries[0].name;
    if (!body.includes(`[[${firstName}]]`)) {
      fail(`${t.dir}: rendered index missing first entry link [[${firstName}]]`);
      continue;
    }
  } else if (!body.includes("(비어 있음)")) {
    fail(`${t.dir}: empty directory should render "(비어 있음)" placeholder`);
    continue;
  }
  log(`  ${t.dir}: rendered ${body.length} chars — shape OK`);
}

if (scanned === 0) {
  log("no data directories found — nothing to scan (normal in a fresh template clone).");
}

// scope column: a 범위 column appears only when some entry sets `scope`
// (e.g. a memory marked `scope: always`); other indexes keep three columns.
{
  const withScope = renderIndex({
    title: "Memory",
    entries: [
      { relPath: "a.md", name: "a", title: "A", description: "always-on rule", scope: "always", updated: "2026-06-01" },
      { relPath: "b.md", name: "b", title: "B", description: "on-demand fact", updated: "2026-06-01" },
    ],
  });
  if (!withScope.includes("| 파일 | 설명 | 범위 | 갱신 |")) {
    fail("scope: 4-column header (범위) missing when an entry sets scope");
  } else if (!withScope.includes("| always |")) {
    fail("scope: always-on entry should show its scope cell value");
  } else {
    log("scope column present with 'always' cell — OK");
  }

  const noScope = renderIndex({
    title: "Worklog",
    entries: [{ relPath: "w.md", name: "w", title: "W", description: "d", updated: "2026-06-01" }],
  });
  if (noScope.includes("범위")) {
    fail("scope: no 범위 column expected when no entry sets scope");
  } else if (!noScope.includes("| 파일 | 설명 | 갱신 |")) {
    fail("scope: 3-column header expected when no entry sets scope");
  } else {
    log("no-scope index keeps three columns — OK");
  }
}

if (failed) {
  process.exit(1);
} else {
  log("ALL CHECKS PASSED");
}
