/**
 * Vector table — lives in the *same* `memory.sqlite` as the `sqlite`
 * namespace (operator decision 3 / 2026-05-29). No `sqlite-vec` extension:
 * the vector is stored as a raw Float32 BLOB and similarity is computed in
 * JS by {@link BruteForceBackend}. Keeping it in one DB means one rebuild
 * path and one file to delete when regenerating derived indexes.
 *
 * Composite primary key `(id, source)` lets the same id exist once per
 * corpus — a memory and a session-archive entry can both key on the same
 * stem without colliding. `dim` is stored so a search can refuse to
 * compare vectors produced by a different embedding model.
 *
 * `content_hash` records the hash of the exact text that was embedded
 * (`name + description + body` for memories — see `MemoryVectorStore`'s
 * `embeddableText`). A rebuild compares it against the source's current hash
 * to re-embed only what actually changed; null means "embedded before this
 * column existed", which the rebuild treats as stale (re-embed once to stamp
 * it). Session-archive rows leave it null — they track freshness via their
 * own `session_chunks.source_ingested_at` marker instead.
 */
export const VECTOR_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_vectors (
  id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'memory',
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  content_hash TEXT,
  PRIMARY KEY (id, source)
);

CREATE INDEX IF NOT EXISTS idx_memory_vectors_source ON memory_vectors(source);
`;
