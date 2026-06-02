import type Database from "better-sqlite3";
import { buildFtsQuery } from "../recall/ftsQuery.js";

/**
 * Keyword (FTS5) lane over memories — P3 hybrid search.
 *
 * A REGULAR stored-content FTS5 table (NOT contentless — see design §11 R4):
 * it keeps its own copy of name/description/body so an upsert (the `memories`
 * table uses INSERT OR REPLACE, which reassigns the integer rowid on every
 * edit — verified) can be mirrored by a plain DELETE+INSERT on the stored
 * `mid` without the rowid-desync an external-content+trigger table would hit.
 * `mid` is the `memories.id` (TEXT), UNINDEXED, returned by MATCH for join-back.
 *
 * `trigram` gives Korean substring matching + ASCII case-folding; sub-3-codepoint
 * terms (which trigram cannot match) fall back to LIKE over the source `memories`
 * table. The table lives in the gitignored memory.sqlite and is a pure function
 * of `memories` (rebuilt from data/_memory/*.md) — no new source of truth.
 */
export const MEMORY_FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  mid UNINDEXED,
  name,
  description,
  body,
  tokenize = 'trigram'
);
`;

export interface MemoryFtsOptions {
  readonly limit: number;
  /** Optional memory-id allowlist (hard-filter parity with the vector lane). */
  readonly ids?: ReadonlySet<string>;
}

/**
 * Keyword search over memories. Returns memory ids best-first — the order IS
 * the keyword lane's rank for RRF fusion. bm25 column weights name>description>
 * body. For any sub-3-codepoint query term, a bounded, deterministic LIKE over
 * `memories` is merged in (trigram cannot match <3 codepoints — verified). The
 * `ids` allowlist (when given) is applied in JS; the corpus is small.
 */
export function searchMemoryFts(
  db: Database.Database,
  query: string,
  options: MemoryFtsOptions,
): string[] {
  const { match, shortTerms, hasTokens } = buildFtsQuery(query);
  if (!hasTokens) return [];

  // The id allowlist is applied IN SQL (not after LIMIT) so a filtered memory
  // ranked just below the unfiltered top `limit` is not dropped (Codex F4). FTS5
  // permits constraining the UNINDEXED `mid` column alongside MATCH.
  const idList = options.ids ? [...options.ids] : null;
  const placeholders = idList ? idList.map(() => "?").join(",") : "";
  const seen = new Set<string>();
  const out: string[] = [];
  const take = (mid: string): void => {
    if (seen.has(mid)) return;
    seen.add(mid);
    out.push(mid);
  };

  if (match) {
    const where = idList ? `memory_fts MATCH ? AND mid IN (${placeholders})` : `memory_fts MATCH ?`;
    const rows = db
      .prepare(
        `SELECT mid, bm25(memory_fts, 3.0, 2.0, 1.0) AS rank
         FROM memory_fts
         WHERE ${where}
         ORDER BY rank
         LIMIT ?`,
      )
      .all(match, ...(idList ?? []), options.limit) as ReadonlyArray<{ mid: string }>;
    for (const r of rows) take(r.mid);
  }

  // Sub-3-codepoint terms: LIKE over the source memories table (the trigram
  // index cannot match them). Deterministic ORDER BY before LIMIT (design §14);
  // `updated DESC` puts NULLs last in SQLite, matching "null sorts after real".
  for (const term of shortTerms) {
    const like = `%${escapeLike(term)}%`;
    const idFilter = idList ? ` AND id IN (${placeholders})` : "";
    const rows = db
      .prepare(
        `SELECT id AS mid FROM memories
         WHERE (name LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')${idFilter}
         ORDER BY updated DESC, id ASC
         LIMIT ?`,
      )
      .all(like, like, like, ...(idList ?? []), options.limit) as ReadonlyArray<{ mid: string }>;
    for (const r of rows) take(r.mid);
  }

  return out.slice(0, options.limit);
}

/** Escape LIKE metacharacters so a literal %, _, or \ in a term is matched verbatim. */
function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Backfill memory_fts from `memories` when the FTS table is empty but memories
 * is not — i.e. the memory.sqlite pre-dates this feature. Idempotent and guarded
 * (a no-op once memory_fts has any row); cheap at memory-corpus scale. Run once
 * at store open so the keyword lane goes live with no manual rebuild.
 */
export function backfillMemoryFts(db: Database.Database): void {
  const ftsCount = (db.prepare(`SELECT count(*) AS c FROM memory_fts`).get() as { c: number }).c;
  if (ftsCount > 0) return;
  const memCount = (db.prepare(`SELECT count(*) AS c FROM memories`).get() as { c: number }).c;
  if (memCount === 0) return;
  const tx = db.transaction(() => {
    db.exec(
      `INSERT INTO memory_fts(mid, name, description, body)
       SELECT id, name, description, body FROM memories`,
    );
  });
  tx();
}
