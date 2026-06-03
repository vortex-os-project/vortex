---
type: decision-log
status: active
privacy: internal
created: 2026-05-26
updated: 2026-05-26
area: <module-name | architecture | ops | content>
tags: [decision]
related: []
---

<!--
Decision skeleton for @vortex-os/decision-log.

VortEX convention location: data/decision-log/YYYY-MM-DD-<slug>.md
  · The module README's `<rootDir>` = data/decision-log/ (VortEX instance default)
  · The module itself works with any rootDir; this convention is settled on the instance side
  · flat layout — no nested directories
  · slug: kebab-case, short and clear. e.g. "memory-store-list-filter-_index"
  · `renderTemplate({date, slug, title, area?, tags?})` generates this template

Frontmatter:
  · type: decision-log  (required — must match the module schema; the module's verify rejects other values)
  · area: which subsystem the decision affects
  · status: active | superseded | reverted
  · related: links to prior or successor decisions
-->

# Title of the decision

## Context

What was the situation that forced a choice. What constraints applied. What was already known and ruled out.

## Decision

The chosen direction, stated as a complete sentence. Be specific — file paths, function names, config keys.

## Alternatives considered

Brief one-line each, with the reason they were not chosen.

- **Alternative A** — rejected because …
- **Alternative B** — rejected because …

## Consequences

What this enables, what it forecloses, what monitoring is needed if the decision turns out wrong.

## Follow-ups

- [ ] Concrete tasks that fall out of this decision.

## Revisit triggers

When should this decision be re-evaluated? (e.g. "if instance count exceeds 3", "if scan time exceeds 30s")
