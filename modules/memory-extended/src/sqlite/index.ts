/**
 * Phase 11a — `sqlite` namespace skeleton.
 *
 * Empty on purpose. The implementation lands once these decisions are
 * taken (operator's call; do not pick defaults silently):
 *
 *  1. **Schema shape.** What columns does the structured table of memories
 *     carry — the raw frontmatter as JSON, a flattened subset of well-known
 *     fields (`name`, `type`, `privacy`, `created`, `updated`, `tags`), or
 *     both? The first is simpler; the second enables WHERE clauses without
 *     extracting JSON every query. The hybrid keeps both but pays disk cost.
 *
 *  2. **Source of truth boundary.** Markdown in `data/_memory/` remains
 *     canonical (`docs/memory-extended-design.md` §Non-goal). The sqlite
 *     mirror is rebuildable from markdown at any time. Drift detection then
 *     means *"the sqlite row disagrees with the markdown file's parsed
 *     frontmatter"* — what does the namespace do on drift? Log + skip? Auto
 *     re-import? Surface a `/curate`-style proposal? Operator preference is
 *     between non-destructive (log + skip) and propose-not-auto-create
 *     (surface a proposal). Auto re-import is out — it would silently
 *     overwrite local edits.
 *
 *  3. **Rebuild script vs reactive watch.** `rebuild-memory-sqlite` (a one-
 *     shot `npm run` script under `modules/memory-extended/scripts/`) is the
 *     baseline. A filesystem watcher that incrementally updates rows on
 *     write is an optional add-on — useful only if drift detection becomes
 *     a hot path. Defer until 11c lands and we know whether reactive update
 *     is needed for the recall pipeline.
 *
 *  4. **Hard-filter query surface.** What query primitives does this
 *     namespace expose? At minimum: `byType(type)`, `byTag(tag)`,
 *     `byPrivacy(level)`, `updatedSince(ms)`. The recall namespace (Phase
 *     11c) builds its sqlite-vec hybrid on top of these — the surface
 *     decision here shapes what 11c can express.
 *
 *  5. **DB file location.** `data/_memory/sqlite.db` keeps it next to the
 *     source markdown (visible, easy to delete + rebuild). `data/_session-
 *     archive/` already hosts a sqlite db for that namespace; aligning under
 *     `data/_indexes/memory.sqlite` would group all derived indexes
 *     together. Operator preference TBD.
 *
 * Once decisions 1-5 land, the skeleton expands to:
 *   - types.ts           Row + Query shapes
 *   - schema.ts          CREATE TABLE / migration runner
 *   - store.ts           open / close / read methods
 *   - rebuild.ts         scan _memory/ + reseed table
 *   - drift.ts           compare markdown ↔ table; emit drift report
 *   - scripts/rebuild-memory-sqlite.mjs   one-shot rebuild CLI
 *
 * Until then, this file deliberately exports nothing. The namespace is
 * reserved in the package layout so add-on consumers can detect "11a not
 * yet shipped" by feature-checking exports rather than guessing from the
 * version string.
 */

// Intentional placeholder — see the comment above.
export {};
