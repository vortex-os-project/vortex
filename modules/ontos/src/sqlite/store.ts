import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { SCHEMA } from "./schema.js";
import type { ObjectType, OntObject, OntRelation, RelationType, WalkStep } from "../types.js";
import type { ChunkState, ConversationEvidence, ObjectProposal, RelationProposal } from "../enrich/types.js";
import { domainRangeViolated } from "../enrich/domain-range.js";
import {
  applyDecay,
  clampToParent,
  deriveConversationUse,
  deriveGuardEligible,
  evidenceKindFromVerifiedBy,
  initialScore,
  sameUtcDay,
  SCORE,
  type AcquiescenceStrength,
  type ConversationUse,
  type EvidenceKind,
  type FactType,
} from "../enrich/trust-policy.js";

/** The persisted enrichment-proposal shape (0.2.0). Same fields as RelationProposal. */
/** Extraction sync: how long a writer waits for another process's write lock (ms). */
export const BUSY_TIMEOUT_MS = 30_000;

export type ProposalRow = RelationProposal;

/** A projected relation-proposal row (extraction sync): every column, plus the local flags. */
export interface ProjectedProposalRow extends RelationProposal {
  readonly localOnly: boolean;
  readonly sensitiveLocal: boolean;
}

/** A projected object-proposal row (extraction sync). */
export interface ProjectedObjectProposalRow extends ObjectProposal {
  readonly conversationTouched?: boolean;
  readonly localOnly: boolean;
  readonly sensitiveLocal: boolean;
}

/** A cached source hash (`source_hash_cache`, design §17 source-hash cache). */
export interface SourceHashRow {
  readonly kind: "record" | "conversation";
  readonly sourceKey: string;
  readonly size: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
  readonly bodyHash: string;
  readonly inputHash?: string | null;
  readonly raw16?: string | null;
  readonly rawSha256?: string | null;
  readonly headerId?: string | null;
}

/** An emitted extraction request (`issued_requests`, design §3). */
export interface IssuedRequestRow {
  readonly requestId: string;
  readonly requestHash: string;
  readonly sourceKey: string;
  readonly bodyHash: string;
  readonly chunkId?: string | null;
  readonly chunkSig?: string | null;
  readonly issuedAt: string;
}

/** One candidate occurrence in an artifact (`proposal_occurrence`). */
export interface ProposalOccurrenceRow {
  readonly occurrenceId: string;
  readonly artifactId: string;
  readonly targetKind: "relation" | "object";
  readonly targetId: string;
  readonly sourceKey: string;
  readonly bodyHash: string;
  readonly chunkId: string | null;
  readonly active: boolean;
  readonly localOnly: boolean;
}

interface ProposalDbRow {
  rel_id: string;
  rel: string;
  source_id: string;
  target_id: string;
  source_resolved: number;
  target_resolved: number;
  trust: string;
  trust_rank: number;
  verified_by: string;
  confidence: number;
  evidence_path: string | null;
  evidence_span: string | null;
  source_record_hash: string | null;
  proposed_at: string | null;
  confirmed: string | null;
  rejected_at: string | null;
  asked_at: string | null;
  source_kind: string | null;
  source_family: string | null;
  extraction_run_id: string | null;
  evidence_kind: string | null;
  conversation_use: string | null;
  guard_eligible: number | null;
  conversation_touched: number | null;
  contested: number | null;
  score: number | null;
  acquiescence_count: number | null;
  last_acquiesced_at: string | null;
  fact_type: string | null;
  derived_from: string | null;
}

function dbToProposal(r: ProposalDbRow): ProposalRow {
  return {
    relId: r.rel_id,
    rel: r.rel as RelationType,
    sourceId: r.source_id,
    targetId: r.target_id,
    sourceResolved: r.source_resolved === 1,
    targetResolved: r.target_resolved === 1,
    trust: r.trust as RelationProposal["trust"],
    trustRank: r.trust_rank,
    verifiedBy: r.verified_by as RelationProposal["verifiedBy"],
    confidence: r.confidence,
    evidencePath: r.evidence_path ?? "",
    evidenceSpan: r.evidence_span,
    sourceRecordHash: r.source_record_hash,
    proposedAt: r.proposed_at,
    confirmed: r.confirmed,
    rejectedAt: r.rejected_at,
    askedAt: r.asked_at,
    sourceKind: (r.source_kind as ProposalRow["sourceKind"]) ?? "record",
    sourceFamily: r.source_family,
    extractionRunId: r.extraction_run_id,
    evidenceKind: (r.evidence_kind as EvidenceKind | null) ?? undefined,
    conversationUse: (r.conversation_use as ConversationUse | null) ?? undefined,
    guardEligible: r.guard_eligible == null ? undefined : r.guard_eligible === 1,
    conversationTouched: r.conversation_touched == null ? undefined : r.conversation_touched === 1,
    contested: r.contested == null ? undefined : r.contested === 1,
    score: r.score ?? undefined,
    acquiescenceCount: r.acquiescence_count ?? undefined,
    lastAcquiescedAt: r.last_acquiesced_at,
    factType: (r.fact_type as FactType | null) ?? null,
    derivedFrom: r.derived_from,
  };
}

function dbToObjectProposal(r: Record<string, unknown>): ObjectProposal {
  return {
    objId: r.obj_id as string,
    type: r.type as ObjectType,
    label: r.label as string,
    trust: r.trust as ObjectProposal["trust"],
    trustRank: r.trust_rank as number,
    verifiedBy: r.verified_by as ObjectProposal["verifiedBy"],
    confidence: (r.confidence as number) ?? 0,
    sourceKind: (r.source_kind as ObjectProposal["sourceKind"]) ?? "conversation",
    sourceFamily: (r.source_family as string | null) ?? null,
    evidencePath: (r.evidence_path as string | null) ?? null,
    evidenceSpan: (r.evidence_span as string | null) ?? null,
    extractionRunId: (r.extraction_run_id as string | null) ?? null,
    proposedAt: (r.proposed_at as string | null) ?? null,
    confirmed: (r.confirmed as string | null) ?? null,
    rejectedAt: (r.rejected_at as string | null) ?? null,
    askedAt: (r.asked_at as string | null) ?? null,
    evidenceKind: (r.evidence_kind as EvidenceKind | null) ?? undefined,
    conversationUse: (r.conversation_use as ConversationUse | null) ?? undefined,
    guardEligible: r.guard_eligible == null ? undefined : r.guard_eligible === 1,
    conversationTouched: r.conversation_touched == null ? undefined : r.conversation_touched === 1,
    contested: r.contested == null ? undefined : r.contested === 1,
    score: (r.score as number | null) ?? undefined,
    acquiescenceCount: (r.acquiescence_count as number | null) ?? undefined,
    lastAcquiescedAt: (r.last_acquiesced_at as string | null) ?? null,
    factType: (r.fact_type as FactType | null) ?? null,
    derivedFrom: (r.derived_from as string | null) ?? null,
  };
}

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

/** Dedup key for a wikilink candidate. Newline preimage, same reasoning as makeRelId. */
export function makeCandId(sourceId: string, targetRef: string): string {
  return createHash("sha256").update(`${sourceId}\n${targetRef}`).digest("hex").slice(0, 16);
}

/**
 * Hash of the anchor LINE, normalized first so cosmetic churn does not count as a
 * rewrite: whitespace runs collapse and the ends are trimmed. Markdown emphasis and
 * punctuation are deliberately NOT stripped — changing "원인은 X 였다" to "원인은 X 가
 * 아니었다" must count as a different sentence.
 */
export function anchorHash(anchor: string): string {
  const norm = anchor.replace(/\s+/g, " ").trim();
  return createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

/** One sighting of an untyped wikilink, as the rebuild hands it to the store. */
export interface LinkCandidateInput {
  readonly sourceId: string;
  readonly targetRef: string;
  readonly evidencePath: string;
  readonly anchor: string;
  readonly occurrences?: number;
}

/** A stored candidate row (see the lifecycle contract in schema.ts). */
export interface LinkCandidateRow {
  readonly candId: string;
  readonly sourceId: string;
  readonly targetRef: string;
  readonly evidencePath: string;
  readonly anchor: string;
  readonly anchorHash: string;
  readonly occurrences: number;
  readonly firstSeenGeneration: number;
  readonly lastSeenGeneration: number;
  readonly staleAt: string | null;
  readonly state: string;
}

/** A verdict on a candidate. `anchorHashOverride: "*"` = standing, survives rewrites. */
export interface LinkAdjudication {
  readonly candId: string;
  readonly verdict: "typed" | "dismissed";
  readonly rel?: string | null;
  readonly decidedAt: string;
  readonly decidedBy?: "human" | "agent" | null;
  readonly anchorHashOverride?: string;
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

  constructor(dbPath: string, opts: { readonly?: boolean } = {}) {
    this.dbPath = dbPath;
    if (opts.readonly) {
      // Strictly read-only open of an EXISTING index: no directory/db creation,
      // no -wal/-shm sidecar creation, no schema exec, no migration, and no
      // busy-wait on a writer's lock (`timeout: 0` throws immediately). A query
      // against an older index lacking a column throws too — hook-latency
      // callers catch all of it and fail open.
      this.db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 0 });
      return;
    }
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    // A second process WAITS for the write lock instead of failing (extraction sync: the
    // database write lock is the cross-process reconcile/verdict lock, design §7). The OS
    // releases it when a holder dies, so there is no stale-lock state to reclaim.
    this.db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /**
   * Open an EXISTING index strictly read-only — for readers at hook latency
   * (e.g. the risky-action guard) that must never create files or block.
   */
  static openReadonly(dbPath: string): OntosStore {
    return new OntosStore(dbPath, { readonly: true });
  }

  /**
   * Additive column migration: `CREATE TABLE IF NOT EXISTS` does NOT add new
   * columns to a table that already exists from an earlier schema, so an index
   * built by a prior 0.2.0-dev build would lack newer columns and crash on query.
   * Add any missing column here (the index is regenerable, so additive-only is
   * enough — no data backfill). Idempotent.
   */
  private migrate(): void {
    const cols = (table: string): Set<string> =>
      new Set(
        (this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((r) => r.name),
      );
    const ensure = (table: string, column: string, decl: string): void => {
      if (!cols(table).has(column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
      }
    };
    ensure("objects", "privacy", "TEXT"); // 0.4.0 privacy class on the object
    // Extraction sync (0.5): object ownership + local-only proposal flags, additive.
    ensure("objects", "origin", "TEXT NOT NULL DEFAULT 'deterministic'");
    ensure("sync_state", "last_full_verify_at", "TEXT");
    for (const table of ["relation_proposals", "object_proposals"] as const) {
      ensure(table, "local_only", "INTEGER NOT NULL DEFAULT 0");
      ensure(table, "sensitive_local", "INTEGER NOT NULL DEFAULT 0");
    }
    ensure("relation_proposals", "rejected_at", "TEXT");
    ensure("relation_proposals", "asked_at", "TEXT");
    // Chunk-params signature on the extraction watermark (2026-07-13), additive.
    ensure("conversation_extraction_state", "chunk_sig", "TEXT");
    // Date anchor on conversation evidence (2026-07-04), additive.
    ensure("proposal_evidence", "message_at", "TEXT");
    // Phase-2 (conversation extraction) provenance, additive.
    ensure("relation_proposals", "source_kind", "TEXT NOT NULL DEFAULT 'record'");
    ensure("relation_proposals", "source_family", "TEXT");
    ensure("relation_proposals", "extraction_run_id", "TEXT");
    // Trust/usage policy (2026-06-20 pivot), additive on both proposal tables.
    for (const table of ["relation_proposals", "object_proposals"] as const) {
      ensure(table, "evidence_kind", "TEXT");
      ensure(table, "conversation_use", "TEXT");
      ensure(table, "guard_eligible", "INTEGER NOT NULL DEFAULT 0");
      ensure(table, "conversation_touched", "INTEGER NOT NULL DEFAULT 0");
      ensure(table, "contested", "INTEGER NOT NULL DEFAULT 0");
      ensure(table, "score", "REAL NOT NULL DEFAULT 0");
      ensure(table, "acquiescence_count", "INTEGER NOT NULL DEFAULT 0");
      ensure(table, "last_acquiesced_at", "TEXT");
      ensure(table, "fact_type", "TEXT");
      ensure(table, "derived_from", "TEXT");
    }
    // Backfill the guard taint for pre-existing rows that already carry conversation
    // evidence: the column defaults to 0, so without this a row with prior
    // proposal_evidence could later recompute as guard-eligible (Codex round-2).
    if (cols("relation_proposals").has("conversation_touched")) {
      // Taint AND zero any stale guard_eligible in one pass: a conversation-touched row
      // must never be guard-eligible, so a pre-existing row that was 1 is cleared here
      // (else the read path would see a stale 1) — Codex round-3.
      this.db.exec(
        `UPDATE relation_proposals SET conversation_touched = 1, guard_eligible = 0
           WHERE conversation_touched = 0
             AND rel_id IN (SELECT DISTINCT rel_id FROM proposal_evidence)`,
      );
    }
  }

  close(): void {
    this.db.close();
  }

  /** Run a function inside one transaction (bulk upserts during a rebuild). */
  transaction(fn: () => void): void {
    this.db.transaction(fn)();
  }

  /**
   * Run `fn` holding the database WRITE lock from the start (`BEGIN IMMEDIATE`), waiting up
   * to the busy timeout for another process to finish. Inside an already-open transaction
   * it runs as a nested savepoint (the outer transaction already holds the lock). This is
   * the extraction-sync serialisation primitive: two reconciles / verdict sequences on one
   * index never interleave, and a crashed holder's lock is released by the OS.
   */
  writeTransaction<T>(fn: () => T): T {
    const tx = this.db.transaction(fn);
    return this.db.inTransaction ? tx() : tx.immediate();
  }

  /** True while a transaction is open on this connection. */
  get inTransaction(): boolean {
    return this.db.inTransaction;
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
        // origin is ALWAYS 'deterministic' here — including ON CONFLICT: when a record starts
        // defining an id a confirm had promoted, ownership transfers to the record, so a
        // projection reset can never delete it (extraction-sync design §7.1, R6).
        `INSERT INTO objects (id, type, subtype, label, source, privacy, origin)
         VALUES (@id, @type, @subtype, @label, @source, @privacy, 'deterministic')
         ON CONFLICT(id) DO UPDATE SET
           type = excluded.type, subtype = excluded.subtype,
           label = excluded.label, source = excluded.source,
           privacy = excluded.privacy, origin = 'deterministic'`,
      )
      .run({
        id: obj.id,
        privacy: obj.privacy ?? null,
        type: obj.type,
        subtype: obj.subtype ?? null,
        label: obj.label,
        source: obj.source ?? null,
      });
  }

  /**
   * Idempotent on relId (§5-bis): re-accepting the same relation updates, never
   * duplicates. SAFETY GUARD (0.2.0): an UNCONFIRMED `llm` relation must never
   * enter the trusted graph — LLM output lives in `relation_proposals` until a
   * human confirms it (a confirmed llm relation, with a `confirmed` date, is the
   * promotion path and is allowed). This makes "proposals never influence
   * why()/guard" structural, not caller-dependent (Codex review 2026-06-18).
   */
  upsertRelation(rel: OntRelation): void {
    if (rel.provenance === "llm" && !rel.confirmed) {
      throw new Error(
        `refusing to write an unconfirmed llm relation into the trusted graph (${rel.relId}); use upsertProposal — confirm to promote`,
      );
    }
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

  /** All alias rows (for the local candidate resolver's slug snapshot). */
  allAliases(): { alias: string; canonicalId: string }[] {
    return (
      this.db.prepare(`SELECT alias, canonical_id FROM aliases ORDER BY alias`).all() as {
        alias: string;
        canonical_id: string;
      }[]
    ).map((r) => ({ alias: r.alias, canonicalId: r.canonical_id }));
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

  /** Index health snapshot (for `vortex ontos check` / the session-start ambient line). */
  counts(): { objects: number; relations: number; proposals: number } {
    const n = (sql: string): number => (this.db.prepare(sql).get() as { n: number }).n;
    return {
      objects: n("SELECT COUNT(*) n FROM objects"),
      relations: n("SELECT COUNT(*) n FROM relations"),
      // Pending candidates awaiting human confirm — BOTH relation and object proposals.
      // Object proposals are a review surface too (listObjectProposals), so counting only
      // relations under-reports an object-only pending state as a misleading "0".
      proposals:
        n("SELECT COUNT(*) n FROM relation_proposals WHERE confirmed IS NULL AND rejected_at IS NULL") +
        n("SELECT COUNT(*) n FROM object_proposals WHERE confirmed IS NULL AND rejected_at IS NULL"),
    };
  }

  /** All canonical object ids (feeds the local candidate resolver's slug snapshot). */
  allObjectIds(): string[] {
    return (this.db.prepare(`SELECT id FROM objects ORDER BY id`).all() as { id: string }[]).map(
      (r) => r.id,
    );
  }

  /** id/type/label snapshot (feeds the local candidate resolver's slug maps). */
  allObjectsLite(): { id: string; type: string; label: string }[] {
    return this.db.prepare(`SELECT id, type, label FROM objects ORDER BY id`).all() as {
      id: string;
      type: string;
      label: string;
    }[];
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

  /** Provenance of a relation in the TRUSTED graph, or null if absent (tier HIGH check). */
  relationProvenance(relId: string): string | null {
    const row = this.db.prepare(`SELECT provenance FROM relations WHERE rel_id = ?`).get(relId) as
      | { provenance: string }
      | undefined;
    return row ? row.provenance : null;
  }

  /**
   * Store an LLM enrichment proposal (0.2.0) — into `relation_proposals`, NEVER
   * into the trusted `relations` graph. Idempotent on relId AND monotonic: a
   * re-proposal upgrades trust (e.g. self LOW → cross-model MEDIUM) but never
   * downgrades it. Returns "inserted" | "upgraded" | "kept".
   */
  upsertProposal(p: ProposalRow): "inserted" | "upgraded" | "refreshed" | "demoted" | "kept" {
    const before = this.getProposal(p.relId);
    // Trust-policy seed: evidence_kind defaults from the legacy `verifiedBy`; the
    // score seed is the floor for that kind. On CONFLICT the score becomes
    // MAX(existing, seed): accumulated acquiescence is preserved, AND an evidence
    // upgrade (self→cross_model) raises the floor — never double-counting a re-run.
    const evidenceKind: EvidenceKind = p.evidenceKind ?? evidenceKindFromVerifiedBy(p.verifiedBy);
    this.db
      .prepare(
        `INSERT INTO relation_proposals
           (rel_id, rel, source_id, target_id, source_resolved, target_resolved,
            trust, trust_rank, verified_by, confidence, evidence_path, evidence_span,
            source_record_hash, proposed_at, confirmed, source_kind, source_family, extraction_run_id,
            evidence_kind, fact_type, derived_from, score, conversation_touched)
         VALUES
           (@relId, @rel, @sourceId, @targetId, @sourceResolved, @targetResolved,
            @trust, @trustRank, @verifiedBy, @confidence, @evidencePath, @evidenceSpan,
            @sourceRecordHash, @proposedAt, @confirmed, @sourceKind, @sourceFamily, @extractionRunId,
            @evidenceKind, @factType, @derivedFrom, @scoreSeed, @conversationTouched)
         ON CONFLICT(rel_id) DO UPDATE SET
           trust = excluded.trust, trust_rank = excluded.trust_rank,
           verified_by = excluded.verified_by, confidence = excluded.confidence,
           source_resolved = excluded.source_resolved, target_resolved = excluded.target_resolved,
           evidence_path = excluded.evidence_path, evidence_span = excluded.evidence_span,
           source_record_hash = excluded.source_record_hash, proposed_at = excluded.proposed_at,
           -- source_kind / source_family keep the FIRST writer's provenance identity
           -- (a record-sourced proposal is not flipped to conversation by a later
           -- conversation re-proposal); only the run id refreshes to the latest batch.
           extraction_run_id = excluded.extraction_run_id,
           evidence_kind = COALESCE(excluded.evidence_kind, relation_proposals.evidence_kind),
           fact_type = COALESCE(excluded.fact_type, relation_proposals.fact_type),
           derived_from = COALESCE(excluded.derived_from, relation_proposals.derived_from),
           -- score floor on upgrade; acquiescence/contested/last_acquiesced_at are
           -- earned post-insert and are deliberately NOT in this SET (preserved).
           -- F3 demotion: on a genuine same-source downgrade with NO user signal,
           -- reset to the new (lower) seed so conversation_use follows the demoted tier;
           -- otherwise keep the floor via MAX. (Caveat: score conflates seed + acquiescence,
           -- so an acquiesced row keeps the old verification seed too — acceptable for the
           -- dialogue hedge; the safety column guard_eligible is conversation-false regardless.)
           score = CASE
             WHEN excluded.trust_rank < relation_proposals.trust_rank AND relation_proposals.acquiescence_count = 0
               THEN excluded.score
             ELSE MAX(relation_proposals.score, excluded.score)
           END,
           -- sticky: once tainted (by source_kind OR pre-existing evidence, encoded in
           -- the incoming seed), the row stays tainted.
           conversation_touched = MAX(relation_proposals.conversation_touched, excluded.conversation_touched)
         -- A confirmed (promoted into the trusted graph) or rejected (human decision)
         -- proposal is INVIOLABLE: a later re-extraction must not churn its trust,
         -- evidence, or — critically — its derived guard_eligible safety column.
         WHERE relation_proposals.confirmed IS NULL AND relation_proposals.rejected_at IS NULL
           AND (
             excluded.trust_rank >= relation_proposals.trust_rank
             -- F3 demotion path: the SAME conversation source self-correcting to a LOWER
             -- verdict (cross-model→self when egress went off / it is now sensitive). Tightly
             -- scoped so it can NEVER demote (a) a different transcript's corroboration
             -- (NOT EXISTS other-transcript evidence), (b) a row since upgraded by a record/
             -- cross source (evidence_path moved off this transcript), (c) a HIGH/record row
             -- (trust_rank <= 2 + source_kind), or (d) a confirmed/rejected row (outer AND).
             OR (
               excluded.trust_rank < relation_proposals.trust_rank
               AND relation_proposals.trust_rank <= 2
               AND relation_proposals.source_kind = 'conversation' AND excluded.source_kind = 'conversation'
               AND excluded.source_family IS NOT NULL
               AND excluded.source_family = relation_proposals.source_family
               AND excluded.evidence_path = relation_proposals.evidence_path
               AND NOT EXISTS (
                 SELECT 1 FROM proposal_evidence pe
                  WHERE pe.rel_id = relation_proposals.rel_id
                    AND pe.transcript_id <> excluded.source_family
               )
             )
           )`,
      )
      .run({
        relId: p.relId,
        rel: p.rel,
        sourceId: p.sourceId,
        targetId: p.targetId,
        sourceResolved: p.sourceResolved ? 1 : 0,
        targetResolved: p.targetResolved ? 1 : 0,
        trust: p.trust,
        trustRank: p.trustRank,
        verifiedBy: p.verifiedBy,
        confidence: p.confidence,
        evidencePath: p.evidencePath ?? null,
        evidenceSpan: p.evidenceSpan ?? null,
        sourceRecordHash: p.sourceRecordHash ?? null,
        proposedAt: p.proposedAt ?? null,
        confirmed: p.confirmed ?? null,
        sourceKind: p.sourceKind ?? "record",
        sourceFamily: p.sourceFamily ?? null,
        extractionRunId: p.extractionRunId ?? null,
        evidenceKind,
        factType: p.factType ?? null,
        derivedFrom: p.derivedFrom ?? null,
        scoreSeed: p.score ?? initialScore(evidenceKind),
        // Taint from the source OR pre-existing (possibly orphan) conversation evidence,
        // so evidence attached BEFORE the proposal existed still disqualifies it (round-3).
        conversationTouched:
          (p.sourceKind ?? "record") === "conversation" || this.hasConversationEvidence(p.relId) ? 1 : 0,
      });
    // Re-derive conversation_use / guard_eligible from the FINAL merged row state
    // (post-MAX score, merged evidence_kind, preserved contested). Idempotent — a
    // "kept" (blocked) row just gets the same values rewritten. A confirmed/rejected
    // row's derived columns are FROZEN: the WHERE above blocked the merge, so skip the
    // recompute too (never touch an inviolable row).
    if (!(before && (before.confirmed || before.rejectedAt))) {
      // The taint is sticky/monotonic, NOT subject to the trust-rank gate: a conversation
      // write must disqualify the row even when the conflict SET was rank-BLOCKED (a lower-
      // rank conversation echo of a pure-record guard row). Apply it unconditionally here
      // — the INSERT seed / conflict MAX cover the rest (Codex round-4).
      if ((p.sourceKind ?? "record") === "conversation" || this.hasConversationEvidence(p.relId)) {
        this.db.prepare(`UPDATE relation_proposals SET conversation_touched = 1 WHERE rel_id = ?`).run(p.relId);
      }
      this.recomputeDerived("relation_proposals", "rel_id", p.relId);
    }
    if (!before) return "inserted";
    if (p.trustRank > before.trustRank) return "upgraded"; // higher trust replaced the old row
    if (p.trustRank === before.trustRank) return "refreshed"; // same trust: confidence/evidence updated
    // lower trust: either the F3 same-source demotion path wrote it, or the WHERE blocked it.
    return (this.getProposal(p.relId)?.trustRank ?? before.trustRank) < before.trustRank ? "demoted" : "kept";
  }

  /**
   * Re-derive the two STORED policy columns (conversation_use, guard_eligible) from a
   * proposal row's current (evidence_kind, score, contested, fact_type, source_kind).
   * Time decay and the derived≤parent clamp are NOT applied here — those are read-time
   * (see `effectiveConversationUse`), because they depend on "now" and on the parent's
   * live state. This stores the steady-state hedge; decay/clamp adjust it on read.
   */
  private recomputeDerived(
    table: "relation_proposals" | "object_proposals",
    idCol: "rel_id" | "obj_id",
    id: string,
  ): void {
    const row = this.db
      .prepare(
        `SELECT evidence_kind, score, contested, fact_type, source_kind, conversation_touched
           FROM ${table} WHERE ${idCol} = ?`,
      )
      .get(id) as
      | {
          evidence_kind: string | null;
          score: number;
          contested: number;
          fact_type: string | null;
          source_kind: string | null;
          conversation_touched: number;
        }
      | undefined;
    if (!row) return;
    // Fail CLOSED on both safety axes when a value is somehow absent: an unknown
    // evidence kind is treated as the weakest (self, never guard-eligible), and an
    // unknown source as conversation (never auto guard-eligible). The schema makes
    // both columns NOT NULL, so this is defense-in-depth, not a live path.
    const evidenceKind = (row.evidence_kind as EvidenceKind | null) ?? "self";
    const sourceKind = (row.source_kind as RelationProposal["sourceKind"]) ?? "conversation";
    const use = deriveConversationUse({
      score: row.score,
      evidenceKind,
      factType: (row.fact_type as FactType | null) ?? null,
      contested: row.contested === 1,
      sourceKind,
    });
    // A row EVER touched by a conversation-sourced write is permanently disqualified
    // from auto guard-eligibility — the sticky taint closes the provenance/evidence
    // decoupling leak (source_kind='record' kept by first-writer-wins while a later
    // conversation writer upgraded evidence_kind to a guard-eligible kind).
    const guard =
      row.conversation_touched !== 1 &&
      deriveGuardEligible({ evidenceKind, contested: row.contested === 1, sourceKind });
    this.db
      .prepare(`UPDATE ${table} SET conversation_use = ?, guard_eligible = ? WHERE ${idCol} = ?`)
      .run(use, guard ? 1 : 0, id);
  }

  // ── Trust/usage policy: acquiescence promotion + correction (2026-06-20) ──────

  /**
   * Record that the user ACQUIESCED to a relation proposal — presented saliently,
   * relevant to the next step, not objected to (`weak`), or actively built upon
   * (`strong`). Raises the score (weak +0.5 / strong +1.5) and re-derives use. A
   * second distinct-session acquiescence is what lifts a fact toward HIGH (two strong
   * ⇒ score 3 ⇒ high, fact-type permitting).
   *
   * Same-calendar-day repeats are NOT counted (anti over-count of one origin / one
   * session — Codex). A confirmed/rejected proposal is left untouched. Returns the
   * outcome, or null if the proposal does not exist.
   */
  recordAcquiescence(
    relId: string,
    strength: AcquiescenceStrength,
    atISO: string,
  ): { counted: boolean; score: number; conversationUse: ConversationUse } | null {
    return this.applyAcquiescence("relation_proposals", "rel_id", relId, strength, atISO);
  }

  /**
   * Record a user CORRECTION of a relation proposal: score −5, mark `contested`, and
   * RESET the acquiescence accumulation (count → 0, last_acquiesced_at → null). The
   * contested flag forces conversationUse to low and guard_eligible to false until the
   * fact is independently re-established — blocking entrenchment from re-acquiescence.
   * Returns true if a proposal was updated.
   */
  recordCorrection(relId: string, atISO?: string): boolean {
    return this.applyCorrection("relation_proposals", "rel_id", relId, atISO);
  }

  /** As {@link recordAcquiescence}, for an object proposal. */
  recordObjectAcquiescence(
    objId: string,
    strength: AcquiescenceStrength,
    atISO: string,
  ): { counted: boolean; score: number; conversationUse: ConversationUse } | null {
    return this.applyAcquiescence("object_proposals", "obj_id", objId, strength, atISO);
  }

  /** As {@link recordCorrection}, for an object proposal. */
  recordObjectCorrection(objId: string, atISO?: string): boolean {
    return this.applyCorrection("object_proposals", "obj_id", objId, atISO);
  }

  private applyAcquiescence(
    table: "relation_proposals" | "object_proposals",
    idCol: "rel_id" | "obj_id",
    id: string,
    strength: AcquiescenceStrength,
    atISO: string,
  ): { counted: boolean; score: number; conversationUse: ConversationUse } | null {
    const row = this.db
      .prepare(
        `SELECT score, acquiescence_count, last_acquiesced_at, confirmed, rejected_at
           FROM ${table} WHERE ${idCol} = ?`,
      )
      .get(id) as
      | {
          score: number;
          acquiescence_count: number;
          last_acquiesced_at: string | null;
          confirmed: string | null;
          rejected_at: string | null;
        }
      | undefined;
    if (!row) return null;
    // A promoted (confirmed → in the trusted graph) or rejected proposal is settled and
    // INVIOLABLE: do NOT recompute it. Recomputing would re-derive guard_eligible from
    // the row's evidence/source and could RESURRECT the guard eligibility that reject
    // zeroed (Codex cross-model review). Return the frozen stored state untouched.
    if (row.confirmed || row.rejected_at) {
      return { counted: false, score: row.score, conversationUse: this.readConversationUse(table, idCol, id) };
    }
    const counted = !sameUtcDay(atISO, row.last_acquiesced_at);
    const delta = counted ? (strength === "strong" ? SCORE.acq_strong : SCORE.acq_weak) : 0;
    const newScore = row.score + delta;
    // A same-day repeat is NOT counted AND must not advance last_acquiesced_at — else
    // repeated same-day acquiescence would keep resetting the decay clock for free
    // (defeating time decay). Only a counted event moves the timestamp.
    const newLastAt = counted ? atISO : row.last_acquiesced_at;
    this.db
      .prepare(
        `UPDATE ${table}
           SET score = ?, acquiescence_count = acquiescence_count + ?, last_acquiesced_at = ?
         WHERE ${idCol} = ?`,
      )
      .run(newScore, counted ? 1 : 0, newLastAt, id);
    this.recomputeDerived(table, idCol, id);
    return { counted, score: newScore, conversationUse: this.readConversationUse(table, idCol, id) };
  }

  private applyCorrection(
    table: "relation_proposals" | "object_proposals",
    idCol: "rel_id" | "obj_id",
    id: string,
    _atISO?: string,
  ): boolean {
    const info = this.db
      .prepare(
        `UPDATE ${table}
           SET score = score + ?, contested = 1, acquiescence_count = 0, last_acquiesced_at = NULL
         WHERE ${idCol} = ? AND confirmed IS NULL AND rejected_at IS NULL`,
      )
      .run(SCORE.correction, id);
    if (info.changes === 0) return false;
    this.recomputeDerived(table, idCol, id);
    return true;
  }

  private readConversationUse(
    table: "relation_proposals" | "object_proposals",
    idCol: "rel_id" | "obj_id",
    id: string,
  ): ConversationUse {
    const r = this.db
      .prepare(`SELECT conversation_use FROM ${table} WHERE ${idCol} = ?`)
      .get(id) as { conversation_use: string | null } | undefined;
    return (r?.conversation_use as ConversationUse | null) ?? "low";
  }

  /**
   * Read-time effective conversationUse for a relation proposal: the stored steady
   * state, then time decay (a stale decay-prone fact drops a notch) and the
   * derived≤parent clamp (can't be used more confidently than what it was inferred
   * from). `nowISO` is the clock; pass the session time. Returns null if absent.
   */
  effectiveConversationUse(relId: string, nowISO: string): ConversationUse | null {
    return this.effectiveUseGuarded(relId, nowISO, new Set());
  }

  private effectiveUseGuarded(
    relId: string,
    nowISO: string,
    seen: Set<string>,
  ): ConversationUse | null {
    const p = this.getProposal(relId);
    if (!p) return null;
    let use = (p.conversationUse as ConversationUse | undefined) ?? "low";
    use = applyDecay(use, p.factType ?? null, p.lastAcquiescedAt ?? p.proposedAt ?? null, nowISO);
    // derived ≤ parent. Cycle-guard a malformed derived_from chain (and skip a
    // self-reference) so a bad parent pointer can never spin forever.
    if (p.derivedFrom && p.derivedFrom !== relId && !seen.has(relId)) {
      seen.add(relId);
      const parentUse = this.effectiveUseGuarded(p.derivedFrom, nowISO, seen);
      use = clampToParent(use, parentUse);
    }
    return use;
  }

  /**
   * Read-time guard eligibility for a relation proposal: the stored `guard_eligible`
   * AND a derived≤parent clamp — a proposal inferred FROM another can be guard-eligible
   * only if its parent is (a guard must not trust a derivation more than its source).
   * THIS is what a risk guard should call, not the raw column.
   *
   * Note: NO time decay here, by design. Guard eligibility is KIND-gated
   * (deterministic/explicit only), not score-gated, and those kinds aren't decay-prone
   * — so decay is irrelevant to the guard axis (unlike conversationUse). Don't "fix"
   * this by adding score/decay logic: it would only ever weaken the safety filter.
   *
   * Fails CLOSED on a malformed `derived_from` (self-reference or a cycle): the chain
   * can't be verified to ground out in a real eligible source, so the row is treated as
   * NOT guard-eligible. (The conversation path fails open on a cycle, which is harmless
   * there; on the safety axis the conservative default is the only correct one.)
   */
  effectiveGuardEligible(relId: string): boolean {
    return this.effectiveGuardGuarded(relId, new Set());
  }

  private effectiveGuardGuarded(relId: string, seen: Set<string>): boolean {
    const p = this.getProposal(relId);
    if (!p) return false;
    // A confirmed proposal's knowledge lives in the TRUSTED graph now — a guard should
    // read that, not the proposal; a rejected one is dead. Treat both as not-a-guard-input
    // here, so direct callers can't get `true` for a settled row (Codex round-2).
    if (p.confirmed || p.rejectedAt) return false;
    // Authoritative taint check: don't trust a possibly-stale stored guard_eligible (e.g.
    // a pre-existing row from before the taint existed). A conversation-touched row is
    // NEVER guard-eligible (Codex round-3).
    if (p.conversationTouched) return false;
    if (!p.guardEligible) return false;
    if (p.derivedFrom) {
      // A derived row needs a guard-eligible parent. A self-reference or a cycle
      // (already-seen) can't be verified to ground out -> FAIL CLOSED on the safety axis.
      if (p.derivedFrom === relId || seen.has(relId)) return false;
      seen.add(relId);
      if (!this.effectiveGuardGuarded(p.derivedFrom, seen)) return false; // parent not eligible -> child not
    }
    return true;
  }

  getProposal(relId: string): ProposalRow | null {
    const r = this.db
      .prepare(`SELECT * FROM relation_proposals WHERE rel_id = ?`)
      .get(relId) as ProposalDbRow | undefined;
    return r ? dbToProposal(r) : null;
  }

  /** Proposals at or above a minimum trust rank (default all), highest trust first. */
  listProposals(minRank = 0): ProposalRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM relation_proposals WHERE trust_rank >= ? ORDER BY trust_rank DESC, rel_id`)
      .all(minRank) as ProposalDbRow[];
    return rows.map(dbToProposal);
  }

  /** Drop all proposals (the deliberate `enrich --rebuild`; NOT the deterministic rebuild). */
  clearProposals(): void {
    this.db.exec("DELETE FROM relation_proposals;");
  }

  // ── Phase-2: conversation evidence (append-only) + chunk state ───────────────

  /**
   * Record one piece of conversation evidence for a proposal. Idempotent: the
   * (relId, transcriptId, messageId, quoteHash) PK makes a duplicate ingest a no-op,
   * so re-runs / overlapping chunks never double-count corroboration (Codex #2).
   *
   * This table is BY DEFINITION conversation evidence (transcript/message/quote), so
   * attaching any here taints the proposal's guard axis: `conversation_touched=1` +
   * a guard recompute. This is the authoritative taint point — it catches the cases the
   * upsert merge misses (a rank-BLOCKED conflict that still attaches evidence, and any
   * direct caller) — Codex round-2 review. A settled (confirmed/rejected) row is left
   * frozen (no recompute), preserving inviolability.
   */
  addProposalEvidence(ev: ConversationEvidence): void {
    this.db
      .prepare(
        `INSERT INTO proposal_evidence
           (rel_id, transcript_id, message_id, span_start, span_end, quote_hash, speaker, run_id, message_at)
         VALUES (@relId, @transcriptId, @messageId, @spanStart, @spanEnd, @quoteHash, @speaker, @runId, @messageAt)
         ON CONFLICT(rel_id, transcript_id, message_id, quote_hash)
         DO UPDATE SET message_at = COALESCE(proposal_evidence.message_at, excluded.message_at)`,
      )
      .run({
        relId: ev.relId,
        transcriptId: ev.transcriptId,
        messageId: ev.messageId,
        spanStart: ev.spanStart ?? null,
        spanEnd: ev.spanEnd ?? null,
        quoteHash: ev.quoteHash,
        speaker: ev.speaker ?? null,
        runId: ev.runId ?? null,
        messageAt: ev.messageAt ?? null,
      });
    // Taint the proposal (if it exists as a relation_proposal) and refresh guard
    // eligibility — unless it is settled, which stays frozen.
    const p = this.getProposal(ev.relId);
    if (p && !p.confirmed && !p.rejectedAt) {
      this.db
        .prepare(`UPDATE relation_proposals SET conversation_touched = 1 WHERE rel_id = ?`)
        .run(ev.relId);
      this.recomputeDerived("relation_proposals", "rel_id", ev.relId);
    }
  }

  /** How many DISTINCT transcripts corroborate a proposal (derived, never stored). */
  corroborationCount(relId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(DISTINCT transcript_id) AS n FROM proposal_evidence WHERE rel_id = ?`)
      .get(relId) as { n: number };
    return row.n;
  }

  /** All evidence rows for a proposal (review / GC). */
  listProposalEvidence(relId: string): ConversationEvidence[] {
    const rows = this.db
      .prepare(
        `SELECT rel_id, transcript_id, message_id, span_start, span_end, quote_hash, speaker, run_id, message_at
         FROM proposal_evidence WHERE rel_id = ? ORDER BY transcript_id, message_id`,
      )
      .all(relId) as {
      rel_id: string;
      transcript_id: string;
      message_id: string;
      span_start: number | null;
      span_end: number | null;
      quote_hash: string;
      speaker: string | null;
      run_id: string | null;
      message_at: string | null;
    }[];
    return rows.map((r) => ({
      relId: r.rel_id,
      transcriptId: r.transcript_id,
      messageId: r.message_id,
      spanStart: r.span_start,
      spanEnd: r.span_end,
      quoteHash: r.quote_hash,
      speaker: r.speaker,
      runId: r.run_id,
      messageAt: r.message_at,
    }));
  }

  /** Mark a transcript chunk's processing outcome (chunk-level, not transcript-level — #9). */
  setChunkState(s: ChunkState): void {
    this.db
      .prepare(
        `INSERT INTO conversation_chunk_state
           (transcript_id, chunk_id, status, extractor_version, prompt_version, schema_version, processed_at)
         VALUES (@transcriptId, @chunkId, @status, @extractorVersion, @promptVersion, @schemaVersion, @processedAt)
         ON CONFLICT(transcript_id, chunk_id) DO UPDATE SET
           status = excluded.status, extractor_version = excluded.extractor_version,
           prompt_version = excluded.prompt_version, schema_version = excluded.schema_version,
           processed_at = excluded.processed_at`,
      )
      .run({
        transcriptId: s.transcriptId,
        chunkId: s.chunkId,
        status: s.status,
        extractorVersion: s.extractorVersion ?? null,
        promptVersion: s.promptVersion ?? null,
        schemaVersion: s.schemaVersion ?? null,
        processedAt: s.processedAt ?? null,
      });
  }

  getChunkState(transcriptId: string, chunkId: string): ChunkState | null {
    const r = this.db
      .prepare(
        `SELECT transcript_id, chunk_id, status, extractor_version, prompt_version, schema_version, processed_at
         FROM conversation_chunk_state WHERE transcript_id = ? AND chunk_id = ?`,
      )
      .get(transcriptId, chunkId) as
      | {
          transcript_id: string;
          chunk_id: string;
          status: string;
          extractor_version: string | null;
          prompt_version: string | null;
          schema_version: string | null;
          processed_at: string | null;
        }
      | undefined;
    if (!r) return null;
    return {
      transcriptId: r.transcript_id,
      chunkId: r.chunk_id,
      status: r.status as ChunkState["status"],
      extractorVersion: r.extractor_version,
      promptVersion: r.prompt_version,
      schemaVersion: r.schema_version,
      processedAt: r.processed_at,
    };
  }

  /** All recorded chunk states for a transcript (resume / coverage check). */
  chunkStatesFor(transcriptId: string): ChunkState[] {
    const rows = this.db
      .prepare(
        `SELECT transcript_id, chunk_id, status, extractor_version, prompt_version, schema_version, processed_at
         FROM conversation_chunk_state WHERE transcript_id = ? ORDER BY chunk_id`,
      )
      .all(transcriptId) as {
      transcript_id: string;
      chunk_id: string;
      status: string;
      extractor_version: string | null;
      prompt_version: string | null;
      schema_version: string | null;
      processed_at: string | null;
    }[];
    return rows.map((r) => ({
      transcriptId: r.transcript_id,
      chunkId: r.chunk_id,
      status: r.status as ChunkState["status"],
      extractorVersion: r.extractor_version,
      promptVersion: r.prompt_version,
      schemaVersion: r.schema_version,
      processedAt: r.processed_at,
    }));
  }

  /**
   * Drop all chunk-state for a transcript. Used when the transcript's content has
   * changed since it was last extracted: chunk ids are POSITIONAL, so the old rows
   * no longer correspond to the new text and must not suppress re-extraction.
   */
  deleteChunkStates(transcriptId: string): void {
    this.db.prepare(`DELETE FROM conversation_chunk_state WHERE transcript_id = ?`).run(transcriptId);
  }

  /**
   * Drop a transcript's UNCONFIRMED conversation proposals (relations + objects) and
   * their evidence. Used when the transcript's content changed: the old anchors no
   * longer hold, so stale candidates must not linger in the review/confirm queue.
   * Proposals carrying a HUMAN VERDICT are left untouched: CONFIRMED (already promoted —
   * the durable record under `data/ontos/` owns that knowledge) and REJECTED (sticky: a
   * re-extraction must not resurface it). A CONTESTED (corrected) candidate is still pending,
   * so it is purged with its stale anchors — keeping it would leave a claim the new transcript
   * may no longer make sitting confirmable in the review queue (Codex review 2026-10-14).
   */
  deleteUnconfirmedConversationProposals(transcriptId: string): void {
    // Purge ONLY this transcript's own UNCONFIRMED, CONVERSATION-sourced candidates.
    // Never touches: confirmed / rejected proposals or their evidence; record-sourced proposals
    // (source_kind='record', which use evidence_path, not the proposal_evidence table);
    // or candidates corroborated by another, unchanged transcript. Atomic so a
    // concurrent confirm cannot interleave between the steps.
    const run = this.db.transaction((t: string) => {
      // Snapshot the rel_ids of UNCONFIRMED CONVERSATION proposals this transcript
      // anchors, BEFORE deleting its evidence — so the proposal delete is scoped to
      // exactly those, never a global sweep.
      const affected = this.db
        .prepare(
          `SELECT DISTINCT e.rel_id AS rel_id
             FROM proposal_evidence e
             JOIN relation_proposals p ON p.rel_id = e.rel_id
            WHERE e.transcript_id = ? AND p.confirmed IS NULL AND p.rejected_at IS NULL
              AND p.source_kind = 'conversation'`,
        )
        .all(t) as { rel_id: string }[];
      // 1. Drop this transcript's evidence, but ONLY for those unconfirmed conversation
      //    proposals — a confirmed proposal's evidence (and record-sourced rows) stays.
      this.db
        .prepare(
          `DELETE FROM proposal_evidence
            WHERE transcript_id = ?
              AND rel_id IN (SELECT rel_id FROM relation_proposals
                              WHERE confirmed IS NULL AND rejected_at IS NULL
                                AND source_kind = 'conversation')`,
        )
        .run(t);
      // 2. Of those affected proposals, delete the ones now left with NO evidence at all
      //    (unanchored). One still corroborated by another transcript keeps its remaining
      //    evidence and survives.
      const del = this.db.prepare(
        `DELETE FROM relation_proposals
          WHERE rel_id = ? AND rel_id NOT IN (SELECT DISTINCT rel_id FROM proposal_evidence)`,
      );
      for (const r of affected) del.run(r.rel_id);
      // 3. Unconfirmed CONVERSATION object proposals originating from this transcript
      //    (objects carry a single-source anchor, no cross-transcript evidence table).
      this.db
        .prepare(
          `DELETE FROM object_proposals
            WHERE source_family = ? AND confirmed IS NULL AND rejected_at IS NULL
              AND source_kind = 'conversation'`,
        )
        .run(t);
    });
    run(transcriptId);
  }

  // ── Transcript-level extraction watermark (auto-extraction) ──────────────────

  /**
   * Mark a whole transcript as extracted, keyed by its content hash. Idempotent
   * (upsert). The caller writes this only once every chunk of the transcript has a
   * processed chunk-state; on a content change it overwrites with the new hash so
   * the transcript re-extracts. See `conversation_extraction_state` in schema.ts.
   */
  markTranscriptExtracted(s: {
    transcriptId: string;
    contentHash: string;
    proposalCount: number;
    extractorVersion?: string | null;
    extractedAt?: string | null;
    /** "maxChars/overlap" the chunks were cut with — positional chunk ids are only
     *  comparable under the same params, so a non-scan finalizer must match it. */
    chunkSig?: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO conversation_extraction_state
           (transcript_id, content_hash, proposal_count, extractor_version, extracted_at, chunk_sig)
         VALUES (@transcriptId, @contentHash, @proposalCount, @extractorVersion, @extractedAt, @chunkSig)
         ON CONFLICT(transcript_id) DO UPDATE SET
           content_hash = excluded.content_hash, proposal_count = excluded.proposal_count,
           extractor_version = excluded.extractor_version, extracted_at = excluded.extracted_at,
           chunk_sig = excluded.chunk_sig`,
      )
      .run({
        transcriptId: s.transcriptId,
        contentHash: s.contentHash,
        proposalCount: s.proposalCount,
        extractorVersion: s.extractorVersion ?? null,
        extractedAt: s.extractedAt ?? null,
        chunkSig: s.chunkSig ?? null,
      });
  }

  /** The extraction watermark for a transcript, or null if it was never extracted. */
  /** Record the LAST scan/emit attempt (single row, overwrites) — the opt-in
   *  gate's visible trace: 'curated-skip' when gated off, 'mined' on a real
   *  pass. `at` is caller-supplied (the store never reads the wall clock). */
  setScanStatus(s: { mode: "curated-skip" | "mined"; op: "scan" | "emit"; at: string; detail?: string | null }): void {
    this.db
      .prepare(
        `INSERT INTO extraction_scan_status (id, mode, op, at, detail) VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET mode = excluded.mode, op = excluded.op, at = excluded.at, detail = excluded.detail
         WHERE excluded.at >= extraction_scan_status.at`,
      )
      .run(s.mode, s.op, s.at, s.detail ?? null);
  }

  /** The last scan/emit attempt, or null when none was ever recorded. */
  getScanStatus(): { mode: string; op: string; at: string; detail: string | null } | null {
    const r = this.db
      .prepare(`SELECT mode, op, at, detail FROM extraction_scan_status WHERE id = 1`)
      .get() as { mode: string; op: string; at: string; detail: string | null } | undefined;
    return r ?? null;
  }

  getTranscriptExtraction(transcriptId: string): {
    transcriptId: string;
    contentHash: string;
    proposalCount: number;
    extractorVersion: string | null;
    extractedAt: string | null;
    chunkSig: string | null;
  } | null {
    const r = this.db
      .prepare(
        `SELECT transcript_id, content_hash, proposal_count, extractor_version, extracted_at, chunk_sig
         FROM conversation_extraction_state WHERE transcript_id = ?`,
      )
      .get(transcriptId) as
      | {
          transcript_id: string;
          content_hash: string;
          proposal_count: number;
          extractor_version: string | null;
          extracted_at: string | null;
          chunk_sig: string | null;
        }
      | undefined;
    if (!r) return null;
    return {
      transcriptId: r.transcript_id,
      contentHash: r.content_hash,
      proposalCount: r.proposal_count,
      extractorVersion: r.extractor_version,
      extractedAt: r.extracted_at,
      chunkSig: r.chunk_sig,
    };
  }

  // ── Phase-2 (MVP-B): object proposals (NEW entities from conversation) ────────

  /** Store an object proposal in `object_proposals` — NEVER `objects`. Idempotent + monotonic. */
  upsertObjectProposal(p: ObjectProposal): "inserted" | "upgraded" | "refreshed" | "demoted" | "kept" {
    const before = this.getObjectProposal(p.objId);
    const evidenceKind: EvidenceKind = p.evidenceKind ?? evidenceKindFromVerifiedBy(p.verifiedBy);
    this.db
      .prepare(
        `INSERT INTO object_proposals
           (obj_id, type, label, trust, trust_rank, verified_by, confidence,
            source_kind, source_family, evidence_path, evidence_span, extraction_run_id, proposed_at, confirmed,
            evidence_kind, fact_type, derived_from, score, conversation_touched)
         VALUES
           (@objId, @type, @label, @trust, @trustRank, @verifiedBy, @confidence,
            @sourceKind, @sourceFamily, @evidencePath, @evidenceSpan, @extractionRunId, @proposedAt, @confirmed,
            @evidenceKind, @factType, @derivedFrom, @scoreSeed, @conversationTouched)
         ON CONFLICT(obj_id) DO UPDATE SET
           trust = excluded.trust, trust_rank = excluded.trust_rank, verified_by = excluded.verified_by,
           confidence = excluded.confidence, label = excluded.label,
           evidence_path = excluded.evidence_path, evidence_span = excluded.evidence_span,
           extraction_run_id = excluded.extraction_run_id,
           evidence_kind = COALESCE(excluded.evidence_kind, object_proposals.evidence_kind),
           fact_type = COALESCE(excluded.fact_type, object_proposals.fact_type),
           derived_from = COALESCE(excluded.derived_from, object_proposals.derived_from),
           -- F3 demotion (see upsertProposal): reset score to the new seed on a genuine
           -- same-source downgrade with no user signal; else keep the floor via MAX.
           score = CASE
             WHEN excluded.trust_rank < object_proposals.trust_rank AND object_proposals.acquiescence_count = 0
               THEN excluded.score
             ELSE MAX(object_proposals.score, excluded.score)
           END,
           conversation_touched = MAX(object_proposals.conversation_touched, excluded.conversation_touched)
         -- Inviolable: a confirmed/rejected object proposal is never churned by re-extraction.
         WHERE object_proposals.confirmed IS NULL AND object_proposals.rejected_at IS NULL
           AND (
             excluded.trust_rank >= object_proposals.trust_rank
             -- F3 demotion path (objects have NO per-source evidence table, so the
             -- corroboration NOT EXISTS guard is unavailable): allow a same-source
             -- conversation downgrade, guarded by evidence_path (the row's last writer is
             -- still this transcript — a row since refreshed by another source has moved
             -- its path off) + trust_rank <= 2 + source_kind. KNOWN LIMITATION: two
             -- transcripts both cross-modeling one object then the first re-extracting
             -- self is not caught (rare, non-safety; objects are never guard-eligible).
             OR (
               excluded.trust_rank < object_proposals.trust_rank
               AND object_proposals.trust_rank <= 2
               AND object_proposals.source_kind = 'conversation' AND excluded.source_kind = 'conversation'
               AND excluded.source_family IS NOT NULL
               AND excluded.source_family = object_proposals.source_family
               AND excluded.evidence_path = object_proposals.evidence_path
             )
           )`,
      )
      .run({
        objId: p.objId,
        type: p.type,
        label: p.label,
        trust: p.trust,
        trustRank: p.trustRank,
        verifiedBy: p.verifiedBy,
        confidence: p.confidence,
        sourceKind: p.sourceKind ?? "conversation",
        sourceFamily: p.sourceFamily ?? null,
        evidencePath: p.evidencePath ?? null,
        evidenceSpan: p.evidenceSpan ?? null,
        extractionRunId: p.extractionRunId ?? null,
        proposedAt: p.proposedAt ?? null,
        confirmed: p.confirmed ?? null,
        evidenceKind,
        factType: p.factType ?? null,
        derivedFrom: p.derivedFrom ?? null,
        scoreSeed: p.score ?? initialScore(evidenceKind),
        conversationTouched: (p.sourceKind ?? "conversation") === "conversation" ? 1 : 0,
      });
    if (!(before && (before.confirmed || before.rejectedAt))) {
      // Rank-independent sticky taint (see upsertProposal, round-4).
      if ((p.sourceKind ?? "conversation") === "conversation") {
        this.db.prepare(`UPDATE object_proposals SET conversation_touched = 1 WHERE obj_id = ?`).run(p.objId);
      }
      this.recomputeDerived("object_proposals", "obj_id", p.objId);
    }
    if (!before) return "inserted";
    if (p.trustRank > before.trustRank) return "upgraded";
    if (p.trustRank === before.trustRank) return "refreshed";
    return (this.getObjectProposal(p.objId)?.trustRank ?? before.trustRank) < before.trustRank ? "demoted" : "kept";
  }

  getObjectProposal(objId: string): ObjectProposal | null {
    const r = this.db.prepare(`SELECT * FROM object_proposals WHERE obj_id = ?`).get(objId) as
      | Record<string, unknown>
      | undefined;
    return r ? dbToObjectProposal(r) : null;
  }

  /** Unconfirmed, un-rejected object proposals, highest trust first (the review surface). */
  listObjectProposals(minRank = 0): ObjectProposal[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM object_proposals
         WHERE trust_rank >= ? AND confirmed IS NULL AND rejected_at IS NULL
         ORDER BY trust_rank DESC, obj_id`,
      )
      .all(minRank) as Record<string, unknown>[];
    return rows.map(dbToObjectProposal);
  }

  /**
   * Promote an object proposal into the trusted `objects` set — the human "yes, this
   * is a real entity". After this, a relation proposal referencing this id can be
   * confirmed (confirmProposal requires both endpoints to exist). Returns true on promote.
   */
  confirmObjectProposal(objId: string, date: string): boolean {
    const p = this.getObjectProposal(objId);
    if (!p || p.confirmed || p.rejectedAt) return false;
    this.upsertObject({ id: p.objId, type: p.type, label: p.label, source: p.evidencePath ?? "conversation" });
    this.db.prepare(`UPDATE object_proposals SET confirmed = ? WHERE obj_id = ?`).run(date, objId);
    return true;
  }

  /** Sticky reject an object proposal (not re-surfaced). */
  rejectObjectProposal(objId: string, date: string): boolean {
    const p = this.getObjectProposal(objId);
    if (!p || p.confirmed || p.rejectedAt) return false;
    // Zero guard_eligible on reject (defense in depth — see rejectProposal).
    this.db
      .prepare(`UPDATE object_proposals SET rejected_at = ?, guard_eligible = 0 WHERE obj_id = ?`)
      .run(date, objId);
    return true;
  }

  /**
   * Confirmed CONVERSATION-sourced objects/relations — the durable-record source.
   * Conversation knowledge has no markdown of its own, so a rebuild's clear() would
   * wipe it; these feed a synthesized `data/ontos/` record that the rebuild re-reads,
   * so confirmed conversation knowledge survives + syncs (the Phase-2 durability fix).
   */
  confirmedConversationObjects(): { id: string; type: string; label: string }[] {
    return this.db
      .prepare(
        `SELECT obj_id AS id, type, label FROM object_proposals
         WHERE confirmed IS NOT NULL AND source_kind = 'conversation' ORDER BY obj_id`,
      )
      .all() as { id: string; type: string; label: string }[];
  }

  confirmedConversationRelations(): {
    relId: string;
    rel: string;
    source: string;
    target: string;
    confirmed: string;
    evidence: string | null;
  }[] {
    return this.db
      .prepare(
        `SELECT rel_id AS relId, rel, source_id AS source, target_id AS target, confirmed,
                COALESCE(source_family, evidence_path) AS evidence
         FROM relation_proposals
         WHERE confirmed IS NOT NULL AND source_kind = 'conversation' ORDER BY rel_id`,
      )
      .all() as { relId: string; rel: string; source: string; target: string; confirmed: string; evidence: string | null }[];
  }

  /**
   * Unconfirmed, un-rejected proposals touching an object — the "possible (unverified)"
   * hint surface for the actions to weave in. Confirmed proposals are already trusted
   * edges in `relations`; rejected ones are suppressed. Highest trust first.
   */
  proposalsFor(objectId: string): ProposalRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM relation_proposals
         WHERE (source_id = ? OR target_id = ?) AND confirmed IS NULL AND rejected_at IS NULL
         ORDER BY trust_rank DESC, rel_id`,
      )
      .all(objectId, objectId) as ProposalDbRow[];
    return rows.map(dbToProposal);
  }

  /**
   * GUARD-eligible pending proposals touching an object — the RISK path's ONLY proposal
   * query (pre-commit / deploy / recurring-failure warnings). Filtered through
   * `effectiveGuardEligible`, so a row reaches a guard only when it is
   * deterministic/explicit, record-sourced, uncontested, AND every ancestor it was
   * derived from is itself guard-eligible. Acquiescence / self / cross_model /
   * conversation-sourced knowledge can NEVER appear here — that is the safety line
   * (cheap to be wrong about in dialogue, expensive in a guard). The conversation/hedge
   * path uses `proposalsFor` instead, and reads everything (hedged by conversationUse).
   */
  guardEligibleProposalsFor(objectId: string): ProposalRow[] {
    return this.proposalsFor(objectId).filter((p) => this.effectiveGuardEligible(p.relId));
  }

  /** True if any conversation evidence is already attached to this proposal id. */
  private hasConversationEvidence(relId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM proposal_evidence WHERE rel_id = ? LIMIT 1`).get(relId);
  }

  /**
   * Promote a proposal into the TRUSTED graph — the in-context "yes, that's right"
   * (NOT a batch curation chore). Writes the relation with provenance="llm" + a
   * `confirmed` date (the upsertRelation guard allows a CONFIRMED llm relation), and
   * marks the proposal confirmed. Refuses unless BOTH endpoints already exist as
   * objects (you can only confirm a link between known things). Returns true on promote.
   */
  confirmProposal(relId: string, date: string): boolean {
    const p = this.getProposal(relId);
    if (!p || p.confirmed || p.rejectedAt) return false;
    const src = this.getObject(p.sourceId);
    const tgt = this.getObject(p.targetId);
    if (!src || !tgt) return false; // unresolved ends — can't promote a link between unknown things
    // Re-check domain/range against the objects' STORED types (not the id prefix):
    // upsertObject does not enforce prefix==type, so a mismatched/corrupt object
    // must not let a wrong-type relation into the trusted graph at promote time
    // (Codex review — the id-prefix invariant is conventional, not enforced).
    if (domainRangeViolated(p.rel, src.type, tgt.type)) return false;
    this.transaction(() => {
      // Never overwrite a relation already in the trusted graph — a deterministic
      // (or already-confirmed) edge for this triple stays as-is; converting it to
      // provenance="llm" would corrupt it and break HIGH detection (Codex review).
      // The trusted edge already exists, so confirmation just records the proposal.
      if (this.relationProvenance(p.relId) === null) {
        this.upsertRelation({
          relId: p.relId,
          rel: p.rel,
          sourceId: p.sourceId,
          targetId: p.targetId,
          provenance: "llm",
          confidence: p.confidence,
          confirmed: date,
          evidence: p.evidencePath || null,
        });
      }
      this.db.prepare(`UPDATE relation_proposals SET confirmed = ? WHERE rel_id = ?`).run(date, relId);
    });
    return true;
  }

  /** Reject a proposal (sticky): it is never promoted, surfaced as a hint, or re-asked. */
  rejectProposal(relId: string, date: string): boolean {
    // Zero guard_eligible on reject: a rejected proposal must never feed a risk guard,
    // even if a downstream reader forgets to filter rejected_at (defense in depth).
    const r = this.db
      .prepare(
        `UPDATE relation_proposals SET rejected_at = ?, guard_eligible = 0
         WHERE rel_id = ? AND confirmed IS NULL AND rejected_at IS NULL`,
      )
      .run(date, relId);
    return r.changes > 0;
  }

  /** Stamp that a proposal was just surfaced as an in-context question (re-ask cooldown). */
  markAsked(relId: string, date: string): void {
    this.db.prepare(`UPDATE relation_proposals SET asked_at = ? WHERE rel_id = ?`).run(date, relId);
  }

  // ---- GC / reconcile (the documented orphan cleanup) ----
  // The store can't read the filesystem (it's pure sqlite); the caller (the
  // `enrich-ontos --gc` walk) decides which record paths are dead (no longer on
  // disk) and passes them here. We only ever drop UNCONFIRMED, UN-rejected
  // proposals: a confirmed proposal was promoted into the trusted graph and a
  // rejected one is a human decision — both are kept.

  /** All record paths that have an enrichment_state row (for the GC liveness check). */
  allEnrichmentPaths(): string[] {
    return (
      this.db.prepare(`SELECT record_path FROM enrichment_state`).all() as { record_path: string }[]
    ).map((r) => r.record_path);
  }

  /** Transcript ids with a COMPLETED conversation extraction (extracted_at set) — id-level backlog math. */
  extractedTranscriptIds(): string[] {
    return (
      this.db
        .prepare(
          `SELECT transcript_id FROM conversation_extraction_state WHERE extracted_at IS NOT NULL ORDER BY transcript_id`,
        )
        .all() as { transcript_id: string }[]
    ).map((r) => r.transcript_id);
  }

  /** Drop the enrichment_state row for a vanished record (so it re-enriches if it returns). */
  deleteEnrichmentState(recordPath: string): boolean {
    return this.db.prepare(`DELETE FROM enrichment_state WHERE record_path = ?`).run(recordPath).changes > 0;
  }

  /** Distinct evidence_path values across UNCONFIRMED, UN-rejected proposals (GC candidates). */
  pendingProposalEvidencePaths(): string[] {
    return (
      this.db
        .prepare(
          `SELECT DISTINCT evidence_path FROM relation_proposals
           WHERE confirmed IS NULL AND rejected_at IS NULL AND evidence_path IS NOT NULL`,
        )
        .all() as { evidence_path: string }[]
    ).map((r) => r.evidence_path);
  }

  /** Drop UNCONFIRMED, UN-rejected proposals whose evidence record vanished. Returns count dropped. */
  dropPendingProposalsByEvidence(evidencePath: string): number {
    return this.db
      .prepare(
        `DELETE FROM relation_proposals
         WHERE evidence_path = ? AND confirmed IS NULL AND rejected_at IS NULL`,
      )
      .run(evidencePath).changes;
  }

  /** Change detection: the extraction hash last enriched for a record, or null. */
  getExtractionHash(recordPath: string): string | null {
    const row = this.db
      .prepare(`SELECT extraction_hash FROM enrichment_state WHERE record_path = ?`)
      .get(recordPath) as { extraction_hash: string } | undefined;
    return row ? row.extraction_hash : null;
  }

  setExtractionState(recordPath: string, extractionHash: string, enrichedAt?: string | null): void {
    this.db
      .prepare(
        `INSERT INTO enrichment_state (record_path, extraction_hash, enriched_at)
         VALUES (?, ?, ?)
         ON CONFLICT(record_path) DO UPDATE SET
           extraction_hash = excluded.extraction_hash, enriched_at = excluded.enriched_at`,
      )
      .run(recordPath, extractionHash, enrichedAt ?? null);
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

  // ── link candidates (0.4.0) ────────────────────────────────────────────────
  // The extractor found these all along and the rebuild threw them away; these
  // methods are the missing write path. The lifecycle contract lives beside the
  // tables in schema.ts — keep the two in step.

  /**
   * The generation number for THIS rebuild: one more than the highest ever seen.
   * Call once per run and pass it to every upsert, so "not seen this run" is a
   * simple `last_seen_generation < G` comparison instead of a set difference.
   */
  nextCandidateGeneration(): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(last_seen_generation), 0) + 1 AS g FROM link_candidates")
      .get() as { g: number };
    return row.g;
  }

  /**
   * Record one sighting. Clears `stale_at` (the link is back), refreshes the
   * anchor/occurrences, and keeps `first_seen_generation`.
   *
   * When the ANCHOR CHANGED the state resets to 'open': the sentence that carried
   * the link was rewritten, so a prior verdict about that sentence no longer
   * applies. The verdict itself is not deleted — it stays in link_adjudications
   * keyed by the OLD anchor hash and simply stops matching (so reverting the edit
   * restores it).
   */
  upsertLinkCandidate(c: LinkCandidateInput, generation: number): void {
    const candId = makeCandId(c.sourceId, c.targetRef);
    const hash = anchorHash(c.anchor);
    this.db
      .prepare(
        `INSERT INTO link_candidates
           (cand_id, source_id, target_ref, evidence_path, anchor, anchor_hash,
            occurrences, first_seen_generation, last_seen_generation, stale_at, state)
         VALUES (@candId, @sourceId, @targetRef, @evidencePath, @anchor, @hash,
                 @occurrences, @generation, @generation, NULL, 'open')
         ON CONFLICT(cand_id) DO UPDATE SET
           evidence_path = excluded.evidence_path,
           anchor = excluded.anchor,
           anchor_hash = excluded.anchor_hash,
           occurrences = excluded.occurrences,
           last_seen_generation = excluded.last_seen_generation,
           stale_at = NULL,
           state = CASE WHEN link_candidates.anchor_hash = excluded.anchor_hash
                        THEN link_candidates.state ELSE 'open' END`,
      )
      .run({
        candId,
        sourceId: c.sourceId,
        targetRef: c.targetRef,
        evidencePath: c.evidencePath,
        anchor: c.anchor,
        hash,
        occurrences: c.occurrences ?? 1,
        generation,
      });
  }

  /**
   * Stamp every candidate not seen in generation `g` as stale. Returns how many
   * were stamped. Deliberately an UPDATE, not a DELETE: the row carries the human
   * verdict and the first-seen date, and the link may come back.
   */
  markUnseenCandidatesStale(generation: number, nowISO: string): number {
    const res = this.db
      .prepare(
        `UPDATE link_candidates SET stale_at = ?
           WHERE last_seen_generation < ? AND stale_at IS NULL`,
      )
      .run(nowISO, generation);
    return Number(res.changes ?? 0);
  }

  /**
   * Candidates that still need a relation name: live (not stale), state 'open',
   * and with no adjudication matching the CURRENT anchor (or a standing '*' one).
   * This predicate IS the active-set contract — a reader that filters on `state`
   * alone would re-propose links the author has since deleted.
   */
  activeLinkCandidates(limit = 200): LinkCandidateRow[] {
    return this.db
      .prepare(
        `SELECT cand_id AS candId, source_id AS sourceId, target_ref AS targetRef,
                evidence_path AS evidencePath, anchor, anchor_hash AS anchorHash,
                occurrences, first_seen_generation AS firstSeenGeneration,
                last_seen_generation AS lastSeenGeneration, stale_at AS staleAt, state
           FROM link_candidates c
          WHERE c.state = 'open' AND c.stale_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM link_adjudications a
               WHERE a.cand_id = c.cand_id
                 AND (a.anchor_hash = c.anchor_hash OR a.anchor_hash = '*')
            )
          ORDER BY c.occurrences DESC, c.source_id, c.target_ref
          LIMIT ?`,
      )
      .all(limit) as LinkCandidateRow[];
  }

  /**
   * Record a verdict on a candidate. `anchorHashOverride = '*'` writes a standing
   * verdict that survives any rewrite — only on an explicit human instruction.
   * The candidate's own `state` is updated as a convenience for listings; the
   * adjudication row is the authority.
   */
  adjudicateLinkCandidate(a: LinkAdjudication): void {
    const row = this.db
      .prepare("SELECT anchor_hash AS h FROM link_candidates WHERE cand_id = ?")
      .get(a.candId) as { h: string } | undefined;
    if (!row) return; // nothing to adjudicate — a stale id, not an error
    const hash = a.anchorHashOverride ?? row.h;
    this.db
      .prepare(
        `INSERT INTO link_adjudications (cand_id, anchor_hash, verdict, rel, decided_at, decided_by)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(cand_id, anchor_hash) DO UPDATE SET
           verdict = excluded.verdict, rel = excluded.rel,
           decided_at = excluded.decided_at, decided_by = excluded.decided_by`,
      )
      .run(a.candId, hash, a.verdict, a.rel ?? null, a.decidedAt, a.decidedBy ?? null);
    if (!a.anchorHashOverride || a.anchorHashOverride === row.h) {
      this.db
        .prepare("UPDATE link_candidates SET state = ? WHERE cand_id = ?")
        .run(a.verdict === "typed" ? "typed" : "dismissed", a.candId);
    }
  }

  /** Counts for the session-start line / dashboards. */
  linkCandidateStats(): { active: number; stale: number; adjudicated: number } {
    const one = (sql: string): number => (this.db.prepare(sql).get() as { n: number }).n;
    return {
      active: this.activeLinkCandidates(100000).length,
      stale: one("SELECT COUNT(*) AS n FROM link_candidates WHERE stale_at IS NOT NULL"),
      adjudicated: one("SELECT COUNT(*) AS n FROM link_adjudications"),
    };
  }
  /**
   * Is there ALREADY a trusted relation between these two objects, either
   * direction? Used to keep a wikilink candidate out of the typing worklist when
   * the author has already declared the link in a `relations:` field — measured
   * 2026-08-23 on the maintainer instance: 49 of 151 resolvable candidates (32%)
   * were duplicates of relations the graph already had, so an unfiltered worklist
   * spends a third of its passes re-deriving what exists.
   */
  hasRelationBetween(a: string, b: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS hit FROM relations
          WHERE (source_id = ? AND target_id = ?) OR (source_id = ? AND target_id = ?)
          LIMIT 1`,
      )
      .get(a, b, b, a) as { hit: number } | undefined;
    return row !== undefined;
  }
  /**
   * Would sending these object ids to a SECOND vendor cross the privacy line? True when any
   * id is private OR UNKNOWN — an unresolved endpoint (a raw label the extractor could not
   * canonicalise) has no privacy to check, so it fails closed. This is the enforcement point
   * the design promised: the gate sees only a triple, and this resolves that triple.
   */
  egressBlockedFor(ids: readonly string[]): boolean {
    for (const id of ids) {
      if (!id) return true;
      const row = this.db.prepare("SELECT privacy FROM objects WHERE id = ?").get(id) as
        | { privacy: string | null }
        | undefined;
      if (!row) return true; // 해소되지 않은 끝점 = 알 수 없음 = 차단
      const cls = row.privacy;
      if (cls !== "public" && cls !== "internal") return true;
    }
    return false;
  }
  // ── lookup for the automatic prompt context (0.4.0) ────────────────────────
  // Substring search, not FTS: the corpus is ~1k objects, the terms come from a prompt (so
  // precision matters more than recall), and adding an FTS table would be a second index to
  // keep in step with a regenerable one. Degree rides along so the caller can rank a hub
  // above a leaf without a second query.

  /** Objects whose label or id contains `term` (case-insensitive), busiest first. */
  searchObjects(term: string, limit = 4): { id: string; type: string; label: string; degree: number }[] {
    const t = String(term ?? "").trim().toLowerCase();
    if (t.length < 2) return [];
    const like = "%" + t.replace(/[%_]/g, "") + "%";
    return this.db
      .prepare(
        `SELECT o.id, o.type, o.label,
                (SELECT COUNT(*) FROM relations r WHERE r.source_id = o.id OR r.target_id = o.id) AS degree
           FROM objects o
          WHERE lower(o.label) LIKE ? OR lower(o.id) LIKE ?
          ORDER BY degree DESC, length(o.id)
          LIMIT ?`,
      )
      .all(like, like, limit) as { id: string; type: string; label: string; degree: number }[];
  }

  /** Trusted relations touching `id`, with the OTHER end's label resolved for display. */
  relationsFor(
    id: string,
    limit = 6,
  ): { rel: string; direction: "in" | "out"; otherId: string; otherLabel: string }[] {
    return this.db
      .prepare(
        `SELECT r.rel,
                CASE WHEN r.source_id = ? THEN 'out' ELSE 'in' END AS direction,
                CASE WHEN r.source_id = ? THEN r.target_id ELSE r.source_id END AS otherId,
                COALESCE(o.label, CASE WHEN r.source_id = ? THEN r.target_id ELSE r.source_id END) AS otherLabel
           FROM relations r
           LEFT JOIN objects o
             ON o.id = CASE WHEN r.source_id = ? THEN r.target_id ELSE r.source_id END
          WHERE r.source_id = ? OR r.target_id = ?
          ORDER BY r.rel
          LIMIT ?`,
      )
      .all(id, id, id, id, id, id, limit) as {
      rel: string;
      direction: "in" | "out";
      otherId: string;
      otherLabel: string;
    }[];
  }

  // ── Extraction sync projection (0.5, docs/ontos-extraction-sync-design.md) ──────
  // Used ONLY by sync/reconcile.ts. These write columns directly (no monotonic upsert
  // logic): the projection is recomputed from files after a reset, never merged.

  /**
   * §7.1 reset: in one transaction delete every projection-owned row — all proposal rows,
   * occurrences, proposal_evidence, `llm`/`llm-local` relations, and objects whose origin is
   * 'projection' or 'local'. Deterministic rows are never touched. NOTE: relations FK-cascade
   * with their endpoint objects, so a deterministic relation whose endpoint was a projection
   * object goes with it — reconcile re-inserts it from the orphan list (§7 step 5b).
   */
  resetSyncProjection(): void {
    this.transaction(() => {
      // Cooldowns set on the rows themselves (legacy markAsked, pre-sync rows) are copied
      // into proposal_asked FIRST so no reset ever loses one (§11.4). Idempotent.
      this.preserveAskedCooldowns();
      this.db.exec(`
        DELETE FROM relation_proposals;
        DELETE FROM object_proposals;
        DELETE FROM proposal_occurrence;
        DELETE FROM proposal_evidence;
        DELETE FROM relations WHERE provenance IN ('llm', 'llm-local');
        DELETE FROM objects WHERE origin IN ('projection', 'local');`);
    });
  }

  /** Write one projected relation-proposal row, every column as given (table is empty after reset). */
  insertProjectedProposal(row: ProjectedProposalRow): void {
    this.db
      .prepare(
        `INSERT INTO relation_proposals
           (rel_id, rel, source_id, target_id, source_resolved, target_resolved, trust, trust_rank,
            verified_by, confidence, evidence_path, evidence_span, source_record_hash, proposed_at,
            confirmed, rejected_at, asked_at, source_kind, source_family, extraction_run_id,
            evidence_kind, conversation_use, guard_eligible, conversation_touched, contested, score,
            acquiescence_count, last_acquiesced_at, fact_type, derived_from, local_only, sensitive_local)
         VALUES
           (@relId, @rel, @sourceId, @targetId, @sourceResolved, @targetResolved, @trust, @trustRank,
            @verifiedBy, @confidence, @evidencePath, @evidenceSpan, @sourceRecordHash, @proposedAt,
            @confirmed, @rejectedAt, NULL, @sourceKind, @sourceFamily, @extractionRunId,
            @evidenceKind, @conversationUse, @guardEligible, @conversationTouched, @contested, @score,
            @acquiescenceCount, @lastAcquiescedAt, @factType, @derivedFrom, @localOnly, @sensitiveLocal)`,
      )
      .run({
        relId: row.relId,
        rel: row.rel,
        sourceId: row.sourceId,
        targetId: row.targetId,
        sourceResolved: row.sourceResolved ? 1 : 0,
        targetResolved: row.targetResolved ? 1 : 0,
        trust: row.trust,
        trustRank: row.trustRank,
        verifiedBy: row.verifiedBy,
        confidence: row.confidence,
        evidencePath: row.evidencePath || null,
        evidenceSpan: row.evidenceSpan ?? null,
        sourceRecordHash: row.sourceRecordHash ?? null,
        proposedAt: row.proposedAt ?? null,
        confirmed: row.confirmed ?? null,
        rejectedAt: row.rejectedAt ?? null,
        sourceKind: row.sourceKind ?? "record",
        sourceFamily: row.sourceFamily ?? null,
        extractionRunId: row.extractionRunId ?? null,
        evidenceKind: row.evidenceKind ?? evidenceKindFromVerifiedBy(row.verifiedBy),
        conversationUse: row.conversationUse ?? "low",
        guardEligible: row.guardEligible ? 1 : 0,
        conversationTouched: row.conversationTouched ? 1 : 0,
        contested: row.contested ? 1 : 0,
        score: row.score ?? 0,
        acquiescenceCount: row.acquiescenceCount ?? 0,
        lastAcquiescedAt: row.lastAcquiescedAt ?? null,
        factType: row.factType ?? null,
        derivedFrom: row.derivedFrom ?? null,
        localOnly: row.localOnly ? 1 : 0,
        sensitiveLocal: row.sensitiveLocal ? 1 : 0,
      });
  }

  /** Object equivalent of {@link insertProjectedProposal}. */
  insertProjectedObjectProposal(row: ProjectedObjectProposalRow): void {
    this.db
      .prepare(
        `INSERT INTO object_proposals
           (obj_id, type, label, trust, trust_rank, verified_by, confidence, source_kind, source_family,
            evidence_path, evidence_span, extraction_run_id, proposed_at, confirmed, rejected_at, asked_at,
            evidence_kind, conversation_use, guard_eligible, conversation_touched, contested, score,
            acquiescence_count, last_acquiesced_at, fact_type, derived_from, local_only, sensitive_local)
         VALUES
           (@objId, @type, @label, @trust, @trustRank, @verifiedBy, @confidence, @sourceKind, @sourceFamily,
            @evidencePath, @evidenceSpan, @extractionRunId, @proposedAt, @confirmed, @rejectedAt, NULL,
            @evidenceKind, @conversationUse, @guardEligible, @conversationTouched, @contested, @score,
            @acquiescenceCount, @lastAcquiescedAt, @factType, @derivedFrom, @localOnly, @sensitiveLocal)`,
      )
      .run({
        objId: row.objId,
        type: row.type,
        label: row.label,
        trust: row.trust,
        trustRank: row.trustRank,
        verifiedBy: row.verifiedBy,
        confidence: row.confidence,
        sourceKind: row.sourceKind ?? "conversation",
        sourceFamily: row.sourceFamily ?? null,
        evidencePath: row.evidencePath ?? null,
        evidenceSpan: row.evidenceSpan ?? null,
        extractionRunId: row.extractionRunId ?? null,
        proposedAt: row.proposedAt ?? null,
        confirmed: row.confirmed ?? null,
        rejectedAt: row.rejectedAt ?? null,
        evidenceKind: row.evidenceKind ?? evidenceKindFromVerifiedBy(row.verifiedBy),
        conversationUse: row.conversationUse ?? "low",
        guardEligible: row.guardEligible ? 1 : 0,
        conversationTouched: row.conversationTouched ? 1 : 0,
        contested: row.contested ? 1 : 0,
        score: row.score ?? 0,
        acquiescenceCount: row.acquiescenceCount ?? 0,
        lastAcquiescedAt: row.lastAcquiescedAt ?? null,
        factType: row.factType ?? null,
        derivedFrom: row.derivedFrom ?? null,
        localOnly: row.localOnly ? 1 : 0,
        sensitiveLocal: row.sensitiveLocal ? 1 : 0,
      });
  }

  /** Re-derive conversation_use / guard_eligible for a projected aggregate row (today's rules). */
  recomputeProposalDerived(kind: "relation" | "object", id: string): void {
    if (kind === "relation") this.recomputeDerived("relation_proposals", "rel_id", id);
    else this.recomputeDerived("object_proposals", "obj_id", id);
  }

  /** Projection-side evidence insert (no taint side effect — the projector computed the taint). */
  insertProjectedEvidence(ev: ConversationEvidence): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO proposal_evidence
           (rel_id, transcript_id, message_id, span_start, span_end, quote_hash, speaker, run_id, message_at)
         VALUES (@relId, @transcriptId, @messageId, @spanStart, @spanEnd, @quoteHash, @speaker, @runId, @messageAt)`,
      )
      .run({
        relId: ev.relId,
        transcriptId: ev.transcriptId,
        messageId: ev.messageId,
        spanStart: ev.spanStart ?? null,
        spanEnd: ev.spanEnd ?? null,
        quoteHash: ev.quoteHash,
        speaker: ev.speaker ?? null,
        runId: ev.runId ?? null,
        messageAt: ev.messageAt ?? null,
      });
  }

  insertOccurrence(o: ProposalOccurrenceRow): void {
    this.db
      .prepare(
        `INSERT INTO proposal_occurrence
           (occurrence_id, artifact_id, target_kind, target_id, source_key, body_hash, chunk_id, active, local_only)
         VALUES (@occurrenceId, @artifactId, @targetKind, @targetId, @sourceKey, @bodyHash, @chunkId, @active, @localOnly)`,
      )
      .run({ ...o, chunkId: o.chunkId ?? null, active: o.active ? 1 : 0, localOnly: o.localOnly ? 1 : 0 });
  }

  /** Stored type + owner of an object, or null when absent. */
  objectOrigin(id: string): { type: string; origin: string } | null {
    const r = this.db.prepare(`SELECT type, origin FROM objects WHERE id = ?`).get(id) as
      | { type: string; origin: string }
      | undefined;
    return r ?? null;
  }

  /** Promotion insert: only when the id is ABSENT (a deterministic object always wins, §6). */
  insertProjectedObject(obj: OntObject, origin: "projection" | "local"): boolean {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO objects (id, type, subtype, label, source, privacy, origin)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(obj.id, obj.type, obj.subtype ?? null, obj.label, obj.source ?? null, obj.privacy ?? null, origin);
    return r.changes > 0;
  }

  /**
   * Promotion insert of a CONFIRMED llm relation. Never overwrites an existing row (a
   * deterministic triple always wins). The caller has already checked endpoints + types.
   */
  insertProjectedRelation(rel: OntRelation & { readonly provenance: "llm" | "llm-local" }): boolean {
    if (!rel.confirmed) throw new Error(`refusing an unconfirmed ${rel.provenance} relation (${rel.relId})`);
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO relations (rel_id, rel, source_id, target_id, provenance, confidence, confirmed, evidence)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(rel.relId, rel.rel, rel.sourceId, rel.targetId, rel.provenance, rel.confidence, rel.confirmed, rel.evidence ?? null);
    return r.changes > 0;
  }

  /** Replace the persisted deterministic orphan list (one sync-mode rebuild's output). */
  replaceDeterministicOrphans(list: readonly OntRelation[]): void {
    this.db.exec(`DELETE FROM deterministic_orphans`);
    const ins = this.db.prepare(
      `INSERT OR REPLACE INTO deterministic_orphans
         (rel_id, rel, source_id, target_id, provenance, confidence, confirmed, evidence, status, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'orphan', NULL)`,
    );
    for (const r of list) {
      ins.run(r.relId, r.rel, r.sourceId, r.targetId, r.provenance, r.confidence, r.confirmed ?? null, r.evidence ?? null);
    }
  }

  deterministicOrphans(): (OntRelation & { status: string; reason: string | null })[] {
    return (
      this.db.prepare(`SELECT * FROM deterministic_orphans ORDER BY rel_id`).all() as (RelationRow & {
        status: string;
        reason: string | null;
      })[]
    ).map((r) => ({ ...rowToRelation(r), status: r.status, reason: r.reason }));
  }

  setOrphanStatus(relId: string, status: string, reason: string | null): void {
    this.db.prepare(`UPDATE deterministic_orphans SET status = ?, reason = ? WHERE rel_id = ?`).run(status, reason, relId);
  }

  /**
   * Sync-mode question cooldown: stored in proposal_asked (never reset) AND mirrored onto the
   * live row so today's readers keep working.
   */
  recordAsked(kind: "relation" | "object", id: string, date: string): void {
    this.db
      .prepare(
        `INSERT INTO proposal_asked (target_kind, target_id, asked_at) VALUES (?, ?, ?)
         ON CONFLICT(target_kind, target_id) DO UPDATE SET asked_at = excluded.asked_at`,
      )
      .run(kind, id, date);
    this.applyAskedCooldowns();
  }

  /** Copy proposal_asked onto the projected rows' asked_at (after every replay). */
  applyAskedCooldowns(): void {
    this.db.exec(`
      UPDATE relation_proposals SET asked_at = (
        SELECT asked_at FROM proposal_asked a WHERE a.target_kind = 'relation' AND a.target_id = relation_proposals.rel_id);
      UPDATE object_proposals SET asked_at = (
        SELECT asked_at FROM proposal_asked a WHERE a.target_kind = 'object' AND a.target_id = object_proposals.obj_id);`);
  }

  /** local_only / sensitive_local of a projected proposal row, or null when absent. */
  proposalSyncFlags(kind: "relation" | "object", id: string): { localOnly: boolean; sensitiveLocal: boolean } | null {
    const r = this.db
      .prepare(
        kind === "relation"
          ? `SELECT local_only, sensitive_local FROM relation_proposals WHERE rel_id = ?`
          : `SELECT local_only, sensitive_local FROM object_proposals WHERE obj_id = ?`,
      )
      .get(id) as { local_only: number; sensitive_local: number } | undefined;
    return r ? { localOnly: r.local_only === 1, sensitiveLocal: r.sensitive_local === 1 } : null;
  }

  /** Sync mode: the watermark tables are rewritten from the reconcile's done-set (§7 step 7). */
  clearSyncWatermarks(): void {
    this.db.exec(`DELETE FROM enrichment_state; DELETE FROM conversation_extraction_state;`);
  }

  /** §3 request identity: persist an emitted request (machine-local). */
  recordIssuedRequest(r: IssuedRequestRow): void {
    this.db
      .prepare(
        `INSERT INTO issued_requests (request_id, request_hash, source_key, body_hash, chunk_id, chunk_sig, issued_at)
         VALUES (@requestId, @requestHash, @sourceKey, @bodyHash, @chunkId, @chunkSig, @issuedAt)`,
      )
      .run({ ...r, chunkId: r.chunkId ?? null, chunkSig: r.chunkSig ?? null });
  }

  getIssuedRequest(requestId: string): IssuedRequestRow | null {
    const r = this.db
      .prepare(
        `SELECT request_id AS requestId, request_hash AS requestHash, source_key AS sourceKey, body_hash AS bodyHash,
                chunk_id AS chunkId, chunk_sig AS chunkSig, issued_at AS issuedAt
           FROM issued_requests WHERE request_id = ?`,
      )
      .get(requestId) as IssuedRequestRow | undefined;
    return r ?? null;
  }

  /** §11.4: copy every non-null row `asked_at` into `proposal_asked` (insert-or-ignore, idempotent). */
  preserveAskedCooldowns(): void {
    this.db.exec(`
      INSERT OR IGNORE INTO proposal_asked (target_kind, target_id, asked_at)
        SELECT 'relation', rel_id, asked_at FROM relation_proposals WHERE asked_at IS NOT NULL;
      INSERT OR IGNORE INTO proposal_asked (target_kind, target_id, asked_at)
        SELECT 'object', obj_id, asked_at FROM object_proposals WHERE asked_at IS NOT NULL;`);
  }

  /**
   * Typed wikilink candidates: the relation a link was typed as, its link-holding object, the
   * raw link target, and the record CONTAINING the link (migration anchoring, §11).
   */
  typedLinkCandidates(): { rel: string; sourceId: string; targetRef: string; evidencePath: string; staleAt: string | null }[] {
    return this.db
      .prepare(
        `SELECT a.rel AS rel, c.source_id AS sourceId, c.target_ref AS targetRef, c.evidence_path AS evidencePath, c.stale_at AS staleAt
           FROM link_adjudications a JOIN link_candidates c ON c.cand_id = a.cand_id
          WHERE a.verdict = 'typed' AND a.rel IS NOT NULL
          ORDER BY c.cand_id, a.anchor_hash`,
      )
      .all() as { rel: string; sourceId: string; targetRef: string; evidencePath: string; staleAt: string | null }[];
  }

  /**
   * Consistent full copy of this index to `path` (WAL checkpoint, then `VACUUM INTO`, which
   * includes every committed page). Must run OUTSIDE a transaction. Throws on any failure.
   */
  backupTo(path: string): void {
    if (this.db.inTransaction) throw new Error("backupTo must run outside a transaction");
    this.db.pragma("wal_checkpoint(TRUNCATE)");
    this.db.prepare(`VACUUM INTO ?`).run(path);
  }

  /**
   * Does this index hold LEGACY (pre-sync) state the first sync reset would destroy: proposal
   * rows, record/transcript watermarks, or question cooldowns? (Only meaningful while the index
   * was never projected — afterwards these rows are the projection itself.)
   */
  hasLegacyState(): boolean {
    const any = (sql: string): boolean => !!this.db.prepare(sql).get();
    return (
      any(`SELECT 1 FROM relation_proposals LIMIT 1`) ||
      any(`SELECT 1 FROM object_proposals LIMIT 1`) ||
      any(`SELECT 1 FROM enrichment_state LIMIT 1`) ||
      any(`SELECT 1 FROM conversation_extraction_state LIMIT 1`)
    );
  }

  /** The RAW stored source_kind of a proposal row (no defaulting), or null (migration scope, §11.1). */
  rawSourceKind(kind: "relation" | "object", id: string): string | null {
    const r = this.db
      .prepare(kind === "relation" ? `SELECT source_kind FROM relation_proposals WHERE rel_id = ?` : `SELECT source_kind FROM object_proposals WHERE obj_id = ?`)
      .get(id) as { source_kind: string | null } | undefined;
    return r?.source_kind ?? null;
  }

  /** Every object-proposal row, settled or not (migration export). */
  allObjectProposals(): ObjectProposal[] {
    return (this.db.prepare(`SELECT * FROM object_proposals ORDER BY obj_id`).all() as Record<string, unknown>[]).map(dbToObjectProposal);
  }

  /** The legacy local watermark rows (migration export, §11.3). */
  legacyWatermarkRows(): {
    records: { path: string; hash: string }[];
    transcripts: { transcriptId: string; contentHash: string; extractedAt: string | null }[];
  } {
    return {
      records: (this.db.prepare(`SELECT record_path, extraction_hash FROM enrichment_state ORDER BY record_path`).all() as {
        record_path: string;
        extraction_hash: string;
      }[]).map((r) => ({ path: r.record_path, hash: r.extraction_hash })),
      transcripts: (
        this.db
          .prepare(
            `SELECT transcript_id, content_hash, extracted_at FROM conversation_extraction_state
              WHERE extracted_at IS NOT NULL ORDER BY transcript_id`,
          )
          .all() as { transcript_id: string; content_hash: string; extracted_at: string | null }[]
      ).map((r) => ({ transcriptId: r.transcript_id, contentHash: r.content_hash, extractedAt: r.extracted_at })),
    };
  }

  /** A reply was ingested: the request id is spent (a replayed reply then reads as unknown). */
  deleteIssuedRequest(requestId: string): void {
    this.db.prepare(`DELETE FROM issued_requests WHERE request_id = ?`).run(requestId);
  }

  /** Stamp the time of the last committed projection. */
  setSyncProjectedAt(at: string): void {
    this.db
      .prepare(`INSERT INTO sync_state (id, projected_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET projected_at = excluded.projected_at`)
      .run(at);
  }

  /** Stamp the last FULL source verification (every hash recomputed, cache ignored). */
  setSyncLastFullVerifyAt(at: string): void {
    this.db.prepare(`UPDATE sync_state SET last_full_verify_at = ? WHERE id = 1`).run(at);
  }

  /** Time of the last full source verification, or null (never). */
  getSyncLastFullVerifyAt(): string | null {
    const r = this.db.prepare(`SELECT last_full_verify_at FROM sync_state WHERE id = 1`).get() as { last_full_verify_at: string | null } | undefined;
    return r?.last_full_verify_at ?? null;
  }

  /** A cached source hash row, or null. */
  getSourceHash(kind: "record" | "conversation", key: string): SourceHashRow | null {
    const r = this.db
      .prepare(
        `SELECT kind, source_key AS sourceKey, size, mtime_ns AS mtimeNs, ctime_ns AS ctimeNs, body_hash AS bodyHash,
                input_hash AS inputHash, raw16, raw_sha256 AS rawSha256, header_id AS headerId
           FROM source_hash_cache WHERE kind = ? AND source_key = ?`,
      )
      .get(kind, key) as SourceHashRow | undefined;
    return r ?? null;
  }

  putSourceHash(row: SourceHashRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO source_hash_cache
           (kind, source_key, size, mtime_ns, ctime_ns, body_hash, input_hash, raw16, raw_sha256, header_id)
         VALUES (@kind, @sourceKey, @size, @mtimeNs, @ctimeNs, @bodyHash, @inputHash, @raw16, @rawSha256, @headerId)`,
      )
      .run({ ...row, inputHash: row.inputHash ?? null, raw16: row.raw16 ?? null, rawSha256: row.rawSha256 ?? null, headerId: row.headerId ?? null });
  }

  /** Drop cache rows for sources not seen by this reconcile (deleted/renamed). */
  pruneSourceHashes(seen: ReadonlySet<string>): void {
    const rows = this.db.prepare(`SELECT kind, source_key FROM source_hash_cache`).all() as { kind: string; source_key: string }[];
    const del = this.db.prepare(`DELETE FROM source_hash_cache WHERE kind = ? AND source_key = ?`);
    for (const r of rows) if (!seen.has(`${r.kind}\n${r.source_key}`)) del.run(r.kind, r.source_key);
  }

  /** Time of the last committed projection, or null when none ran on this index. */
  getSyncProjectedAt(): string | null {
    const r = this.db.prepare(`SELECT projected_at FROM sync_state WHERE id = 1`).get() as { projected_at: string } | undefined;
    return r?.projected_at ?? null;
  }

  /** Replace the conflict list with the last projection's. */
  replaceSyncConflicts(list: readonly { targetKind: string; targetId: string; winner: string; losers: readonly string[] }[]): void {
    this.db.exec(`DELETE FROM sync_conflicts`);
    const ins = this.db.prepare(`INSERT OR REPLACE INTO sync_conflicts (target_kind, target_id, winner, losers) VALUES (?, ?, ?, ?)`);
    for (const c of list) ins.run(c.targetKind, c.targetId, c.winner, JSON.stringify([...c.losers]));
  }

  /** Conflicts of the last projection. */
  syncConflicts(): { targetKind: string; targetId: string; winner: string; losers: string[] }[] {
    return (
      this.db.prepare(`SELECT target_kind, target_id, winner, losers FROM sync_conflicts ORDER BY target_kind, target_id`).all() as {
        target_kind: string;
        target_id: string;
        winner: string;
        losers: string;
      }[]
    ).map((r) => ({ targetKind: r.target_kind, targetId: r.target_id, winner: r.winner, losers: JSON.parse(r.losers) as string[] }));
  }

  /** PENDING (unsettled) proposal counts of the shared vs machine-local projection (status lines). */
  syncProposalCounts(): { shared: number; local: number } {
    const n = (sql: string): number => (this.db.prepare(sql).get() as { n: number }).n;
    return {
      shared:
        n(`SELECT COUNT(*) n FROM relation_proposals WHERE local_only = 0 AND confirmed IS NULL AND rejected_at IS NULL`) + n(`SELECT COUNT(*) n FROM object_proposals WHERE local_only = 0 AND confirmed IS NULL AND rejected_at IS NULL`),
      local:
        n(`SELECT COUNT(*) n FROM relation_proposals WHERE local_only = 1 AND confirmed IS NULL AND rejected_at IS NULL`) + n(`SELECT COUNT(*) n FROM object_proposals WHERE local_only = 1 AND confirmed IS NULL AND rejected_at IS NULL`),
    };
  }

  /** Raw rows of the projection tables, ordered by key (for the shared-projection dump). */
  syncProjectionRows(): {
    objects: Record<string, unknown>[];
    relations: Record<string, unknown>[];
    relationProposals: Record<string, unknown>[];
    objectProposals: Record<string, unknown>[];
    evidence: Record<string, unknown>[];
    occurrences: Record<string, unknown>[];
  } {
    const all = (sql: string): Record<string, unknown>[] => this.db.prepare(sql).all() as Record<string, unknown>[];
    return {
      objects: all(`SELECT * FROM objects ORDER BY id`),
      relations: all(`SELECT * FROM relations ORDER BY rel_id`),
      relationProposals: all(`SELECT * FROM relation_proposals ORDER BY rel_id`),
      objectProposals: all(`SELECT * FROM object_proposals ORDER BY obj_id`),
      evidence: all(`SELECT * FROM proposal_evidence ORDER BY rel_id, transcript_id, message_id, quote_hash`),
      occurrences: all(`SELECT * FROM proposal_occurrence ORDER BY occurrence_id`),
    };
  }

}
