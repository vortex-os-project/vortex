import type { MemorySqliteStore } from "../sqlite/store.js";
import type { MemoryRow } from "../sqlite/types.js";
import type { SessionArchiveStore } from "../sessionArchive/index.js";
import { BruteForceBackend } from "./backend-brute.js";
import { normalize } from "./math.js";
import {
  SessionChunkStore,
  rebuildSessionVectors,
  type SessionRebuildOptions,
  type SessionRebuildResult,
} from "./session.js";
import type {
  EmbedFn,
  VectorBackend,
  VectorRebuildResult,
  VectorSearchHit,
  VectorSearchOptions,
  VectorSource,
} from "./types.js";

/** Options for {@link MemoryVectorStore}. */
export interface MemoryVectorStoreOptions {
  /**
   * Either a DB path (shares `memory.sqlite` with the sqlite namespace —
   * the recommended default) or a pre-built {@link VectorBackend}. A path
   * uses the default {@link BruteForceBackend}.
   */
  readonly db?: string;
  readonly backend?: VectorBackend;
}

/**
 * Semantic index over markdown memories. Backend-agnostic: the default is
 * brute-force cosine in a shared SQLite table, but any {@link VectorBackend}
 * works.
 *
 * The embedding text for a memory is `name + description + body` — the
 * fields a human would skim to judge relevance. The text is embedded, the
 * vector L2-normalized, and stored under `source = "memory"`.
 *
 * Source of truth remains the markdown (see design §Non-goal). This index
 * is derived and fully rebuildable from `MemorySqliteStore`.
 */
export class MemoryVectorStore {
  private readonly backend: VectorBackend;
  /** Shared DB path, when known — enables session-chunk metadata storage. */
  private readonly dbPath?: string;

  constructor(options: MemoryVectorStoreOptions = {}) {
    if (options.backend) {
      this.backend = options.backend;
      if ("dbPath" in options.backend && typeof (options.backend as { dbPath?: unknown }).dbPath === "string") {
        this.dbPath = (options.backend as { dbPath: string }).dbPath;
      }
    } else if (options.db) {
      this.backend = new BruteForceBackend(options.db);
      this.dbPath = options.db;
    } else {
      throw new Error("MemoryVectorStore requires either { db } or { backend }.");
    }
  }

  /** Underlying backend (escape hatch for advanced callers). */
  get vectorBackend(): VectorBackend {
    return this.backend;
  }

  /**
   * Embed + upsert a single memory. Skips (returns false) when the memory
   * has no embeddable text after trimming.
   */
  async upsert(row: MemoryRow, embed: EmbedFn): Promise<boolean> {
    const text = embeddableText(row);
    if (text.length === 0) return false;
    const vec = normalize(await embed(text));
    this.backend.upsert({ id: row.id, source: "memory", dim: vec.length, vector: vec });
    return true;
  }

  /**
   * Rebuild the `memory` source from the sqlite store: embed each memory,
   * upsert it, and prune vectors whose memory no longer exists. Idempotent.
   *
   * `embed` is called once per memory; pass a memoized embedder (the
   * default `createLocalEmbedder()` memoizes its pipeline) so the model
   * loads once.
   *
   * With `{ onlyMissing: true }` a memory that already has a vector is left
   * untouched (not re-embedded) — the incremental mode used by the automatic
   * session-start pass so it embeds only newly-added memories and stays cheap.
   * Pruning of deleted memories still runs. Caveat: a memory *edited* in place
   * keeps its prior vector until a full rebuild (`onlyMissing` omitted, e.g.
   * `npx rebuild-memory-vector`), since presence — not content — is the skip
   * test; its sqlite hard-filter row is always current.
   */
  async rebuild(
    sqlite: MemorySqliteStore,
    embed: EmbedFn,
    options?: { readonly onlyMissing?: boolean },
  ): Promise<VectorRebuildResult> {
    const existing = options?.onlyMissing ? new Set(this.backend.listIds("memory")) : null;
    const memories = sqlite.listAll();
    const liveIds = new Set<string>();
    let indexed = 0;
    let skipped = 0;
    for (const m of memories) {
      if (existing?.has(m.id)) {
        // Already vectorized — keep it (so it is not pruned) and skip the embed.
        liveIds.add(m.id);
        skipped++;
        continue;
      }
      const ok = await this.upsert(m, embed);
      if (ok) {
        liveIds.add(m.id);
        indexed++;
      } else {
        skipped++;
      }
    }
    let pruned = 0;
    for (const id of this.backend.listIds("memory")) {
      if (!liveIds.has(id)) {
        if (this.backend.delete(id, "memory")) pruned++;
      }
    }
    return { indexed, skipped, pruned };
  }

  /**
   * Rebuild the `session-archive` source: segment each archived session into
   * topic chunks (embedding-similarity), embed each chunk, store the vector
   * + a metadata row for hydration. Requires a db-backed store (construct
   * with `{ db }`, or a backend exposing `dbPath`) so the `session_chunks`
   * metadata table can live alongside the vectors.
   */
  async rebuildSessions(
    sessions: SessionArchiveStore,
    embed: EmbedFn,
    options?: SessionRebuildOptions,
  ): Promise<SessionRebuildResult> {
    if (!this.dbPath) {
      throw new Error(
        "rebuildSessions requires a db-backed MemoryVectorStore (construct with { db }) so session-chunk metadata can be stored.",
      );
    }
    const chunks = new SessionChunkStore(this.dbPath);
    try {
      return await rebuildSessionVectors(this.backend, chunks, sessions, embed, options);
    } finally {
      chunks.close();
    }
  }

  /**
   * Semantic search. Embeds `queryText`, normalizes, and asks the backend
   * for the top-k closest vectors. `options.ids` restricts the candidate
   * set (the `recall` engine uses this to apply a SQLite hard-filter
   * first). `options.source` restricts by corpus.
   */
  async search(
    queryText: string,
    embed: EmbedFn,
    options?: VectorSearchOptions,
  ): Promise<readonly VectorSearchHit[]> {
    const q = normalize(await embed(queryText, "query"));
    return this.backend.search(q, options);
  }

  /** Synchronous search when the caller already holds a query vector. */
  searchVector(
    queryVector: Float32Array,
    options?: VectorSearchOptions,
  ): readonly VectorSearchHit[] {
    return this.backend.search(normalize(queryVector), options);
  }

  count(source?: VectorSource): number {
    return this.backend.count(source);
  }

  close(): void {
    this.backend.close();
  }
}

/** Build the text embedded for a memory: name + description + body. */
function embeddableText(row: MemoryRow): string {
  return [row.name, row.description, row.body]
    .map((s) => (s ?? "").trim())
    .filter((s) => s.length > 0)
    .join("\n\n")
    .trim();
}
