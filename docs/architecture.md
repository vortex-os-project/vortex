# Architecture — Module Discipline

> **Historical design note.** Written before the npm packaging settled. The per-module split and the Claude Code plugin-marketplace distribution described here were not adopted: the framework ships as `@vortex-os/base` plus separately published add-ons (see `README.md` and `docs/STATUS.md`). The module-discipline and dependency rules still apply.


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

The framework repo (`vortex-os-project/vortex`) is a GitHub Template. Instances (an instance repo created from this template, and any future siblings) are created from this template and have **no shared git history** with it. Updates do not flow automatically in either direction.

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

`@vortex-os/data-lint` may eventually add a rule that flags changes to instance files outside `data/` and prompts the operator to consider framework promotion. This would catch missed reverse-flow opportunities at commit time rather than after the fact.

## Proactive-Suggestion-First (UX principle)

Adopted 2026-05-28. VortEX's user-experience principle is that the agent **proposes structure into existence**, rather than the user discovering pre-installed structure on their own.

**Anti-pattern.** A fresh `/vortex init` instance with empty `data/_memory/`, `data/worklog/`, `data/decision-log/`, `data/hubs/`, `data/runbooks/`, `data/inbox/` directories sitting on disk and no prompt for what to do with them. A first-time user — particularly one whose prior LLM usage was chat-only and who has never maintained a documentation habit — closes the terminal. *"Installed the framework, didn't know what to do"* is the most common failure mode of a knowledge-management tool, and it is a tool problem, not a user problem.

**The principle.** The framework starts visibly empty and grows through **agent-initiated proposals the user accepts**. Concretely:

- `/vortex init` creates only what the user explicitly named (profile + today's worklog seeded with the stated focus, or a default focus when none is given). It does **not** pre-seed `_HUB-*` hubs, sample worklogs, category placeholders, or example memories. Empty `.gitkeep` directories exist because modules need them, but they are not the user's signal to start filling things in.
- As a session accumulates content (the live conversation produces an insight; multiple related docs land in the same category; a decision-shaped statement is made), the agent **detects the moment** and proposes the next structural step. Examples:
  - *"This conversation has built up a worth-capturing insight — want me to write it up as `data/work/<topic>.md`?"*
  - *"You now have 5 docs about `<topic>` across worklog and decision-log — make `_HUB-<topic>.md` to cross-link them?"*
  - *"These notes have grown into their own topic — create `data/<topic>/` and organize them there?"*
- **Detection is hybrid.** LLM in-conversation judgment is primary (no threshold needed — the model reads accumulation quality). Count thresholds are the safety net (3 docs = weak signal, 5 docs = strong signal) so quantitative accumulation is never missed. The threshold catches what the LLM misses; the LLM catches what counts miss (quality not quantity).
- The user can always **decline, defer, or counter-propose**. Declined proposals drop, do not repeat next session.

**Two-way effect on adoption.** This principle covers both ends of the user spectrum simultaneously:

- *Chat-only users* (no prior documentation habit) learn — through declining and accepting prompts — that capturing decisions and topics is useful. The framework demonstrates value before requiring effort.
- *Existing documentation users* see — through accepted prompts — that VortEX remembers prior conversations, links accumulating documents, and reduces the chore of keeping a knowledge base tidy. The framework augments an existing habit instead of imposing a new one.

The same principle, the same code path, the same UX — both populations enter at the same level.

**Where this principle lives in the code.**

| Module | Surface |
|---|---|
| `proactive-curator` (forthcoming, **separate from memory-extended**) | In-session detection of capture-worthy moments + hub-auto-curation. Depends only on live LLM context — no `sessionArchive`, no vector store. Ships independently of Phase 11. |
| `session-rituals` | `/session-start` surfaces deferred proposals (e.g. an unfinished hub from last session); ritual prompts during a session are also proposal surfaces. |
| `memory-extended/consolidate` (Phase 11d) | Post-session counterpart — looks across past sessions in `sessionArchive` and proposes memory candidates from accumulated material. Depends on the full Phase 11 stack. |

**Scope — propose the knowledge base, auto-maintain the operational memory.** The propose-don't-write discipline above governs the **knowledge base**: the user's topic documentation (`data/<topic>/`) and hubs. There the agent proposes and the user accepts — it never silently creates or restructures the user's intellectual output. The friction of a "yes/no" prompt is the cost of staying in the loop, and *there* it is intentional.

The **operational memory** is the opposite case and is **auto-maintained, not proposed**: append-only records that make the agent smarter over time but that the user has no reason to curate — the worklog, the decision log, the session-start ritual (pull + missing-worklog backfill + status report), the recall index, the session archive. Asking "may I record this?" for plumbing only trains the user to dismiss prompts; most users never learn *why* the record matters, so demanding the friction suppresses the very value. VortEX therefore writes these **automatically and transparently** (a brief notice or a session-end digest — *show, don't ask*), gated per-behavior by config (`vortex.autoRecord.*`) and fully reversible through git. The dividing line is technical, not arbitrary: **append-only operational logs auto-write; structural or content changes to the knowledge base are proposed.** `git push` is never automatic.

Module designs reference this section rather than restating the principle. Code-side conventions for authoring under this principle live in `docs/development.md` ("Authoring under Proactive-Suggestion-First").

## Multi-layer memory architecture

Agent memory is not a single thing — it spans multiple file layers in different formats. The layers are split across two packages by a **base-vs-capability** boundary, so the basic layer ships with every instance while the heavier indexes are opt-in.

- **`memory-system`** — the base memory layer, shipped *inside* `@vortex-os/base`. Curated facts as Markdown + YAML frontmatter; the source of truth. Present in every instance.
- **`memory-extended`** — a separate add-on package (`@vortex-os/memory-extended`, Phase 11) that layers derived indexes and search *on top of* the base. It declares `@vortex-os/base` as a `peerDependency` and exposes its sub-assets as namespaces (`sqlite`, `vector`, `sessionArchive`, `recall`, `consolidate`) — not as separate packages. Optional; nothing breaks if it is absent.

### Layer overview

| Layer | Format | Package | Status |
|---|---|---|---|
| Curated memory (`memory-system`) | Markdown + YAML frontmatter | `@vortex-os/base` | Implemented |
| Structured store (`sqlite` namespace, derived — hard filters, fast lookup) | SQLite | `@vortex-os/memory-extended` | Phase 11a |
| Semantic index (`vector` namespace, derived) | in-process brute-force cosine (default; `sqlite-vec`/Qdrant swappable), `multilingual-e5-small` embedder | `@vortex-os/memory-extended` | Phase 11c — shipped |
| Session archive (`sessionArchive` namespace — transcripts, input history) | JSONL + SQLite metadata | `@vortex-os/memory-extended` | Phase 11b |
| Static configuration (`config-sync`) | JSON / TOML | TBD | Planned |
| Runtime state snapshots (`state-mirror`, read-only) | SQLite (WAL) | TBD | Planned |
| Per-agent sync/exclude declaration (`agent-profile`) | Internal | TBD | Planned |

> **`memory-system` ≠ `memory-extended`.** They are different layers, not two names for one thing. `memory-system` is the *basic* layer inside the base package; `memory-extended` is an *add-on* that increases what the agent can recall and search. The add-on peer-depends on the base and never replaces it. Packaging model: `docs/phase-10-split-plan.md` (capability-cluster).

Phase 11 detailed design — per-namespace schema, sub-phase order, and industry-pattern alignment — lives in `docs/memory-extended-design.md`.

### Source-of-truth policy

The markdown files in the `memory-system` layer are the **single source of truth** for curated memory. The `sqlite`, `vector`, and other namespaces in `memory-extended` are **derived**: they are rebuildable from the markdown files and may be deleted and regenerated at any time.

Modules that write back to memory (e.g. an automatic fact-extractor) must write through the `memory-system` markdown layer. They must not mutate derived indexes directly. This keeps text — the most portable and human-editable format — as the durable representation, and lets the index system be replaced without data loss.

### Layer separation rules

1. Each layer module owns exactly one format.
2. A layer may **consume** another layer's data (e.g. `memory-extended`'s `sqlite` namespace reads from `memory-system`) but never mutates it.
3. Cross-layer orchestration — which layers to sync, which to exclude, how to resolve conflicts — belongs in `agent-profile`, not in any single layer module.
4. Layers containing secrets (e.g. `~/.claude/.credentials.json`) are declared by their handling module and excluded from sync by default. `agent-profile` may not override this without an explicit opt-in flag.

## Instance `data/` directory conventions

The instance repo's `data/` directory is organized into two kinds of areas — **meta directories** (operational artifacts about how the instance is run) and **content directories** (the actual material the operator works with). Meta directories carry a leading underscore so the visual distinction is immediate. Per Design Principle #10 (see `roadmap.md`).

### Meta directories (all `_`-prefixed)

| Directory | Purpose | Owner |
|---|---|---|
| `_memory` | Curated persistent memories. `MEMORY.md` is generated; `_INDEX.md` is a human-curated companion. | `@vortex-os/base` (`memory-system`) |
| `_templates` | Shared templates (worklog frontmatter, decision-log template, sharing-artifact skeletons, etc.). | data-only |
| `_shared-output` | Compiled outputs prepared for sharing (reports, briefs). Per-cycle scratch. | data-only |
| `_vortex-framework-maintenance` | Maintenance manuals so any future agent can continue framework evolution in the same direction. | data-only |
| `_meta` | Other meta material that does not fit one of the above. | data-only |

The exact set of content directories (`worklog`, `decision-log`, `runbooks`, `hubs`, `projects`, `reference`, `reports`, `inbox`, ...) is **instance-specific** — each instance shapes this layer to match the source material being brought in. Directories that have a module owner (`worklog`, `decision-log`, `runbooks`) follow that module's storage schema; the rest are data-only and are traversed by tooling such as `link-rewriter` and `index-generator`.

Instances may keep their own running log of migration sub-phases, content reshaping rounds, and link-health measurements in a separate document (e.g. `docs/instance-cycle-log.md`). The framework does not prescribe a format for that; it is purely an instance artifact.

## Memory conventions (`_memory/`)

If an instance uses the `memory-system` module, it reads `data/_memory/*.md` and produces `MEMORY.md`. Each memory file must declare three top-level frontmatter fields:

```yaml
---
name: Natural-language label       # rendered as the link label in MEMORY.md
description: One-line summary      # surfaces in the index entry
type: <user|feedback|project|reference>
scope: always                      # optional — `always` injects the full body every session (always-on tier); omit for on-demand
load_policy: action-trigger        # optional — `action-trigger` surfaces the description in the session-start catalog, `topic` excludes it; overrides the type default
---
```

- `scope` and `load_policy` are optional tier controls. `scope: always` loads the memory's full body every session; without it the memory is on-demand. For on-demand memories, `load_policy` overrides the `type`-based default for the session-start action-trigger catalog (`action-trigger` includes the one-line hint, `topic` excludes it). See [memory-tiers-design.md](./memory-tiers-design.md) for the tiering and classifier rules.
- `type` is top-level — not nested under `metadata`. `verify.mjs` checks `frontmatter.type` directly. Instances may extend the set (e.g. add `infra`, `work`) by typing their own `MemoryType` union; the built-in module accepts any string. `data-lint`'s `memory-frontmatter` rule (run by `vortex doctor`) enforces this — top-level `type`, no `metadata.type`, not the generic `note`.
- `name` is a natural-language label, not a kebab-case slug. The filename carries the slug (snake_case); the `name` field carries the display label and may be in any language.
- Two files in `_memory/` are excluded from the memory set by `MemoryStore.list()`: `MEMORY.md` (generated index) and `_INDEX.md` (Obsidian-friendly manual index). Both are derived views of the memory directory, not memories themselves.

When promoting a memory from `feedback_*` to `project_*` or vice versa, prefer **retire-then-recreate** over rename — the old slug may already be referenced from wiki-links elsewhere in the instance content.
