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
-- Per-session completion marker (added 2026-06-21). A session is "complete" only
-- when ALL its chunks are written; until then its chunks land incrementally and a
-- crashed/killed run RESUMES from where it stopped instead of restarting. The
-- marker stores how many chunks a complete embedding produced (expected) plus
-- the source ingest time it was embedded against (staleness). onlyMissing can then
-- cheaply skip a session iff a fresh marker exists AND its chunk count has reached
-- expected, without re-reading the session events.
CREATE TABLE IF NOT EXISTS session_index_state (
  host               TEXT NOT NULL,
  session_id         TEXT NOT NULL,
  expected           INTEGER NOT NULL,
  source_ingested_at TEXT,
  PRIMARY KEY (host, session_id)
);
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
    // Drop the completion marker alongside the chunks so a re-built (or pruned)
    // session never inherits a stale "complete" claim.
    this.db
      .prepare(`DELETE FROM session_index_state WHERE host = ? AND session_id = ?`)
      .run(host, sessionId);
    return this.db
      .prepare(`DELETE FROM session_chunks WHERE host = ? AND session_id = ?`)
      .run(host, sessionId).changes;
  }

  /** The completion marker for a session, or null if it was never fully embedded. */
  getState(host: string, sessionId: string): SessionIndexState | null {
    const r = this.db
      .prepare(
        `SELECT expected, source_ingested_at FROM session_index_state WHERE host = ? AND session_id = ?`,
      )
      .get(host, sessionId) as { expected: number; source_ingested_at: string | null } | undefined;
    return r ? { expected: r.expected, sourceIngestedAt: r.source_ingested_at } : null;
  }

  /** Stamp a session as fully embedded: `expected` chunks against `sourceIngestedAt`. */
  setState(host: string, sessionId: string, expected: number, sourceIngestedAt: string | null): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO session_index_state (host, session_id, expected, source_ingested_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(host, sessionId, expected, sourceIngestedAt);
  }

  close(): void {
    if (this.ownsHandle) this.db.close();
  }
}

/** Per-session completion marker — see `session_index_state`. */
export interface SessionIndexState {
  /** Chunk count a COMPLETE embedding of this session produced. */
  readonly expected: number;
  /** The archive `ingested_at` this embedding was built against (staleness). */
  readonly sourceIngestedAt: string | null;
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

/**
 * Rebuild session-archive vectors: chunk every archived session, embed each
 * chunk, and write the vector + a metadata row — writing each chunk DURABLY as it
 * is embedded and stamping a per-session completion marker. So an interrupted run
 * (crash, sleep, host-app quit) RESUMES from the last written chunk on the next
 * run instead of restarting the session — a single session larger than one run's
 * window still makes monotonic progress and the backlog cannot snowball. A
 * re-ingested (changed) session is rebuilt from scratch; sessions no longer in the
 * archive are pruned (full-rebuild runs only). The default "turn" granularity is
 * fully resumable; "segment" rebuilds a session whole (its segmentation is
 * holistic) but still writes per-chunk and stamps the marker.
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

  const granularity = options?.granularity ?? "turn";
  const minChars = options?.minTurnChars ?? 24;

  type Meta = (typeof metas)[number];
  // Write ONE chunk durably and immediately (per-chunk auto-commit), so an
  // interrupted run keeps every chunk it finished.
  const writeChunk = (m: Meta, idx: number, seg: Segment): void => {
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
  };
  const dropChunks = (m: Meta): void => {
    for (const oldId of chunks.chunkIds(m.host, m.sessionId)) {
      backend.delete(oldId, "session-archive");
    }
    chunks.deleteSession(m.host, m.sessionId); // also clears the completion marker
  };

  for (const m of metas) {
    const existing = chunks.chunkIds(m.host, m.sessionId).length;
    const state = chunks.getState(m.host, m.sessionId);
    // Staleness: the archive row was re-ingested AFTER this session was embedded
    // (mid-life streaming re-ingests a session as it grows). With a marker we use
    // its stamp; legacy chunks fall back to the max source_ingested_at.
    const embeddedFor = state
      ? state.sourceIngestedAt
      : chunks.sessionSourceIngestedAt(m.host, m.sessionId);
    const stale = embeddedFor !== null && embeddedFor < m.ingestedAt;

    if (options?.onlyMissing) {
      // Complete & fresh → cheap skip (marker reached, no event read needed).
      if (state && !stale && existing >= state.expected) continue;
      // Legacy: chunks but no marker, not stale → built by the pre-marker code,
      // which only wrote on FULL completion, so treat it as complete. Stamp a
      // marker (existing == its complete count) so future runs skip cheaply.
      if (!state && existing > 0 && !stale) {
        chunks.setState(m.host, m.sessionId, existing, embeddedFor);
        continue;
      }
    }

    // (Re)build. Stale content → start clean; otherwise RESUME from what's there.
    let start = existing;
    if (stale) {
      dropChunks(m);
      start = 0;
    }

    if (granularity === "turn") {
      // Resumable + per-chunk-durable. The qualifying-unit list is deterministic,
      // so chunk i always maps to the same turn across runs — embedding only the
      // not-yet-written tail (`start..expected`) makes EVERY run monotonic. The
      // marker is written UP FRONT (expected known), so an interruption leaves a
      // resumable state, never a half-built session mistaken for complete.
      const units = buildTurnUnits(sessions.readSessionEvents(m.host, m.sessionId));
      const qual = units.filter((u) => u.text.trim().length >= minChars);
      const expected = qual.length;
      chunks.setState(m.host, m.sessionId, expected, m.ingestedAt);
      if (expected === 0) {
        if (existing > 0) dropChunks(m); // empty now → drop any stragglers
        continue;
      }
      for (let i = start; i < expected; i++) {
        const u = qual[i]!;
        const text = u.text.trim();
        writeChunk(m, i, { unitStart: i, unitEnd: i, text, vector: normalize(await embed(text)), startedAt: u.at, endedAt: u.at });
        chunkCount++;
      }
    } else {
      // Segment granularity: segmentation is holistic (it embeds to find topic
      // boundaries), so it can't resume mid-session — rebuild whole. Still writes
      // per-chunk and stamps the marker. Non-default path (default is "turn").
      const units = buildTurnUnits(sessions.readSessionEvents(m.host, m.sessionId));
      if (units.length === 0) {
        if (existing > 0) dropChunks(m);
        chunks.setState(m.host, m.sessionId, 0, m.ingestedAt);
        continue;
      }
      const segs = await segmentByEmbedding(units, embed, options?.segment);
      if (!stale && existing > 0) dropChunks(m); // ensure a clean full rebuild
      segs.forEach((seg, idx) => {
        writeChunk(m, idx, seg);
        chunkCount++;
      });
      chunks.setState(m.host, m.sessionId, segs.length, m.ingestedAt);
    }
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
