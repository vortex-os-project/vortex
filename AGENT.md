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
| Find your way around the repo | This file, "Layout" section below |
| Know which agent reads what | This file, "Agent Routing" section below |
| See current phase and what's next | `docs/roadmap.md` |
| Add a new module | `docs/development.md` (Adding a module) |
| Evaluate if a module is ready to split | `docs/architecture.md` |
| Understand `data/` layout, meta `_`-prefix convention, or `_memory/` frontmatter standard | `docs/architecture.md` (Instance `data/` conventions + Memory conventions) |
| Use `@vortex-os/core` utilities | `core/README.md` and `docs/development.md` |
| Work inside an existing module | That module's own `README.md` first; this file only for cross-module context |
| Run builds, type checks, tests | This file, "Quick Start" section below |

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

## Current Phase

Phase 7i (`modules/link-rewriter` rewriter API) is the last numbered framework phase completed (2026-05-25). Phases 0–7i delivered `core/` plus 12 modules and the first plugin; instance-side migration patterns (redirections, content reshaping) are documented as a reference case in `docs/roadmap.md` rather than as framework phases. Next: **Phase 8** — `modules/memory-extended` (multi-layer memory backends; SQLite/Vector candidates). Full timeline in `docs/roadmap.md`.

## Quick Start

From the repository root:

```
npm install            install all workspace dependencies
npm run build          build every workspace
npm run typecheck      type-check every workspace
```

For deeper development guidance, load `docs/development.md`.
