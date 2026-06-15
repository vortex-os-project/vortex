import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { VECTOR_SCHEMA } from "./schema.js";
import { dot } from "./math.js";
import type {
  VectorBackend,
  VectorRow,
  VectorSearchHit,
  VectorSearchOptions,
  VectorSource,
} from "./types.js";

/**
 * Default {@link VectorBackend} (operator decision 2 / 2026-05-29):
 * in-process brute-force cosine over vectors persisted in a plain SQLite
 * table. No `sqlite-vec`, no native extension to load — which is exactly
 * why it is the default at this corpus size (tens to low hundreds of
 * memories). A full scan of a few hundred unit vectors is sub-millisecond;
 * the operational simplicity (zero extra deps, identical behavior on every
 * platform) outweighs ANN indexing until the corpus reaches ~10k vectors.
 *
 * Swap in a `SqliteVecBackend` / `QdrantBackend` (same interface) when that
 * day comes; `MemoryVectorStore` does not need to change.
 *
 * Storage detail: vectors are stored L2-normalized (the store normalizes
 * before calling `upsert`), so the cosine similarity of two stored vectors
 * is just their dot product. The query vector is normalized the same way,
 * keeping {@link search} to one dot product per row.
 */
export class BruteForceBackend implements VectorBackend {
  readonly dbPath: string;
  private db: Database.Database;

  /**
   * Open against a DB path (shares the file with `MemorySqliteStore` by
   * design) or an already-open Database handle (lets the caller reuse a
   * single connection). When given a handle, `close()` is a no-op — the
   * owner closes it.
   */
  constructor(db: string | Database.Database) {
    if (typeof db === "string") {
      mkdirSync(dirname(db), { recursive: true });
      this.dbPath = db;
      this.db = new Database(db);
      this.db.pragma("journal_mode = WAL");
      this.ownsHandle = true;
    } else {
      this.dbPath = db.name;
      this.db = db;
      this.ownsHandle = false;
    }
    this.db.exec(VECTOR_SCHEMA);
    // Additive migration for DBs created before `content_hash` existed (derived
    // store — an added column starts null, which the rebuild's staleness check
    // treats as "re-embed once to stamp it"). Mirrors the session_chunks
    // `source_ingested_at` migration.
    try {
      this.db.exec("ALTER TABLE memory_vectors ADD COLUMN content_hash TEXT");
    } catch (e) {
      // "duplicate column name" is the expected case (fresh schema / already
      // migrated) — ignore only that. Any other ALTER failure is real (locked
      // db, corruption) and must surface, not be swallowed into a confusing
      // downstream `content_hash` error.
      if (!/duplicate column/i.test(String((e as { message?: unknown })?.message ?? e))) throw e;
    }
  }

  private readonly ownsHandle: boolean;

  upsert(row: VectorRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO memory_vectors (id, source, dim, vector, content_hash)
         VALUES (@id, @source, @dim, @vector, @contentHash)`,
      )
      .run({
        id: row.id,
        source: row.source,
        dim: row.dim,
        // Float32Array → Buffer view over the same bytes (no copy of values).
        vector: Buffer.from(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength),
        contentHash: row.contentHash ?? null,
      });
  }

  delete(id: string, source?: VectorSource): boolean {
    const res = source
      ? this.db.prepare(`DELETE FROM memory_vectors WHERE id = ? AND source = ?`).run(id, source)
      : this.db.prepare(`DELETE FROM memory_vectors WHERE id = ?`).run(id);
    return res.changes > 0;
  }

  search(query: Float32Array, options?: VectorSearchOptions): readonly VectorSearchHit[] {
    const k = options?.k ?? 10;
    const idFilter = options?.ids;
    const sql = options?.source
      ? `SELECT id, source, dim, vector FROM memory_vectors WHERE source = ?`
      : `SELECT id, source, dim, vector FROM memory_vectors`;
    const rows = (options?.source
      ? this.db.prepare(sql).all(options.source)
      : this.db.prepare(sql).all()) as ReadonlyArray<RawVectorRow>;

    const hits: VectorSearchHit[] = [];
    for (const r of rows) {
      if (idFilter && !idFilter.has(r.id)) continue;
      if (r.dim !== query.length) continue; // dimension mismatch → skip (model changed)
      const vec = bufferToFloat32(r.vector);
      hits.push({ id: r.id, source: r.source as VectorSource, score: dot(query, vec) });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, k);
  }

  listIds(source?: VectorSource): readonly string[] {
    const rows = (source
      ? this.db.prepare(`SELECT id FROM memory_vectors WHERE source = ? ORDER BY id`).all(source)
      : this.db.prepare(`SELECT id FROM memory_vectors ORDER BY id`).all()) as ReadonlyArray<{ id: string }>;
    return rows.map((r) => r.id);
  }

  listHashes(source?: VectorSource): ReadonlyMap<string, string | null> {
    const rows = (source
      ? this.db.prepare(`SELECT id, content_hash FROM memory_vectors WHERE source = ?`).all(source)
      : this.db.prepare(`SELECT id, content_hash FROM memory_vectors`).all()) as ReadonlyArray<{
      id: string;
      content_hash: string | null;
    }>;
    const map = new Map<string, string | null>();
    for (const r of rows) map.set(r.id, r.content_hash ?? null);
    return map;
  }

  count(source?: VectorSource): number {
    const row = (source
      ? this.db.prepare(`SELECT COUNT(*) AS n FROM memory_vectors WHERE source = ?`).get(source)
      : this.db.prepare(`SELECT COUNT(*) AS n FROM memory_vectors`).get()) as { n: number };
    return row.n;
  }

  close(): void {
    if (this.ownsHandle) this.db.close();
  }
}

interface RawVectorRow {
  id: string;
  source: string;
  dim: number;
  vector: Buffer;
}

/** Reinterpret a stored BLOB as Float32Array (copying to guarantee alignment). */
function bufferToFloat32(buf: Buffer): Float32Array {
  // Copy into a fresh ArrayBuffer — a Buffer's underlying pool may be offset
  // such that a zero-copy Float32Array view would be mis-aligned.
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return new Float32Array(copy.buffer, 0, buf.byteLength / 4);
}
