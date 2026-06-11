import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import type { EventRow, SessionArchiveStore } from "../sessionArchive/index.js";
import { segmentByEmbedding, type Segment, type SegmentUnit } from "./segment.js";
import { normalize } from "./math.js";
import type { EmbedFn, VectorBackend } from "./types.js";

/**
 * Session-chunk metadata + rebuild (Phase 11c follow-up, 2026-05-29).
 *
 * Conversation sessions are vectorized at *chunk* granularity — topic-
 * coherent slices found by embedding-similarity segmentation (see
 * `segment.ts`). Each chunk produces one vector (stored in the shared
 * `memory_vectors` table with `source = "session-archive"`) plus a metadata
 * row here (`session_chunks`) so `recall` can hydrate a session hit with a
 * timestamp + excerpt — the parallel to how memory hits hydrate from the
 * `memories` table.
 *
 * Both tables live in the derived-index DB (`memory.sqlite`); the
 * sessionArchive `metadata.sqlite` remains the source of truth and is only
 * read here.
 */
export const SESSION_CHUNK_SCHEMA = `
CREATE TABLE IF NOT EXISTS session_chunks (
  id                 TEXT PRIMARY KEY,
  host               TEXT NOT NULL,
  session_id         TEXT NOT NULL,
  chunk_idx          INTEGER NOT NULL,
  started_at         TEXT,
  ended_at           TEXT,
  excerpt            TEXT NOT NULL DEFAULT '',
  source_ingested_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_session_chunks_session ON session_chunks(host, session_id);
`;

export interface SessionChunkRow {
  readonly id: string;
  readonly host: string;
  readonly sessionId: string;
  readonly chunkIdx: number;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly excerpt: string;
  /**
   * The archive row's `ingested_at` AT EMBED TIME — the staleness marker that
   * lets an `onlyMissing` rebuild notice a session whose content was
   * re-ingested after its vectors were built (mid-life streaming updates the
   * same session repeatedly). Null on rows embedded before this column
   * existed; those keep the legacy skip behavior until a full rebuild stamps
   * them.
   */
  readonly sourceIngestedAt: string | null;
}

/** Metadata store for session chunks — lives alongside the vectors in memory.sqlite. */
export class SessionChunkStore {
  readonly dbPath: string;
  private db: Database.Database;
  private readonly ownsHandle: boolean;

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
    this.db.exec(SESSION_CHUNK_SCHEMA);
    // Additive migration for DBs created before `source_ingested_at` existed
    // (derived store — an added column starts null, which the staleness check
    // treats as "legacy, keep the old skip behavior").
    try {
      this.db.exec("ALTER TABLE session_chunks ADD COLUMN source_ingested_at TEXT");
    } catch {
      // column already exists — fresh schema or already migrated
    }
  }

  upsert(row: SessionChunkRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO session_chunks
         (id, host, session_id, chunk_idx, started_at, ended_at, excerpt, source_ingested_at)
         VALUES (@id, @host, @sessionId, @chunkIdx, @startedAt, @endedAt, @excerpt, @sourceIngestedAt)`,
      )
      .run(row);
  }

  getById(id: string): SessionChunkRow | null {
    const r = this.db
      .prepare(
        `SELECT id, host, session_id, chunk_idx, started_at, ended_at, excerpt, source_ingested_at
         FROM session_chunks WHERE id = ?`,
      )
      .get(id) as RawChunkRow | undefined;
    return r ? hydrate(r) : null;
  }

  /**
   * The `source_ingested_at` this session's chunks were embedded against
   * (MAX across chunks — they are written in one pass, so any of them works).
   * Null when the session has no chunks or only pre-migration ones.
   */
  sessionSourceIngestedAt(host: string, sessionId: string): string | null {
    const r = this.db
      .prepare(
        `SELECT MAX(source_ingested_at) AS v FROM session_chunks WHERE host = ? AND session_id = ?`,
      )
      .get(host, sessionId) as { v: string | null } | undefined;
    return r?.v ?? null;
  }

  /** Distinct (host, sessionId) keys currently indexed. */
  sessionKeys(): readonly { host: string; sessionId: string }[] {
    const rows = this.db
      .prepare(`SELECT DISTINCT host, session_id FROM session_chunks`)
      .all() as ReadonlyArray<{ host: string; session_id: string }>;
    return rows.map((r) => ({ host: r.host, sessionId: r.session_id }));
  }

  /** Chunk ids belonging to one session. */
  chunkIds(host: string, sessionId: string): readonly string[] {
    const rows = this.db
      .prepare(`SELECT id FROM session_chunks WHERE host = ? AND session_id = ? ORDER BY chunk_idx`)
      .all(host, sessionId) as ReadonlyArray<{ id: string }>;
    return rows.map((r) => r.id);
  }

  deleteSession(host: string, sessionId: string): number {
    return this.db
      .prepare(`DELETE FROM session_chunks WHERE host = ? AND session_id = ?`)
      .run(host, sessionId).changes;
  }

  close(): void {
    if (this.ownsHandle) this.db.close();
  }
}

interface RawChunkRow {
  id: string;
  host: string;
  session_id: string;
  chunk_idx: number;
  started_at: string | null;
  ended_at: string | null;
  excerpt: string;
  source_ingested_at: string | null;
}

function hydrate(r: RawChunkRow): SessionChunkRow {
  return {
    id: r.id,
    host: r.host,
    sessionId: r.session_id,
    chunkIdx: r.chunk_idx,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    excerpt: r.excerpt,
    sourceIngestedAt: r.source_ingested_at,
  };
}

/** Build the vector id for a session chunk. host/sessionId carry no `/` or `#`. */
export function sessionChunkId(host: string, sessionId: string, chunkIdx: number): string {
  return `${host}/${sessionId}#${chunkIdx}`;
}

/**
 * Group a session's events into turn units for vectorization. Events sharing
 * a `turnId` are concatenated into one unit (a user turn + its assistant
 * reply); events with no turnId become standalone units. Order is preserved.
 *
 * **Content filter (2026-05-29 tuning):** only `user_message` and
 * `assistant_message` text is kept. Tool calls/results (git/grep/ls output,
 * file dumps, npm logs) are dropped — a real-data tuning run showed they
 * dominate the index with noise and drown the substantive discussion. The
 * host's system-reminder blocks injected into user turns are stripped for the
 * same reason. The result is "what was actually discussed," which is what
 * recall should match.
 */
const SUBSTANTIVE_KINDS = new Set(["user_message", "assistant_message"]);

export function buildTurnUnits(events: readonly EventRow[]): SegmentUnit[] {
  const units: SegmentUnit[] = [];
  let curKey: string | null = null;
  let curTexts: string[] = [];
  let curAt: string | null = null;

  const flush = () => {
    const text = curTexts.join("\n").trim();
    if (text.length > 0) units.push({ text, at: curAt });
    curTexts = [];
    curAt = null;
  };

  for (const ev of events) {
    const key = ev.turnId ?? `__solo_${ev.idx}`;
    if (key !== curKey) {
      flush();
      curKey = key;
      curAt = ev.at;
    }
    if (!SUBSTANTIVE_KINDS.has(ev.kind)) continue;
    const t = cleanTurnText(ev.text);
    if (t) curTexts.push(t);
  }
  flush();
  return units;
}

/** Strip host-injected noise (system-reminder blocks) and collapse whitespace. */
function cleanTurnText(raw: string | null): string {
  if (!raw) return "";
  return raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const EXCERPT_CHARS = 280;

function excerpt(text: string): string {
  const c = text.replace(/\s+/g, " ").trim();
  return c.length <= EXCERPT_CHARS ? c : `${c.slice(0, EXCERPT_CHARS).trimEnd()}…`;
}

export interface SessionRebuildResult {
  readonly sessions: number;
  readonly chunks: number;
  readonly prunedSessions: number;
}

export interface SessionRebuildOptions {
  /**
   * Chunking granularity:
   *  - `"turn"` (**default**) — one chunk per turn (user+assistant exchange).
   *    Sidesteps segmentation: no merge → no within-chunk truncation/dilution.
   *    A 2026-05-29 real-data tuning run found this equals or beats `"segment"`
   *    while being simpler; combined with the noise filter in `buildTurnUnits`
   *    it is the recommended default. Short turns are filtered by `minTurnChars`.
   *  - `"segment"` — embedding-similarity topic chunks. Retained as an option
   *    for corpora where coarser, topic-level units are preferred.
   */
  readonly granularity?: "segment" | "turn";
  /** Turn mode: skip turns shorter than this many characters. Default 24. */
  readonly minTurnChars?: number;
  /** Passed through to the segmenter (threshold / min / max). */
  readonly segment?: Parameters<typeof segmentByEmbedding>[2];
  /** Skip sessions whose started_at is older than this ISO date. */
  readonly sinceMs?: number;
  /**
   * Only (re)vectorize sessions that have no chunks yet — the lazy-recall
   * backlog. Already-chunked sessions are skipped, so a run with nothing new
   * costs one cheap `chunkIds` lookup each and prunes nothing. (It will not
   * re-vectorize a session whose content changed after it was chunked; a full
   * rebuild — `onlyMissing` off — does that.)
   */
  readonly onlyMissing?: boolean;
}

/** Turn-granularity chunks: one chunk per (long-enough) turn unit. */
async function turnSegments(
  units: readonly SegmentUnit[],
  embed: EmbedFn,
  minChars: number,
): Promise<readonly Segment[]> {
  const out: Segment[] = [];
  for (let u = 0; u < units.length; u++) {
    const text = units[u]!.text.trim();
    if (text.length < minChars) continue;
    out.push({
      unitStart: u,
      unitEnd: u,
      text,
      vector: normalize(await embed(text)),
      startedAt: units[u]!.at,
      endedAt: units[u]!.at,
    });
  }
  return out;
}

/**
 * Rebuild session-archive vectors: segment every archived session into topic
 * chunks, embed each chunk (centroid of its turn vectors), and write the
 * vector + a metadata row. Sessions no longer present in the archive are
 * pruned. Idempotent — a session is fully replaced on each run.
 */
export async function rebuildSessionVectors(
  backend: VectorBackend,
  chunks: SessionChunkStore,
  sessions: SessionArchiveStore,
  embed: EmbedFn,
  options?: SessionRebuildOptions,
): Promise<SessionRebuildResult> {
  const metas = sessions.listSessions(
    options?.sinceMs !== undefined ? { sinceMs: options.sinceMs } : undefined,
  );
  const live = new Set<string>();
  let sessionCount = 0;
  let chunkCount = 0;

  for (const m of metas) {
    // Lazy backlog: leave already-vectorized sessions untouched — UNLESS the
    // archive row was re-ingested after the chunks were embedded (mid-life
    // streaming re-ingests the same session as it grows; before this check,
    // semantic recall stayed stuck on the first embedded snapshot forever).
    // Legacy chunks with no marker (null) keep the old skip behavior and get
    // stamped by the next full rebuild.
    if (options?.onlyMissing && chunks.chunkIds(m.host, m.sessionId).length > 0) {
      const embeddedFor = chunks.sessionSourceIngestedAt(m.host, m.sessionId);
      if (embeddedFor === null || embeddedFor >= m.ingestedAt) continue;
    }
    const units = buildTurnUnits(sessions.readSessionEvents(m.host, m.sessionId));
    if (units.length === 0) continue;
    const segs = (options?.granularity ?? "turn") === "turn"
      ? await turnSegments(units, embed, options?.minTurnChars ?? 24)
      : await segmentByEmbedding(units, embed, options?.segment);
    if (segs.length === 0) continue;

    // Replace any existing chunks for this session.
    for (const oldId of chunks.chunkIds(m.host, m.sessionId)) {
      backend.delete(oldId, "session-archive");
    }
    chunks.deleteSession(m.host, m.sessionId);

    segs.forEach((seg, idx) => {
      const id = sessionChunkId(m.host, m.sessionId, idx);
      backend.upsert({ id, source: "session-archive", dim: seg.vector.length, vector: seg.vector });
      chunks.upsert({
        id,
        host: m.host,
        sessionId: m.sessionId,
        chunkIdx: idx,
        startedAt: seg.startedAt ?? m.startedAt,
        endedAt: seg.endedAt ?? m.endedAt,
        excerpt: excerpt(seg.text),
        sourceIngestedAt: m.ingestedAt,
      });
      chunkCount++;
    });
    live.add(`${m.host}/${m.sessionId}`);
    sessionCount++;
  }

  // Prune sessions that vanished from the archive. Skipped for an onlyMissing
  // (lazy backlog) run — it visits only un-chunked sessions, so `live` is
  // partial and cannot tell "vanished" from "intentionally skipped".
  let pruned = 0;
  if (!options?.onlyMissing) {
    for (const key of chunks.sessionKeys()) {
      if (!live.has(`${key.host}/${key.sessionId}`)) {
        for (const id of chunks.chunkIds(key.host, key.sessionId)) {
          backend.delete(id, "session-archive");
        }
        chunks.deleteSession(key.host, key.sessionId);
        pruned++;
      }
    }
  }

  return { sessions: sessionCount, chunks: chunkCount, prunedSessions: pruned };
}
