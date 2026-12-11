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

Optional frontmatter (control how the memory loads at session start):
  · scope: always   — always-on rule: full body injected every session (keep it small + short).
                      Omit for the default on-demand tier (only the index one-liner loads; body read when relevant).
  · roles: [main]   — with scope: always, the roles the rule is for (lowercase letters, digits, `-`, 1-30 chars).
                      Where VORTEX_ROLE names another role, the body is left out of the always-on bundle and named
                      on its `Role:` line (when that line fits). Omit for every role. VORTEX_ROLE unset = main, which ignores `roles:`.
  · load_policy     — for on-demand memories, whether they surface in the session-start action-trigger
                      catalog (compact `slug — description` hints): action-trigger = include, topic = exclude.
                      Omit to use the type default (feedback → include; user/project/reference → exclude).
                      Ignored when scope: always (always-on rules are never also listed as hints).

The body is free-form, but for feedback·project memories the skeleton below is recommended —
a 4-part "rule/fact → Why → How to apply → Related" structure makes it easier for you or
another agent to trace the basis for a judgment later.
-->

The rule (or fact) in one or two sentences.

**Why:** The reason this was made into a memory — the incident, the strong preference, or the constraint that motivated it.

**How to apply:** When and where this kicks in. Triggers, scope, edge cases.

Related: [[related-memory-1]] · [[related-memory-2]]
