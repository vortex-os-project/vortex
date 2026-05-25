# Roadmap and Design Principles

> Phase timeline, planned modules, and design principles that guide structural decisions.
> Load this document when planning the next phase or deciding what to build.

## Current Phase

**Phase 7n I — Source-aware broken triage + redirection map round.** Completed 2026-05-25.

- [x] `scripts/inspect-broken-sources.mjs` (instance) — prints source paths for a given list of broken target names. Replaces the rougher inspection-by-name workflow with one that tells the operator *who* references a broken target. Used to distinguish path-aware false positives from genuine rename/dedup misses.
- [x] Added `MANUAL_7N_I` block to `apply-redirections.mjs` (7 entries) — nested `_INDEX`/`_README` source-relative references the path-aware detector cannot resolve from arbitrary source files (verified each against on-disk targets).
- [x] Added `SECURITY_REF_PATTERN` to `apply-redirections.mjs` — auto-collects `../../Reference/Skills/security/<name>` references from `7월보안대응/external-refs/*.md` (vault used capitalized `Reference`; instance lowercased the root during migration). 8 destinations resolved.
- [x] Applied: 22 redirection entries · 19 files · 39 rewrites.
- [x] Link Health: **broken 412 → 387** (-25, -1.0pp), **resolved 78.2% → 79.1%** (+0.9pp), ambiguous 182 (≈ unchanged).
- [x] Remaining 387 broken classified as vault-side: retired `_Meta/` docs (`Vault-Architecture`, `Vault-Philosophy`, `Vault-History`, `Vault-Lint`, `Vault-Rituals`, `Obsidian-설정-스냅샷`, `Loading-Chain`, ...) and content that exists in the source vault but not the instance (`이미지-지문-차단-PoC`, `Claude-Code-실전-활용-패턴`, `Claude-Code-Memory-체계`, `feedback-master-push-user-command`).

**Phase 7n G — `_memory` verify WARNING resolution + spec alignment.** Completed 2026-05-25.

- [x] `memory-system.MemoryStore.list()` filter — `_INDEX.md` excluded alongside `MEMORY.md` (was previously memory-counted, producing a spurious missing-fields WARNING). Both framework and instance copies patched.
- [x] `feedback_vortex_repos_trusted_dirs` frontmatter flattened — `metadata.type: feedback` → top-level `type: feedback`. The other 20 memories already used top-level form; this one entry was the lone holdout.
- [x] `project_*` memory `name` fields unified to natural-language Korean labels (had been kebab-case in two entries while the rest used natural-language form).
- [x] `MEMORY.md` regenerated at 21 entries; `_INDEX.md` rewritten (instance manual index) at 21 entries with updated labels.
- [x] `_vortex-framework-maintenance/07-memory-naming-convention.md` aligned to the code's actual form — top-level `type`, natural-language `name`. The earlier spec (`metadata.type` nested, kebab-case `name`) was prescriptive guesswork that did not match the implemented module or any of the migrated memories; the spec now follows the data.
- [x] Verify result: 21 memory files, **WARNING 0, ALL CHECKS PASSED**.

**Phase 7n F — `_memory` curation + naming-convention doc.** Completed 2026-05-25.

- [x] Reviewed 27 memory entries; classified into 6 buckets (user, generic policy, VortEX-itself, work/homelab assets, work-cycle policy, **vault-only operations**).
- [x] Retired the 7 vault-only memories from the instance (`feedback_operational`, `feedback_lint_apply_explicit`, `feedback_master_push_user_command`, `feedback_session_ritual_no_skip_on_trivial_input`, `feedback_decision_log_auto_trigger`, `feedback_natural_language_command_trigger`, `feedback_vault_secrets_intentional`). The source vault retains the SoT copies — these are vault-operations memories with no meaning inside the VortEX instance.
- [x] Synchronization gap closed — `feedback_vortex_repos_trusted_dirs` (created in Phase 7g) had never been mirrored into the instance memory store; added now.
- [x] New maintenance doc — `_vortex-framework-maintenance/07-memory-naming-convention.md` (filename convention, 6-prefix decision tree, frontmatter standard, update/retirement policy). Convention left intact (rename cost > benefit); only the spec was formalized.

**Phase 7n E — `data/memory`·`data/templates` → `_memory`·`_templates` rename.** Completed 2026-05-25.

- [x] Both renamed to align with the vault's `_Meta/` underscore-prefix convention for meta directories.
- [x] Framework code updated at 12 sites (`generate.mjs`, `reindex.ts`, `session-start.ts`, `verify.mjs`, `memory-system/verify.mjs`).
- [x] Instance file rename (46 files) + `apply-redirections.mjs` Phase 7n E pattern (`META_ROOTS` consolidation across 4 roots: `_memory`, `_templates`, `_meta`, `_shared-output`).
- [x] data/ now has 14 categories with all 4 meta areas using the `_` prefix consistently.

**Phase 7n D — `data/_meta/` retirement of 18 vault-only docs + `external-refs` move.** Completed 2026-05-25.

- [x] Removed 18 vault-operations docs from `data/_meta/` (instance only; vault retains SoT) — Vault-Lint, Vault-Rituals, Vault-Architecture, etc. have no meaning inside the VortEX instance.
- [x] Moved `external-refs/` (11 md) into the `7월보안대응` project (the policy/audit content it was tracking).
- [x] `apply-redirections.mjs` Phase 7n D pattern — `_meta/external-refs/<rest>` → project location.
- [x] Final link-rewriter measurement: broken 1105 → 412 (-62.7%, resolved **78.2%**).

**Phase 7n C — `data/` meta directories underscore-prefix consistency.** Completed 2026-05-25.

- [x] `data/meta` → `data/_meta`; `data/shared-output` → `data/_shared-output`.
- [x] Three empty placeholders removed (`docs/`, `pitfalls/`, `tool-rules/`).
- [x] `apply-redirections.mjs` Phase 7n C pattern added — auto-collected 83 in-body wiki-link rewrites.

**Phase 7n B — Framework maintenance manual.** Completed 2026-05-25.

- [x] New `data/_vortex-framework-maintenance/` area — 7 docs (`00-overview`, `01-module-vs-plugin`, `02-design-principles`, `03-workflow-migration`, `04-workflow-rewriter`, `05-ai-agent-guide`, `06-known-pitfalls`).
- [x] Purpose — any future AI agent can read these and continue framework evolution in the same direction without re-deriving the principles. Treated as a first-class framework asset.
- [x] (7n F later added `07-memory-naming-convention.md`, bringing the count to 8.)

**Phase 7n A — Auto-collected redirection patterns (Sharing/CCM/HUB/API-Tokens).** Completed 2026-05-25.

- [x] Four pattern groups added to `apply-redirections.mjs`. 21 files · 54 rewrites.
- [x] Broken 407 → 367; resolved 80.5% → 81.8%.

**Phase 7m — Remaining-broken triage and policy registration.** Completed 2026-05-25.

- [x] `roadmap.md` bulk-updated for Phase 7a~7l (Migration Progress table, Link Health table, Design Principles +3).
- [x] Remaining 407 broken links classified by root cause: `CLAUDE` policy (vault-side), format errors, placeholders. All belong to vault-side cleanup (out of framework scope).
- [x] `inspect-broken.mjs` tooling stabilized for future triage rounds.

**Phase 7l — vault `_Meta/` migration + `_Meta`→`meta` redirection.** Completed 2026-05-25.

- [x] Bulk-migrated 29 markdown notes from the source vault's `_Meta/` directory into `data/meta/` (excluding `Sharing/` and `claude-code-memory/`, already migrated in Phase 7f and 7a respectively). Includes the `external-refs/` subtree.
- [x] Extended `apply-redirections.mjs` with a `META_PREFIX_PATTERNS` regex set (mirrors the `Decision-Log` pattern set). Auto-collected 51 redirection entries (`_Meta/<rest>` and `../../../_Meta/<rest>` → `meta/<rest>`).
- [x] Applied: 33 files · 123 rewrites.
- [x] Re-measurement: resolved **78.4% → 80.5%** (broken 470 → 407).
- [x] Cumulative Phase 7g → 7l: **broken 1105 → 407 (-63%, -698 links)**.

**Phase 7k — Hand-curated redirections.** Completed 2026-05-25.

- [x] Added `MANUAL_REDIRECTIONS` object to `apply-redirections.mjs` — 5 high-confidence entries verified against on-disk targets:
  - `2026-04-30-인벤토리-v1` → `2026-04-30-인벤토리` (filename suffix drift)
  - `연구활동조사표/_README` → `연구활동조사표/_INDEX` (README absent, _INDEX present)
  - `Runbooks` → `runbooks/_INDEX` (bare category name → index)
  - `gitea-values-target.yaml` → `gitea-values-target` (.yaml not indexable; .md companion exists)
  - `K3s-클러스터/K3s-트러블슈팅-교훈` → `K3s-트러블슈팅`
- [x] Ambiguous-intent candidates (e.g. `이미지-지문-차단-PoC`, `refs/README`) were intentionally skipped — rewriter's safety policy: only act on high-confidence mappings.
- [x] 17 files · 24 rewrites. Broken 452 → 437.

**Phase 7j — First redirection-map apply.** Completed 2026-05-25.

- [x] Instance script `scripts/apply-redirections.mjs` — auto-collects mappings from detector output via regex patterns (4 patterns for `Decision-Log` paths at varying relative depths).
- [x] 14 entries (13 Decision-Log + 1 API-Tokens). 18 files · 43 rewrites.
- [x] First real use of the rewriter API. Broken 490 → 452.

**Phase 7i — `modules/link-rewriter` rewriter API.** Completed 2026-05-25.

- [x] `RedirectionMap`, `RewriteOptions`, `RewriteResult`, `FileRewrite` types.
- [x] `rewriteBody` (pure transform) + `rewriteDirectory` (filesystem walk).
- [x] Safety-first design — no auto-inference; dry-run option; alias/anchor preservation (`[[Foo|alias]]` → `[[Bar|alias]]`); idempotent (re-apply yields no changes).
- [x] Verify scenarios: 5 rewriter cases (body 4 forms preserved, dry-run no-disk-touch, apply replaces, idempotent re-apply).

**Phase 7h — `link-rewriter` detector v3 + structural cleanup.** Completed 2026-05-25.

- [x] **#1 path-aware mode** — `FileIndex` enriched with `byRelPath` map. `resolveLink` branches on `/` in name: bare-name (basename), root-relative (`[[Projects/Home/foo]]`), source-relative (`[[../foo]]` with `sourcePath` option). Trailing `.md` stripped. Root-climbing guard. Resolved 50.4% → 57.7%, broken 1105 → 875 (-230).
- [x] **#2 case-insensitive fallback** — `BuildIndexOptions.caseInsensitive` adds `byRelPathLower`. Resolver tries exact path → lowercase. Bare-name lookup unchanged. Resolved 57.7% → 72.4%, broken 875 → 490 (-385).
- [x] **#3 hubs dedup** — removed 5 `_HUB-*.md` files from `data/projects/{work,home}/` (already mirrored under `data/hubs/`). Ambiguous 236 → 181 (-55).
- [x] **#4 nested index mode** — `findIndexableDirs` + `generate-nested.mjs`. Expanded `TARGETS` to `projects`, `reference`, `til`, `personal-records`. 77 (projects) + 15 (others) per-folder `_INDEX.md` files written. `projects/_INDEX.md` shrunk 22 KB → 0.7 KB by replacing the flat list with a small entry-point pointing at `work/_INDEX` and `home/_INDEX`.

**Phase 7g — `modules/link-rewriter` (detector v1) + `data/secrets/` + core hardening.** Completed 2026-05-25.

- [x] `@vortex-os/link-rewriter` workspace — `extractWikiLinks`, `FileIndex` (basename only), `resolveLink` (unique/not-found/ambiguous), `checkDirectory` walker, `topBrokenTargets` helper. Detector-first design.
- [x] `core.parseFrontmatter` — graceful fallback when YAML body fails to parse (try-catch, return empty frontmatter). Found while scanning a vault file whose frontmatter fence wrapped non-YAML content.
- [x] `data/secrets/` directory + `.gitignore` exception (`!data/secrets/`). Migrates the previously held-back `Credentials/API-Tokens.md` into a private-by-policy area (instance repo is private, Cloudflare-protected).
- [x] First instance measurement: **broken 1105, resolved 50.4%** out of 2580 wiki links.

**Phase 7f — `modules/runbooks` + reindex follow-up + bulk migration.** Completed 2026-05-25.

- [x] `@vortex-os/runbooks` workspace — `RunbookStore` (list, get, filter by status/tag/incident-type) + `getStaleByLastTested(days, ref?)` (entries without `last_tested` always returned, treated as "never verified").
- [x] `core.parseFrontmatter` — UTF-8 BOM strip (Windows-authored files often begin with `EF BB BF`).
- [x] `generate.mjs` `TARGETS` expanded to all five flat categories (memory, til, decision-log, runbooks, hubs). `session-rituals`'s `/reindex` mirrors the same list.
- [x] Migrated 5 content categories in one pass (`projects` 178 md, `reference` 76, `reports` 8, `inbox` 11, `templates/sharing` 4). README sections added to every package; `.claude-plugin/marketplace.json` introduced. Migrated `Personal-Records/` (47 files) excluding Credentials.

**Phase 7e — `plugins/session-rituals`.** Completed 2026-05-25.

- [x] First entrant in `plugins/` (cross-cutting orchestrator composing multiple modules — `slash-commands`, `til`, `decision-log`, `index-generator`, `memory-system`).
- [x] Four commands: `/session-start` (read-only report), `/reindex [dir]` (regenerate `_INDEX.md`, idempotent, supports per-target invocation), `/decision <slug> <title>` (refuses to overwrite), `/til <section-title>` (appends `## section` to today's TIL).
- [x] Returns structured results (host displays). No filesystem assumptions beyond `ModuleContext.dataDir`.

**Phase 7d — `modules/index-generator` + on-disk `_INDEX.md`.** Completed 2026-05-25.

- [x] `IndexEntry`, `RenderIndexInput`, `ScanOptions` types.
- [x] `scanDirectory` (frontmatter + H1 + description extraction, recursive option, skip `README.md` / `_INDEX.md`). Hidden and meta directories not descended into. Skip-prefix and skip-filename options.
- [x] `renderIndex` — emits `type: index` frontmatter + H1 + blockquote + entry table + related section. Empty directories render `(비어 있음)` placeholder.
- [x] `scripts/generate.mjs` (write-mode) + `verify.mjs` (in-memory). First call wrote 3 `_INDEX.md` files (memory, til, decision-log).

**Phase 7c — `modules/decision-log` + `verify-til` relaxation.** Completed 2026-05-25.

- [x] `@vortex-os/decision-log` workspace — `DecisionStore` (list, get, getByDate, getLatest, filter by status/tag/from-date/to-date) + `renderTemplate({date, slug, title, area?, tags?})`.
- [x] Flat directory layout (`<rootDir>/YYYY-MM-DD-<slug>.md`). Read-only; entry creation is `renderTemplate` + caller-write.
- [x] Migrated 33 decision-log entries from the source vault (including `_TEMPLATE.md` and `README.md`).
- [x] Side fix: `verify-til` type comparison now case-insensitive (`String(t).toLowerCase() === "til"`). Source vault's older entries use `type: TIL`, newer use `type: til`; both should validate.

**Phase 7b — `modules/til`.** Completed 2026-05-25.

- [x] `@vortex-os/til` workspace — `TilStore` (list, listByMonth, get(date), getLatest, pathFor) + `appendSection`.
- [x] Hierarchical layout: `<rootDir>/YYYY/MM/YYYY-MM-DD-keyword.md`. Tolerates missing year/month directories (returns empty).
- [x] Migrated 71 TIL entries (2026/03: 22, 2026/04: 25, 2026/05: 24).

**Phase 7a — Instance bootstrap + memory migration.** Completed 2026-05-25.

- [x] `dydan77/vortex` set to template repo; `dydan77/vortex-instance` created from template (private, permanent operational repo).
- [x] `git remote upstream` wired for forward (`git fetch upstream + git cherry-pick`).
- [x] Migrated 27 memory entries from the source vault into `data/memory/`.
- [x] Reverse cherry-pick workflow proven by aligning the framework schema to actual memory data shape.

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

**Next**: Phase 8 — `modules/memory-extended` (multi-layer memory backends). Remaining broken links (412) are classified as vault-side cleanup (CLAUDE policy + format errors + placeholders); not on the framework roadmap.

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
| **7a** | Instance bootstrap + memory migration | done | ✅ |
| **7b** | `modules/til` + TIL migration | done | ✅ |
| **7c** | `modules/decision-log` + migration | done | ✅ |
| **7d** | `modules/index-generator` + on-disk `_INDEX.md` | done | ✅ |
| **7e** | `plugins/session-rituals` (first plugin) | done | ✅ |
| **7f** | `modules/runbooks` + bulk content migration | done | ✅ |
| **7g** | `modules/link-rewriter` (detector v1) + `data/secrets/` + core BOM/YAML hardening | done | ✅ |
| **7h** | link-rewriter detector v3 (path-aware + case-insensitive) + hubs dedup + nested-index mode | done | ✅ |
| **7i** | link-rewriter rewriter API (RedirectionMap + dryRun) | done | ✅ |
| **7j** | First redirection-map apply (auto-collected) | done | ✅ |
| **7k** | Hand-curated redirections (high-confidence only) | done | ✅ |
| **7l** | vault `_Meta/` migration + `_Meta` pattern redirection | done | ✅ |
| **7m** | Remaining broken triage + roadmap bulk update + `inspect-broken.mjs` | done | ✅ |
| **7n A** | Auto-collected redirection patterns (Sharing/CCM/HUB/API-Tokens) | done | ✅ |
| **7n B** | Framework maintenance manual (`_vortex-framework-maintenance/`) | done | ✅ |
| **7n C** | `data/` meta directories `_` underscore-prefix consistency | done | ✅ |
| **7n D** | `data/_meta/` vault-only docs retirement + `external-refs` move | done | ✅ |
| **7n E** | `data/memory`·`data/templates` → `_memory`·`_templates` rename | done | ✅ |
| **7n F** | `_memory` curation + naming-convention doc | done | ✅ |
| **7n G** | `_memory` verify WARNING resolution + spec alignment | done | ✅ |
| **7n I** | Source-aware broken triage + redirection round (security pattern + nested _INDEX/_README) | done | ✅ |
| 8 | `modules/memory-extended` (optional SQLite/Vector) | 4h | next |
| 9 | `programming-toolkit` + `qa-pipeline` + `cicd-integration` + `auto-merge` | per-cycle | planned |
| 10 | Split into per-module repositories + npm publish | gradual | planned |

## Migration Progress (as of 2026-05-25, end of Phase 7n G)

`data/` has **14 categories** — 4 meta areas (all `_`-prefixed for vault `_Meta/` consistency) plus 10 content areas.

| Category | Count | Module owner | `_INDEX.md` |
|---|---|---|---|
| `_memory` | 21 | `@vortex-os/memory-system` | manual (`_INDEX.md`) + generated (`MEMORY.md`) |
| `_templates` | (small) | data-only | flat |
| `_shared-output` | (per-cycle) | data-only | flat |
| `_vortex-framework-maintenance` | 8 docs | data-only | flat |
| til | 71 | `@vortex-os/til` | flat |
| decision-log | 33 | `@vortex-os/decision-log` | flat |
| runbooks | 6 | `@vortex-os/runbooks` | flat |
| hubs | 5 (deduped) | data-only | flat |
| projects | ~173 | data-only | flat root (small) + 77 nested |
| reference | 76 | data-only | flat + 9 nested |
| reports | 8 | data-only | flat |
| inbox | 11 | data-only | flat |
| personal-records | 47 (12 md + 35 images) | data-only | 3 nested |
| secrets | 1 | data-only | — |
| `_meta` | 11 (post 7n D retirement) | data-only | flat + nested |
| **Total** | **~460 files** | — | **~100 `_INDEX.md`** |

Counts reflect the post-Phase-7n G state — Phase 7n F retired 7 vault-only memories (27 → 21) and Phase 7n D retired 18 vault-only meta docs + moved `external-refs/` into the `7월보안대응` project (29 → 11).

## Link Health (as of 2026-05-25, end of Phase 7n I)

```
Phase 7g (detector v1)  →  Phase 7n I (detector v3 + rewriter + multiple apply rounds)
  broken     1105            387         -65.0% (-718 links)
  resolved   50.4%           79.1%       +28.7pp
  ambiguous  236             182         -23%
  scanned    444 files       534 files
  total      2580 links      2727 links
```

Cumulative apply rounds across Phase 7j → 7n I applied redirection maps for Decision-Log, API-Tokens, `_Meta`, Sharing, claude-code-memory, HUB, `_meta/external-refs/*`, `_meta/templates/*`, nested `_INDEX`/`_README` source-relative refs, and `Reference/Skills/security/*` (auto-collected via pattern). The remaining 387 broken links are classified as vault-side cleanup — retired `_Meta/` docs (`Vault-*`, `Obsidian-설정-스냅샷`, `Loading-Chain`) and instance-absent content (`이미지-지문-차단-PoC`, `Claude-Code-*`, `feedback-master-push-user-command`). Not framework-actionable.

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
7. **Safety-first transformations** — `link-rewriter`'s rewriter API and the redirection-apply script default to dry-run, refuse low-confidence mappings, preserve aliases/anchors, and require explicit `--apply`. Same principle scales to future migration/repair tools: measure first, transform deliberately, never auto-infer destructive changes.
8. **Detector before rewriter** — when adding a content-transforming module, build the measurement half first (`checkDirectory`, `verify`, statistics). The repair half is informed by the data, not by guesswork.
9. **Core hardening over per-caller patches** — when the same kind of input edge case (BOM, malformed frontmatter, case differences in paths) shows up at two callers, fix it in `core/` or the relevant base module so future callers inherit the fix automatically.
10. **Underscore-prefixed meta directories** — meta subdirectories of `data/` carry a leading underscore (`_meta`, `_memory`, `_templates`, `_shared-output`, `_vortex-framework-maintenance`) to keep operational/meta content visually grouped and distinct from content categories. Mirrors the source vault's `_Meta/` convention.
11. **Spec follows data, not the other way around** — when an external spec or convention doc disagrees with the implemented module and existing data (as `07-memory-naming-convention.md` did in Phase 7n F vs the actual `memory-system` module), revise the spec to match the data rather than churning the data to match a freshly written spec. The data has paid the migration cost; the spec is the cheap artifact.
