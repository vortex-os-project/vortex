/**
 * SQLite schema for the ontos derived index.
 *
 * The markdown frontmatter `ontos:` block is the source of truth; this index is
 * a regenerable derivative (delete the .sqlite file and re-run `rebuild-ontos`).
 * Multi-hop traversal is a recursive CTE over `relations` — no graph DB
 * (TypeDB/Neo4j) is needed at Phase 1 scale (see the build spec, storage section).
 */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS objects (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  subtype TEXT,
  label TEXT NOT NULL,
  source TEXT
);
CREATE INDEX IF NOT EXISTS idx_objects_type ON objects(type);

CREATE TABLE IF NOT EXISTS relations (
  rel_id TEXT PRIMARY KEY,
  rel TEXT NOT NULL,
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  provenance TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 1.0,
  confirmed TEXT,
  evidence TEXT,
  FOREIGN KEY (source_id) REFERENCES objects(id) ON DELETE CASCADE,
  FOREIGN KEY (target_id) REFERENCES objects(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_relations_source ON relations(source_id, rel);
CREATE INDEX IF NOT EXISTS idx_relations_target ON relations(target_id, rel);

CREATE TABLE IF NOT EXISTS aliases (
  alias TEXT PRIMARY KEY,
  canonical_id TEXT NOT NULL,
  FOREIGN KEY (canonical_id) REFERENCES objects(id) ON DELETE CASCADE
);
`;
