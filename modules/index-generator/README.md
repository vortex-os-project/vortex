# @vortex-os/index-generator

Scan a directory of markdown notes, then render a consistent `_INDEX.md` page describing what is inside. Read-only scan; the renderer never touches the filesystem.

## Scope

This module owns **directory index generation**. It is the obvious-but-tedious half of "keeping `_INDEX.md` files current" — finding all notes, extracting titles/descriptions/dates, and laying them out in one canonical shape. It does **not** decide which directories should have indexes, nor does it write to disk on its own; both belong to the caller (typically a slash command or a session ritual).

## Layout assumptions

- Notes are `.md` files.
- `README.md` and `_INDEX.md` are always skipped (never indexed, never overwritten by accident).
- Hidden directories (`.foo`) and meta directories (`_foo`) are not descended into when scanning recursively.
- Frontmatter is a YAML block delimited by `---` (parsed by `@vortex-os/core`).
- Title = body `# H1` if present, otherwise the filename without `.md`.
- Description = frontmatter `description`, otherwise the first non-heading non-blockquote paragraph (truncated to 160 chars).
- Updated = frontmatter `updated`, falling back to `created`.

## API

```ts
import { scanDirectory, renderIndex } from "@vortex-os/index-generator";

const entries = await scanDirectory("/path/to/decision-log", {
  skipPrefixes: ["_TEMPLATE"],
});

const body = renderIndex({
  title: "Decision Log",
  description: "개인 의사결정 기록 — 왜 그걸 골랐는지를 남긴다.",
  entries,
  privacy: "personal",
});
// caller writes `body` to `<dir>/_INDEX.md`
```

For trees with year/month subdirectories (TIL), pass `recursive: true`:

```ts
const all = await scanDirectory("/path/to/til", { recursive: true });
// entries' relPath includes the subdirs, e.g. "2026/05/2026-05-25-vortex.md"
```

## Output shape

```markdown
---
type: index
status: active
privacy: internal
updated: 2026-05-25
tags: ["index"]
---

# Decision Log

> 개인 의사결정 기록 — 왜 그걸 골랐는지를 남긴다.

## 항목 (33)

| 파일 | 설명 | 갱신 |
|---|---|---|
| [[2026-04-13-DS412-전분해-청소]] | DS412 NAS를 전분해해서 청소했다. | 2026-04-13 |
| ...                              | ...                              | ...        |
```

When `entries` is empty the table is replaced with `(비어 있음)` so the index still parses as valid frontmatter+markdown.

## Verification

```
npm run verify --workspace=@vortex-os/index-generator
```

Scans `data/_memory`, `data/til`, `data/decision-log` (whichever exist), renders sample indexes in memory, asserts the output contains the expected frontmatter and entry count. Safe on an empty repo — exits cleanly when no data dirs exist.


## Install

```bash
npm install @vortex-os/index-generator
```

> 2026-05-25 현재 npm registry에는 `@vortex-os/placeholder@0.0.1` 한 패키지만 publish된 상태입니다 (scope 점유 marker). 본 패키지의 본격 publish는 Phase 10 시점에 진행됩니다. 그 전까지는 framework monorepo 워크스페이스로 사용합니다.
>
> As of 2026-05-25, only `@vortex-os/placeholder@0.0.1` is on the npm registry (scope marker). This package will be published from Phase 10 onward; until then it is used as a workspace inside the framework monorepo.

framework 저장소를 Claude Code plugin marketplace로 등록하면 단독 설치도 가능합니다 (Phase 10부터):

```
/plugin marketplace add https://github.com/dydan77/vortex
/plugin install @vortex-os/index-generator
```
