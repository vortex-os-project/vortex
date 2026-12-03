# Roadmap and Design Principles

> **Historical roadmap.** Kept for the design principles and the record of how the project evolved. It is not kept current; for the present state and published versions see `docs/STATUS.md` and `CHANGELOG.md`.


> Phase timeline, planned modules, and design principles that guide structural decisions.
> Load this document when planning the next phase or deciding what to build.

VortEX is a **template framework**. This document records the phases through which the framework itself was built — core, modules, plugins, and the conventions around them. **It does not prescribe how an instance must look.** Each instance is free to enable only the modules its operator needs, organize `data/` to fit the source material being brought in, and skip anything that does not apply.

## Adoption — pick the subset you need

Every module is optional. The shipped set covers the workflows the framework's first author found useful, but there is no requirement to keep them all:

- **Always useful**: `core/`, `modules/index-generator/`, `modules/link-rewriter/`. These provide the shared types, the `_INDEX.md` rendering used by other tooling, and wiki-link health checking.
- **Knowledge-base-shape modules** (use if your content fits): `modules/worklog/` (daily logs), `modules/decision-log/` (per-decision records), `modules/runbooks/` (incident-response procedures with `last_tested` aging), `modules/memory-system/` (curated agent memory).
- **Linting and reporting** (use if you compile or share content): `modules/data-lint/`, `modules/report-generator/`.
- **Catalog modules**: `modules/ai-coding-pitfalls/`, `modules/tool-rules/`. Useful if you maintain rule catalogs; safe to ignore otherwise.
- **Plugins** (cross-cutting orchestrators): `plugins/session-rituals/` exposes `/session-start`, `/reindex`, `/decision`, `/log` and assumes the corresponding modules are present. Disable the plugin or its individual commands if you do not use the underlying modules.

To trim the surface area: delete the module folder under `modules/`, remove the corresponding workspace from `package.json`, and rebuild. No other code depends on it (modules only consume `@vortex-os/core`, never each other directly).

## Current Phase

**Phase 11 shipped** — `@vortex-os/memory-extended@0.5.0` (sqlite · vector · recall · sessionArchive · consolidate); the `mcp` namespace was added later (current `@0.5.2`, six namespaces total) + session catch-up (auto-archive at session start, lazy vectorization at first recall) + agent-mediated `vortex` CLI and `.claude/commands`. **Next: Phase 12 (development-toolkit cluster).** Earlier milestones (10a `@vortex-os/base` aggregate, etc.) are tracked in the table below.

- [x] Bundled all 13 framework workspaces (`core`, `slash-commands`, `memory-system`, `data-lint`, `ai-coding-pitfalls`, `tool-rules`, `report-generator`, `worklog`, `decision-log`, `index-generator`, `runbooks`, `link-rewriter`, `session-rituals`) into a single npm-publishable package via `tsup` (ESM-only, single bundle, single `.d.ts`).
- [x] Bundle metrics: 123.2 kB tarball / 479.2 kB unpacked / 6 files / public access / MIT.
- [x] tsup R1 sandbox cycle (in `_publish/` — formerly `_publish-test/`) resolved three config issues — CLI `--no-external` not supported (config file required), `moduleResolution: Bundler` not compatible with DTS-resolve (`NodeNext` required), `module` + `moduleResolution` strict-pair required by TS5110.
- [x] `_publish/` folder lives under the framework monorepo root (workspaces glob does not match `_`-prefixed dirs, so it stays out of the workspace tree). `package.json` `repository.directory` points back at it.
- [x] GitHub `vortex-os-project/base` repo deleted — the base now lives inside the framework repo. Single source of truth for both framework and base.
- [x] `@vortex-os/base@0.0.1` placeholder superseded — version bumped to 0.1.0 with full aggregation surface. The 0.0.1 release stays on the registry as historical reference.
- [x] Publish executed end-to-end by the assistant per the F2 policy (GitHub push and `npm publish` both delegated to the assistant; operator confirms the artifact afterward).

**Phase 10a (v2) — `@vortex-os/base@0.0.1` initial release.** 2026-05-27.

- [x] First publish under the v2 (capability-cluster) packaging. `vortex-os-project/base` GitHub repo + `@vortex-os/base@0.0.1` on the npm registry (public, MIT). 8 files / 3.2 kB tarball.
- [x] 0.0.1 scope — exposes framework metadata only (`VORTEX_BASE_VERSION`, `FRAMEWORK_META`). Claims the `@vortex-os/base` name on the registry; the full v0.1.0 (module aggregation + add-on discovery) ships in a follow-up cycle once the bundling approach is decided (OQ-v2-1).
- [x] Standalone shape — `~/Documents/vortex-modules/base/` work folder, single-package `package.json`, single-file `tsconfig.json` (no monorepo base extension), MIT LICENSE, README documenting the v0.0.1 → v0.1.0 contract.
- [x] Replaces the v1 trial `@vortex-os/placeholder@0.0.1` scope marker — the marker is no longer needed because `@vortex-os/base` itself now anchors the scope.

**Phase 10 design v2 — Capability-cluster packaging adopted; v1 per-workspace trial unwound.** 2026-05-27.

- [x] `docs/phase-10-split-plan.md` reshaped to capability-cluster packaging (base + add-on clusters). Rationale: per-workspace splitting was too fine-grained for a single operator, core / slash-commands / catalog modules have no standalone value, and the industry shape (VSCode / Obsidian / Vim / Claude Code marketplace) is base + capability add-ons.
- [x] `vault-lint` renamed to `data-lint`. Reason: "vault" was Obsidian-specific terminology — not the conventional term in this category. "data" matches the framework's `data/` directory convention and reads naturally in agent-OS context.
- [x] Operator-driven unwind of the v1 trial scheduled (operator runs `npm unpublish` for `@vortex-os/core@0.1.0` and `@vortex-os/placeholder@0.0.1`; deletes / archives `vortex-os-project/core` GitHub repo). Framework monorepo restoration (re-add `core/` workspace, revert dependent package.json pins from `^0.1.0` back to `*`) happens once the unpublish settles.

**Phase 10a (v1 trial — unwound) — `@vortex-os/core` extracted and published.** 2026-05-27. **Status: unwound** — see Phase 10 design v2 above for the revised shape. The learnings are kept in the operator's TIL.

- [x] First standalone publish under the v1 per-workspace plan. `vortex-os-project/core` GitHub repo created; `@vortex-os/core@0.1.0` published to the npm registry (public, MIT). 28 files / 6.4 kB tarball.
- [x] Framework monorepo cleanup completed (core workspace removed, 12 dependents repointed to registry, build + verify green).
- [x] Cross-reference transition validated end-to-end — workspace-`*` → registry-pin flip works without code changes.
- [-] Reverted in v2: this shape is too fine-grained for the project's actual constraints. The publish + GitHub repo will be unwound; the workflow learnings (per-repo skeleton, prepublishOnly hook, dry-run habit, build/verify regression cycle) carry forward to the base package publish in the next cycle.

**Phase 10 design — Split plan authored.** 2026-05-27.

- [x] `docs/phase-10-split-plan.md` authored as the design reference for Phase 10. Captures workspace inventory (12 publishable units), dependency graph (every module depends on `core` only; plugin depends on `core` + orchestrated modules), 4 decision areas (split unit, npm scope ownership, license, repo naming) with recommendations, per-repo skeleton, cross-reference transition (workspace `*` → registry pin), migration order (10a `core` → 10b modules in parallel → 10c `session-rituals` last), per-module split workflow template, post-split monorepo role (discoverability hub + template seed), and 7 open questions (OQ1-OQ7) to resolve before 10a executes.
- [x] No code change yet — design only. 10a execution waits on operator answers to OQ1-OQ4 (npm org, license, repo naming, history extraction method).

**Phase 8 — Onboarding (`/vortex init` wizard).** Completed 2026-05-26 (init only; status/import/doctor promoted to active in Phase 9 — see below).

- [x] Lower the entry barrier for fresh-cloned instances. User feedback: "installed but had no idea what to do" — `data/` skeletons exist, `_templates/` ship, but no command turns those into a first-touch experience.
- [x] New command `/vortex <sub>` routed in `plugins/session-rituals`. Phase 8 ships `init` + `help` as active; `status` / `import` / `doctor` reserved as named stubs so future phases can promote them without API churn.
- [x] `/vortex init` two call shapes — (1) no-arg returns `needs-input` with 2 prompts (name + role); host asks the user and re-invokes with flags. (2) `--name` + `--role` run to completion — `--task` is optional (a missing task defaults to a first-focus seed). `--force` overwrites an already-initialized instance (profile + worklog only).
- [x] On success, creates two files: `data/_memory/user_profile.md` and today's `data/worklog/<YYYY>/<MM>/<YYYY-MM-DD>-vortex-init.md` seeded with the user's stated focus (or a default when none is given). Hubs are **not seeded at init** — they appear later through accepted `proactive-curator` proposals (when same-topic docs cross the 3-weak / 5-strong signal thresholds, with LLM-judged quality gating) or through the operator creating one directly when a topic is obviously cross-cutting. The `_HUB-<topic>.md` file is a cross-cut landing page; see [`data/README.md`](../data/README.md) for the category definition and [`proactive-curator-design.md`](./proactive-curator-design.md) for the proposal logic. Next-action message points the user at `/log`, `/decision`, `/session-start`.
- [x] verify scenarios in `plugins/session-rituals/scripts/verify.mjs` — help, no-args needs-input, full-args completed, re-run already-initialized, --force overwrite, unknown-sub stub. ALL CHECKS PASSED.
- [x] Single-command root (`/vortex`) chosen over flat (`/vortex-init`) so future subs (`status`/`import`/`doctor`) share one entry point — mirrors `git`/`docker`/`gh`/`npm` convention.

> **Phase 9 follow-ups** (see Phase 9 entry below) — `/vortex init` **no-hub-at-init** policy adopted 2026-05-28 (morning) after a definition↔code audit revealed the original `_HUB-<role>` seeding contradicted `data/README.md`'s topic-based hub definition. Hub *creation during normal use* is then handled by the `proactive-curator` module (2026-05-28 afternoon decision) — same-topic doc accumulation surfaces a hub proposal; the operator accepts to create. See [`proactive-curator-design.md`](./proactive-curator-design.md). `/til` command renamed to `/log` during 5/27 til→worklog framework-wide rename. `status` / `import` / `doctor` all promoted to active by 5/28; PLANNED_SUBS is now empty.

**Global usage (`/vortex global-setup`).** Implemented 2026-06-04 (decision: default-on via consent, 2026-06-03).

- [x] `vortex global-setup` (and `/vortex global-setup`) makes one instance reachable from **any** folder by merging into the user's global `~/.claude`: SessionStart/SessionEnd hooks in `settings.json` (same command string as the per-instance hook → Claude Code dedup, no double-fire), an `{ instanceRoot }` pointer in `vortex-global.json`, and a marker-delimited pointer block in `CLAUDE.md`. All writes merge-safe + idempotent.
- [x] `resolveRepoRoot` precedence: `VORTEX_REPO_ROOT` env → cwd if it is an instance → global pointer → cwd. Identical to the prior `env || cwd` until a pointer exists (zero change for existing users). Decline (`--decline`) is persisted so the one-time offer stops; `init` offers it on completion and the session-start report offers it once to existing instances.
- [x] Hardened via adversarial review (Codex ×3 rounds + a multi-agent panel): ENOENT-only reads (never clobber an unreadable file), target validated as a real absolute instance before any write, CRLF-tolerant line-anchored CLAUDE.md markers, both-hooks "done" check, pointer-before-hook write order, declinedAt cleared on setup. Known limit: the global hook fires only where `@vortex-os/base` resolves (`npm i -g` recommended); the `CLAUDE.md` pointer works regardless. Currently Claude Code only.

**Phase 7n O — Roadmap reorder + Phase 11 design doc.** Completed 2026-05-26.

- [x] Roadmap reordered — Phase 10 (per-module repo split + npm publish) is now the **1st-release milestone**. Memory-extended (was Phase 8) becomes Phase 11; development-toolkit cluster (was Phase 9) becomes Phase 12.
- [x] Rationale: shipping a publicly consumable framework before adding more modules. Memory-extended and development-toolkit are extension surfaces; they ride on top of a published framework, not inside the pre-publish monorepo.
- [x] `docs/memory-extended-design.md` authored as the design reference for Phase 11 — captures four cooperating assets (memory-sqlite, memory-vector, session-archive, recall plugin) with industry-pattern alignment notes (Letta hierarchical memory, Mem0 consolidation, Zep temporal awareness, LangChain hybrid retrieval), per-module sketches, sub-phase breakdown (11a–11d), and open questions to resolve before construction.

**Phase 7n N — session-rituals regression fix.** Completed 2026-05-26.

- [x] First instance-side `npm run verify` ran. 6/7 modules passed; `session-rituals` failed on two stale assets — `dist/` not rebuilt after Phase 7n E (`memory` → `_memory`, `templates` → `_templates`) and `scripts/verify.mjs` memory sample frontmatter still using the pre-7n G nested form (`metadata.type`).
- [x] Fix: flatten the verify sample to top-level `type`, rebuild dist, both copies (framework and instance) re-verified to ALL CHECKS PASSED.
- [x] Confirmed the self-check mechanism behaves as intended — `npm run verify` is now an end-of-cycle checkpoint candidate.

**Phase 7n M — `data/` skeleton + content-type templates.** Completed 2026-05-26.

- [x] `data/_templates/` — five starter skeletons (originally `til.md`, `decision.md`, `memory.md`, `runbook.md`, `hub.md`; `til.md` renamed to `worklog.md` in Phase 9, 2026-05-27) plus a `_INDEX.md`. Each carries module-expected frontmatter, the VortEX-default location, and a body skeleton appropriate to the category. English body with Korean comments explaining naming / placement rules.
- [x] `data/README.md` — operating-model overview. Documents the typical promotion path (worklog → decision-log → memory; worklog → runbook; topic → hub), what each category answers, how `plugins/session-rituals` commands map onto categories, and the new-entry workflow (copy from `_templates/` → rename → fill → reindex).
- [x] `.gitkeep` skeletons added for `_memory/`, `worklog/`, `decision-log/`, `runbooks/`, `hubs/`, `inbox/`, `secrets/` (originally `til/`; renamed to `worklog/` in Phase 9). A fresh-cloned instance can now run `npm run verify --workspaces` against the shipped modules without "no directory found" failures.
- [x] Each skeleton's HTML comment names the VortEX convention location (`data/worklog/...`, `data/decision-log/...`, etc.) explicitly, so the reader does not have to back-translate the per-module README's abstract `<rootDir>` notation.

**Phase 7n K — `link-rewriter` `additionalExtensions` option.** Completed 2026-05-25.

- [x] `BuildIndexOptions.additionalExtensions: readonly string[]` added (default `[]`). When set, the index also captures files with the listed extensions (e.g. `.hwp`, `.docx`, `.pdf`).
- [x] Key handling — `.md` keeps the v1 behavior (extension stripped from key). Non-md files keep the extension in their key so a bare `[[Foo]]` cannot suddenly collide with a non-markdown sibling; only `[[Foo.hwp]]`-style links resolve to them.
- [x] `checkDirectory` and `rewriteDirectory` filter the scan loop to `.md` files — non-md entries are *resolution targets*, not *scan sources*. Wiki-link extraction and rewriting still apply only to markdown.
- [x] Verify scenarios: 3 new cases (default index ignores non-md; full-filename resolves with the option; bare-name lookup still prefers `.md` and never leaks to non-md).

**Phase 7i — `modules/link-rewriter` rewriter API.** Completed 2026-05-25.

- [x] `RedirectionMap`, `RewriteOptions`, `RewriteResult`, `FileRewrite` types.
- [x] `rewriteBody` (pure transform) + `rewriteDirectory` (filesystem walk).
- [x] Safety-first design — no auto-inference; dry-run option; alias/anchor preservation (`[[Foo|alias]]` → `[[Bar|alias]]`); idempotent (re-apply yields no changes).
- [x] Verify scenarios: 5 rewriter cases (body 4 forms preserved, dry-run no-disk-touch, apply replaces, idempotent re-apply).

**Phase 7h — `link-rewriter` detector v3.** Completed 2026-05-25.

- [x] **#1 path-aware mode** — `FileIndex` enriched with `byRelPath` map. `resolveLink` branches on `/` in name: bare-name (basename), root-relative (`[[some-topic/foo]]`), source-relative (`[[../foo]]` with `sourcePath` option). Trailing `.md` stripped. Root-climbing guard.
- [x] **#2 case-insensitive fallback** — `BuildIndexOptions.caseInsensitive` adds `byRelPathLower`. Resolver tries exact path → lowercase. Bare-name lookup unchanged.
- [x] **#3 nested index mode** — `findIndexableDirs` + `generate-nested.mjs`. `TARGETS` configurable; each indexed directory gets its own `_INDEX.md`. Root index can be reduced to an entry point pointing at the per-folder indexes.

**Phase 7g — `modules/link-rewriter` (detector v1) + `data/secrets/` + core hardening.** Completed 2026-05-25.

- [x] `@vortex-os/link-rewriter` workspace — `extractWikiLinks`, `FileIndex` (basename only), `resolveLink` (unique/not-found/ambiguous), `checkDirectory` walker, `topBrokenTargets` helper. Detector-first design.
- [x] `core.parseFrontmatter` — graceful fallback when YAML body fails to parse (try-catch, return empty frontmatter).
- [x] `data/secrets/` directory + `.gitignore` exception (`!data/secrets/`). Provides a private-by-policy area for secrets when the instance repo is itself private.

**Phase 7f — `modules/runbooks`.** Completed 2026-05-25.

- [x] `@vortex-os/runbooks` workspace — `RunbookStore` (list, get, filter by status/tag/incident-type) + `getStaleByLastTested(days, ref?)` (entries without `last_tested` always returned, treated as "never verified").
- [x] `core.parseFrontmatter` — UTF-8 BOM strip (Windows-authored files often begin with `EF BB BF`).
- [x] `.claude-plugin/marketplace.json` introduced as a per-module artifact.

**Phase 7e — `plugins/session-rituals`.** Completed 2026-05-25.

- [x] First entrant in `plugins/` — a cross-cutting orchestrator composing several modules (`slash-commands`, `worklog`, `decision-log`, `index-generator`, `memory-system`). Originally composed `til` instead of `worklog`; renamed in Phase 9 (2026-05-27).
- [x] Four commands at Phase 7e ship: `/session-start` (read-only report), `/reindex [dir]` (regenerate `_INDEX.md`, idempotent, supports per-target invocation), `/decision <slug> <title>` (refuses to overwrite), `/til <section-title>` — renamed to `/log <section-title>` in Phase 9 (2026-05-27); appends `## section` to today's worklog. A fifth command `/vortex` was added in Phase 8.
- [x] Returns structured results (host displays). No filesystem assumptions beyond `ModuleContext.dataDir`.

**Phase 7d — `modules/index-generator`.** Completed 2026-05-25.

- [x] `IndexEntry`, `RenderIndexInput`, `ScanOptions` types.
- [x] `scanDirectory` (frontmatter + H1 + description extraction, recursive option, skip `README.md` / `_INDEX.md`). Hidden and meta directories not descended into. Skip-prefix and skip-filename options.
- [x] `renderIndex` — emits `type: index` frontmatter + H1 + blockquote + entry table + related section. Empty directories render `(empty)` placeholder.
- [x] `scripts/generate.mjs` (write-mode) + `verify.mjs` (in-memory).

**Phase 7c — `modules/decision-log` + `verify-til` relaxation.** Completed 2026-05-25.

- [x] `@vortex-os/decision-log` workspace — `DecisionStore` (list, get, getByDate, getLatest, filter by status/tag/from-date/to-date) + `renderTemplate({date, slug, title, area?, tags?})`.
- [x] Flat directory layout (`<rootDir>/YYYY-MM-DD-<slug>.md`). Read-only; entry creation is `renderTemplate` + caller-write.
- [x] Side fix: `verify-til` type comparison now case-insensitive (`String(t).toLowerCase() === "til"`) — older entries may use `type: TIL`, newer use `type: til`; both should validate.

**Phase 7b — `modules/til` (renamed to `modules/worklog` in Phase 9, 2026-05-27).** Completed 2026-05-25.

- [x] `@vortex-os/til` workspace — `TilStore` (list, listByMonth, get(date), getLatest, pathFor) + `appendSection`.
- [x] Hierarchical layout: `<rootDir>/YYYY/MM/YYYY-MM-DD-keyword.md`. Tolerates missing year/month directories (returns empty).

**Phase 7a — Instance bootstrap pattern.** Completed 2026-05-25.

- [x] The framework repo is a GitHub Template; instances are created from it as separate repositories with no shared git history.
- [x] `git remote upstream` wiring for forward flow (`git fetch upstream && git cherry-pick`).
- [x] Reverse-flow protocol documented in `docs/architecture.md` for the cases where an instance discovers something generic and wants to promote it back.

**Phase 6 — `modules/report-generator`.** Completed 2026-05-25.

- [x] `@vortex-os/report-generator` workspace (depends on `@vortex-os/core` and `marked`).
- [x] `RenderOptions`, `RenderResult`, `RenderWarning`, `WarningKind` types.
- [x] `stripPrivateSections` — section-level filter via `<!-- vortex:privacy LEVEL -->...<!-- /vortex:privacy -->` markers.
- [x] `applyTemplate` + `DEFAULT_TEMPLATE` — `{{title}}` / `{{content}}` placeholder substitution.
- [x] `renderHtml` — document-level privacy check, section filter, `marked` HTML conversion, template wrap.

**Phase 5 — `modules/ai-coding-pitfalls` + `modules/tool-rules`.** Completed 2026-05-25.

- [x] `@vortex-os/ai-coding-pitfalls` workspace — `Pitfall` type, `PitfallCatalog` (list, get, filterByCategory).
- [x] `@vortex-os/tool-rules` workspace — `ToolRule` type, `ToolRuleCatalog` (list, get, filterByScope, filterBySeverity).
- [x] Both use directory-of-`.md` storage with id fallback to filename stem.
- [x] Both parse via `@vortex-os/core.parseFrontmatter`.

**Phase 4 — `modules/data-lint`.** Completed 2026-05-25.

- [x] `@vortex-os/data-lint` workspace.
- [x] Core types — `LintRule`, `LintFinding`, `LintInput`, `LintReport`, `Severity`.
- [x] `lintDirectory` runner — recursive scan, configurable extensions, applies all rules to every file.
- [x] Built-in rules — `requireFrontmatter`, `privacyValid`, `wikiLinkResolves` (with lazy cached target index).

**Phase 3 — `modules/memory-system`.** Completed 2026-05-25.

- [x] `@vortex-os/memory-system` workspace.
- [x] Memory data model — `Memory`, `MemoryFrontmatter`, `MemoryType` (user/feedback/project/reference).
- [x] `MemoryStore` — directory-backed CRUD (ensure, list, read, write, delete, has). Excludes `MEMORY.md` (generated index) and `_INDEX.md` (Obsidian-friendly manual index) from `list()`.
- [x] `writeMemoryIndex` — generates `MEMORY.md` index from store contents.
- [x] `diffStores` — computes `SyncDiff` (onlyInA, onlyInB, changed) between two stores.

**Phase 2 — `modules/slash-commands`.** Completed 2026-05-25.

- [x] `@vortex-os/slash-commands` workspace (package.json, tsconfig, README).
- [x] `Command`, `CommandArg`, `CommandInput` types (with `ModuleContext` from `@vortex-os/core`).
- [x] `CommandRegistry` (register, unregister, has, get, list).
- [x] `runSlash` runner with leading-`/` tolerance and positional arg parsing.
- [x] `CommandNotFoundError` typed error.

**Phase 1 — `core/` + unified entry point.** Completed 2026-05-25.

- [x] npm workspace root (`package.json`, `tsconfig.base.json`).
- [x] `@vortex-os/core` package (types, frontmatter parser, privacy filter, path conventions).
- [x] Build pipeline (`npm run build` / `typecheck` across workspaces).
- [x] AGENTS.md split into entry + `docs/` for progressive context loading.

**Phase 0 — Bootstrap.** Completed 2026-05-24.

- [x] Directory layout.
- [x] Entry files and `.gitignore`.
- [x] git init + GitHub repo wired.

**Framework maintenance manual.** Separate from the numbered phase line — `data/_vortex-framework-maintenance/` was introduced with 8 docs (`00-overview`, `01-module-vs-plugin`, `02-design-principles`, `03-workflow-migration`, `04-workflow-rewriter`, `05-ai-agent-guide`, `06-known-pitfalls`, `07-memory-naming-convention`). Purpose — any future AI agent can read these and continue framework evolution in the same direction without re-deriving the principles.

**Next**: Phase 10 — split into per-module repositories + first npm publish (**1st-release milestone**). Phase 11 (memory-extended) and Phase 12 (development-toolkit) follow after the framework is publicly consumable.

## Roadmap

| Phase | Content | Est. | Status |
|---|---|---|---|
| **0** | Bootstrap | 1-2h | ✅ |
| **1** | `core/` + unified entry point | 2-4h | ✅ |
| **2** | `modules/slash-commands` | 2h | ✅ |
| **3** | `modules/memory-system` | 2-4h | ✅ |
| **4** | `modules/data-lint` | 2h | ✅ |
| **5** | `modules/ai-coding-pitfalls` + `tool-rules` | 2h | ✅ |
| **6** | `modules/report-generator` | 4h | ✅ |
| **7a** | Instance bootstrap pattern (template → instance) | done | ✅ |
| **7b** | `modules/til` → `modules/worklog` (renamed Phase 9) | done | ✅ |
| **7c** | `modules/decision-log` | done | ✅ |
| **7d** | `modules/index-generator` + on-disk `_INDEX.md` | done | ✅ |
| **7e** | `plugins/session-rituals` (first plugin) | done | ✅ |
| **7f** | `modules/runbooks` | done | ✅ |
| **7g** | `modules/link-rewriter` (detector v1) + `data/secrets/` + core BOM/YAML hardening | done | ✅ |
| **7h** | link-rewriter detector v3 (path-aware + case-insensitive + nested-index mode) | done | ✅ |
| **7i** | link-rewriter rewriter API (RedirectionMap + dryRun) | done | ✅ |
| **7n K** | link-rewriter `additionalExtensions` option (non-md resolution targets) | done | ✅ |
| **7n M** | `data/` skeleton + content-type templates + operating-model README | done | ✅ |
| **7n N** | session-rituals regression fix (verify.mjs frontmatter + dist rebuild) | done | ✅ |
| **7n O** | Roadmap reorder + Phase 11 design doc (`docs/memory-extended-design.md`) | done | ✅ |
| **8** | Onboarding — `/vortex <sub>` root command + `init` wizard (lowers entry barrier for fresh instances) | done | ✅ |
| 10 design v1 | Split plan v1 (per-workspace, 12 units) authored | done | ✅ (superseded) |
| 10a (v1 trial) | `@vortex-os/core` extracted + published — learnings captured, shape reverted | done | ✅ (unwound) |
| **10 design v2** | Split plan v2 (capability-cluster: base + add-ons) authored + `vault-lint` → `data-lint` rename | done | ✅ |
| **10 unwind** | Operator-driven `npm unpublish` of v1 trial + framework `core/` workspace restoration | done | ✅ |
| **10a (v2) — 0.0.1** | `@vortex-os/base@0.0.1` initial release (metadata only — `vortex-os-project/base` + npm registry) | done | ✅ (superseded) |
| **10a (v2) — 0.1.0** | `@vortex-os/base@0.1.0` full aggregation — tsup bundle of all 13 workspaces, 123.2 kB tarball, MIT, public | done | ✅ |
| 10b (v2) | `@vortex-os/memory-extended` add-on publish (= Phase 11 production) | done | ✅ (`@0.5.0`) |
| 10c (v2) | `@vortex-os/dev-toolkit` add-on publish (= Phase 12 production) | planned | — |
| 10d (v2) | `@vortex-os/vision` add-on publish (= Phase 14 production) | planned | — |
| 11 | `modules/memory-extended` — **5 namespaces shipped** (sqlite + vector + recall + sessionArchive + consolidate; the `mcp` namespace was added later, bringing the current total to 6), `@vortex-os/memory-extended@0.5.0` published 2026-05-29~30. see `docs/memory-extended-design.md` | done | ✅ |
| 12 | `programming-toolkit` + `qa-pipeline` + `cicd-integration` + `auto-merge` | per-cycle | planned |

## Planned Modules and Plugins

### Modules (Phase 1-7)

- `core/` — frontmatter parser (BOM-safe, YAML graceful fallback), three-tier privacy, ModuleContext paths.
- `modules/slash-commands/` — `Command`, `CommandRegistry`, `runSlash`.
- `modules/memory-system/` — markdown-frontmatter memory layer.
- `modules/data-lint/` — directory linter.
- `modules/ai-coding-pitfalls/` — typed catalog of AI coding pitfall patterns.
- `modules/tool-rules/` — typed catalog of tool usage rules.
- `modules/report-generator/` — HTML reports with privacy-marker section filtering.
- `modules/worklog/` — daily work-log store with year/month layout and session-bridge helpers.
- `modules/decision-log/` — personal decision-log store with template-driven creation.
- `modules/index-generator/` — `_INDEX.md` rendering, flat and nested modes.
- `modules/runbooks/` — runbook store with `last_tested`-based stale detection.
- `modules/link-rewriter/` — wiki-link extract, resolve (path-aware + case-insensitive), check, and rewrite. Optional `additionalExtensions` for non-md resolution targets.

### Plugins (Phase 7e+)

- `plugins/session-rituals/` — `/session-start`, `/reindex`, `/decision`, `/log`. Requires the corresponding modules; remove the plugin or its individual commands if not all modules are present.
  - **Planned enhancement (UX, no phase pin)** — cosmetic boot sequence for `/session-start`: VortEX banner + 8-line ritual checkpoint readout, two-tier delivery (Tier 1 markdown-streamed, Tier 2 terminal-hooked with full color), config flag `vortex.cosmetics.boot: auto | full | minimal | off` (`auto` = full on first N sessions of a fresh instance, minimal afterward). Detailed design in [session-start-cosmetics-design.md](./session-start-cosmetics-design.md). Tier 1 is the next implementation target; Tier 2 hook surface deferred.

### Shipped (Phase 11 — `@vortex-os/memory-extended@0.5.0`, 2026-05-29~30)

**Phase 11 — memory-extended cluster.** Detailed design + as-built notes in `docs/memory-extended-design.md`. Ships as a **single add-on package** `@vortex-os/memory-extended` (peer-depends on `@vortex-os/base`), exposing cooperating **namespaces** rather than separate packages. Shipped in Phase 11 (the `mcp` namespace was added later, bringing the current total to six):

- `sqlite` namespace — structured store derived from markdown memories (hard filters, fast lookup, drift detection). **(11a)**
- `vector` namespace — dense retrieval. **Default backend: in-process brute-force cosine** (revised from `sqlite-vec` — zero native deps at this corpus scale; swappable via `VectorBackend`). Local embedder: `multilingual-e5-small` (host-injected `EmbedFn`, swappable). **(11c)**
- `sessionArchive` namespace — append-only JSONL conversation log + SQLite metadata, four host adapters. **(11b)**
- `recall` namespace — two-stage hybrid `/recall <query>` (SQLite hard-filter → cosine rerank) over **memories *and* conversation sessions** (sessions vectorized at turn granularity with a content filter). **(11c)**
- `consolidate` namespace — post-session fact-extraction proposer; operator confirms before write-back. **(11d)**

Built order: 11a (sqlite) → 11b (sessionArchive) → 11d (consolidate) → 11c (vector + recall) → session vectorization + embedder upgrade. Published as one `@vortex-os/memory-extended` package (0.2.0 → 0.5.0 over the cycle). Remaining quality lever: a stronger embedder (`bge-m3`) via a remote GPU `EmbedFn` for sharper retrieval. A further lever for very long sessions: instead of vectorizing an oversized transcript wholesale, have the agent summarize it to its essentials before archiving — a judgment step (keep the signal, drop the noise) that belongs on the agent-mediated `consolidate`/curate path, not in the mechanical ingest reader (which only needs a size cap to avoid resource blow-ups).

**Phase 12 — dev-toolkit cluster.** Like Phase 11, ships as a **single add-on package** `@vortex-os/dev-toolkit` (separate repo, peer-depends on base), exposing namespaces rather than separate packages. Tentative internal breakdown:

- `programming` namespace — lint/format/codegen/test-runner integration.
- `qa` namespace — quality-assurance orchestration.
- `cicd` namespace — CI/CD provider abstractions (GitHub Actions / GitLab CI / etc.).
- `autoMerge` namespace — pull-request auto-merge logic conditioned on CI signals.

Design considerations to weigh when building this cluster (open, not yet committed):

- **Codebase comprehension before edits.** For large or unfamiliar repos, derive a queryable structural map — symbols, files, and their dependency edges — so the agent can judge change impact and pull only the relevant slice into context instead of reading the whole tree. Evaluate a purpose-built index against simply leaning on the host's native code navigation plus `recall`; build the heavier index only if the lighter path proves insufficient. Fits `programming`.
- **Verification-gated changes.** A test-first loop where a change is accepted only once its tests exist and pass — bulk implementation delegated to an isolated sub-agent, then reviewed in the main session before it lands. Fits `qa`, reusing the existing context-economy delegation rules (`AI-RULES.md` → "Working style"). Keep it proportionate: gate strictness should scale with change risk, not apply uniformly.

Order between Phase 11 and Phase 12 is intentionally **memory-first**: extending the agent's effective memory unblocks every other workflow, while development-toolkit is additive ergonomics.

## Design Principles

1. **Modular & shareable** — each module must be independently extractable.
2. **Agent-neutral** — every agent uses the same SoT.
3. **Human readability first** — automation is secondary; preserve direct markdown editability.
4. **Gradual migration** — when bringing existing content in, keep the old system intact and migrate into `data/` incrementally.
5. **Three-tier privacy** — public/internal/personal frontmatter for automatic filtering.
6. **Progressive context loading** — agents read only what the current task requires. AGENTS.md stays small; details live in `docs/` and module-local `README.md` files, loaded on demand.
7. **Safety-first transformations** — `link-rewriter`'s rewriter API and the redirection-apply scripts default to dry-run, refuse low-confidence mappings, preserve aliases/anchors, and require explicit `--apply`. Same principle scales to future migration/repair tools: measure first, transform deliberately, never auto-infer destructive changes.
8. **Detector before rewriter** — when adding a content-transforming module, build the measurement half first (`checkDirectory`, `verify`, statistics). The repair half is informed by the data, not by guesswork.
9. **Core hardening over per-caller patches** — when the same kind of input edge case (BOM, malformed frontmatter, case differences in paths) shows up at two callers, fix it in `core/` or the relevant base module so future callers inherit the fix automatically.
10. **Underscore-prefixed meta directories** — meta subdirectories of `data/` carry a leading underscore (`_meta`, `_memory`, `_templates`, `_shared-output`, `_vortex-framework-maintenance`) to keep operational/meta content visually grouped and distinct from content categories.
11. **Spec follows data, not the other way around** — when a convention doc disagrees with the implemented module and the existing data, revise the spec to match the data rather than churning the data to match a freshly written spec. The data has paid the migration cost; the spec is the cheap artifact.
