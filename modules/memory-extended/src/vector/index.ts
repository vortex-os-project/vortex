/**
 * `vector` namespace — semantic similarity over markdown memories
 * (Phase 11c, 2026-05-29).
 *
 * Default stack: host-injected `EmbedFn` (with a bundled local embedder),
 * brute-force cosine backend, vectors persisted in the shared
 * `memory.sqlite`. See `./types.ts` for the operator decisions behind each
 * default and `docs/memory-extended-design.md` §vector for rationale.
 *
 * Consumers feature-check `MemoryVectorStore` to confirm the namespace is
 * present in the installed version.
 */
export type {
  EmbedFn,
  EmbedVector,
  VectorBackend,
  VectorRebuildResult,
  VectorRow,
  VectorSearchHit,
  VectorSearchOptions,
  VectorSource,
} from "./types.js";
export { MemoryVectorStore } from "./store.js";
export type { MemoryVectorStoreOptions } from "./store.js";
export { BruteForceBackend } from "./backend-brute.js";
export { createLocalEmbedder } from "./embedder.js";
export type { LocalEmbedderOptions } from "./embedder.js";
export { normalize, toFloat32, dot, l2norm } from "./math.js";
