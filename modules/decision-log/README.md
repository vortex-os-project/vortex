# @vortex-os/decision-log

Personal decision-log store. Flat date-slug filesystem layout, template-driven entry creation, and lightweight filter helpers for status, tag, and date range.

## Scope

This module owns the **personal decision-log** layer — append-only records of meaningful choices, kept for self-coherence over time. It is one layer; it does not try to be a generic note store, a project tracker, or a calendar.

Entries are personal by default (`privacy: personal`) and should not be mixed into shared output without explicit redaction.

## Layout

```
<rootDir>/
  YYYY-MM-DD-<slug>.md
  _TEMPLATE.md         (ignored by the store)
  README.md            (ignored by the store)
```

Flat. No year/month subdirectories — the date in the filename is the index. Files whose names do not match `YYYY-MM-DD-<slug>.md` are silently skipped, so README and template files coexist safely with entries.

## API

```ts
import { DecisionStore, renderTemplate } from "@vortex-os/decision-log";

const store = new DecisionStore("/path/to/decision-log");

await store.list();                    // all entries, ascending by date
await store.get("2026-05-12");         // first entry on that date
await store.getByDate("2026-05-12");   // all entries on that date
await store.getLatest();               // most recent entry
await store.filter({ tag: "홈랩", fromDate: "2026-04-01" });

const body = renderTemplate({
  date: "2026-05-25",
  slug: "decision-log-모듈-도입",
  title: "Decision Log 모듈 도입",
  area: "홈랩",
  tags: ["vortex", "phase-7c"],
});
// caller writes `body` to `store.pathFor(date, slug)`
```

The store never writes — it parses and reads. Entry creation is two steps: render with `renderTemplate`, write to `store.pathFor(date, slug)`. This keeps the store side-effect-free and lets callers decide how to handle existing files.

## Conventions honored

- `type: decision-log` frontmatter (required for the entry to parse cleanly).
- `privacy: personal` default — callers should keep this when writing.
- Filename slug carries Korean characters fine; no transliteration.

## Verification

```
npm run verify --workspace=@vortex-os/decision-log
```

Parses every entry, reports template/active counts, demonstrates filter and `getLatest`. Safe on an empty store.


## Install

```bash
npm install @vortex-os/decision-log
```

> 2026-05-25 현재 npm registry에는 `@vortex-os/placeholder@0.0.1` 한 패키지만 publish된 상태입니다 (scope 점유 marker). 본 패키지의 본격 publish는 Phase 10 시점에 진행됩니다. 그 전까지는 framework monorepo 워크스페이스로 사용합니다.
>
> As of 2026-05-25, only `@vortex-os/placeholder@0.0.1` is on the npm registry (scope marker). This package will be published from Phase 10 onward; until then it is used as a workspace inside the framework monorepo.

framework 저장소를 Claude Code plugin marketplace로 등록하면 단독 설치도 가능합니다 (Phase 10부터):

```
/plugin marketplace add https://github.com/dydan77/vortex
/plugin install @vortex-os/decision-log
```
