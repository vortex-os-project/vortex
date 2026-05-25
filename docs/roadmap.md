# Roadmap and Design Principles

> Phase timeline, planned modules, and design principles that guide structural decisions.
> Load this document when planning the next phase or deciding what to build.

VortEX is a template framework. The phases below describe **what was built in the framework itself** — core, modules, plugins, and the conventions around them. Migrating a real personal knowledge base into a fresh instance is a separate workflow with no universal answer; one such migration is preserved at the bottom of this document as a worked example.

## Current Phase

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

**Phase 7h — `link-rewriter` detector v3 + structural cleanup.** Completed 2026-05-25.

- [x] **#1 path-aware mode** — `FileIndex` enriched with `byRelPath` map. `resolveLink` branches on `/` in name: bare-name (basename), root-relative (`[[Projects/Home/foo]]`), source-relative (`[[../foo]]` with `sourcePath` option). Trailing `.md` stripped. Root-climbing guard.
- [x] **#2 case-insensitive fallback** — `BuildIndexOptions.caseInsensitive` adds `byRelPathLower`. Resolver tries exact path → lowercase. Bare-name lookup unchanged.
- [x] **#3 hubs dedup** — within an instance whose `data/hubs/` mirrors topic indexes, duplicates living under `data/projects/{work,home}/_HUB-*.md` can be removed (the framework does not ship duplicates).
- [x] **#4 nested index mode** — `findIndexableDirs` + `generate-nested.mjs`. `TARGETS` configurable; each indexed directory gets its own `_INDEX.md`. Root index can be reduced to an entry point pointing at the per-folder indexes.

**Phase 7g — `modules/link-rewriter` (detector v1) + `data/secrets/` + core hardening.** Completed 2026-05-25.

- [x] `@vortex-os/link-rewriter` workspace — `extractWikiLinks`, `FileIndex` (basename only), `resolveLink` (unique/not-found/ambiguous), `checkDirectory` walker, `topBrokenTargets` helper. Detector-first design.
- [x] `core.parseFrontmatter` — graceful fallback when YAML body fails to parse (try-catch, return empty frontmatter). Found while scanning a file whose frontmatter fence wrapped non-YAML content.
- [x] `data/secrets/` directory + `.gitignore` exception (`!data/secrets/`). Provides a private-by-policy area for secrets in instances where the instance repo is private.

**Phase 7f — `modules/runbooks` + reindex follow-up.** Completed 2026-05-25.

- [x] `@vortex-os/runbooks` workspace — `RunbookStore` (list, get, filter by status/tag/incident-type) + `getStaleByLastTested(days, ref?)` (entries without `last_tested` always returned, treated as "never verified").
- [x] `core.parseFrontmatter` — UTF-8 BOM strip (Windows-authored files often begin with `EF BB BF`).
- [x] `generate.mjs` `TARGETS` expanded to all five flat categories (memory, til, decision-log, runbooks, hubs). `session-rituals`'s `/reindex` mirrors the same list.
- [x] `.claude-plugin/marketplace.json` introduced as a per-module artifact.

**Phase 7e — `plugins/session-rituals`.** Completed 2026-05-25.

- [x] First entrant in `plugins/` (cross-cutting orchestrator composing multiple modules — `slash-commands`, `til`, `decision-log`, `index-generator`, `memory-system`).
- [x] Four commands: `/session-start` (read-only report), `/reindex [dir]` (regenerate `_INDEX.md`, idempotent, supports per-target invocation), `/decision <slug> <title>` (refuses to overwrite), `/til <section-title>` (appends `## section` to today's TIL).
- [x] Returns structured results (host displays). No filesystem assumptions beyond `ModuleContext.dataDir`.

**Phase 7d — `modules/index-generator` + on-disk `_INDEX.md`.** Completed 2026-05-25.

- [x] `IndexEntry`, `RenderIndexInput`, `ScanOptions` types.
- [x] `scanDirectory` (frontmatter + H1 + description extraction, recursive option, skip `README.md` / `_INDEX.md`). Hidden and meta directories not descended into. Skip-prefix and skip-filename options.
- [x] `renderIndex` — emits `type: index` frontmatter + H1 + blockquote + entry table + related section. Empty directories render `(비어 있음)` placeholder.
- [x] `scripts/generate.mjs` (write-mode) + `verify.mjs` (in-memory).

**Phase 7c — `modules/decision-log` + `verify-til` relaxation.** Completed 2026-05-25.

- [x] `@vortex-os/decision-log` workspace — `DecisionStore` (list, get, getByDate, getLatest, filter by status/tag/from-date/to-date) + `renderTemplate({date, slug, title, area?, tags?})`.
- [x] Flat directory layout (`<rootDir>/YYYY-MM-DD-<slug>.md`). Read-only; entry creation is `renderTemplate` + caller-write.
- [x] Side fix: `verify-til` type comparison now case-insensitive (`String(t).toLowerCase() === "til"`) — older entries may use `type: TIL`, newer use `type: til`; both should validate.

**Phase 7b — `modules/til`.** Completed 2026-05-25.

- [x] `@vortex-os/til` workspace — `TilStore` (list, listByMonth, get(date), getLatest, pathFor) + `appendSection`.
- [x] Hierarchical layout: `<rootDir>/YYYY/MM/YYYY-MM-DD-keyword.md`. Tolerates missing year/month directories (returns empty).

**Phase 7a — Instance bootstrap.** Completed 2026-05-25.

- [x] `dydan77/vortex` set to template repo; instances are created from this template (private, permanent operational repo).
- [x] `git remote upstream` wired for forward (`git fetch upstream && git cherry-pick`).
- [x] Reverse cherry-pick workflow proven by aligning the framework schema to actual instance data shape (e.g. memory frontmatter schema confirmation).

**Phase 6 — `modules/report-generator`.** Completed 2026-05-25.

- [x] `@vortex-os/report-generator` workspace (depends on `@vortex-os/core` and `marked`).
- [x] `RenderOptions`, `RenderResult`, `RenderWarning`, `WarningKind` types.
- [x] `stripPrivateSections` — section-level filter via `<!-- vortex:privacy LEVEL -->...<!-- /vortex:privacy -->` markers.
- [x] `applyTemplate` + `DEFAULT_TEMPLATE` — `{{title}}` / `{{content}}` placeholder substitution.
- [x] `renderHtml` — document-level privacy check, section filter, `marked` HTML conversion, template wrap.
- [x] Smoke test: 5 cases pass.

**Phase 5 — `modules/ai-coding-pitfalls` + `modules/tool-rules`.** Completed 2026-05-25.

- [x] `@vortex-os/ai-coding-pitfalls` workspace — `Pitfall` type, `PitfallCatalog` (list, get, filterByCategory).
- [x] `@vortex-os/tool-rules` workspace — `ToolRule` type, `ToolRuleCatalog` (list, get, filterByScope, filterBySeverity).
- [x] Both use directory-of-`.md` storage with id fallback to filename stem.
- [x] Both parse via `@vortex-os/core.parseFrontmatter`.

**Phase 4 — `modules/vault-lint`.** Completed 2026-05-25.

- [x] `@vortex-os/vault-lint` workspace.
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
- [x] AGENT.md split into entry + `docs/` for progressive context loading.

**Phase 0 — Bootstrap.** Completed 2026-05-24.

- [x] Directory layout.
- [x] Entry files and `.gitignore`.
- [x] git init + GitHub repo wired.

**Framework maintenance docs added (2026-05-25).** Separate from the numbered phase line — `data/_vortex-framework-maintenance/` was introduced with 8 docs (`00-overview`, `01-module-vs-plugin`, `02-design-principles`, `03-workflow-migration`, `04-workflow-rewriter`, `05-ai-agent-guide`, `06-known-pitfalls`, `07-memory-naming-convention`). Purpose — any future AI agent can read these and continue framework evolution in the same direction without re-deriving the principles.

**Next**: Phase 8 — `modules/memory-extended` (multi-layer memory backends).

## Roadmap

| Phase | Content | Est. | Status |
|---|---|---|---|
| **0** | Bootstrap | 1-2h | ✅ |
| **1** | `core/` + unified entry point | 2-4h | ✅ |
| **2** | `modules/slash-commands` | 2h | ✅ |
| **3** | `modules/memory-system` | 2-4h | ✅ |
| **4** | `modules/vault-lint` | 2h | ✅ |
| **5** | `modules/ai-coding-pitfalls` + `tool-rules` | 2h | ✅ |
| **6** | `modules/report-generator` | 4h | ✅ |
| **7a** | Instance bootstrap (template → instance workflow) | done | ✅ |
| **7b** | `modules/til` | done | ✅ |
| **7c** | `modules/decision-log` | done | ✅ |
| **7d** | `modules/index-generator` + on-disk `_INDEX.md` | done | ✅ |
| **7e** | `plugins/session-rituals` (first plugin) | done | ✅ |
| **7f** | `modules/runbooks` + reindex `TARGETS` | done | ✅ |
| **7g** | `modules/link-rewriter` (detector v1) + `data/secrets/` + core BOM/YAML hardening | done | ✅ |
| **7h** | link-rewriter detector v3 (path-aware + case-insensitive) + nested-index mode | done | ✅ |
| **7i** | link-rewriter rewriter API (RedirectionMap + dryRun) | done | ✅ |
| **7n K** | link-rewriter `additionalExtensions` option (non-md resolution targets) | done | ✅ |
| 8 | `modules/memory-extended` (optional SQLite/Vector) | 4h | next |
| 9 | `programming-toolkit` + `qa-pipeline` + `cicd-integration` + `auto-merge` | per-cycle | planned |
| 10 | Split into per-module repositories + npm publish | gradual | planned |

The framework treats actual content migration into an instance (importing an existing personal knowledge base, fixing wiki links, retiring vault-only operational docs, etc.) as **instance-side work**, not as framework phases — every instance will have a different shape. The instance that originated this template kept its migration log; see "Reference: First instance migration case study" at the bottom of this document for that record.

## Planned Modules and Plugins

### Modules (Phase 2-7)

- `core/` — frontmatter parser (BOM-safe, YAML graceful fallback), three-tier privacy, ModuleContext paths.
- `modules/slash-commands/` — `Command`, `CommandRegistry`, `runSlash`.
- `modules/memory-system/` — markdown-frontmatter memory layer.
- `modules/vault-lint/` — directory linter.
- `modules/ai-coding-pitfalls/` — typed catalog of AI coding pitfall patterns.
- `modules/tool-rules/` — typed catalog of tool usage rules.
- `modules/report-generator/` — HTML reports with privacy-marker section filtering.
- `modules/til/` — daily work-log store with year/month layout and session-bridge helpers.
- `modules/decision-log/` — personal decision-log store with template-driven creation.
- `modules/index-generator/` — `_INDEX.md` rendering, flat and nested modes.
- `modules/runbooks/` — runbook store with `last_tested`-based stale detection.
- `modules/link-rewriter/` — wiki-link extract, resolve (path-aware + case-insensitive), check, and rewrite.

### Plugins (Phase 7e+)

- `plugins/session-rituals/` — `/session-start`, `/reindex`, `/decision`, `/til`.

### Planned (Phase 8+)

- `modules/memory-extended/` — optional SQLite/Vector backend (one of the seven multi-layer memory candidates: session-archive, config-sync, state-mirror, agent-profile, memory-sqlite, memory-vector, ...).
- `modules/programming-toolkit/`, `qa-pipeline/`, `cicd-integration/`, `auto-merge/`.

## Design Principles

1. **Modular & shareable** — each module must be independently extractable.
2. **Agent-neutral** — every agent uses the same SoT.
3. **Human readability first** — automation is secondary; preserve direct markdown editability.
4. **Gradual migration** — keep existing systems intact; migrate into `data/` incrementally.
5. **Three-tier privacy** — public/internal/personal frontmatter for automatic filtering.
6. **Progressive context loading** — agents read only what the current task requires. AGENT.md stays small; details live in `docs/` and module-local `README.md` files, loaded on demand.
7. **Safety-first transformations** — `link-rewriter`'s rewriter API and the redirection-apply scripts default to dry-run, refuse low-confidence mappings, preserve aliases/anchors, and require explicit `--apply`. Same principle scales to future migration/repair tools: measure first, transform deliberately, never auto-infer destructive changes.
8. **Detector before rewriter** — when adding a content-transforming module, build the measurement half first (`checkDirectory`, `verify`, statistics). The repair half is informed by the data, not by guesswork.
9. **Core hardening over per-caller patches** — when the same kind of input edge case (BOM, malformed frontmatter, case differences in paths) shows up at two callers, fix it in `core/` or the relevant base module so future callers inherit the fix automatically.
10. **Underscore-prefixed meta directories** — meta subdirectories of `data/` carry a leading underscore (`_meta`, `_memory`, `_templates`, `_shared-output`, `_vortex-framework-maintenance`) to keep operational/meta content visually grouped and distinct from content categories.
11. **Spec follows data, not the other way around** — when a convention doc disagrees with the implemented module and the existing data, revise the spec to match the data rather than churning the data to match a freshly written spec. The data has paid the migration cost; the spec is the cheap artifact.

---

## Reference — First instance migration case study

> The records below come from the first instance built on this template (the maintainer's personal vault → `vortex-instance`). They are kept here as a worked example of how a non-trivial existing knowledge base flows into the framework. **None of this is framework-mandated.** Other instances will have different categories, different counts, and different broken-link distributions; their migration logs belong in those instances, not in this template.

### Migration phases (instance-side)

After Phase 7i, the originating instance ran the following ad-hoc sub-phases. They produced no framework code changes beyond what is already captured in Phases 7g–7i and the maintenance docs.

| Sub-phase | Activity |
|---|---|
| 7j | First redirection-map apply (auto-collected from detector output: `Decision-Log/*` paths, `API-Tokens`). |
| 7k | Hand-curated redirections (5 high-confidence on-disk-verified mappings). |
| 7l | Bulk-migrated this maintainer's source vault `_Meta/` (29 markdown notes) into the instance, then auto-collected `_Meta/<rest>` → `meta/<rest>` redirections. |
| 7m | Remaining-broken triage tooling stabilized (`inspect-broken.mjs`); roadmap.md bulk-updated. |
| 7n A | Auto-collected redirection patterns for Sharing / claude-code-memory / HUB / API-Tokens. |
| 7n B | Framework maintenance manual added (this is in the framework — see "Framework maintenance docs added" above; the sub-phase number is retained here only for the instance's own log). |
| 7n C | `data/meta` → `data/_meta` and `data/shared-output` → `data/_shared-output` rename in the instance (mirror of the underscore-prefix convention added in Design Principle #10). |
| 7n D | Retired 18 vault-only operations docs from `data/_meta/`; moved an `external-refs/` subtree into a project location. |
| 7n E | `data/memory` → `data/_memory` and `data/templates` → `data/_templates` rename (companion to 7n C; the framework code change here landed in Phase 7g's hardening principle and a follow-up commit to `generate.mjs`, `reindex.ts`, `session-start.ts`, `verify.mjs`). |
| 7n F | Curated `_memory/` (retired 7 vault-only memories; added one synchronization-gap entry); authored `_vortex-framework-maintenance/07-memory-naming-convention.md`. |
| 7n G | `MemoryStore.list()` filter extended to exclude `_INDEX.md` in addition to `MEMORY.md` (this *is* in the framework — Phase 3 incorporates the change); naming-convention spec aligned to the implemented module (Design Principle #11 was extracted from this experience). |
| 7n I | Source-aware broken-link triage (`inspect-broken-sources.mjs` instance script); additional redirection-map rounds for nested `_INDEX`/`_README` and `Reference/Skills/security/*` patterns. |

### Migration Progress (first instance, end of sub-phase 7n G)

`data/` ended up with 14 categories — 4 meta areas (all `_`-prefixed per Design Principle #10) plus 10 content areas.

| Category | Count | Module owner |
|---|---|---|
| `_memory` | 21 | `@vortex-os/memory-system` |
| `_templates` | (small) | data-only |
| `_shared-output` | (per-cycle) | data-only |
| `_vortex-framework-maintenance` | 8 docs | data-only |
| til | 71 | `@vortex-os/til` |
| decision-log | 33 | `@vortex-os/decision-log` |
| runbooks | 6 | `@vortex-os/runbooks` |
| hubs | 5 | data-only |
| projects | ~173 | data-only |
| reference | 76 | data-only |
| reports | 8 | data-only |
| inbox | 11 | data-only |
| personal-records | 47 (12 md + 35 images) | data-only |
| secrets | 1 | data-only |
| `_meta` | 11 | data-only |
| **Total** | **~460 files** | — |

### Link Health (first instance, end of sub-phase 7n I + framework Phase 7n K)

```
Detector v1 (7g)         →  After 7n I (instance side) + 7n K (additionalExtensions)
  broken     1105            365         -66.9% (-740 links)
  resolved   50.4%           79.9%       +29.5pp
  ambiguous  236             182         -23%
  scanned    444 files       534 files
  total      2580 links      2727 links
```

The remaining 365 broken links in this instance fall outside the framework's purview — retired vault-only operations docs and instance-absent content that the source vault still references.
