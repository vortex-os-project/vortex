# @vortex-os/runbooks

Runbook store. Flat directory of incident-response and maintenance procedures, with filters by status/tag/incident-type and a "stale by last-tested" helper for periodic reverification reminders.

## Scope

A runbook is a procedure you run when an incident happens or when periodic maintenance is due. The thing that makes this worth being a module (rather than plain data) is **`last_tested`** — runbooks rot when they're not exercised, and the store has to be able to answer "which procedures are overdue for a dry-run?"

The store does not own scheduling or notifications. It surfaces the data; the host decides what to do with it.

## Layout

```
<rootDir>/
  network-outage-response.md
  service-restart-procedure.md
  ...
  README.md         (ignored by the store)
  _INDEX.md         (ignored by the store)
```

Flat. No date prefix in filenames — runbooks are named for what they do, not when they were written.

## Frontmatter

```yaml
---
type: runbook
status: active            # active | draft | archived
privacy: internal         # public | internal | personal
last_tested: 2026-04-19   # ISO date of last end-to-end verification
incident-type: network-outage  # free-form category
tags: [runbook, network, ops]
related:
  - "[[example-incident]]"
---
```

Only `type: runbook` is required for the store to surface the entry.

## API

```ts
import { RunbookStore } from "@vortex-os/runbooks";

const store = new RunbookStore("/path/to/runbooks");

await store.list();                                  // all entries, slug-ascending
await store.get("service-restart-procedure");        // one entry by slug
await store.filter({ status: "active" });            // active only
await store.filter({ tag: "ops" });                  // tag intersection
await store.filter({ incidentType: "network-outage" });

// Operational: which runbooks haven't been verified in N days?
await store.getStaleByLastTested(90);                // overdue >90 days
```

Entries without a `last_tested` field are treated as "never tested" and are always returned by `getStaleByLastTested` — this is intentional, since an unverified runbook is the most overdue runbook of all.

## Verification

```
npm run verify --workspace=@vortex-os/runbooks
```

Parses every entry, reports active/draft/archived counts, demonstrates `filter`, `get`, and `getStaleByLastTested(0)` (returns everything). Safe on an empty store.


## Install

Shipped inside `@vortex-os/base`; not published on its own. Install `@vortex-os/base` and import this module through its namespace:

```ts
import { runbooks } from "@vortex-os/base";
```

The examples above import from the workspace name `@vortex-os/runbooks`, which resolves only inside this repository.
