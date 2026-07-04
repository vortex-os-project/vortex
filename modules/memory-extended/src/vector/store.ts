import { createHash } from "node:crypto";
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
import { embedInputText } from "./embedder.js";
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
   * Embed + upsert a single memory, stamping the `content_hash` of the text
   * embedded so a later rebuild can tell whether it changed. Skips (returns
   * false) when the memory has no embeddable text after trimming.
   */
  async upsert(row: MemoryRow, embed: EmbedFn): Promise<boolean> {
    // Hash EXACTLY what the model sees (the capped input): hashing the full
    // text while embedding a capped prefix re-embedded every long memory whose
    // tail changed into an identical vector — wasted model runs.
    const text = embedInputText(embeddableText(row));
    if (text.length === 0) return false;
    const vec = normalize(await embed(text));
    this.backend.upsert({
      id: row.id,
      source: "memory",
      dim: vec.length,
      vector: vec,
      contentHash: hashText(text),
    });
    return true;
  }

  /**
   * Rebuild the `memory` source from the sqlite store: re-embed each memory
   * whose embeddable text *changed* (or is new), leave unchanged ones as-is,
   * and prune vectors whose memory no longer exists. Idempotent.
   *
   * `embed` is called once per *changed* memory; pass a memoized embedder (the
   * default `createLocalEmbedder()` memoizes its pipeline) so the model loads
   * once. The skip test is **content-based**: a stored vector is reused only
   * when its `content_hash` matches the memory's current embeddable text, so an
   * *edited* memory is re-embedded on the very next rebuild — including the
   * cheap automatic session-start pass — while an unchanged corpus costs only
   * the hash compares. Rows embedded before `content_hash` existed (null) are
   * treated as stale and re-embedded once to stamp them.
   *
   * Pass `{ force: true }` to re-embed every memory regardless of hash — the
   * full-rebuild escape hatch (`npx rebuild-memory-vector`) for when the
   * *embedder itself* changed (stored vectors are stale even though the source
   * text isn't, and a model swap changes `dim`, so old vectors silently drop
   * out of search on the dimension guard). A backend without `listHashes` also
   * falls back to re-embedding all.
   */
  async rebuild(
    sqlite: MemorySqliteStore,
    embed: EmbedFn,
    options?: { readonly force?: boolean },
  ): Promise<VectorRebuildResult> {
    // force, or a backend that can't report hashes → empty map → re-embed all.
    const storedHashes = options?.force
      ? new Map<string, string | null>()
      : this.backend.listHashes?.("memory") ?? new Map<string, string | null>();
    const memories = sqlite.listAll();
    const liveIds = new Set<string>();
    let indexed = 0;
    let skipped = 0;
    for (const m of memories) {
      // Same capped-input hashing as upsert() — a tail-only change beyond the
      // embed cap no longer forces a pointless re-embed. (Hashes stored by
      // older versions were over the FULL text, so a >cap memory re-embeds
      // exactly once after this change, then stabilizes on the capped hash.)
      const text = embedInputText(embeddableText(m));
      if (text.length === 0) {
        // No embeddable text — leave it out of liveIds so any prior vector is
        // pruned below.
        skipped++;
        continue;
      }
      const prev = storedHashes.get(m.id);
      if (storedHashes.has(m.id) && prev != null && prev === hashText(text)) {
        // Unchanged since last embed — keep the vector, skip the model.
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

/** Stable content marker for the embeddable text (drives the rebuild skip test). */
function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
