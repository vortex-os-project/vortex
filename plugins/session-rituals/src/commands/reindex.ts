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
      "세션 간 공유되는 영속 메모리 항목들. MEMORY.md는 본 디렉토리의 원본 인덱스이며, 본 _INDEX.md는 사람·Obsidian 친화 양식의 파생물입니다.",
    privacy: "internal",
    recursive: false,
    skipPrefixes: [],
    skipFilenames: ["MEMORY.md"],
  },
  {
    dir: "worklog",
    title: "Worklog",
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
  {
    dir: "projects",
    title: "Projects",
    description:
      "진행 중·완료 프로젝트 모음 (Work·Home). 본 _INDEX는 평탄 목록이며, 하위 프로젝트 폴더별 _INDEX가 더 유용할 수 있음 (다음 사이클 검토).",
    privacy: "internal",
    recursive: true,
    skipPrefixes: [],
    skipFilenames: [],
  },
  {
    dir: "reference",
    title: "Reference",
    description:
      "AI 규칙·기술 치트시트·장비·스킬 등 레퍼런스 자료 (AI-Rules·Games·Gear·Infra·Org·Skills·Tech).",
    privacy: "internal",
    recursive: true,
    skipPrefixes: [],
    skipFilenames: [],
  },
  {
    dir: "reports",
    title: "Reports",
    description:
      "정기 건강검진 리포트 (Service-Health·Homelab-Health). 시점 스냅샷 누적.",
    privacy: "internal",
    recursive: true,
    skipPrefixes: [],
    skipFilenames: [],
  },
  {
    dir: "inbox",
    title: "Inbox",
    description:
      "미분류 임시 메모·아이디어·백로그. 정식 분류 시 해당 카테고리로 이동.",
    privacy: "internal",
    recursive: true,
    skipPrefixes: [],
    skipFilenames: [],
  },
  {
    dir: "_templates",
    title: "Templates",
    description: "보고용·공유용 자료 템플릿 모음 (Sharing 등).",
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
