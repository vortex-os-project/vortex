# Phase 10 — Split Plan (1st-release milestone)

> Design reference for **Phase 10** (per-module repo split + first `@vortex-os/*` npm publish). Captured before splitting so the executing cycle has a stable target to build against. Not a spec — design choices made during execution may revise this document.
>
> Loaded only when planning or starting Phase 10. Routine framework work does not need this.

## Why split at all

The monorepo has served the construction phase well: a single `npm install` covers all workspaces, cross-references resolve through `package.json` `workspaces: ["core", "modules/*", "plugins/*"]`, and adding a new module is a one-folder change. Phase 10 changes the audience.

| Limit of staying monorepo | Becomes a problem when... |
|---|---|
| One repo URL, one license | A consumer wants just `@vortex-os/memory-system` for their own AI tool; they currently must clone the entire framework. |
| Module versioning bound to monorepo cadence | Every module rides the same version line even when only `link-rewriter` changed. |
| Coupled CI / release | A bug fix in one module forces a release of all twelve. |
| Discoverability tied to GitHub repo URL | npm registry lookups (`npm view @vortex-os/core`) cannot surface a module-specific README, just the monorepo's. |

Splitting addresses all four. The framework repo (`dydan77/vortex`) remains the **integration template** — a place to develop new modules and a baseline instance source. Once a module reaches `0.x.y` stability it is split into its own repo and published independently.

## Current state — workspace inventory (12 publishable units)

From `package.json` `workspaces` glob (`core`, `modules/*`, `plugins/*`), as of 2026-05-27:

| # | Path | Package | Role | Direct dependencies |
|---|---|---|---|---|
| 1 | `core/` | `@vortex-os/core` | Foundation — types, frontmatter parser, privacy filter, ModuleContext | (none) |
| 2 | `modules/slash-commands/` | `@vortex-os/slash-commands` | Command + CommandRegistry + runSlash | `@vortex-os/core` |
| 3 | `modules/memory-system/` | `@vortex-os/memory-system` | Markdown-frontmatter memory layer | `@vortex-os/core` |
| 4 | `modules/vault-lint/` | `@vortex-os/vault-lint` | Directory linter | `@vortex-os/core` |
| 5 | `modules/ai-coding-pitfalls/` | `@vortex-os/ai-coding-pitfalls` | Typed catalog of coding pitfalls | `@vortex-os/core` |
| 6 | `modules/tool-rules/` | `@vortex-os/tool-rules` | Typed catalog of tool rules | `@vortex-os/core` |
| 7 | `modules/report-generator/` | `@vortex-os/report-generator` | HTML report renderer with privacy filtering | `@vortex-os/core`, `marked` |
| 8 | `modules/til/` | `@vortex-os/til` | Daily work-log store | `@vortex-os/core` |
| 9 | `modules/decision-log/` | `@vortex-os/decision-log` | Decision-Log store + template renderer | `@vortex-os/core` |
| 10 | `modules/index-generator/` | `@vortex-os/index-generator` | `_INDEX.md` rendering | `@vortex-os/core` |
| 11 | `modules/runbooks/` | `@vortex-os/runbooks` | Runbook store with `last_tested` aging | `@vortex-os/core` |
| 12 | `modules/link-rewriter/` | `@vortex-os/link-rewriter` | Wiki-link detect / resolve / check / rewrite | `@vortex-os/core` |
| 13 | `plugins/session-rituals/` | `@vortex-os/session-rituals` | `/session-start`, `/reindex`, `/decision`, `/til`, `/vortex` | `@vortex-os/core`, `@vortex-os/slash-commands`, `@vortex-os/til`, `@vortex-os/decision-log`, `@vortex-os/index-generator`, `@vortex-os/memory-system` |

**Dependency graph**: every module depends only on `core`. The plugin depends on `core` plus the modules it orchestrates. No module depends on another module. This shallow graph is the reason a split is feasible in the first place — there are no cyclic or deep chains to untangle.

## Decision 1 — What is the unit of split?

Two viable shapes:

- **One repo per workspace** (12 repos). Maximum decoupling. Each repo has its own issues, releases, CI. Cost: 12 README files to maintain, 12 license files, 12 CI configs.
- **Cluster repos** (3-4 repos). Group related workspaces (`core` + `slash-commands` in one; all data-shape modules in another; plugins in a third). Lower maintenance overhead. Cost: a consumer who wants just `@vortex-os/memory-system` still pulls cluster-mates as transitive dependencies, and the original goal of independent versioning is partially lost.

**Recommendation**: one repo per workspace. The shallow dependency graph means cluster overhead is the only thing cluster repos buy, and the framework can ship a `setup-all` script that clones the 12 repos as siblings into a workspace folder for contributors who want everything.

## Decision 2 — npm scope `@vortex-os` ownership

**Current state** (as of 2026-05-27): `@vortex-os/placeholder@0.0.1` exists on the npm registry as a scope marker, owned by the operator's personal npm account.

**Options**:
- **D2a. Personal scope** — `@vortex-os` stays owned by the operator's npm user. Simpler. All publishes go through one account.
- **D2b. npm organization** — Create an `vortex-os` npm organization. Multiple maintainers can be added later without account sharing. Required if the project ever has co-maintainers; useful even for solo if it leaves the door open.

**Recommendation**: D2b. Conversion from a personal scope to an organization is supported by npm (`npm org` commands) but cleanest if done before the first real publish. Cost: one organization creation step on npmjs.com.

## Decision 3 — License

`package.json` files currently say `"license": "TBD"`. Phase 10 forces a choice because npm publish requires a real license string.

**Options**:
- **D3a. MIT** — Permissive, widely understood, no patent clause. Default choice for small libraries.
- **D3b. Apache-2.0** — Permissive + explicit patent grant + clear notice requirements. Slightly more friction for consumers but better legal hygiene for anything that might attract corporate use.
- **D3c. ISC / 0BSD / Unlicense** — Even more permissive than MIT. Useful as a signal but functionally indistinguishable from MIT.
- **D3d. Mixed** — `core` and shared infrastructure under one license, plugins under another. Possible but not recommended (consumer confusion).

**Recommendation**: D3a (MIT) uniform across all 12 packages. Lowest friction for consumers, no obligation mismatch with downstream.

## Decision 4 — Repo naming convention

**Options**:
- **D4a. Flat under operator handle** — `dydan77/vortex-core`, `dydan77/vortex-slash-commands`, etc. 13 repos at the same level as `dydan77/vortex` (kept as the template) and `dydan77/vortex-instance` (kept as the operator's instance).
- **D4b. GitHub organization `vortex-os`** — `vortex-os/core`, `vortex-os/slash-commands`, etc. Matches the npm scope, gives a project home page (`github.com/vortex-os`), cleaner separation between project repos and operator-personal repos.
- **D4c. Subdirectory monorepos via GitHub subtree** — keep the monorepo and `git subtree split` each workspace into its own repo. Both sources stay in sync via subtree-pull / subtree-push. Heavyweight; not recommended unless multi-source editing is unavoidable.

**Recommendation**: D4b. The GitHub organization mirrors the npm organization (D2b). Both `github.com/vortex-os` and `npmjs.com/org/vortex-os` become discoverable project homes. The operator's `dydan77/vortex` repo stays as the integration template; `dydan77/vortex-instance` stays as the operator's instance.

## Per-repo skeleton

Each split repo gets the same baseline structure:

```
<repo>/
├── package.json          single-package, not a workspace root
├── tsconfig.json         inlines what `tsconfig.base.json` provided in the monorepo
├── src/                  source (same shape as today)
├── scripts/              verify.mjs, if present
├── dist/                 build output (gitignored, published)
├── README.md             package-specific (current modules/*/README.md, adjusted)
├── LICENSE               MIT (D3a)
├── .gitignore            standard Node + dist + tsbuildinfo
└── .github/
    └── workflows/
        └── ci.yml        npm install + typecheck + build + verify on push/PR
```

Items that come from the monorepo today and must be inlined per repo:
- `tsconfig.base.json` content (no longer extended via relative path)
- `@types/node` and `typescript` dev dependencies (no longer hoisted)
- Build / verify scripts (already per-workspace, just lift to top-level)

## Cross-reference handling

In the monorepo, `modules/memory-system/package.json` says `"@vortex-os/core": "*"` and npm workspaces resolves that to the sibling `core/` folder.

After split, the same `package.json` says `"@vortex-os/core": "^0.1.0"` and npm resolves that to the published registry version. Two transition states:

| State | `package.json` entry | Resolution |
|---|---|---|
| Monorepo (today) | `"@vortex-os/core": "*"` | npm workspaces → sibling folder |
| During split (one repo done, others pending) | `"@vortex-os/core": "^0.1.0"` | npm registry (published) |
| Local development of a split repo | `"@vortex-os/core": "^0.1.0"` | npm link or workspaces if cloned as siblings |

The split is *gradual* per `roadmap.md`. Modules are migrated one at a time. During the transition, the monorepo keeps the workspace entries for the unsplit modules and replaces the entries for split modules with registry version pins.

## Migration order

Recommended order (drives the cross-reference graph correctly):

1. **`@vortex-os/core`** (Phase 10a) — foundation. Must be published first because every other package depends on it. Until `core` is on the registry, no module can be split.
2. **Independent modules in parallel** (Phase 10b) — once `core` is on the registry, the 11 module repos can be split in any order. Recommended next: `slash-commands` (smallest, exercises the cross-reference flow end-to-end on a tiny surface).
3. **`@vortex-os/session-rituals`** (Phase 10c) — last, because it depends on `core`, `slash-commands`, `til`, `decision-log`, `index-generator`, `memory-system`. All must be on the registry first.

Each sub-phase is its own cycle. Recommended cadence: one module split per cycle until the operator has confidence in the workflow, then batches of 2-3 per cycle.

## Per-module split workflow (template — refined when 10a runs)

For module `M`:

1. Create empty repo `vortex-os/M` on GitHub (D4b).
2. `git subtree split --prefix=<path> -b split-M` in the monorepo to extract `M`'s history into a branch.
3. Clone the new empty repo, fetch `split-M` from monorepo, push to new repo `main`.
4. In new repo: add `LICENSE`, expand `tsconfig.json` to include what `tsconfig.base.json` provided, lift dev deps from monorepo root, adjust `package.json` (remove `*` cross-refs, replace with registry pins where the dependency is already published).
5. `npm install && npm run typecheck && npm run build && npm run verify` — same green bar as today.
6. `npm publish --dry-run` — inspect what would go to the registry.
7. `npm publish --access public` — first real publish.
8. In monorepo: remove `M`'s workspace entry, install `@vortex-os/M` from the registry, run framework-wide verify to confirm consumers (other modules, plugins) still resolve.
9. Commit + push monorepo with note "Phase 10x — `M` split out, consumed from registry".

## Post-split framework monorepo role

After all 12 splits, `dydan77/vortex` no longer carries module sources. It keeps:

- `AGENT.md`, `CLAUDE.md`, etc. — entry-point docs.
- `docs/` — architecture, development, roadmap, design notes.
- `data/` — skeletons and templates (`data/_templates/`, `data/README.md`).
- `.claude-plugin/marketplace.json` — pointer to the split repos for Claude Code plugin discovery.
- A top-level `setup-all` script that clones every split repo as a sibling for contributors who want to work across modules.

The framework repo becomes a **discoverability hub + template seed**, not a code monorepo. Instances continue to be created from this template; they consume modules from the registry rather than from the template's `node_modules`.

## Open questions (to resolve before 10a)

- **OQ1** — Does the operator want a `vortex-os` GitHub organization (D4b) created, or stay flat under `dydan77/*` (D4a)? D4b is recommended but requires a one-time setup step.
- **OQ2** — npm organization (`vortex-os`) created and operator added as owner, before any real publish? (D2b)
- **OQ3** — License confirmed MIT (D3a) for all 12 packages, or different per package?
- **OQ4** — `git subtree split` vs manual file extraction for history preservation? `subtree split` is the cleaner default; manual extraction is faster if history isn't valuable.
- **OQ5** — CI provider — GitHub Actions for all 12 repos (assumes D4b organization for free-tier minute pooling)? Or skip CI for now and add later per repo?
- **OQ6** — `dydan77/vortex-instance` consumption model after split — does the instance keep workspace cross-refs to a locally cloned vortex monorepo, or fully migrate to registry consumption? Hybrid is possible during transition.
- **OQ7** — Versioning convention — independent semver per package (recommended) or coordinated version bumps across all packages?

## Sub-phase breakdown

- **Phase 10a** — `@vortex-os/core` extracted and published. Workflow template refined based on actual experience. Open questions OQ1-OQ4 resolved.
- **Phase 10b** — Independent modules (11 packages) split and published. Resolves OQ5-OQ7 in practice. Cadence: 1 per cycle initially, then batches.
- **Phase 10c** — `@vortex-os/session-rituals` split and published. Last because it has the widest dependency surface; serves as the final integration test of the split workflow.
- **Phase 10d** (optional) — Monorepo cleanup. Remove split workspaces, restructure to discoverability-hub role, update `AGENT.md` and `README.md` to reflect the new shape.

## Out of scope for Phase 10

These are intentionally **not** part of the split:

- `data/` shape changes — the data layer is operator-owned and does not split.
- `core/` API breaking changes — Phase 10 publishes the current API. Breaking changes wait for `0.2.x` or `1.0.x` on the registry.
- New modules — adding new modules continues in the monorepo first, then split when stable. The monorepo remains the incubation environment.
- Documentation rewrites — per-repo READMEs are adjusted (not rewritten) from current `modules/*/README.md`.

## Relation to other phases

- **Phase 7n O reorder** (completed 2026-05-26) made Phase 10 the 1st-release milestone. Memory-extended (was Phase 8) became Phase 11; development-toolkit cluster (was Phase 9) became Phase 12. The reorder reflects "publishable framework before further modules" — Phase 11 builds *on top of* a published framework.
- **Phase 11** (`docs/memory-extended-design.md`) — new modules entering after Phase 10 are born split: new repos under `vortex-os` org, published directly, never living in the monorepo. Phase 11 is the first cycle that exercises that pattern.
- **Phase 12** (`programming-toolkit`, `qa-pipeline`, `cicd-integration`, `auto-merge`) — same pattern as Phase 11. Born split.
