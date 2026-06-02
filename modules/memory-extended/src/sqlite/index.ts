/**
 * `sqlite` namespace — structured index over `data/_memory/*.md`.
 *
 * Phase 11a shipped (2026-05-29). Five operator decisions backed the
 * implementation; see `docs/memory-extended-design.md` §sqlite namespace
 * for the rationale:
 *
 *  1. DB file location  — `data/_indexes/memory.sqlite`
 *  2. Schema shape      — hybrid columns + frontmatter_json
 *  3. Drift policy      — log + skip (non-destructive)
 *  4. Rebuild surface   — one-shot `npm run rebuild-memory-sqlite`
 *  5. Query surface     — byType / byTag / byPrivacy / updatedSince
 *
 * Public exports below. Consumers feature-check `MemorySqliteStore` to
 * confirm the namespace is present in the installed version.
 */
export type {
  DriftEntry,
  DriftReport,
  MemoryQuery,
  MemoryRow,
} from "./types.js";
export { MemorySqliteStore } from "./store.js";
export { rebuildFromMemoryDir, readRowFromFile } from "./rebuild.js";
export type { RebuildResult } from "./rebuild.js";
export { driftCheck } from "./drift.js";
export { MEMORY_FTS_SCHEMA, searchMemoryFts, backfillMemoryFts } from "./fts.js";
export type { MemoryFtsOptions } from "./fts.js";
