import Database from "better-sqlite3";
import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { MAX_TRANSCRIPT_BYTES } from "./types.js";
import type { HostId, VortexTranscriptEvent, VortexTranscriptSession } from "./types.js";
import { buildFtsQuery } from "../recall/ftsQuery.js";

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
  origin           TEXT NOT NULL DEFAULT '',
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
  content_rowid = 'rowid',
  tokenize = 'trigram'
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
  /**
   * ISO-8601 of the LAST (re-)ingest — `indexSession` rewrites it on every
   * refresh, so a session whose content was updated carries a newer value.
   * (Was typed `number` before 0.7.0, but the column has always stored ISO
   * text; the type now tells the truth.)
   */
  readonly ingestedAt: string;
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

/** One keyword-lane (FTS5) hit over session event text — P3 hybrid search. */
export interface SessionKeywordHit {
  readonly host: string;
  readonly sessionId: string;
  readonly idx: number;
  readonly kind: string;
  readonly at: string | null;
  readonly text: string | null;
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

    // Transcript archives hold verbatim session content; on multi-user POSIX
    // hosts they should not be world/group readable. mode 0o700 (dirs) / 0o600
    // (files) is a no-op on Windows but protects POSIX. Applied as a chmod after
    // creation too, since mkdirSync's mode is masked by umask on first create.
    mkdirSync(this.archiveDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.rawDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.normalizedDir, { recursive: true, mode: 0o700 });
    chmodDirQuietly(this.archiveDir);
    chmodDirQuietly(this.rawDir);
    chmodDirQuietly(this.normalizedDir);

    this.db = new Database(this.dbPath);
    chmodFileQuietly(this.dbPath); // 0o600 — index holds transcript-derived data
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
      // `ingested_at` stores ISO text; bind ISO text. Binding the raw number
      // compared INTEGER-vs-TEXT, which SQLite orders as "every text is
      // greater" — the filter silently matched everything.
      wheres.push("ingested_at > ?");
      params.push(new Date(options.sinceMs).toISOString());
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
      ingested_at: string;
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
    // The stored clock is ALWAYS the source's own (possibly LOGICAL — a
    // directory-backed host parses times from content) so `hasIngested` keeps
    // detecting later source updates exactly as the adapter reports them.
    // Pulled-vs-local is carried by `origin`, never inferred from clocks or
    // from raw_path.
    this.indexSession(session, rawRel, normalizedRel, sourceMtimeMs, "local");
  }

  /**
   * DB-only upsert of a session's metadata + events — no file writes. Shared
   * by {@link writeSession} (fresh ingest, which also writes the raw +
   * normalized files first) and {@link reindexFromNormalized} (a session whose
   * normalized text is already on disk, typically pulled from another machine
   * via git). `INSERT OR REPLACE` intentionally clears `reviewed_at`: a
   * re-indexed session has new content since any prior review, so curate
   * should surface it again.
   */
  private indexSession(
    session: VortexTranscriptSession,
    rawRel: string,
    normalizedRel: string,
    sourceMtimeMs: number,
    origin: "local" | "pulled",
  ): void {
    const deleteOld = this.db.prepare(`DELETE FROM events WHERE host = ? AND session_id = ?`);
    const insertSession = this.db.prepare(`
      INSERT OR REPLACE INTO ingested_sessions
      (host, session_id, cwd, started_at, ended_at, model, event_count,
       raw_path, normalized_path, ingested_at, source_mtime_ms, origin)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        origin,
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

  /**
   * Index any normalized transcript on disk that this DB has not seen yet, and
   * return the session ids newly indexed.
   *
   * The normalized JSONL under `normalized/` is the synced source of truth; the
   * sqlite DB is local, derived, and gitignored. So a session created on another
   * machine arrives here as a normalized file (via git pull) with no DB row
   * until this runs — this is what makes a pulled conversation searchable on
   * this machine. A PULLED row (`origin = 'pulled'` — stamped by this method;
   * `writeSession` stamps 'local') is re-indexed when its normalized file
   * mtime is strictly newer than the stored one - a session streamed mid-life
   * from its home machine keeps growing, and before this check the local
   * index stayed stuck on the first snapshot forever. LOCAL rows are skipped
   * unconditionally: their stored clock is the SOURCE's own (possibly a
   * LOGICAL time a directory-backed adapter parsed from content, nothing to
   * do with any file's wall clock), and the local ingest path handles their
   * updates via `hasIngested`. Never inferred from `raw_path` — a local row
   * can legitimately have no raw copy.
   */
  reindexFromNormalized(): { indexed: number; sessionIds: readonly string[] } {
    const knownRows = this.db
      .prepare("SELECT host, session_id, source_mtime_ms, origin FROM ingested_sessions")
      .all() as ReadonlyArray<{
        host: string;
        session_id: string;
        source_mtime_ms: number;
        origin: string;
      }>;
    const known = new Map(
      knownRows.map((r) => [`${r.host}\u0000${r.session_id}`, { mtimeMs: r.source_mtime_ms, pulled: r.origin === "pulled" }]),
    );
    // Choose at most one file per (host, sessionId): a host-segregated path
    // (`normalized/YYYY/MM/<host>/<id>.jsonl`) deterministically wins over a
    // legacy host-less sibling, so a stale pre-upgrade copy can never shadow the
    // current one regardless of the recursive walk order (both can arrive on a
    // fresh machine via git sync).
    const chosen = new Map<
      string,
      { session: VortexTranscriptSession; file: string; mtimeMs: number; hostSegregated: boolean }
    >();
    for (const file of this.listNormalizedFiles()) {
      // Size cap: stat before reading so an oversized normalized file (e.g. one
      // pulled in via git) is never slurped into memory. Skip it on over-cap.
      let mtimeMs = 0;
      try {
        const st = statSync(file);
        if (st.size > MAX_TRANSCRIPT_BYTES) continue;
        mtimeMs = st.mtimeMs;
      } catch {
        // unreadable stat — index with 0; presence in the table is what matters
      }
      const session = readNormalizedSession(file);
      if (!session) continue;
      const key = `${session.host}\u0000${session.sessionId}`;
      // Skip locally-owned rows always; skip pulled rows unless the file is
      // strictly newer than what was indexed (mtime 0 = unreadable stat -
      // never treated as newer). Locally-owned rows store the SOURCE
      // transcript mtime (a different clock than this file) and are
      // re-ingested by the local path instead.
      const existing = known.get(key);
      if (existing && (!existing.pulled || !(mtimeMs > existing.mtimeMs))) continue;
      // Host-segregated iff the file's parent directory is named for its host.
      const hostSegregated = basename(dirname(file)) === session.host;
      const prev = chosen.get(key);
      if (!prev || (hostSegregated && !prev.hostSegregated)) {
        chosen.set(key, { session, file, mtimeMs, hostSegregated });
      }
    }
    const ids: string[] = [];
    for (const { session, file, mtimeMs } of chosen.values()) {
      const normalizedRel = relative(this.archiveDir, file).replace(/\\/g, "/");
      this.indexSession(session, "", normalizedRel, mtimeMs, "pulled");
      ids.push(session.sessionId);
    }
    return { indexed: ids.length, sessionIds: ids };
  }

  /** Every `*.jsonl` under the normalized dir (`normalized/YYYY/MM/<host>/<id>.jsonl`; the recursive walk also still picks up files written under the older host-less `YYYY/MM/<id>.jsonl` layout). */
  private listNormalizedFiles(): string[] {
    const out: string[] = [];
    const walk = (dir: string): void => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
      }
    };
    walk(this.normalizedDir);
    return out;
  }

  /** Stamp a session as curate-reviewed at the given ISO-8601 time (last write wins). */
  markReviewed(host: HostId, sessionId: string, atIso: string): void {
    this.db
      .prepare("UPDATE ingested_sessions SET reviewed_at = ? WHERE host = ? AND session_id = ?")
      .run(atIso, host, sessionId);
  }

  /**
   * Keyword (FTS5) search over event text — P3 hybrid search. Returns matched
   * events best-first (bm25), each carrying host/sessionId/idx/kind/at/text so
   * the recall engine can fuse on a session-level key (§12 R2), downweight
   * tool_result (§11 C), and hydrate an excerpt. Sub-3-codepoint terms (which
   * the trigram tokenizer cannot match) fall back to a bounded, deterministic
   * LIKE over `events.text`. No memory-id allowlist here — the session lane
   * filters by its own semantics, never by memory ids (§12 R8).
   */
  searchEvents(query: string, options: { limit: number }): readonly SessionKeywordHit[] {
    const { match, shortTerms, hasTokens } = buildFtsQuery(query);
    if (!hasTokens) return [];
    const seen = new Set<string>();
    const out: SessionKeywordHit[] = [];
    const take = (r: RawEventHit): void => {
      const key = `${r.host}/${r.session_id}/${r.idx}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({
        host: r.host,
        sessionId: r.session_id,
        idx: r.idx,
        kind: r.kind,
        at: r.at,
        text: r.text,
      });
    };

    if (match) {
      const rows = this.db
        .prepare(`
          SELECT e.host, e.session_id, e.idx, e.kind, e.at, e.text, bm25(events_fts) AS rank
          FROM events_fts
          JOIN events e ON e.rowid = events_fts.rowid
          WHERE events_fts MATCH ?
          ORDER BY rank
          LIMIT ?
        `)
        .all(match, options.limit) as ReadonlyArray<RawEventHit>;
      for (const r of rows) take(r);
    }
    for (const term of shortTerms) {
      const like = `%${escapeLike(term)}%`;
      const rows = this.db
        .prepare(`
          SELECT host, session_id, idx, kind, at, text
          FROM events
          WHERE text LIKE ? ESCAPE '\\'
          ORDER BY at DESC, host ASC, session_id ASC, idx ASC
          LIMIT ?
        `)
        .all(like, options.limit) as ReadonlyArray<RawEventHit>;
      for (const r of rows) take(r);
    }
    return out.slice(0, options.limit);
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

    // `origin` ('local' | 'pulled'; '' = unknown) — the ownership marker
    // reindex uses for update detection. raw_path="" is NOT a reliable
    // discriminator: a LOCAL ingest whose source has no copyable raw file
    // (e.g. a directory-backed host like Claude Desktop, whose mtimes are
    // LOGICAL times parsed from content) also stores "". One-time backfill
    // for pre-existing rows: a raw copy proves local; raw-less rows of
    // FILE-backed hosts are overwhelmingly pulled (the rare vanished-source
    // misread costs one redundant re-index, after which file-clock advance
    // still detects local updates); raw-less rows of the directory-backed
    // host are left UNKNOWN ('') on purpose — both readings are plausible
    // there and both wrong stampings can silently miss updates, so unknowns
    // keep the exact pre-`origin` behavior (no mid-life refresh) until the
    // row's home machine re-ingests it and stamps it 'local' for real.
    // Update detection consults `origin = 'pulled'` ONLY; unknowns are never
    // refreshed and never hijacked.
    if (!cols.some((c) => c.name === "origin")) {
      this.db.exec("ALTER TABLE ingested_sessions ADD COLUMN origin TEXT NOT NULL DEFAULT ''");
      this.db.exec(
        "UPDATE ingested_sessions SET origin = CASE WHEN raw_path <> '' THEN 'local' WHEN host = 'claude-desktop' THEN '' ELSE 'pulled' END WHERE origin = ''",
      );
    }

    // events_fts tokenizer upgrade (unicode61 -> trigram) for P3 keyword search.
    // FTS5 cannot ALTER a tokenizer, so rebuild the external-content vtable + its
    // 3 triggers in one transaction, guarded by a trigram-detect on the stored
    // DDL so it runs at most once. events_fts is a derived cache (rebuildable
    // from `events` via 'rebuild'), so the worst case is one empty cycle. The
    // triggers MUST be re-created after the drop or the write path stays silently
    // broken (an empty lane, no error).
    const ftsSql = (
      this.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'events_fts'").get() as
        | { sql: string }
        | undefined
    )?.sql;
    if (ftsSql && !/trigram/i.test(ftsSql)) {
      this.db.transaction(() => {
        this.db.exec(`
          DROP TRIGGER IF EXISTS events_ai;
          DROP TRIGGER IF EXISTS events_ad;
          DROP TRIGGER IF EXISTS events_au;
          DROP TABLE IF EXISTS events_fts;
          CREATE VIRTUAL TABLE events_fts USING fts5(
            text, content = 'events', content_rowid = 'rowid', tokenize = 'trigram'
          );
          CREATE TRIGGER events_ai AFTER INSERT ON events BEGIN
            INSERT INTO events_fts(rowid, text) VALUES (new.rowid, new.text);
          END;
          CREATE TRIGGER events_ad AFTER DELETE ON events BEGIN
            INSERT INTO events_fts(events_fts, rowid, text) VALUES('delete', old.rowid, old.text);
          END;
          CREATE TRIGGER events_au AFTER UPDATE ON events BEGIN
            INSERT INTO events_fts(events_fts, rowid, text) VALUES('delete', old.rowid, old.text);
            INSERT INTO events_fts(rowid, text) VALUES (new.rowid, new.text);
          END;
          INSERT INTO events_fts(events_fts) VALUES('rebuild');
        `);
      })();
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
    // host + sessionId are derived from adapter-parsed host fields / transcript
    // filenames (external input). Validate as path segments before interpolating
    // them, then containment-check the resolved target. (mirror base validateSegment)
    validateSegment("host", host);
    validateSegment("sessionId", sessionId);
    const hostDir = join(this.rawDir, host);
    assertContained(hostDir, this.rawDir);
    mkdirSync(hostDir, { recursive: true, mode: 0o700 });
    chmodDirQuietly(hostDir);
    const ext = sourcePath.toLowerCase().endsWith(".json") ? ".json" : ".jsonl";
    const target = join(hostDir, `${sessionId}${ext}`);
    assertContained(target, this.rawDir);
    // Copy-temp-then-rename, same rationale as writeNormalized: never leave a
    // torn raw copy at the real name if this process is killed mid-copy. The
    // temp lives in the `.tmp/` staging dir, outside the committed subtrees.
    const tmp = this.stagingTempPath(`raw-${host}-${sessionId}${ext}`);
    try {
      copyFileSync(sourcePath, tmp);
      renameSync(tmp, target);
    } catch (e) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* best-effort tmp cleanup */
      }
      throw e;
    }
    chmodFileQuietly(target); // 0o600 — verbatim copy of the host transcript
    return target;
  }

  private writeNormalized(session: VortexTranscriptSession): string {
    // host + sessionId are external input (adapter-parsed from transcript
    // filenames / host fields). Validate them as path segments, then
    // containment-check the resolved target. (mirror base validateSegment /
    // assertContained)
    validateSegment("host", session.host);
    validateSegment("sessionId", session.sessionId);
    const started = new Date(session.startedAt);
    const yearDir = String(started.getUTCFullYear());
    const monthDir = String(started.getUTCMonth() + 1).padStart(2, "0");
    // Segregate by host (as the raw copy already does): the DB key is
    // (host, sessionId), so two hosts that happen to emit the same sessionId
    // must not share — and overwrite — one normalized source-of-truth file.
    // `reindexFromNormalized` walks recursively and dedups by the header's
    // (host, sessionId), so files written under the older host-less scheme are
    // still picked up unchanged.
    const targetDir = join(this.normalizedDir, yearDir, monthDir, session.host);
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    chmodDirQuietly(targetDir);
    const target = join(targetDir, `${session.sessionId}.jsonl`);
    assertContained(target, this.normalizedDir);

    // Migration cleanup: older versions wrote the host-less path
    // `normalized/YYYY/MM/<id>.jsonl`. Remove such a sibling so the tree doesn't
    // accumulate stale duplicates. `reindexFromNormalized` already prefers the
    // host-segregated path, so a leftover legacy file is harmless — this is
    // best-effort tidying, not a correctness dependency.
    const legacyTarget = join(this.normalizedDir, yearDir, monthDir, `${session.sessionId}.jsonl`);
    assertContained(legacyTarget, this.normalizedDir);
    try {
      rmSync(legacyTarget, { force: true });
    } catch {
      /* best-effort tidying — reindex preference makes a leftover legacy file harmless */
    }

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
    // Write-temp-then-rename: the normalized file is the synced source of
    // truth, and a hook process can be killed mid-write (e.g. Claude Code's
    // SessionEnd timeout) — a torn write must never leave a half transcript at
    // the real name. The temp lives in the `.tmp/` STAGING dir (never inside
    // `normalized/` itself), so a crash orphan can never sit in a subtree that
    // gets committed/synced; see {@link stagingTempPath}. Same volume, so the
    // rename replaces atomically on POSIX and on Windows (libuv uses
    // MOVEFILE_REPLACE_EXISTING).
    const tmp = this.stagingTempPath(`${session.host}-${session.sessionId}.jsonl`);
    try {
      writeFileSync(tmp, [headerLine, ...eventLines].join("\n") + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      renameSync(tmp, target);
    } catch (e) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* best-effort tmp cleanup */
      }
      throw e;
    }
    chmodFileQuietly(target); // ensure 0o600 even if the file pre-existed with looser perms
    return target;
  }

  /**
   * Path for an atomic-write temp file in the archive's staging dir
   * (`_session-archive/.tmp/`). Temps deliberately never live inside `raw/` or
   * `normalized/`: those subtrees are committed/synced by the archive sync, and
   * a temp orphaned by a crash (created, never renamed) must not be eligible
   * for that commit under ANY timing. The name carries the pid for
   * cross-process uniqueness; one process writes sessions sequentially.
   */
  private stagingTempPath(name: string): string {
    const dir = join(this.archiveDir, ".tmp");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodDirQuietly(dir);
    const target = join(dir, `${name}.tmp-${process.pid}`);
    // Same containment check as the real write targets: `name` derives from
    // validated host/sessionId segments, but keep the belt with the suspenders.
    assertContained(target, this.archiveDir);
    return target;
  }
}

// chmod helpers — best-effort POSIX hardening. On Windows (and other platforms
// where chmod is unsupported / the path is gone) these are intentional no-ops:
// archive integrity must never hinge on a permission bit failing to set.
function chmodDirQuietly(path: string): void {
  try {
    chmodSync(path, 0o700);
  } catch {
    /* no-op on Windows / unsupported FS */
  }
}

function chmodFileQuietly(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch {
    /* no-op on Windows / unsupported FS */
  }
}

/**
 * Reject a path segment (host / sessionId) that could escape the archive
 * directory or smuggle a path into a filename. host + sessionId derive from
 * adapter-parsed transcript filenames / host fields, which are external input,
 * so the same defensive rules as `@vortex-os/base` (worklog/decision-log
 * `validateSegment`) apply: no path separators, no `..` traversal, no
 * absolute paths / drive letters / UNC, no leading `~`, no NUL / control chars,
 * not empty or bare `.`/`..`.
 */
function validateSegment(label: string, value: string): void {
  const v = (value ?? "").trim();
  if (v.length === 0) throw new Error(`${label} is required`);
  if (v === "." || v === "..") throw new Error(`${label} must not be '.' or '..': ${value}`);
  if (v.includes("/") || v.includes("\\"))
    throw new Error(`${label} must not contain path separators: ${value}`);
  if (/(^|[\\/])\.\.([\\/]|$)/.test(v))
    throw new Error(`${label} must not contain '..': ${value}`);
  if (v.startsWith("/") || v.startsWith("\\") || /^[a-zA-Z]:/.test(v))
    throw new Error(`${label} must be a relative name, not an absolute path: ${value}`);
  if (v.startsWith("~")) throw new Error(`${label} must not start with '~': ${value}`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(v))
    throw new Error(`${label} must not contain NUL or control characters: ${value}`);
}

/**
 * Defense-in-depth containment: the resolved absolute target must live inside
 * `rootDir`. Catches any traversal the segment check missed (symlinks, future
 * callers). Throws on escape. Mirrors worklog/decision-log `assertContained`
 * and the `runWriteDocument` data-root guard in `mcp/document-tools.ts`.
 */
function assertContained(abs: string, rootDir: string): void {
  const root = resolve(rootDir);
  const target = resolve(abs);
  if (target !== root && !(target + sep).startsWith(root + sep)) {
    throw new Error(`Refusing to write outside the archive directory: ${abs}`);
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

/** Escape LIKE metacharacters so a literal %, _, or \ in a term is matched verbatim. */
function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Raw row shape returned by the keyword-lane SQL (events join-back). */
interface RawEventHit {
  host: string;
  session_id: string;
  idx: number;
  kind: string;
  at: string | null;
  text: string | null;
}

/**
 * Reconstruct a session from a normalized JSONL file (the inverse of
 * {@link SessionArchiveStore.writeNormalized}): line 1 is the
 * `session_header`, the rest are one `VortexTranscriptEvent` each. Returns
 * null for an unreadable file or a missing/invalid header; a single malformed
 * event line is skipped rather than discarding the whole session.
 */
function readNormalizedSession(path: string): VortexTranscriptSession | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const lines = raw.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length === 0) return null;
  let header: {
    kind?: string;
    host?: HostId;
    sessionId?: string;
    cwd?: string;
    startedAt?: string;
    endedAt?: string | null;
    model?: string | null;
    cliVersion?: string | null;
  };
  try {
    header = JSON.parse(lines[0]!) as typeof header;
  } catch {
    return null;
  }
  if (
    header.kind !== "session_header" ||
    !header.host ||
    typeof header.sessionId !== "string" ||
    typeof header.startedAt !== "string"
  ) {
    return null;
  }
  const events: VortexTranscriptEvent[] = [];
  for (let i = 1; i < lines.length; i++) {
    try {
      events.push(JSON.parse(lines[i]!) as VortexTranscriptEvent);
    } catch {
      // skip a malformed event line rather than dropping the whole session
    }
  }
  return {
    host: header.host,
    sessionId: header.sessionId,
    cwd: header.cwd ?? "",
    startedAt: header.startedAt,
    endedAt: header.endedAt ?? undefined,
    model: header.model ?? undefined,
    cliVersion: header.cliVersion ?? undefined,
    events,
  };
}
