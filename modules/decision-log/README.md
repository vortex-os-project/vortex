# @vortex-os/decision-log

Personal decision-log store. Flat date-slug filesystem layout, template-driven entry creation, and lightweight filter helpers for status, tag, and date range.

## Why a decision log

A decision log records the one part of your thinking that nothing else keeps: not what you did (that is the worklog) or what you know (that is a note), but **what you chose, and why — including what you rejected.**

Facts can be re-found and activity is already logged, but the reasoning behind a choice lives only in your head and fades within days. Writing the choice down — one line, at the moment — has three compounding payoffs:

- **You don't re-decide.** Settled questions stay settled; rejected options don't quietly return a month later.
- **The agent reasons in your direction.** Recall surfaces past decisions and their rationale, not just facts, so its suggestions stay consistent with your established judgment instead of defaulting to the generic.
- **Judgment becomes portable.** Over time the log is a record of *how* you decide — your priorities and trade-offs in action — that a teammate, a successor, or your own later self can pick up without you in the room.

The worklog answers *what happened*; the decision log answers *why we went this way*. The second question is the expensive one to reconstruct later, which is exactly why it earns one line now.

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
await store.filter({ tag: "infra", fromDate: "2026-04-01" });

const body = renderTemplate({
  date: "2026-05-25",
  slug: "decision-log-module-adoption",
  title: "Adopt the Decision Log module",
  area: "infra",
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

Shipped inside `@vortex-os/base`; not published on its own. Install `@vortex-os/base` and import this module through its namespace:

```ts
import { decisionLog } from "@vortex-os/base";
```

The examples above import from the workspace name `@vortex-os/decision-log`, which resolves only inside this repository.
