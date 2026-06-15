/**
 * `vector` namespace types — semantic similarity over markdown memories.
 *
 * Phase 11c, operator decisions (2026-05-29 afternoon):
 *
 *  - **Decision 1 (embedder)** — host-injected `EmbedFn`. A default local
 *    embedder (`createLocalEmbedder`, `@huggingface/transformers` multilingual e5-small)
 *    ships with this package and loads lazily on first use; operators can
 *    swap it for an API embedder by passing their own `EmbedFn`.
 *  - **Decision 2 (backend)** — default is in-process brute-force cosine
 *    (`BruteForceBackend`), no native vector engine. The `VectorBackend`
 *    interface keeps sqlite-vec / Qdrant as drop-in upgrades once the
 *    corpus outgrows brute force (≈10k+ vectors). This intentionally
 *    deviates from the design doc's original sqlite-vec default — see
 *    `docs/memory-extended-design.md` §vector namespace revision.
 *  - **Decision 3 (storage)** — vectors live in the *same* `memory.sqlite`
 *    as a plain `memory_vectors` table (Float32 BLOB). No extension, no
 *    second file; one DB, one rebuild path.
 *  - **Decision 5 (scope)** — `source` discriminates `"memory"` vs
 *    `"session-archive"`. This cycle populates `"memory"` only; the
 *    session-archive column is plumbing for a later cycle.
 */

/** A dense embedding. Either form is accepted; the store normalizes to Float32Array. */
export type EmbedVector = Float32Array | readonly number[];

/**
 * Whether a text is being embedded as an indexed document (`passage`) or as
 * a search query (`query`). Most embedders ignore this, but asymmetric
 * retrieval models (the e5 family) require a different instruction prefix
 * for each side. `undefined` is treated as `passage` (the indexing path).
 */
export type EmbedKind = "query" | "passage";

/**
 * Host-supplied embedding function: text in, dense vector out.
 *
 * Mirrors the `LLMJudge` / `TranscriptAdapter` host-injection pattern —
 * the namespace does not hard-depend on any particular embedding runtime.
 * The default `createLocalEmbedder()` satisfies this signature; an OpenAI /
 * Voyage adapter would too.
 *
 * The optional `kind` lets asymmetric models (e5) prefix query vs passage
 * differently. Indexing call sites omit it (→ passage); only the recall
 * query path passes `"query"`. Symmetric models ignore the argument.
 *
 * Implementations should return a vector of stable dimensionality for a
 * given configuration. The store records each vector's `dim` and refuses
 * to compare across mismatched dimensions (a model change is surfaced as a
 * rebuild signal rather than silently producing garbage similarities).
 */
export type EmbedFn = (text: string, kind?: EmbedKind) => Promise<EmbedVector>;

/** Which corpus a vector belongs to. `memory` is populated this cycle. */
export type VectorSource = "memory" | "session-archive";

/** One stored vector row. */
export interface VectorRow {
  readonly id: string;
  readonly source: VectorSource;
  readonly dim: number;
  readonly vector: Float32Array;
  /**
   * Hash of the exact text that produced `vector` (the embeddable text:
   * `name + description + body` for memories). Lets a rebuild re-embed only
   * what changed. Omit/null for callers that don't track content freshness
   * by hash (session-archive rows use their own `source_ingested_at` marker).
   */
  readonly contentHash?: string | null;
}

/** A search result: id + cosine similarity (1 = identical direction). */
export interface VectorSearchHit {
  readonly id: string;
  readonly source: VectorSource;
  readonly score: number;
}

/** Options for a vector search. */
export interface VectorSearchOptions {
  /** Max hits to return. Default 10. */
  readonly k?: number;
  /** Restrict to one source. Omit to search all sources. */
  readonly source?: VectorSource;
  /**
   * Optional id allowlist — restrict the search to these ids. Used by the
   * `recall` engine to apply a SQLite hard-filter before semantic rerank.
   * Omit to search the whole index.
   */
  readonly ids?: ReadonlySet<string>;
}

/**
 * Pluggable storage + similarity backend.
 *
 * The default `BruteForceBackend` persists vectors in a SQLite table and
 * computes cosine in JavaScript. A future `SqliteVecBackend` or
 * `QdrantBackend` implements the same interface; `MemoryVectorStore` is
 * backend-agnostic.
 */
export interface VectorBackend {
  /** Insert or replace a vector for (id, source). */
  upsert(row: VectorRow): void;
  /** Remove a vector. Returns true if a row was deleted. */
  delete(id: string, source?: VectorSource): boolean;
  /** Brute-force / ANN search for the query vector. Synchronous. */
  search(query: Float32Array, options?: VectorSearchOptions): readonly VectorSearchHit[];
  /** Ids currently indexed (for drift / rebuild bookkeeping). */
  listIds(source?: VectorSource): readonly string[];
  /**
   * Map of indexed id → the `content_hash` it was embedded against (null for
   * rows predating the column). Lets a rebuild skip vectors whose source text
   * is unchanged and re-embed only the rest. **Optional**: a backend that does
   * not track content hashes simply omits it, and `rebuild` falls back to
   * re-embedding every memory (correct, just not incremental).
   */
  listHashes?(source?: VectorSource): ReadonlyMap<string, string | null>;
  /** Number of vectors indexed. */
  count(source?: VectorSource): number;
  /** Release any held resources (DB handle). */
  close(): void;
}

/** Result of {@link MemoryVectorStore.rebuild}. */
export interface VectorRebuildResult {
  /** Memories embedded + written. */
  readonly indexed: number;
  /** Memories skipped (empty text after trim). */
  readonly skipped: number;
  /** Stale vectors removed (id present in index but no longer in source). */
  readonly pruned: number;
}
