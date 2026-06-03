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
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
  if (!body.includes(`## Items (${entries.length})`)) {
    fail(`${t.dir}: rendered index missing entry count header`);
    continue;
  }
  if (entries.length > 0) {
    const firstName = entries[0].name;
    if (!body.includes(`[[${firstName}]]`)) {
      fail(`${t.dir}: rendered index missing first entry link [[${firstName}]]`);
      continue;
    }
  } else if (!body.includes("(empty)")) {
    fail(`${t.dir}: empty directory should render "(empty)" placeholder`);
    continue;
  }
  log(`  ${t.dir}: rendered ${body.length} chars — shape OK`);
}

if (scanned === 0) {
  log("no data directories found — nothing to scan (normal in a fresh template clone).");
}

// scope column: a Scope column appears only when some entry sets `scope`
// (e.g. a memory marked `scope: always`); other indexes keep three columns.
{
  const withScope = renderIndex({
    title: "Memory",
    entries: [
      { relPath: "a.md", name: "a", title: "A", description: "always-on rule", scope: "always", updated: "2026-06-01" },
      { relPath: "b.md", name: "b", title: "B", description: "on-demand fact", updated: "2026-06-01" },
    ],
  });
  if (!withScope.includes("| File | Description | Scope | Updated |")) {
    fail("scope: 4-column header (Scope) missing when an entry sets scope");
  } else if (!withScope.includes("| always |")) {
    fail("scope: always-on entry should show its scope cell value");
  } else {
    log("scope column present with 'always' cell — OK");
  }

  const noScope = renderIndex({
    title: "Worklog",
    entries: [{ relPath: "w.md", name: "w", title: "W", description: "d", updated: "2026-06-01" }],
  });
  if (noScope.includes("Scope")) {
    fail("scope: no Scope column expected when no entry sets scope");
  } else if (!noScope.includes("| File | Description | Updated |")) {
    fail("scope: 3-column header expected when no entry sets scope");
  } else {
    log("no-scope index keeps three columns — OK");
  }
}

// description extraction takes the first line of PROSE — skipping tables,
// code fences, HTML comments, list bullets, and bare wiki-links — and the
// frontmatter `description` always wins. (P4a: these all leaked into _INDEX.)
{
  const tmp = await mkdtemp(join(tmpdir(), "vortex-idxgen-desc-"));
  try {
    const cases = {
      "table.md": "# T\n\n| 등급 | 카운트 |\n|---|---|\n| A | 3 |\n\n실제 설명 문장.\n",
      "fence.md": "# T\n\n```bash\necho hi\n```\n\n코드 뒤 설명.\n",
      "comment.md": "# T\n\n<!-- 내부 메모 -->\n\n주석 뒤 설명.\n",
      "list.md": "# T\n\n- 항목 1\n- 항목 2\n\n목록 뒤 설명.\n",
      "wikilink.md": "# T\n\n[[다른문서]]\n\n링크 뒤 설명.\n",
      "fm.md": "---\ndescription: 프론트매터 설명\n---\n\n| 표 | 무시 |\n",
      // a ``` inside an HTML comment must not stick the fence state (Codex round-2)
      "commentfence.md": "# T\n\n<!--\n```\n-->\n\n주석속펜스 뒤 설명.\n",
      // prose starting with "<" (comparison) is NOT html → kept
      "ltprose.md": "# T\n\n< 5분 남으면 실행한다.\n",
      // spaced horizontal rule of underscores → skipped
      "hr.md": "# T\n\n_ _ _\n\n밑줄 HR 뒤 설명.\n",
    };
    for (const [name, content] of Object.entries(cases)) {
      await writeFile(join(tmp, name), content, "utf8");
    }
    const entries = await scanDirectory(tmp, { recursive: false, skipPrefixes: [], skipFilenames: [] });
    const got = Object.fromEntries(entries.map((e) => [e.name, e.description]));
    const expect = {
      table: "실제 설명 문장.",
      fence: "코드 뒤 설명.",
      comment: "주석 뒤 설명.",
      list: "목록 뒤 설명.",
      wikilink: "링크 뒤 설명.",
      fm: "프론트매터 설명",
      commentfence: "주석속펜스 뒤 설명.",
      ltprose: "< 5분 남으면 실행한다.",
      hr: "밑줄 HR 뒤 설명.",
    };
    let ok = true;
    for (const [n, want] of Object.entries(expect)) {
      if (got[n] !== want) {
        fail(`extractDescription(${n}.md) expected "${want}", got "${got[n]}"`);
        ok = false;
      }
    }
    if (ok) log("extractDescription skips tables/fences/comments/lists/wikilinks → first prose (frontmatter wins) OK");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

if (failed) {
  process.exit(1);
} else {
  log("ALL CHECKS PASSED");
}
