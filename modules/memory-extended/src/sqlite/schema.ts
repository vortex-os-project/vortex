/**
 * CREATE TABLE statements + tag-table layout for the memory sqlite store.
 *
 * The schema follows operator decision 2 (2026-05-29): hybrid columns
 * for frequently-queried fields + a JSON column for the rest. Run once
 * at store open via `db.exec(SCHEMA)`; the `CREATE TABLE IF NOT EXISTS`
 * form makes it idempotent.
 *
 * No migrations infrastructure on the first cycle. If a column needs to
 * change, the next minor adds a one-shot migration script. Schema churn
 * is rare for a memory store; we trade an upfront migration runner for
 * simpler 0.x code.
 */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL,
  privacy TEXT NOT NULL DEFAULT 'internal',
  created TEXT,
  updated TEXT,
  body TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  frontmatter_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(type);
CREATE INDEX IF NOT EXISTS idx_memories_privacy ON memories(privacy);
CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(updated);

CREATE TABLE IF NOT EXISTS memory_tags (
  memory_id TEXT NOT NULL,
  tag TEXT NOT NULL,
  PRIMARY KEY (memory_id, tag),
  FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_memory_tags_tag ON memory_tags(tag);
`;
