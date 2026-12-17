# Phase 10 — Split Plan (1st-release milestone)

> **Historical plan.** Written before the first npm release and not kept current. The add-ons did not move to separate repositories: they live in this monorepo under `modules/` and are published from it. The published set is `@vortex-os/base` plus four optional add-ons: `@vortex-os/memory-extended`, `@vortex-os/ontos`, `@vortex-os/computer-use` and `@vortex-os/code-map`. For the current state see `docs/STATUS.md` and `CHANGELOG.md`.

> Design reference for **Phase 10** (1st-release milestone). Captures the **capability-cluster** packaging shape that the operator settled on after the initial per-workspace experiment.
>
> Loaded only when planning or starting Phase 10. Routine framework work does not need this.

## Revision history

- **2026-05-27 (v2 — current)** — Reshaped to capability-cluster packaging after the per-workspace experiment. Reason: per-workspace splitting (12 repos) was too fine-grained for a single-operator project, and most modules have no standalone value (they are framework foundation that downstream packages re-export). Industry shape (VSCode extensions, Obsidian plugins, Vim plugins, Claude Code marketplace) is "base framework + capability add-ons" — that is the model adopted here.
- **2026-05-27 (v1)** — Per-workspace split (12 publishable units) authored. `@vortex-os/core@0.1.0` published as a trial run. Trial publish to be unpublished within the 72-hour window after the v2 reshape decision; learnings preserved in the operator's TIL.

## Packaging shape — capability-cluster

Two layers:

1. **Base framework** — single package. Everything the operator's current notes-vault workflow needs to run as a VortEX instance. Ships as `@vortex-os/base` (working name).
2. **Capability add-ons** — one package per capability cluster that *increases what the agent can do* compared to the base. Each add-on installs alongside the base and the framework auto-detects it; nothing breaks if it is absent.

The user mental model: "install base to run VortEX; install add-on X if you want capability X."

### Base framework contents

Everything currently in the framework monorepo except future capability clusters:

- `core` — frontmatter, privacy, types, ModuleContext
- `slash-commands` — Command, CommandRegistry, runSlash
- `memory-system` — markdown-frontmatter memory layer (the basic shape; the extended layer is an add-on)
- `worklog` — daily work-log store
- `decision-log` — decision-log store
- `runbooks` — runbook store with `last_tested` aging
- `index-generator` — `_INDEX.md` rendering
- `link-rewriter` — wiki-link detect / resolve / check / rewrite
- `data-lint` — directory linter (renamed from `vault-lint` in this revision — "vault" was Obsidian-specific; "data" matches the framework's `data/` directory convention)
- `report-generator` — HTML reports with privacy-marker section filtering
- `ai-coding-pitfalls` — typed catalog of coding pitfall patterns
- `tool-rules` — typed catalog of tool usage rules
- `session-rituals` plugin — `/session-start`, `/reindex`, `/decision`, `/log`, `/vortex`

→ One package. One README. One LICENSE. One CI workflow. Built as a monorepo internally (workspaces stay for development convenience) but **published as one tarball**.

### Capability add-ons

Each add-on is a separate published package and a separate repo. Add-ons cooperate with the base via documented extension points (loadable modules / hook points / slash commands).

| Add-on cluster | Capability it adds | Phase |
|---|---|---|
| `@vortex-os/memory-extended` | Recall and search become semantic + fast at scale. SQLite-derived store + vector index + hybrid retrieval. | Phase 11 (designed in `docs/memory-extended-design.md`) |
| `@vortex-os/vision` | Screen context + visual reasoning. The agent can see what the user is looking at and help with software walkthroughs, game progression, UI debugging. | Phase 14 (under review) |
| `@vortex-os/dev-toolkit` | Vibe-coding, self-QA, CI/CD assistance — agent participates in the development loop with structured quality signals. | Phase 12 |
| (future) `@vortex-os/voice` | Voice in/out — agent listens, speaks, transcribes. | Speculative |
| (future) `@vortex-os/collab` | Multi-operator collaboration on shared instance state. | Speculative |

The capability framing is the contract with future add-on authors: each one must answer the question "what new thing can the user do after installing this?" If the answer is unclear, the candidate is a base improvement, not an add-on.

## Why this shape (vs per-workspace split)

| Concern | Per-workspace (v1) | Capability-cluster (v2) |
|---|---|---|
| `npm install` simplicity | `install @vortex-os/memory-system` pulls core transitively, etc. | `install @vortex-os/base` gets everything. `install @vortex-os/memory-extended` adds the capability. |
| Standalone value of each package | Core / slash-commands / catalogs etc. have near-zero standalone value | Every published package answers a clear user question. |
| Maintenance overhead (single operator) | 12 repos, 12 READMEs, 12 LICENSEs, 12 CI | 2-5 repos at any given time (base + active add-ons) |
| Version coordination | Each module independent | Base bumps together; add-on bumps independently |
| Future shape (Phase 11+) | Phase 11/12 modules would mean more independent packages | Phase 11/12 modules slot in as new capability clusters — matches the model |
| Industry alignment | Many micro-packages (left-pad style) | VSCode / Obsidian / Vim / Claude Code marketplace shape |

The trade-off favors capability-cluster for this project's actual constraints: single operator, near-zero current external users, framework foundations with no standalone value, and add-ons that genuinely *change what the agent can do*.

## Migration from v1 trial

The v1 trial (per-workspace) shipped `@vortex-os/core@0.1.0` to the npm registry and created `vortex-os-project/core` on GitHub. To realign on the v2 shape:

1. **`npm unpublish @vortex-os/core@0.1.0`** (within 72-hour window) — operator runs.
2. **`npm unpublish @vortex-os/placeholder@0.0.1`** — scope marker no longer needed once the real base ships. Operator runs.
3. **`vortex-os-project/core` GitHub repo** — delete or archive. Operator runs.
4. **Framework monorepo** — restore `core/` as a local workspace (un-do the v1 cleanup commit's `core/` deletion). Other modules revert from `"@vortex-os/core": "^0.1.0"` to `"@vortex-os/core": "*"`.
5. **Base package authoring** — happens in a subsequent cycle. Adds a root `package.json` field set for npm publish (currently `"private": true`), an aggregating `index.ts` that re-exports the workspaces, and a publish workflow. The base package keeps the internal workspace layout for development; publish bundles into a single tarball.

## Decisions carried forward from v1

- **D3a — MIT license uniform**. Applies to base and every add-on.
- **D4b — GitHub org `vortex-os-project`**. Both base and add-ons live under this org.
- **D2 — npm scope `@vortex-os`**. Owned by operator's personal npm account; no org conversion needed since per-add-on isolation is already provided by individual repos.

## Decisions revised in v2

- **D1 — split unit**. Was "one repo per workspace." Now "one repo per capability cluster" (base = one cluster; each add-on = one cluster).
- **Migration order**. Was 10a `core` → 10b modules → 10c `session-rituals`. Now: 10a (revised) `@vortex-os/base` publish → 10b `@vortex-os/memory-extended` (= Phase 11 production) → 10c `@vortex-os/dev-toolkit` (= Phase 12 production) → 10d `@vortex-os/vision` (= Phase 14 production). Sub-phase numbering becomes per-cluster rather than per-module.

## Open questions (v2)

- **OQ-v2-1** — Base package internal structure: keep the current workspaces folder layout (`core/`, `modules/*/`, `plugins/*/`) and publish via a root aggregator, or flatten into a single `src/` tree? Decision can wait until the first publish attempt — try the aggregator approach first since it preserves the current development ergonomics.
- **OQ-v2-2** — Add-on discovery: how does the base detect that an add-on is installed? Options: peer-dependency check at startup, `require.resolve()` probe, explicit `vortex.config.ts` registration. Decision needed before Phase 11 starts.
- **OQ-v2-3** — Add-on versioning: do add-ons declare a base-package version range they support (`"peerDependencies": { "@vortex-os/base": "^0.1.0" }`)? Yes by default — that is the standard plugin/extension pattern and gives users a clear upgrade signal.
- **OQ-v2-4** — `vortex-modules/` folder convention: per the v1 trial, all split repos clone into `~/Documents/vortex-modules/<name>/`. Under v2 there are far fewer clones (base + 0~3 add-ons typically). The folder can still be the convention or become optional. Decision deferred to actual development of the first add-on.

## Out of scope for Phase 10

- New capability invention. Phase 10 ships the base + the already-designed Phase 11 add-on shape. Phase 12+ new capabilities are authored in their own phases.
- Breaking API changes in the base. Phase 10 publishes the current API surface. Breaking changes wait for `0.2.x` or `1.0.x`.
- Documentation rewrites beyond the base README. Per-module READMEs (already in `modules/*/README.md`) become internal architecture docs of the base package.
