# Architecture — Module Discipline

> Detailed module structure, dependency rules, and split procedure.
> Load this document when adding a module or evaluating whether a module is ready to split into its own repository.

## Monorepo-first, split-when-ready

VortEX stays a single repository through Phase 9. Individual modules graduate into their own public repositories at Phase 10. Each module must be authored as if it were already split.

## Per-module structure

Every `modules/<name>/` must be self-contained:

```
modules/<name>/
├── README.md            standalone description (assumes no knowledge of VortEX)
├── .claude-plugin/      marketplace.json + plugin.json (if Claude Code plugin)
│   ├── marketplace.json
│   └── plugin.json
├── package.json         bin/exports declaration (if npm-distributable)
├── src/                 implementation
└── ...
```

## Dependency rules

- A module may depend on `vortex-core` (the only shared API surface).
- A module **must not** import from another module directly. Inter-module communication goes through `vortex-core` interfaces or events.
- A module **must not** depend on the surrounding `vortex/` directory layout or on `data/` content. It must work when extracted in isolation.

## Distribution depths (post-Phase 10)

| Depth | Mechanism | Use case |
|---|---|---|
| Plugin only | `/plugin marketplace add` + `/plugin install` | Claude Code users adopting a single module |
| Library | `npm install <module>` | Developers integrating into their own code |
| Source fork | `git clone <module-repo>` | Full customization with upstream sync responsibility |

## Phase 10 split procedure

When a module graduates, extract with `git subtree split --prefix=modules/<name> -b <name>-split` to preserve history, then push to a new public repository. The original `modules/<name>/` in this monorepo is then either replaced with a thin `package.json` dependency or kept frozen as documentation.

## Acceptance test for "ready to split"

A module is split-ready when its `README.md` makes sense to a reader who has never seen the rest of VortEX, and the only intra-workspace imports remaining are from `vortex-core`.

## Multi-layer memory architecture

Agent memory is not a single thing — it spans multiple file layers in different formats. Each layer is handled by a dedicated module so any combination can be enabled and any single layer can be swapped without affecting the others.

### Layer overview

| Module | Layer | Format | Status |
|---|---|---|---|
| `memory-system` | Curated memory (human-authored or agent-written facts) | Markdown + YAML frontmatter | Implemented |
| `session-archive` | Session transcripts and input history | JSONL | Planned |
| `config-sync` | Static configuration | JSON / TOML | Planned |
| `state-mirror` | Runtime state databases (read-only snapshots) | SQLite (WAL) | Planned |
| `agent-profile` | Per-agent declaration of layers to sync and exclude | Internal | Planned |
| `memory-sqlite` | Fast lookup index derived from `memory-system` | SQLite | Future |
| `memory-vector` | Semantic search index derived from `memory-system` | Vector DB | Future (Phase 8+) |

### Source-of-truth policy

The markdown files in the `memory-system` layer are the **single source of truth** for curated memory. SQLite, vector, and other index modules are **derived**: they are rebuildable from the markdown files and may be deleted and regenerated at any time.

Modules that write back to memory (e.g. an automatic fact-extractor) must write through the `memory-system` markdown layer. They must not mutate derived indexes directly. This keeps text — the most portable and human-editable format — as the durable representation, and lets the index system be replaced without data loss.

### Layer separation rules

1. Each layer module owns exactly one format.
2. A module may **consume** another layer's data (e.g. `memory-sqlite` reads from `memory-system`) but never mutates it.
3. Cross-layer orchestration — which layers to sync, which to exclude, how to resolve conflicts — belongs in `agent-profile`, not in any single layer module.
4. Layers containing secrets (e.g. `~/.claude/.credentials.json`) are declared by their handling module and excluded from sync by default. `agent-profile` may not override this without an explicit opt-in flag.
