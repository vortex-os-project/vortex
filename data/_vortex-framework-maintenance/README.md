---
type: index
status: active
privacy: internal
updated: 2026-05-25
tags: [meta, framework-maintenance, ai-agent-context]
---

# VortEX Framework Maintenance Area

This directory exists for **one purpose**: keeping the framework itself coherent over time as you (and any AI agent you delegate to) extend, fix, and re-architect it.

## What lives here

**Maintenance notes** for the operator of a VortEX instance who also maintains the underlying framework. Two audiences:

| Audience | Reads | Goal |
|---|---|---|
| **VortEX user** (installs `@vortex-os/base` from npm) | The package `README.md` and the instance's `AI-RULES.md` | Use VortEX confidently. |
| **VortEX maintainer** (you, or an AI you delegate to) | The above **plus this directory** | Add a module, fix a bug, propose a redesign — all without drifting from the framework's philosophy. |

## What does *not* live here

- Content notes. Use the appropriate `data/<category>/` directory.
- Module READMEs. Each module documents its own API; this directory documents *the framework as a system*.
- Per-instance operational secrets. Use `data/secrets/`.

## Convention

The framework repository ships **this README only** (`vortex init` does not create this folder). A maintainer fills it with its own maintenance documents — typically a small set of focused files like:

```
00-overview.md           VortEX philosophy and intent.
01-module-vs-plugin.md   When to make a new module vs plugin vs data-only category.
02-design-principles.md  The hard-won rules behind structural decisions.
03-workflow-migration.md Vault → instance content migration recipe.
04-workflow-rewriter.md  link-rewriter detector→rewriter loop.
05-ai-agent-guide.md     What an AI agent should read before touching framework code.
06-known-pitfalls.md     Anti-patterns this instance has hit and how it recovered.
```

Numbers are advisory — split, merge, or rename as the maintainer prefers. The point is that the maintenance context is **one directory away** from any agent that needs to consult it, rather than spread across commits and chat history.

## Privacy and visibility

`privacy: internal` by default. These are working notes — not secret, but not part of the public-facing framework either. Promote any of them to the framework's `docs/` directory if they become general-purpose enough to help all VortEX users.

## When to update

- Right after a framework change that surprised you — the surprise often surfaces an unwritten rule worth capturing.
- After resolving a class of incidents (multiple parser bugs, multiple migration mishaps, etc.) — the second occurrence is the cheap moment to write it down.
- Before delegating a maintenance task to an AI — confirm the relevant page is current; otherwise the AI re-derives reasoning you already have.
