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

- A module may depend on `@vortex-os/core` (the only shared API surface).
- A module **must not** import from another module directly. Inter-module communication goes through `@vortex-os/core` interfaces or events.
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

A module is split-ready when its `README.md` makes sense to a reader who has never seen the rest of VortEX, and the only intra-workspace imports remaining are from `@vortex-os/core`.

## Framework ↔ Instance update flow

The framework repo (`dydan77/vortex`) is a GitHub Template. Instances (`dydan77/vortex-instance` and any future siblings) are created from this template and have **no shared git history** with it. Updates do not flow automatically in either direction.

### Forward flow — framework to instance (well-supported)

1. Develop in the framework repo, commit, push.
2. In the instance: `git fetch upstream && git cherry-pick <commit>`.
3. Rebuild and verify; commit conflict resolutions if any.

This is the path taken for every framework change (new modules, bug fixes, schema updates).

### Reverse flow — instance discoveries to framework (manual)

Sometimes an instance produces something that turns out to be generic — useful in any instance. Examples encountered so far:

- A `scripts/verify-*.mjs` validator written ad-hoc in the instance.
- A `MemoryFrontmatter` schema mismatch discovered while migrating real data.

For each candidate, follow this loop:

1. **Notice** — when adding a file outside `data/`, ask: "would another instance also want this exact thing?" If yes, it is a candidate.
2. **Promote** — write the same change in the framework repo (cleaning up any instance-specific paths or assumptions), commit, push.
3. **Backport to the originating instance** — replace the local ad-hoc copy with a `git fetch upstream && git cherry-pick` of the framework commit so the instance and framework agree on a single source.
4. **Notify other instances** — they will pick up the change on their next cherry-pick cycle.

Until this loop runs, the framework lags behind the instance and other instances do not benefit.

### Why no automation yet

Two reasons. First, "is this generic?" is a judgment call — automation that promotes everything would pull instance-specific noise into the framework. Second, the architectural fix is **Phase 10** itself: once each module is a published npm package, instances consume them as dependencies and the reverse-flow problem dissolves (instances have no framework code to promote because they never held a copy).

### Linting candidates (planned)

`@vortex-os/vault-lint` may eventually add a rule that flags changes to instance files outside `data/` and prompts the operator to consider framework promotion. This would catch missed reverse-flow opportunities at commit time rather than after the fact.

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
