---
name: Natural-language label
description: One-line summary surfaced in MEMORY.md
type: feedback
---

<!--
Memory skeleton for @vortex-os/memory-system.

VortEX convention location: data/_memory/<type>_<topic>.md
  · The module README's `<dir>` = data/_memory/ (VortEX instance default)
  · The module itself works with any dir; this convention is settled on the instance side
  · filename: snake_case, ASCII
  · type prefix: user | feedback | project | reference  (built-in MemoryType)
  · An instance can extend with its own union, e.g. infra·work (see architecture.md)

Frontmatter (3 top-level fields required by verify.mjs):
  · name        — rendered as link label in MEMORY.md (natural language OK, any language)
  · description — one-liner surfaced in the index entry
  · type        — top-level, NOT nested under metadata

The body is free-form, but for feedback·project memories the skeleton below is recommended —
a 4-part "rule/fact → Why → How to apply → Related" structure makes it easier for you or
another agent to trace the basis for a judgment later.
-->

The rule (or fact) in one or two sentences.

**Why:** The reason this was made into a memory — the incident, the strong preference, or the constraint that motivated it.

**How to apply:** When and where this kicks in. Triggers, scope, edge cases.

Related: [[related-memory-1]] · [[related-memory-2]]
