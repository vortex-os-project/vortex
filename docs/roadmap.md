# Roadmap and Design Principles

> Phase timeline, planned modules, and design principles that guide structural decisions.
> Load this document when planning the next phase or deciding what to build.

## Current Phase

**Phase 6 — `modules/report-generator`.** Completed 2026-05-25.

- [x] `@vortex-os/report-generator` workspace (depends on `@vortex-os/core` and `marked`).
- [x] `RenderOptions`, `RenderResult`, `RenderWarning`, `WarningKind` types.
- [x] `stripPrivateSections` — section-level filter via `<!-- vortex:privacy LEVEL -->...<!-- /vortex:privacy -->` markers.
- [x] `applyTemplate` + `DEFAULT_TEMPLATE` — `{{title}}` / `{{content}}` placeholder substitution.
- [x] `renderHtml` — document-level privacy check, section filter, `marked` HTML conversion, template wrap.
- [x] Smoke test: 5 cases pass (public render, blocked document, mixed-section stripping with kept-body, default template title, custom template).

**Phase 5 — `modules/ai-coding-pitfalls` + `modules/tool-rules`.** Completed 2026-05-25.

- [x] `@vortex-os/ai-coding-pitfalls` workspace — `Pitfall` type, `PitfallCatalog` (list, get, filterByCategory).
- [x] `@vortex-os/tool-rules` workspace — `ToolRule` type, `ToolRuleCatalog` (list, get, filterByScope, filterBySeverity).
- [x] Both use directory-of-`.md` storage with id fallback to filename stem.
- [x] Both parse via `@vortex-os/core.parseFrontmatter`.
- [x] Smoke tests: 2 fixture files each — id derivation (explicit and from filename), severity extraction, filtering by category/scope/severity.

**Phase 4 — `modules/vault-lint`.** Completed 2026-05-25.

- [x] `@vortex-os/vault-lint` workspace.
- [x] Core types — `LintRule`, `LintFinding`, `LintInput`, `LintReport`, `Severity`.
- [x] `lintDirectory` runner — recursive scan, configurable extensions, applies all rules to every file.
- [x] Built-in rules — `requireFrontmatter`, `privacyValid`, `wikiLinkResolves` (with lazy cached target index).
- [x] Smoke test: 5 fixture files × 3 rules produce 4 expected findings (privacy-valid, require-frontmatter, two wiki-link-resolves).

**Phase 3 — `modules/memory-system`.** Completed 2026-05-25.

- [x] `@vortex-os/memory-system` workspace.
- [x] Memory data model — `Memory`, `MemoryFrontmatter`, `MemoryType` (user/feedback/project/reference).
- [x] `MemoryStore` — directory-backed CRUD (ensure, list, read, write, delete, has).
- [x] `writeMemoryIndex` — generates `MEMORY.md` index from store contents.
- [x] `diffStores` — computes `SyncDiff` (onlyInA, onlyInB, changed) between two stores.
- [x] Smoke test: 11 cases pass (write·read·list·index·diff empty/copy/mutated·has·delete).

**Phase 2 — `modules/slash-commands`.** Completed 2026-05-25.

- [x] `@vortex-os/slash-commands` workspace (package.json, tsconfig, README).
- [x] `Command`, `CommandArg`, `CommandInput` types (with `ModuleContext` from `@vortex-os/core`).
- [x] `CommandRegistry` (register, unregister, has, get, list).
- [x] `runSlash` runner with leading-`/` tolerance and positional arg parsing.
- [x] `CommandNotFoundError` typed error.
- [x] Smoke test: 6 cases pass (registration, dispatch, arg pass-through, context pass-through, unknown command error, empty input rejection).

**Phase 1 — `core/` + unified entry point.** Completed 2026-05-25.

- [x] npm workspace root (`package.json`, `tsconfig.base.json`).
- [x] `@vortex-os/core` package (types, frontmatter parser, privacy filter, path conventions).
- [x] Build pipeline (`npm run build` / `typecheck` across workspaces).
- [x] AGENT.md split into entry + `docs/` for progressive context loading.

**Phase 0 — Bootstrap.** Completed 2026-05-24.

- [x] Directory layout.
- [x] Entry files and `.gitignore`.
- [x] git init + GitHub private repo wired.

**Next**: Phase 7 — `data/` + gradual migration.

## Roadmap

| Phase | Content | Est. |
|---|---|---|
| **0** | Bootstrap | 1-2h |
| **1** | `core/` + unified entry point | 2-4h |
| **2** | `modules/slash-commands` | 2h |
| **3** | `modules/memory-system` | 2-4h |
| **4** | `modules/vault-lint` | 2h |
| **5** | `modules/ai-coding-pitfalls` + `tool-rules` | 2h |
| **6** | `modules/report-generator` | 4h |
| 7 | `data/` + gradual migration | gradual |
| 8 | `modules/memory-extended` (optional SQLite/Vector) | 4h |
| 9 | `programming-toolkit` + `qa-pipeline` + `cicd-integration` + `auto-merge` | per-cycle |
| 10 | Split into per-module repositories | gradual |

## Planned Modules and Plugins

### Modules (Phase 2-6)

- `modules/slash-commands/` — user slash commands.
- `modules/memory-system/` — two-layer memory.
- `modules/vault-lint/` — vault lint.
- `modules/ai-coding-pitfalls/` — AI coding pitfalls guide.
- `modules/tool-rules/` — agent tool rules.
- `modules/report-generator/` — report generator (md → html/docx/pdf).

### Plugins (Phase 8+)

- `modules/memory-extended/` — optional SQLite/Vector backend.
- `modules/programming-toolkit/`, `qa-pipeline/`, `cicd-integration/`, `auto-merge/`.

## Design Principles

1. **Modular & shareable** — each module must be independently extractable.
2. **Agent-neutral** — every agent uses the same SoT.
3. **Human readability first** — automation is secondary; preserve direct markdown editability.
4. **Gradual migration** — keep existing systems intact; migrate into `data/` incrementally.
5. **Three-tier privacy** — public/internal/personal frontmatter for automatic filtering.
6. **Progressive context loading** — agents read only what the current task requires. AGENT.md stays small; details live in `docs/` and module-local `README.md` files, loaded on demand.
