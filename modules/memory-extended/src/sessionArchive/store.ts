import Database from "better-sqlite3";
import { copyFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { HostId, VortexTranscriptEvent, VortexTranscriptSession } from "./types.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ingested_sessions (
  host             TEXT NOT NULL,
  session_id       TEXT NOT NULL,
  cwd              TEXT NOT NULL,
  started_at       TEXT NOT NULL,
  ended_at         TEXT,
  model            TEXT,
  event_count      INTEGER NOT NULL,
  raw_path         TEXT NOT NULL,
  normalized_path  TEXT NOT NULL,
  ingested_at      TEXT NOT NULL,
  reviewed_at      TEXT,
  source_mtime_ms  INTEGER NOT NULL,
  PRIMARY KEY (host, session_id)
);

CREATE TABLE IF NOT EXISTS events (
  host         TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  idx          INTEGER NOT NULL,
  turn_id      TEXT,
  kind         TEXT NOT NULL,
  at           TEXT NOT NULL,
  text         TEXT,
  tool_use_id  TEXT,
  PRIMARY KEY (host, session_id, idx)
);

CREATE INDEX IF NOT EXISTS events_kind_at ON events(kind, at);
CREATE INDEX IF NOT EXISTS events_turn ON events(host, session_id, turn_id);

CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  text,
  content = 'events',
  content_rowid = 'rowid'
);

CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(rowid, text) VALUES (new.rowid, new.text);
END;

CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, text) VALUES('delete', old.rowid, old.text);
END;

CREATE TRIGGER IF NOT EXISTS events_au AFTER UPDATE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, text) VALUES('delete', old.rowid, old.text);
  INSERT INTO events_fts(rowid, text) VALUES (new.rowid, new.text);
END;
`;

export interface IngestedRow {
  readonly host: HostId;
  readonly sessionId: string;
  readonly mtimeMs: number;
}

export interface SessionMetadataRow {
  readonly host: HostId;
  readonly sessionId: string;
  readonly cwd: string | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly model: string | null;
  readonly eventCount: number;
  readonly ingestedAt: number;
  /** ISO-8601 of the last curate review, or null if not yet reviewed. */
  readonly reviewedAt: string | null;
}

export interface EventRow {
  readonly idx: number;
  readonly turnId: string | null;
  readonly kind: string;
  readonly at: string | null;
  readonly text: string | null;
  readonly toolUseId: string | null;
}

export interface ListSessionsOptions {
  /** Only sessions ingested strictly after this epoch-ms cutoff. */
  readonly sinceMs?: number;
  /** Restrict to these hosts. Empty/undefined = all hosts. */
  readonly hosts?: readonly HostId[];
  /** Cap the result count. Newest-ingested first. */
  readonly limit?: number;
  /** Only sessions not yet curate-reviewed (reviewed_at IS NULL). */
  readonly onlyUnreviewed?: boolean;
}

/**
 * Append-only store backing the sessionArchive namespace.
 *
 * Layout under `<dataDir>/_session-archive/`:
 *   raw/<host>/<session-id>.{jsonl|json}    ← byte-for-byte copy of host file (when available)
 *   normalized/YYYY/MM/<session-id>.jsonl    ← vortex VortexTranscriptEvent JSONL
 *   metadata.sqlite                          ← ingested_sessions + events + events_fts
 *
 * SQLite indexes are rebuildable from the normalized JSONL — they are derived state, not SoT.
 */
export class SessionArchiveStore {
  readonly archiveDir: string;
  readonly rawDir: string;
  readonly normalizedDir: string;
  readonly dbPath: string;
  private db: Database.Database;

  constructor(dataDir: string) {
    this.archiveDir = join(dataDir, "_session-archive");
    this.rawDir = join(this.archiveDir, "raw");
    this.normalizedDir = join(this.archiveDir, "normalized");
    this.dbPath = join(this.archiveDir, "metadata.sqlite");

    mkdirSync(this.archiveDir, { recursive: true });
    mkdirSync(this.rawDir, { recursive: true });
    mkdirSync(this.normalizedDir, { recursive: true });

    this.db = new Database(this.dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** True iff a session with the same (host, sessionId) is already ingested at or beyond the given mtime. */
  hasIngested(host: HostId, sessionId: string, mtimeMs: number): boolean {
    const row = this.db
      .prepare("SELECT source_mtime_ms FROM ingested_sessions WHERE host = ? AND session_id = ?")
      .get(host, sessionId) as { source_mtime_ms: number } | undefined;
    return !!row && row.source_mtime_ms >= mtimeMs;
  }

  /** All rows in `ingested_sessions` — used by the orchestrator for incremental re-scan. */
  listIngested(): readonly IngestedRow[] {
    const rows = this.db
      .prepare("SELECT host, session_id, source_mtime_ms FROM ingested_sessions")
      .all() as ReadonlyArray<{ host: string; session_id: string; source_mtime_ms: number }>;
    return rows.map((r) => ({ host: r.host, sessionId: r.session_id, mtimeMs: r.source_mtime_ms }));
  }

  /**
   * Session metadata — used by consolidate (and any future analyzer) to
   * filter recently-ingested sessions before pulling their event bodies.
   *
   * Ordered newest-ingested first. `sinceMs` is checked against
   * `ingested_at`, not the session's own `started_at`, so a session that
   * was ingested today but happened weeks ago still surfaces on a
   * "consolidate since last run" query.
   */
  listSessions(options?: ListSessionsOptions): readonly SessionMetadataRow[] {
    const wheres: string[] = [];
    const params: unknown[] = [];
    if (options?.sinceMs !== undefined) {
      wheres.push("ingested_at > ?");
      params.push(options.sinceMs);
    }
    if (options?.hosts && options.hosts.length > 0) {
      wheres.push(`host IN (${options.hosts.map(() => "?").join(", ")})`);
      params.push(...options.hosts);
    }
    if (options?.onlyUnreviewed) {
      wheres.push("reviewed_at IS NULL");
    }
    let sql = `
      SELECT host, session_id, cwd, started_at, ended_at, model, event_count, ingested_at, reviewed_at
      FROM ingested_sessions
    `;
    if (wheres.length > 0) sql += ` WHERE ${wheres.join(" AND ")}`;
    sql += ` ORDER BY ingested_at DESC`;
    if (options?.limit !== undefined) {
      sql += ` LIMIT ?`;
      params.push(options.limit);
    }
    const rows = this.db.prepare(sql).all(...params) as ReadonlyArray<{
      host: string;
      session_id: string;
      cwd: string | null;
      started_at: string | null;
      ended_at: string | null;
      model: string | null;
      event_count: number;
      ingested_at: number;
      reviewed_at: string | null;
    }>;
    return rows.map((r) => ({
      host: r.host,
      sessionId: r.session_id,
      cwd: r.cwd,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      model: r.model,
      eventCount: r.event_count,
      ingestedAt: r.ingested_at,
      reviewedAt: r.reviewed_at,
    }));
  }

  /**
   * Replay all events of one session, in original order. Useful for analyzers
   * (consolidate, future LLM-driven tooling) that need the actual content,
   * not just metadata.
   */
  readSessionEvents(host: HostId, sessionId: string): readonly EventRow[] {
    const rows = this.db
      .prepare(`
        SELECT idx, turn_id, kind, at, text, tool_use_id
        FROM events
        WHERE host = ? AND session_id = ?
        ORDER BY idx ASC
      `)
      .all(host, sessionId) as ReadonlyArray<{
        idx: number;
        turn_id: string | null;
        kind: string;
        at: string | null;
        text: string | null;
        tool_use_id: string | null;
      }>;
    return rows.map((r) => ({
      idx: r.idx,
      turnId: r.turn_id,
      kind: r.kind,
      at: r.at,
      text: r.text,
      toolUseId: r.tool_use_id,
    }));
  }

  /**
   * Persist a normalized session — writes the raw copy (if a source path is provided),
   * writes the normalized JSONL, and replaces metadata + events rows in a single transaction.
   */
  writeSession(
    session: VortexTranscriptSession,
    rawSourcePath: string | null,
    sourceMtimeMs: number,
  ): void {
    const rawAbs = rawSourcePath ? this.writeRawCopy(session.host, session.sessionId, rawSourcePath) : "";
    const normalizedAbs = this.writeNormalized(session);
    // writeRawCopy returns "" when the source is a directory or missing — treat as no raw.
    const rawRel = rawAbs ? relative(this.archiveDir, rawAbs).replace(/\\/g, "/") : "";
    const normalizedRel = relative(this.archiveDir, normalizedAbs).replace(/\\/g, "/");

    const deleteOld = this.db.prepare(`DELETE FROM events WHERE host = ? AND session_id = ?`);
    const insertSession = this.db.prepare(`
      INSERT OR REPLACE INTO ingested_sessions
      (host, session_id, cwd, started_at, ended_at, model, event_count,
       raw_path, normalized_path, ingested_at, source_mtime_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertEvent = this.db.prepare(`
      INSERT INTO events (host, session_id, idx, turn_id, kind, at, text, tool_use_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const tx = this.db.transaction(() => {
      deleteOld.run(session.host, session.sessionId);
      insertSession.run(
        session.host,
        session.sessionId,
        session.cwd,
        session.startedAt,
        session.endedAt ?? null,
        session.model ?? null,
        session.events.length,
        rawRel,
        normalizedRel,
        new Date().toISOString(),
        sourceMtimeMs,
      );
      session.events.forEach((ev, idx) => {
        insertEvent.run(
          session.host,
          session.sessionId,
          idx,
          getTurnId(ev),
          ev.kind,
          ev.at,
          getEventText(ev),
          getToolUseId(ev),
        );
      });
    });
    tx();
  }

  /** Stamp a session as curate-reviewed at the given ISO-8601 time (last write wins). */
  markReviewed(host: HostId, sessionId: string, atIso: string): void {
    this.db
      .prepare("UPDATE ingested_sessions SET reviewed_at = ? WHERE host = ? AND session_id = ?")
      .run(atIso, host, sessionId);
  }

  /**
   * Additive schema migrations for DBs created by an earlier version.
   * `CREATE TABLE IF NOT EXISTS` will not add a column to a table that
   * already exists, so new columns are introduced here, guarded by a
   * column-presence check so the migration is idempotent.
   */
  private migrate(): void {
    const cols = this.db
      .prepare("PRAGMA table_info(ingested_sessions)")
      .all() as ReadonlyArray<{ name: string }>;
    if (!cols.some((c) => c.name === "reviewed_at")) {
      this.db.exec("ALTER TABLE ingested_sessions ADD COLUMN reviewed_at TEXT");
    }
  }

  close(): void {
    this.db.close();
  }

  private writeRawCopy(host: HostId, sessionId: string, sourcePath: string): string {
    // Only copy regular files. Claude Desktop passes a directory path (the LevelDB dir),
    // and tests sometimes pass paths that don't exist on disk — in both cases skip the raw
    // copy and let `writeSession` proceed with normalized-only storage.
    let stat;
    try {
      stat = statSync(sourcePath);
    } catch {
      return "";
    }
    if (!stat.isFile()) return "";
    const hostDir = join(this.rawDir, host);
    mkdirSync(hostDir, { recursive: true });
    const ext = sourcePath.toLowerCase().endsWith(".json") ? ".json" : ".jsonl";
    const target = join(hostDir, `${sessionId}${ext}`);
    copyFileSync(sourcePath, target);
    return target;
  }

  private writeNormalized(session: VortexTranscriptSession): string {
    const started = new Date(session.startedAt);
    const yearDir = String(started.getUTCFullYear());
    const monthDir = String(started.getUTCMonth() + 1).padStart(2, "0");
    const targetDir = join(this.normalizedDir, yearDir, monthDir);
    mkdirSync(targetDir, { recursive: true });
    const target = join(targetDir, `${session.sessionId}.jsonl`);

    const headerLine = JSON.stringify({
      kind: "session_header",
      host: session.host,
      sessionId: session.sessionId,
      cwd: session.cwd,
      startedAt: session.startedAt,
      endedAt: session.endedAt,
      model: session.model,
      cliVersion: session.cliVersion,
    });
    const eventLines = session.events.map((ev) => JSON.stringify(ev));
    writeFileSync(target, [headerLine, ...eventLines].join("\n") + "\n", "utf8");
    return target;
  }
}

// Helpers — narrow VortexTranscriptEvent's discriminated union without `any`.

function getTurnId(ev: VortexTranscriptEvent): string | null {
  return ev.kind === "meta" ? null : ev.turnId;
}

function getEventText(ev: VortexTranscriptEvent): string | null {
  switch (ev.kind) {
    case "user_message":
    case "assistant_message":
      return ev.text;
    case "tool_result":
      return ev.content;
    default:
      return null;
  }
}

function getToolUseId(ev: VortexTranscriptEvent): string | null {
  if (ev.kind === "tool_call" || ev.kind === "tool_result") return ev.toolUseId;
  return null;
}
