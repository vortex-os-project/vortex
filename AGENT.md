---
type: agent-entry
version: 0.0.1
created: 2026-05-24
updated: 2026-05-25
status: bootstrap
---

# VortEX — Multi-Agent Personal AI Work OS

> A vortex absorbing context, an executable runtime running it through agents.

`AGENT.md` is the unified entry point for all agents (Claude Code, Codex CLI, Cursor, etc). Every agent reads this file first when starting work in VortEX. Per-agent files (`CLAUDE.md`, `CODEX.md`, `.cursorrules`) route here and add only agent-specific supplements.

## Layout

```
vortex/
├── AGENT.md                            unified entry point
├── CLAUDE.md  CODEX.md  .cursorrules   per-agent routers
├── README.md                           project overview (human-facing)
├── .agent/                             shared agent config
├── .claude/  .codex/  .cursor/         per-agent config
├── core/                               shared logic
├── modules/                            pluggable feature modules
├── plugins/                            external plugin integration
└── data/                               vault content (Phase 7+)
```

## Agent Routing

| Agent | Entry | Shared | Dedicated |
|---|---|---|---|
| Claude Code | `CLAUDE.md` → `AGENT.md` | `.agent/` | `.claude/` |
| Codex CLI | `CODEX.md` → `AGENT.md` | `.agent/` | `.codex/` |
| Cursor | `.cursorrules` → `AGENT.md` | `.agent/` | `.cursor/` |

Per-agent files refer to `AGENT.md` as SoT and keep their own rules minimal.

## Module System

VortEX prizes module separability and shareability. Each `modules/<name>/` should be extractable into a standalone GitHub repository.

### Planned modules (Phase 2-6)

- `modules/slash-commands/` — user slash commands.
- `modules/memory-system/` — two-layer memory.
- `modules/vault-lint/` — vault lint.
- `modules/ai-coding-pitfalls/` — AI coding pitfalls guide.
- `modules/tool-rules/` — agent tool rules.
- `modules/report-generator/` — report generator (md → html/docx/pdf).

### Plugins (Phase 8+)

- `modules/memory-extended/` — optional SQLite/Vector backend.
- `modules/programming-toolkit/`, `qa-pipeline/`, `cicd-integration/`, `auto-merge/`.

## Module Discipline

VortEX uses **monorepo-first, split-when-ready**. The repository stays a single tree through Phase 9; individual modules graduate into their own public repositories at Phase 10. Each module must be authored as if it were already split.

### Per-module structure

Every `modules/<name>/` must be self-contained:

```
modules/<name>/
├── README.md            standalone description (assumes no knowledge of vortex)
├── .claude-plugin/      marketplace.json + plugin.json (if Claude Code plugin)
│   ├── marketplace.json
│   └── plugin.json
├── package.json         bin/exports declaration (if npm-distributable)
├── src/                 implementation
└── ...
```

### Dependency rules

- A module may depend on `core/` (the only shared API surface).
- A module **must not** import from another module directly. Inter-module communication goes through `core/` interfaces or events.
- A module **must not** depend on the surrounding `vortex/` directory layout or on `data/` content. It must work when extracted in isolation.

### Distribution depths (post-Phase 10)

| Depth | Mechanism | Use case |
|---|---|---|
| Plugin only | `/plugin marketplace add` + `/plugin install` | Claude Code users adopting a single module |
| Library | `npm install <module>` | Developers integrating into their own code |
| Source fork | `git clone <module-repo>` | Full customization with upstream sync responsibility |

### Phase 10 split procedure

When a module graduates, extract with `git subtree split --prefix=modules/<name> -b <name>-split` to preserve history, then push to a new public repository. The original `modules/<name>/` in this monorepo is then either replaced with a thin `package.json` dependency or kept frozen as documentation.

### Acceptance test for "ready to split"

A module is split-ready when its `README.md` makes sense to a reader who has never seen the rest of VortEX, and the only `from vortex` imports left are from `core/`.

## Current Phase

**Phase 0 — Bootstrap.** Completed 2026-05-24.

- [x] Directory layout.
- [x] Entry files (AGENT.md, CLAUDE.md, CODEX.md, .cursorrules, README.md).
- [x] `.gitignore`.
- [x] git init + first commit (`65431d9`).
- [x] GitHub private repo wired ([dydan77/vortex](https://github.com/dydan77/vortex)).

Next: Phase 1 — `core/` + full implementation of the unified entry point.

## Roadmap

| Phase | Content | Est. |
|---|---|---|
| **0** | Bootstrap | 1-2h |
| 1 | `core/` + AGENT.md full implementation | 2-4h |
| 2 | `modules/slash-commands` | 2h |
| 3 | `modules/memory-system` | 2-4h |
| 4 | `modules/vault-lint` | 2h |
| 5 | `modules/ai-coding-pitfalls` + `tool-rules` | 2h |
| 6 | `modules/report-generator` | 4h |
| 7 | `data/` + gradual migration | gradual |
| 8 | `modules/memory-extended` (optional SQLite/Vector) | 4h |
| 9 | `programming-toolkit` + `qa-pipeline` + `cicd-integration` + `auto-merge` | per-cycle |
| 10 | Split into per-module repositories | gradual |

## Design Principles

1. **Modular & shareable** — each module must be independently extractable.
2. **Agent-neutral** — every agent uses the same SoT.
3. **Human readability first** — automation is secondary; preserve direct markdown editability.
4. **Gradual migration** — keep existing systems intact; migrate into `data/` incrementally.
5. **Three-tier privacy** — public/internal/personal frontmatter for automatic filtering.
