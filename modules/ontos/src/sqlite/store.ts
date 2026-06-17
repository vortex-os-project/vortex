import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { SCHEMA } from "./schema.js";
import type { OntObject, OntRelation, RelationType, WalkStep } from "../types.js";

/**
 * §5-bis relation-id recipe. Stable over the (source, relation, target) triple,
 * so re-accepting the same relation is idempotent (never duplicates).
 */
export function makeRelId(sourceId: string, rel: RelationType, targetId: string): string {
  // Newline separates the triple in the preimage: ids derive from filenames /
  // frontmatter keys and never contain a newline, so distinct triples cannot
  // collide on the preimage (a "|"-separated preimage could, since ids may hold "|").
  return createHash("sha256").update(`${sourceId}\n${rel}\n${targetId}`).digest("hex").slice(0, 16);
}

export interface TraverseOptions {
  /** Hop limit, capped at 3 (§5B). */
  readonly maxHops?: number;
  /** Restrict to these edge types (empty = all). */
  readonly rels?: readonly RelationType[];
}

interface RelationRow {
  rel_id: string;
  rel: string;
  source_id: string;
  target_id: string;
  provenance: string;
  confidence: number;
  confirmed: string | null;
  evidence: string | null;
}

function rowToRelation(r: RelationRow): OntRelation {
  return {
    relId: r.rel_id,
    rel: r.rel as RelationType,
    sourceId: r.source_id,
    targetId: r.target_id,
    provenance: r.provenance as OntRelation["provenance"],
    confidence: r.confidence,
    confirmed: r.confirmed,
    evidence: r.evidence,
  };
}

/**
 * SQLite-backed ontos index. Markdown `ontos:` frontmatter is the source of
 * truth; this is a regenerable derived index. Sync API (better-sqlite3); call
 * `close()` to release the file lock (matters on Windows).
 */
export class OntosStore {
  readonly dbPath: string;
  private db: Database.Database;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  /** Run a function inside one transaction (bulk upserts during a rebuild). */
  transaction(fn: () => void): void {
    this.db.transaction(fn)();
  }

  /**
   * Empty all tables so a walk-and-upsert becomes a TRUE rebuild: stale objects
   * and relations from deleted/renamed records, or from a changed recurrence_key
   * / removed rule, do not linger (which would skew recurrenceCount). Call before
   * re-populating from a full record walk.
   */
  clear(): void {
    this.db.exec("DELETE FROM relations; DELETE FROM aliases; DELETE FROM objects;");
  }

  upsertObject(obj: OntObject): void {
    this.db
      .prepare(
        `INSERT INTO objects (id, type, subtype, label, source)
         VALUES (@id, @type, @subtype, @label, @source)
         ON CONFLICT(id) DO UPDATE SET
           type = excluded.type, subtype = excluded.subtype,
           label = excluded.label, source = excluded.source`,
      )
      .run({
        id: obj.id,
        type: obj.type,
        subtype: obj.subtype ?? null,
        label: obj.label,
        source: obj.source ?? null,
      });
  }

  /** Idempotent on relId (§5-bis): re-accepting the same relation updates, never duplicates. */
  upsertRelation(rel: OntRelation): void {
    this.db
      .prepare(
        `INSERT INTO relations (rel_id, rel, source_id, target_id, provenance, confidence, confirmed, evidence)
         VALUES (@relId, @rel, @sourceId, @targetId, @provenance, @confidence, @confirmed, @evidence)
         ON CONFLICT(rel_id) DO UPDATE SET
           provenance = excluded.provenance, confidence = excluded.confidence,
           confirmed = excluded.confirmed, evidence = excluded.evidence`,
      )
      .run({
        relId: rel.relId,
        rel: rel.rel,
        sourceId: rel.sourceId,
        targetId: rel.targetId,
        provenance: rel.provenance,
        confidence: rel.confidence,
        confirmed: rel.confirmed ?? null,
        evidence: rel.evidence ?? null,
      });
  }

  addAlias(alias: string, canonicalId: string): void {
    this.db
      .prepare(
        `INSERT INTO aliases (alias, canonical_id) VALUES (?, ?)
         ON CONFLICT(alias) DO UPDATE SET canonical_id = excluded.canonical_id`,
      )
      .run(alias, canonicalId);
  }

  /** §3 identity: resolve a name to a canonical object id (a real object id wins, then an alias). */
  resolveAlias(name: string): string | null {
    const direct = this.db.prepare(`SELECT id FROM objects WHERE id = ?`).get(name) as
      | { id: string }
      | undefined;
    if (direct) return direct.id;
    const row = this.db.prepare(`SELECT canonical_id FROM aliases WHERE alias = ?`).get(name) as
      | { canonical_id: string }
      | undefined;
    return row ? row.canonical_id : null;
  }

  getObject(id: string): OntObject | null {
    const row = this.db
      .prepare(`SELECT id, type, subtype, label, source FROM objects WHERE id = ?`)
      .get(id) as
      | { id: string; type: string; subtype: string | null; label: string; source: string | null }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      type: row.type as OntObject["type"],
      subtype: (row.subtype as OntObject["subtype"]) ?? null,
      label: row.label,
      source: row.source,
    };
  }

  /** Outgoing relations from an object, optionally filtered by relation type. */
  neighbors(id: string, rels?: readonly RelationType[]): OntRelation[] {
    const rows = (
      rels && rels.length
        ? this.db
            .prepare(
              `SELECT * FROM relations WHERE source_id = ? AND rel IN (${rels.map(() => "?").join(",")})`,
            )
            .all(id, ...rels)
        : this.db.prepare(`SELECT * FROM relations WHERE source_id = ?`).all(id)
    ) as RelationRow[];
    return rows.map(rowToRelation);
  }

  /**
   * Multi-hop walk via recursive CTE — capped at maxHops (default 3, §5B) and
   * cycle-guarded: a node never re-enters its own path. The path is delimited
   * with ">" so the membership check is token-exact (not a loose substring).
   * No graph DB is needed for this scale.
   */
  traverse(startId: string, opts: TraverseOptions = {}): WalkStep[] {
    const maxHops = Math.min(opts.maxHops ?? 3, 3);
    const rels = opts.rels ?? [];
    const relFilter = rels.length ? `AND r.rel IN (${rels.map(() => "?").join(",")})` : "";
    // Path tokens are newline-delimited: ids never contain a newline, so the
    // membership check is exact (a ">"-delimiter could false-match an id that
    // legitimately contains ">").
    const sql = `
      WITH RECURSIVE walk(node, depth, path) AS (
        SELECT ?, 0, char(10) || ? || char(10)
        UNION ALL
        SELECT r.target_id, w.depth + 1, w.path || r.target_id || char(10)
        FROM relations r JOIN walk w ON r.source_id = w.node
        WHERE w.depth < ? AND instr(w.path, char(10) || r.target_id || char(10)) = 0 ${relFilter}
      )
      SELECT node, depth, path FROM walk WHERE depth > 0 ORDER BY depth`;
    const params = [startId, startId, maxHops, ...rels];
    const rows = this.db.prepare(sql).all(...params) as { node: string; depth: number; path: string }[];
    return rows.map((r) => ({
      nodeId: r.node,
      depth: r.depth,
      path: r.path.split("\n").filter(Boolean),
    }));
  }

  /** §5A helper: how many failures recur as (share a pattern with) this one. */
  recurrenceCount(problemId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM relations WHERE rel = 'recurs-as' AND (source_id = ? OR target_id = ?)`,
      )
      .get(problemId, problemId) as { n: number };
    return row.n;
  }
}
