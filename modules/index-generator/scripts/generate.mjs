// Generate _INDEX.md files for the canonical data directories
// (memory, til, decision-log) by writing them to disk.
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
    dir: "memory",
    title: "Memory",
    description: "세션 간 공유되는 영속 메모리 항목들. MEMORY.md는 본 디렉토리의 원본 인덱스이며, 본 _INDEX.md는 사람·Obsidian 친화 양식의 파생물입니다.",
    privacy: "internal",
    recursive: false,
    skipPrefixes: [],
    skipFilenames: ["MEMORY.md"],
  },
  {
    dir: "til",
    title: "TIL",
    description: "날짜별 작업 기록. `YYYY/MM/YYYY-MM-DD-keyword.md` 구조.",
    privacy: "internal",
    recursive: true,
    skipPrefixes: [],
    skipFilenames: [],
  },
  {
    dir: "decision-log",
    title: "Decision Log",
    description: "개인 의사결정 기록 — 왜 그걸 골랐는지를 남깁니다.",
    privacy: "personal",
    recursive: false,
    skipPrefixes: ["_TEMPLATE"],
    skipFilenames: [],
  },
  {
    dir: "runbooks",
    title: "Runbooks",
    description: "장애 대응·정기 정비 절차. `last_tested`로 갱신 기한 추적.",
    privacy: "internal",
    recursive: false,
    skipPrefixes: [],
    skipFilenames: [],
  },
  {
    dir: "hubs",
    title: "Hubs",
    description: "주제별 진입점 — 관련 자료를 한 곳에서 묶는 인덱스 페이지 모음.",
    privacy: "internal",
    recursive: false,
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
