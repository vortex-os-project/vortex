# @vortex-os/runbooks

Runbook store. Flat directory of incident-response and maintenance procedures, with filters by status/tag/incident-type and a "stale by last-tested" helper for periodic reverification reminders.

## Scope

A runbook is a procedure you run when an incident happens or when periodic maintenance is due. The thing that makes this worth being a module (rather than plain data) is **`last_tested`** — runbooks rot when they're not exercised, and the store has to be able to answer "which procedures are overdue for a dry-run?"

The store does not own scheduling or notifications. It surfaces the data; the host decides what to do with it.

## Layout

```
<rootDir>/
  60대역-순단-대응.md
  K3s-노드-재부팅-절차.md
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
incident-type: 네트워크-순단  # free-form category
tags: [runbook, 60대역, 순단]
related:
  - "[[V01랙-60대역-순단]]"
---
```

Only `type: runbook` is required for the store to surface the entry.

## API

```ts
import { RunbookStore } from "@vortex-os/runbooks";

const store = new RunbookStore("/path/to/runbooks");

await store.list();                                  // all entries, slug-ascending
await store.get("K3s-노드-재부팅-절차");             // one entry by slug
await store.filter({ status: "active" });            // active only
await store.filter({ tag: "k3s" });                  // tag intersection
await store.filter({ incidentType: "네트워크-순단" });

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

```bash
npm install @vortex-os/runbooks
```

> 2026-05-25 현재 npm registry에는 `@vortex-os/placeholder@0.0.1` 한 패키지만 publish된 상태입니다 (scope 점유 marker). 본 패키지의 본격 publish는 Phase 10 시점에 진행됩니다. 그 전까지는 framework monorepo 워크스페이스로 사용합니다.
>
> As of 2026-05-25, only `@vortex-os/placeholder@0.0.1` is on the npm registry (scope marker). This package will be published from Phase 10 onward; until then it is used as a workspace inside the framework monorepo.

framework 저장소를 Claude Code plugin marketplace로 등록하면 단독 설치도 가능합니다 (Phase 10부터):

```
/plugin marketplace add https://github.com/dydan77/vortex
/plugin install @vortex-os/runbooks
```
