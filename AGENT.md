---
type: agent-entry
version: 0.1.0
created: 2026-05-24
updated: 2026-05-25
status: active
---

# VortEX — Multi-Agent Personal AI Work OS

> A vortex absorbing context, an executable runtime running it through agents.

This is the unified entry point for all agents (Claude Code, Codex CLI, Cursor). Per-agent files (`CLAUDE.md`, `CODEX.md`, `.cursorrules`) route here. Detailed rules and module-specific docs are loaded on demand — see the loading chain below to find what the current task requires.

## Loading Chain

Read only what the current task needs. Do not preload everything.

| When you need to... | Read |
|---|---|
| **First session in a fresh instance** | If `data/_memory/user_profile.md` is missing, this is a fresh-cloned instance. Recommend the user run `/vortex init` first — it creates a user profile memory and today's first worklog. Hubs are **not** seeded; they grow organically once 3+ categories accumulate on the same topic (per `data/README.md` definition of `_HUB-<topic>.md`). `init` also scans `$HOME` for common note-folder locations and surfaces a `/vortex import` hint if any are found. See `plugins/session-rituals/README.md` for the call shape. |
| **The user references earlier work** ("didn't we do this before?", "how did we handle X?", or a topic echoing a past one) | Run `/recall <the reference>` and weave a confident hit into your reply — see "Ambient recall" below |
| Find your way around the repo | This file, "Layout" section below |
| Know which agent reads what | This file, "Agent Routing" section below |
| See current phase and what's next | `docs/roadmap.md` |
| Decide which modules an instance should enable | `docs/roadmap.md` "Adoption — pick the subset you need" |
| Add a new module | `docs/development.md` (Adding a module) |
| Evaluate if a module is ready to split | `docs/architecture.md` |
| Understand `data/` layout, meta `_`-prefix convention, or `_memory/` frontmatter standard | `docs/architecture.md` (Instance `data/` conventions + Memory conventions) |
| Use `@vortex-os/core` utilities | `core/README.md` and `docs/development.md` |
| Work inside an existing module | That module's own `README.md` first; this file only for cross-module context |
| Run builds, type checks, tests | This file, "Quick Start" section below |

All modules and plugins are optional. The shipped set reflects one curator's workflow; trim it freely (delete the folder under `modules/`, remove its workspace entry from `package.json`, rebuild).

## Layout

```
vortex/
├── AGENT.md                            this file — entry point
├── README.md                           human-facing overview
├── CLAUDE.md  CODEX.md  GEMINI.md  .cursorrules   per-agent routers
├── docs/                               detailed docs (loaded on demand)
│   ├── architecture.md                 module discipline, dependency rules
│   ├── development.md                  stack, commands, module authoring
│   └── roadmap.md                      phases, planned modules, design principles
├── core/                               shared library (@vortex-os/core)
├── modules/                            pluggable feature modules
├── plugins/                            external plugin integration
├── data/                               instance content (Phase 7+, instance repo only; meta dirs `_`-prefixed)
└── .agent/  .claude/  .codex/  .cursor/    agent configuration
```

## Agent Routing

| Agent | Entry | Shared config | Dedicated config |
|---|---|---|---|
| Claude Code | `CLAUDE.md` → `AGENT.md` | `.agent/` | `.claude/` |
| Codex CLI | `CODEX.md` → `AGENT.md` | `.agent/` | `.codex/` |
| Gemini CLI | `GEMINI.md` → `AGENT.md` | `.agent/` | `.gemini/` |
| Cursor | `.cursorrules` → `AGENT.md` | `.agent/` | `.cursor/` |

Per-agent files contain only agent-specific supplements. System-wide rules belong in this file or `docs/`.

## Ambient recall (default behavior)

When the user references earlier work — "didn't we do this before?", "how did we handle X?", or starts something that echoes a past topic — and `/recall` is available (the `memory-extended` add-on is enabled and its index is built), **run `/recall <the thing they're referencing>` and, if a confident hit comes back, weave it into your reply in one sentence** ("you did — *<name>*, on *<date>*; reuse it?"). One nudge, not a list. If the user waves it off, drop it and don't re-surface that memory again this session. *Don't be naggy.*

This is the **default, guidance-driven** surface — zero per-turn cost, because you call recall only when the conversation warrants it (you are the gate). The gate logic (score threshold, session dedup, decline backpressure) is encoded in `proactive-curator`'s `AmbientRecaller` for hosts that opt into a fully automatic surface — a `UserPromptSubmit` hook backed by a warm-embedder daemon. Full rationale + the opt-in path: `docs/proactive-curator-design.md` → "Ambient recall (memory-extended connection)".

## Current Phase

Phases 0 through 7i delivered `core/` plus 12 modules and the first plugin; the 7n follow-up cycle hardened the framework for template release. **Phase 10** (1st-release milestone) shipped — `@vortex-os/base@0.2.1` aggregate + the `proactive-curator` module on npm. **Phase 11** (memory-extended cluster) shipped too — `@vortex-os/memory-extended@0.5.0` with all five namespaces (sqlite, vector, recall, sessionArchive, consolidate); see `docs/memory-extended-design.md`. Next: **Phase 12** (development-toolkit cluster) and an embedder-quality upgrade (`bge-m3` via a remote GPU `EmbedFn`). Full timeline in `docs/roadmap.md`.

## Quick Start

From the repository root:

```
npm install            install all workspace dependencies
npm run build          build every workspace
npm run typecheck      type-check every workspace
```

For deeper development guidance, load `docs/development.md`.
