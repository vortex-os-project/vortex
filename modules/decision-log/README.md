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

Currently bundled inside the VortEX framework monorepo. Will be published as part of the planned `@vortex-os/base` package (see [phase-10-split-plan.md](../../docs/phase-10-split-plan.md) for the revised packaging plan — capability-cluster shape, not per-module).
