import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { SCHEMA } from "./schema.js";
import { MEMORY_FTS_SCHEMA, backfillMemoryFts, searchMemoryFts } from "./fts.js";
import type { MemoryFtsOptions } from "./fts.js";
import type { MemoryQuery, MemoryRow } from "./types.js";

/**
 * SQLite-backed store mirroring `data/_memory/*.md`. The store is a
 * derived index — markdown remains the source of truth (see
 * `docs/memory-extended-design.md` §Non-goal). Delete the .sqlite file
 * and re-run `npm run rebuild-memory-sqlite` to regenerate.
 *
 * Construction is open(path) — synchronous; better-sqlite3 is sync by
 * design. Close with `close()` to release the file lock (matters on
 * Windows; less so on POSIX).
 *
 * Query surface is the minimal four (operator decision 5 / 2026-05-29):
 * `byType`, `byTag`, `byPrivacy`, `updatedSince`. They compose via the
 * generic `query(q)` method when more than one filter is needed.
 *
 * Writes are `upsert` (INSERT OR REPLACE) + `deleteById`, plus `reconcile`
 * (mirror the store to a given row set in one transaction — upsert live rows,
 * delete orphans). The schema's ON DELETE CASCADE handles tag-table cleanup
 * for free.
 */
export class MemorySqliteStore {
  readonly dbPath: string;
  private db: Database.Database;

  constructor(dbPath: string) {
    // Restrict the index dir/file on multi-user POSIX hosts (no-op on Windows).
    // The sqlite index mirrors data/_memory/*.md, so keep it owner-only.
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    chmodQuietly(dirname(dbPath), 0o700);
    this.dbPath = dbPath;
    this.db = new Database(dbPath);
    chmodQuietly(dbPath, 0o600);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(SCHEMA);
    // Keyword (FTS5) lane for P3 hybrid search. Additive + idempotent; the
    // backfill lights it up on an instance whose memory.sqlite pre-dates it.
    this.db.exec(MEMORY_FTS_SCHEMA);
    backfillMemoryFts(this.db);
  }

  close(): void {
    this.db.close();
  }

  /** Upsert a row + its tags. Atomic via SQLite transaction. */
  upsert(row: MemoryRow): void {
    this.db.transaction(() => this.upsertWithin(row))();
  }

  /** Delete a row + its tags (cascade) + its keyword-lane (memory_fts) row. */
  deleteById(id: string): boolean {
    return this.db.transaction(() => this.deleteWithin(id))() > 0;
  }

  /**
   * Reconcile the store to exactly `rows`: upsert every given row and delete
   * any existing row whose id is NOT in the set — all in ONE transaction, so
   * a reader never sees a half-mirrored index and a crash mid-way rolls back
   * cleanly. This is how `rebuildFromMemoryDir` makes sqlite (and its FTS/tag
   * lanes) a faithful mirror of `data/_memory`, pruning the orphan rows a
   * deleted/renamed file would otherwise leave behind.
   *
   * The caller is responsible for the wipe-out guard (do not pass an empty
   * `rows` derived from a transient/partial directory read — see
   * `rebuildFromMemoryDir`).
   */
  reconcile(rows: readonly MemoryRow[]): { upserted: number; deleted: number } {
    const liveIds = new Set(rows.map((r) => r.id));
    return this.db.transaction(() => {
      const existing = this.db.prepare(`SELECT id FROM memories`).all() as ReadonlyArray<{ id: string }>;
      let deleted = 0;
      for (const { id } of existing) {
        if (!liveIds.has(id)) {
          this.deleteWithin(id);
          deleted++;
        }
      }
      for (const row of rows) this.upsertWithin(row);
      return { upserted: rows.length, deleted };
    })();
  }

  /** Count of rows currently in the store. */
  count(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM memories`).get() as { n: number }).n;
  }

  /** Statements for one upsert — caller wraps in a transaction. */
  private upsertWithin(row: MemoryRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO memories
         (id, name, description, type, privacy, created, updated, body, body_hash, frontmatter_json)
         VALUES (@id, @name, @description, @type, @privacy, @created, @updated, @body, @bodyHash, @frontmatterJson)`,
      )
      .run({
        id: row.id,
        name: row.name,
        description: row.description,
        type: row.type,
        privacy: row.privacy,
        created: row.created,
        updated: row.updated,
        body: row.body,
        bodyHash: row.bodyHash,
        frontmatterJson: row.frontmatterJson,
      });
    this.db.prepare(`DELETE FROM memory_tags WHERE memory_id = ?`).run(row.id);
    const tagInsert = this.db.prepare(
      `INSERT INTO memory_tags (memory_id, tag) VALUES (?, ?)`,
    );
    for (const tag of row.tags) tagInsert.run(row.id, tag);
    // Keyword (FTS5) lane — keep memory_fts in lockstep within the same tx so
    // it can never drift. memories uses INSERT OR REPLACE (reassigns rowid),
    // so we DELETE+INSERT by the stored `mid`, not an external-content link.
    this.db.prepare(`DELETE FROM memory_fts WHERE mid = ?`).run(row.id);
    this.db
      .prepare(`INSERT INTO memory_fts(mid, name, description, body) VALUES (?, ?, ?, ?)`)
      .run(row.id, row.name, row.description, row.body);
  }

  /** Statements for one delete — caller wraps in a transaction. Returns rows removed. */
  private deleteWithin(id: string): number {
    // memory_fts is a virtual table (no FK cascade), so clear it explicitly.
    this.db.prepare(`DELETE FROM memory_fts WHERE mid = ?`).run(id);
    return this.db.prepare(`DELETE FROM memories WHERE id = ?`).run(id).changes;
  }

  /** Return all rows. Use sparingly — primarily for rebuild + drift scans. */
  listAll(): readonly MemoryRow[] {
    const rows = this.db
      .prepare(`SELECT id, name, description, type, privacy, created, updated, body, body_hash, frontmatter_json FROM memories`)
      .all() as ReadonlyArray<RawRow>;
    return rows.map((r) => this.hydrate(r));
  }

  /** Read a single row by id (or null if absent). */
  getById(id: string): MemoryRow | null {
    const row = this.db
      .prepare(`SELECT id, name, description, type, privacy, created, updated, body, body_hash, frontmatter_json FROM memories WHERE id = ?`)
      .get(id) as RawRow | undefined;
    return row ? this.hydrate(row) : null;
  }

  /**
   * Keyword (FTS5) search over memories — P3 hybrid search. Returns memory ids
   * best-first (the order is the keyword lane's rank for fusion). Thin wrapper
   * so callers never touch the raw db handle.
   */
  keywordSearch(query: string, options: MemoryFtsOptions): string[] {
    return searchMemoryFts(this.db, query, options);
  }

  byType(type: string): readonly MemoryRow[] {
    return this.query({ type: [type] });
  }

  byTag(tag: string): readonly MemoryRow[] {
    return this.query({ tags: [tag] });
  }

  byPrivacy(privacy: string): readonly MemoryRow[] {
    return this.query({ privacy: [privacy] });
  }

  /**
   * Memories with `updated` >= the given ISO date string (or epoch ms).
   * Accepts ms because that's how the orchestrator typically tracks
   * "since last consolidate run."
   */
  updatedSince(since: string | number): readonly MemoryRow[] {
    const iso = typeof since === "number"
      ? new Date(since).toISOString().slice(0, 10)
      : since;
    return this.query({ updatedSinceMs: new Date(iso).getTime() });
  }

  /**
   * Composite query. All present fields AND together; list-valued fields
   * OR within themselves. Use this when more than one filter applies; the
   * single-field helpers above are thin wrappers.
   */
  query(q: MemoryQuery): readonly MemoryRow[] {
    const wheres: string[] = [];
    const params: unknown[] = [];
    if (q.type && q.type.length > 0) {
      wheres.push(`type IN (${q.type.map(() => "?").join(", ")})`);
      params.push(...q.type);
    }
    if (q.privacy && q.privacy.length > 0) {
      wheres.push(`privacy IN (${q.privacy.map(() => "?").join(", ")})`);
      params.push(...q.privacy);
    }
    if (q.updatedSinceMs !== undefined) {
      const iso = new Date(q.updatedSinceMs).toISOString().slice(0, 10);
      wheres.push(`updated >= ?`);
      params.push(iso);
    }
    let baseSql = `SELECT m.id, m.name, m.description, m.type, m.privacy, m.created, m.updated, m.body, m.body_hash, m.frontmatter_json FROM memories m`;
    if (q.tags && q.tags.length > 0) {
      baseSql += ` JOIN memory_tags t ON t.memory_id = m.id`;
      wheres.push(`t.tag IN (${q.tags.map(() => "?").join(", ")})`);
      params.push(...q.tags);
    }
    if (wheres.length > 0) baseSql += ` WHERE ${wheres.join(" AND ")}`;
    baseSql += ` GROUP BY m.id ORDER BY m.updated DESC NULLS LAST`;

    let rows: ReadonlyArray<RawRow>;
    try {
      rows = this.db.prepare(baseSql).all(...params) as ReadonlyArray<RawRow>;
    } catch {
      // SQLite versions older than 3.30 reject `NULLS LAST`. Fall back.
      const safeSql = baseSql.replace(" NULLS LAST", "");
      rows = this.db.prepare(safeSql).all(...params) as ReadonlyArray<RawRow>;
    }
    return rows.map((r) => this.hydrate(r));
  }

  private hydrate(r: RawRow): MemoryRow {
    const tagRows = this.db
      .prepare(`SELECT tag FROM memory_tags WHERE memory_id = ? ORDER BY tag ASC`)
      .all(r.id) as ReadonlyArray<{ tag: string }>;
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      type: r.type,
      privacy: r.privacy,
      created: r.created,
      updated: r.updated,
      body: r.body,
      bodyHash: r.body_hash,
      frontmatterJson: r.frontmatter_json,
      tags: tagRows.map((t) => t.tag),
    };
  }
}

// Best-effort POSIX permission hardening. Intentional no-op on Windows /
// unsupported FS — the index must open even if the mode bit cannot be set.
function chmodQuietly(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    /* no-op on Windows / unsupported FS */
  }
}

interface RawRow {
  id: string;
  name: string;
  description: string;
  type: string;
  privacy: string;
  created: string | null;
  updated: string | null;
  body: string;
  body_hash: string;
  frontmatter_json: string;
}
