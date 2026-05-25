# @vortex-os/til

Daily work-log (TIL — "Today I Learned/Logged") store.

This module manages a directory of daily markdown logs organized by year and month, with helpers for session continuity (loading the most recent entry, appending follow-up sections to today's entry, recording cross-day continuations).

## Layout convention

```
<rootDir>/
└── YYYY/
    └── MM/
        └── YYYY-MM-DD-keyword.md
```

One entry per day is the default. Same-day additional topics go into a `## 🔄 추가 — <topic>` section appended to the existing file. Work that crosses midnight starts a new file the next day and opens with a `## 🔄 이어서` section referencing the previous entry.

## Frontmatter

```markdown
---
type: til
status: active
privacy: internal
created: 2026-05-25
updated: 2026-05-25
tags: [keyword1, keyword2]
related:
  - "[[2026-05-24-previous-entry]]"
---
```

`type: til` is required. The other fields are conventional.

## Usage

```ts
import { TilStore } from "@vortex-os/til";

const store = new TilStore("/path/to/til");

// Most recent entry — used at session start to restore context
const latest = await store.getLatest();
if (latest) {
  console.log(`Last work: ${latest.date} (${latest.keyword})`);
}

// Specific date
const yesterday = await store.get("2026-05-24");

// Listing
const allInMay = await store.listByMonth(2026, 5);
const everything = await store.list();

// Path resolution for a new entry
const path = store.pathFor("2026-05-25", "phase-7b-til-module");
```

## API summary

| Member | Purpose |
|---|---|
| `new TilStore(rootDir)` | Construct a store rooted at a directory holding `YYYY/MM/` subtrees |
| `store.getLatest()` | Return the most recent entry by date+keyword, or `undefined` if none |
| `store.get(date)` | Return the entry for `date` (`YYYY-MM-DD`), or `undefined` |
| `store.list()` | Return every entry, sorted by date ascending |
| `store.listByMonth(year, month)` | Return entries in one calendar month |
| `store.pathFor(date, keyword)` | Resolve the absolute file path for a (date, keyword) pair, creating no files |

Each `TilEntry` exposes `date`, `keyword`, `path`, `frontmatter`, and `body`.

## What this module does not do

- It does not enforce a single keyword per date — multiple files with the same date but different keywords are allowed and surfaced.
- It does not auto-create entries. Hosts (or slash commands) write entries; this module reads them.
- It does not parse the `## 🔄 추가` / `## 🔄 이어서` sections semantically. Body is returned as-is.


## Install

```bash
npm install @vortex-os/til
```

> 2026-05-25 현재 npm registry에는 `@vortex-os/placeholder@0.0.1` 한 패키지만 publish된 상태입니다 (scope 점유 marker). 본 패키지의 본격 publish는 Phase 10 시점에 진행됩니다. 그 전까지는 framework monorepo 워크스페이스로 사용합니다.
>
> As of 2026-05-25, only `@vortex-os/placeholder@0.0.1` is on the npm registry (scope marker). This package will be published from Phase 10 onward; until then it is used as a workspace inside the framework monorepo.

framework 저장소를 Claude Code plugin marketplace로 등록하면 단독 설치도 가능합니다 (Phase 10부터):

```
/plugin marketplace add https://github.com/dydan77/vortex
/plugin install @vortex-os/til
```
