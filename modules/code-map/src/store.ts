// SQLite store for @vortex-os/code-map.
//
// Uses the built-in `node:sqlite` (Node >= 22.5) — zero native dependencies, the
// same path @vortex-os/base's source-map validated. The index is a DISPOSABLE
// DERIVATIVE of the source tree: on any schema/extractor version mismatch we
// discard and rebuild rather than migrate (PRAGMA user_version gate).
//
// Generation protocol (Codex round-2 B1): full rebuilds go into a NEW file
// `code-map.g<N>.sqlite` (staged as `.staging` while building); the tiny pointer
// file `code-map.active.json` is swapped atomically (tmp+rename) so an open DB
// file is never renamed on Windows. Readers: read pointer -> open; on open
// failure re-read pointer and retry once. GC deletes non-active generations only
// after a grace period, and treats Windows unlink failures (file still open) as
// "in use, skip". Incremental updates happen INSIDE the active generation as one
// transaction per batch — generation switches only on full rebuilds.

import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, dirname, basename } from "node:path";

/** Bump when the schema OR the extractor/resolver semantics change — a mismatch
 *  triggers a FULL rebuild into a fresh generation (never an in-place reset of
 *  the active DB: that would break generation isolation and, under --solution,
 *  silently drop the other projects — Codex code review). */
export const CODE_MAP_VERSION = 5; // v5: edges.receiver_type — declared-type receiver resolution (P1a); v4: symbols.doc; v3: scope-aware extraction

/** Minimal structural type for node:sqlite (compiles on older @types/node too). */
export interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}
export interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

const NODE_SQLITE_SPECIFIER = "node:" + "sqlite"; // keep opaque to any future bundler

async function openRaw(dbPath: string): Promise<SqliteDb> {
  let DatabaseSync: new (p: string) => SqliteDb;
  try {
    ({ DatabaseSync } = (await import(NODE_SQLITE_SPECIFIER)) as unknown as {
      DatabaseSync: new (p: string) => SqliteDb;
    });
  } catch {
    throw new Error(
      `code-map needs Node >= 22.5 (built-in node:sqlite) — current: ${process.version}`,
    );
  }
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 3000"); // pragma, not ctor option (ctor option needs newer Node)
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY,
  solution TEXT NOT NULL,
  root TEXT NOT NULL,
  vcs_head TEXT,
  dirty INTEGER NOT NULL DEFAULT 0,
  config_hash TEXT NOT NULL,
  indexed_at TEXT,
  UNIQUE(solution, root)
);
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  path_key TEXT NOT NULL,
  lang TEXT NOT NULL,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  parse_status TEXT NOT NULL CHECK(parse_status IN ('ok','partial','error','skipped')),
  parse_errors INTEGER NOT NULL DEFAULT 0,
  parsed_at TEXT,
  UNIQUE(project_id, path_key)
);
CREATE TABLE IF NOT EXISTS symbols (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  qualified_name TEXT,
  kind TEXT NOT NULL,
  start_byte INTEGER NOT NULL,
  end_byte INTEGER NOT NULL,
  line INTEGER NOT NULL,
  col INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  exported INTEGER NOT NULL DEFAULT 0,
  signature TEXT,
  doc TEXT,
  container_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS imports (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('import','export','reexport')),
  module_specifier TEXT,
  imported_name TEXT,
  local_alias TEXT,
  exported_name TEXT,
  line INTEGER NOT NULL,
  candidate_path TEXT,
  resolved_file_id INTEGER REFERENCES files(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS edges (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('call','reference')),
  src_file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  src_symbol_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
  src_line INTEGER NOT NULL,
  src_col INTEGER NOT NULL,
  src_byte INTEGER NOT NULL,
  dst_name TEXT NOT NULL,
  receiver TEXT,
  receiver_type TEXT,
  dst_symbol_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
  dst_file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
  resolution TEXT NOT NULL CHECK(resolution IN ('resolved','inferred','unresolved')),
  resolution_reason TEXT NOT NULL,
  candidates INTEGER NOT NULL DEFAULT 0,
  provenance TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS effective_exports (
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  via_file_id INTEGER REFERENCES files(id) ON DELETE CASCADE,
  depth INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (file_id, name)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_id);
CREATE INDEX IF NOT EXISTS idx_symbols_qname ON symbols(qualified_name);
CREATE INDEX IF NOT EXISTS idx_symbols_localdef ON symbols(file_id, name, container_id);
CREATE INDEX IF NOT EXISTS idx_symbols_container ON symbols(container_id, name);
CREATE INDEX IF NOT EXISTS idx_imports_file ON imports(file_id);
CREATE INDEX IF NOT EXISTS idx_imports_resolved ON imports(resolved_file_id);
CREATE INDEX IF NOT EXISTS idx_imports_name ON imports(imported_name);
CREATE INDEX IF NOT EXISTS idx_imports_candidate ON imports(candidate_path);
CREATE INDEX IF NOT EXISTS idx_edges_dstname ON edges(project_id, dst_name, resolution);
CREATE INDEX IF NOT EXISTS idx_edges_dstsym ON edges(dst_symbol_id, kind);
CREATE INDEX IF NOT EXISTS idx_edges_srcfile ON edges(src_file_id);
CREATE INDEX IF NOT EXISTS idx_edges_srcsym ON edges(src_symbol_id);
CREATE INDEX IF NOT EXISTS idx_edges_dstfile ON edges(dst_file_id);
CREATE INDEX IF NOT EXISTS idx_eff_exports_name ON effective_exports(name);
`;

// ── generation pointer ───────────────────────────────────────────────────────────

interface ActivePointer {
  gen: number;
  file: string;
  updatedAt: string;
}

const POINTER = "code-map.active.json";
const GEN_GRACE_MS = 10 * 60_000; // reader-vs-GC grace window
const STAGING_GRACE_MS = 60 * 60_000;

export function indexDirOf(instanceRoot: string): string {
  return join(instanceRoot, "data", "_indexes");
}

function readPointer(indexDir: string): ActivePointer | null {
  try {
    const p = JSON.parse(readFileSync(join(indexDir, POINTER), "utf8")) as ActivePointer;
    // Strict filename validation: a tampered pointer must not be able to make us
    // open (or later reset) an arbitrary file via ../ traversal (Codex review).
    if (typeof p.gen === "number" && typeof p.file === "string" && /^code-map\.g\d+\.sqlite$/.test(p.file)) return p;
  } catch {
    /* missing/corrupt pointer -> no active generation */
  }
  return null;
}

function writePointer(indexDir: string, ptr: ActivePointer): void {
  const target = join(indexDir, POINTER);
  const tmp = target + ".tmp-" + process.pid;
  writeFileSync(tmp, JSON.stringify(ptr));
  // Windows: rename over an existing file can transiently fail — short retry,
  // but only for the retryable error classes (Codex: don't spin on e.g. ENOENT).
  for (let i = 0; ; i++) {
    try {
      renameSync(tmp, target);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= 4 || !(code === "EPERM" || code === "EACCES" || code === "EBUSY")) throw e;
      const until = Date.now() + 50 * (i + 1);
      while (Date.now() < until) { /* brief spin — sync context */ }
    }
  }
}

function genFileName(gen: number): string {
  return `code-map.g${gen}.sqlite`;
}

/** Open the active generation (creating generation 1 if none exists yet).
 *  NEVER resets an existing DB in place — a version mismatch is surfaced via
 *  `needsRebuildForVersion()` and handled by the indexer as a full rebuild into
 *  a fresh generation. A brand-new empty DB gets the schema so first-run
 *  queries answer "empty" instead of "no such table". */
export async function openStore(instanceRoot: string, opts?: { readonly?: boolean }): Promise<CodeMapStore> {
  void opts; // reads share the writer-mode open; kept for future readOnly support
  const indexDir = indexDirOf(instanceRoot);
  mkdirSync(indexDir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    let ptr = readPointer(indexDir);
    if (!ptr) {
      ptr = { gen: 1, file: genFileName(1), updatedAt: new Date().toISOString() };
      writePointer(indexDir, ptr);
    }
    const dbPath = join(indexDir, ptr.file);
    // Never let a reader CREATE an empty file at a GC'd path (DatabaseSync
    // creates by default). gen 1 with no file is the legitimate fresh-init
    // case; any later generation missing on BOTH attempts is a broken index.
    if (!existsSync(dbPath) && ptr.gen !== 1) {
      if (attempt === 0) continue; // pointer may have moved — re-read once
      throw new Error("code-map: active index file is missing — run `code-map index --full` to rebuild");
    }
    try {
      const db = await openRaw(dbPath);
      const store = new CodeMapStore(db, dbPath, indexDir, ptr.gen);
      if (store.isEmptyDb()) store.resetSchema(); // fresh file only — harmless
      return store;
    } catch (e) {
      if (attempt === 0) continue; // pointer may have moved under us — re-read once
      throw e;
    }
  }
  throw new Error("unreachable");
}

/** Create a fresh staging generation for a full rebuild. */
export async function createStagingGeneration(instanceRoot: string): Promise<CodeMapStore> {
  const indexDir = indexDirOf(instanceRoot);
  mkdirSync(indexDir, { recursive: true });
  const cur = readPointer(indexDir);
  const gen = (cur?.gen ?? 0) + 1;
  const stagingPath = join(indexDir, genFileName(gen) + ".staging");
  rmSync(stagingPath, { force: true });
  const db = await openRaw(stagingPath);
  const store = new CodeMapStore(db, stagingPath, indexDir, gen, /* staging */ true);
  store.resetSchema();
  return store;
}

export class CodeMapStore {
  constructor(
    public readonly db: SqliteDb,
    public readonly dbPath: string,
    public readonly indexDir: string,
    public readonly gen: number,
    public readonly staging = false,
  ) {}

  needsRebuildForVersion(): boolean {
    try {
      const row = this.db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
      return (row?.user_version ?? 0) !== CODE_MAP_VERSION;
    } catch {
      return true;
    }
  }

  /** True only for a brand-new file: no tables at all. */
  isEmptyDb(): boolean {
    try {
      const row = this.db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'`).get() as { n: number };
      return row.n === 0;
    } catch {
      return false;
    }
  }

  /** Discard-and-recreate: the index is a derivative, rebuild IS the migration. */
  resetSchema(): void {
    this.db.exec("PRAGMA foreign_keys = OFF");
    for (const t of ["effective_exports", "edges", "imports", "symbols", "files", "projects"]) {
      this.db.exec(`DROP TABLE IF EXISTS ${t}`);
    }
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec(SCHEMA);
    this.db.exec(`PRAGMA user_version = ${CODE_MAP_VERSION}`);
  }

  /** Promote a staging generation to active: rename .staging -> .sqlite, swap pointer, GC. */
  activate(): void {
    if (!this.staging) return;
    this.db.close();
    const finalPath = this.dbPath.replace(/\.staging$/, "");
    renameSync(this.dbPath, finalPath);
    writePointer(this.indexDir, { gen: this.gen, file: basename(finalPath), updatedAt: new Date().toISOString() });
    gcGenerations(this.indexDir);
  }

  close(): void {
    try {
      this.db.close(); // release the Windows file lock promptly
    } catch {
      /* already closed */
    }
  }
}

/** Delete non-active generations past the grace window; unlink failures (file
 *  open elsewhere) are treated as "in use, skip". Stale staging files from dead
 *  builds are removed after a longer grace.
 *
 *  The generation grace is measured from the POINTER SWAP time, not the DB
 *  file's mtime (Codex round-2 B2: a long-quiet active generation has an old
 *  mtime, so mtime-based grace would delete it the instant it is replaced,
 *  racing readers that already read the pre-swap pointer). While a swap is
 *  recent, ALL retired generations are left alone. */
export function gcGenerations(indexDir: string): void {
  const ptr = readPointer(indexDir);
  const now = Date.now();
  // An unparseable/missing swap time is treated as RECENT (conservative: never
  // delete retired generations on a malformed pointer — Codex round-3).
  const swapAt = ptr ? Date.parse(ptr.updatedAt || "") : NaN;
  const swapRecent = ptr ? !Number.isFinite(swapAt) || now - swapAt < GEN_GRACE_MS : true;
  let names: string[] = [];
  try {
    names = readdirSync(indexDir);
  } catch {
    return;
  }
  for (const name of names) {
    const isGen = /^code-map\.g\d+\.sqlite$/.test(name);
    const isStaging = /^code-map\.g\d+\.sqlite\.staging(-wal|-shm)?$/.test(name); // incl. crashed-staging sidecars
    const isWal = /^code-map\.g\d+\.sqlite(-wal|-shm)$/.test(name);
    if (!isGen && !isStaging && !isWal) continue;
    const base = name.replace(/(\.staging)?(-wal|-shm)?$/, "");
    if (ptr && base === ptr.file && !isStaging) continue; // active generation stays
    const full = join(indexDir, name);
    try {
      if (isStaging) {
        if (now - statSync(full).mtimeMs < STAGING_GRACE_MS) continue;
      } else if (swapRecent) {
        continue; // retired generations wait out the reader grace window
      }
      rmSync(full, { force: false });
    } catch {
      /* open elsewhere or already gone — next GC gets it */
    }
  }
}

// ── index lock (heartbeat, no blind TTL takeover) ────────────────────────────────

const LOCK = "code-map.index.lock";
const HEARTBEAT_STALE_MS = 2 * 60_000;

interface LockBody {
  pid: number;
  startedAt: string;
  heartbeatAt: string;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // exists but not ours
  }
}

export class IndexLock {
  private constructor(
    private readonly path: string,
    private timer: ReturnType<typeof setInterval> | null,
  ) {}

  /** Acquire the single-indexer lock. Takeover requires BOTH a stale heartbeat
   *  AND a dead pid (Codex round-1: a blind TTL creates dual writers on long
   *  indexes). An UNREADABLE lock body is treated as HELD, not stale — heartbeat
   *  writes are atomic (tmp+rename) so corruption is not an expected state, and
   *  deleting a live writer's lock is the worse failure (Codex code review). */
  static acquire(indexDir: string): IndexLock | null {
    mkdirSync(indexDir, { recursive: true });
    const path = join(indexDir, LOCK);
    if (existsSync(path)) {
      let body: LockBody | null = null;
      try {
        const parsed = JSON.parse(readFileSync(path, "utf8")) as LockBody;
        // Structural validation: `{}` or garbage dates would make staleness
        // permanently false (Codex round-3) — such bodies take the mtime path.
        if (typeof parsed?.pid === "number" && Number.isFinite(Date.parse(parsed?.heartbeatAt ?? ""))) body = parsed;
      } catch {
        body = null; // unreadable — stale only if it stays that way past the window (below)
      }
      let stale: boolean;
      if (body) {
        stale = Date.now() - Date.parse(body.heartbeatAt || "") > HEARTBEAT_STALE_MS && !pidAlive(body.pid);
      } else {
        // A LIVE writer rewrites valid JSON atomically, so a persistently
        // unreadable lock is a crash artifact — but only claim it once it is
        // provably old (no permanent deadlock, no hasty theft).
        try {
          stale = Date.now() - statSync(path).mtimeMs > 5 * HEARTBEAT_STALE_MS;
        } catch {
          stale = false;
        }
      }
      if (!stale) return null;
      // ATOMIC takeover: rename wins exactly once — the loser's rename throws,
      // so it can never delete the winner's freshly created lock (Codex round-2
      // B1: rm-then-create let two readers of the same stale lock dual-write).
      const claim = path + ".takeover-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
      try {
        renameSync(path, claim);
      } catch {
        return null; // someone else claimed it first
      }
      try {
        rmSync(claim, { force: true });
      } catch {
        /* leftover takeover file is inert */
      }
    }
    const body: LockBody = { pid: process.pid, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() };
    try {
      assertNoEntryAt(path);
      writeFileSync(path, JSON.stringify(body), { flag: "wx" });
    } catch {
      return null; // raced another acquirer
    }
    const lock = new IndexLock(path, null);
    lock.timer = setInterval(() => {
      try {
        // atomic heartbeat: never leave a torn/truncated body visible
        body.heartbeatAt = new Date().toISOString();
        const tmp = path + ".hb-" + process.pid;
        writeFileSync(tmp, JSON.stringify(body));
        renameSync(tmp, path);
      } catch {
        /* disk hiccup — next beat retries */
      }
    }, 30_000);
    lock.timer.unref?.();
    return lock;
  }

  release(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    try {
      // Only remove a lock we still own — after a (mis)takeover the file may
      // belong to a newer indexer.
      const body = JSON.parse(readFileSync(this.path, "utf8")) as LockBody;
      if (body.pid !== process.pid) return;
    } catch {
      /* unreadable/missing — fall through to best-effort removal */
    }
    try {
      rmSync(this.path, { force: true });
    } catch {
      /* best effort */
    }
  }
}

// Small helper shared by scan/indexer: normalized comparison key for paths
// (lowercase + forward slashes) — Windows case-insensitivity (round-2 note).
/** Counts of what a project currently occupies in the index — read before a
 *  delete so the caller can say exactly what is about to disappear (and, after,
 *  what did). */
export interface ProjectFootprint {
  id: number;
  solution: string;
  root: string;
  files: number;
  symbols: number;
  edges: number;
}

/** Look up one project's footprint by solution name. Returns null when absent —
 *  "never analyzed" and "analyzed but empty" are different answers and the
 *  caller must be able to tell them apart. */
export function projectFootprint(store: CodeMapStore, solution: string): ProjectFootprint | null {
  const db = store.db;
  const p = db.prepare(`SELECT id, solution, root FROM projects WHERE solution = ?`).get(solution) as
    | { id: number; solution: string; root: string }
    | undefined;
  if (!p) return null;
  const n = (sql: string): number =>
    ((db.prepare(sql).get(p.id) as { n?: number } | undefined)?.n ?? 0);
  return {
    id: p.id,
    solution: p.solution,
    root: p.root,
    files: n(`SELECT COUNT(*) n FROM files WHERE project_id = ?`),
    symbols: n(`SELECT COUNT(*) n FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.project_id = ?`),
    edges: n(`SELECT COUNT(*) n FROM edges WHERE project_id = ?`),
  };
}

/** Delete every row belonging to a project.
 *
 *  One statement is enough: files/symbols/imports/edges/effective_exports all
 *  declare ON DELETE CASCADE against projects (or files), and `openRaw` sets
 *  `PRAGMA foreign_keys = ON`, so the cascade actually fires. Deleting the rows
 *  by hand in the wrong order would be both slower and easier to get wrong.
 *
 *  Freed pages are NOT returned to the file system by the delete itself — SQLite
 *  keeps them on the free list. `vacuum` reclaims them, at the cost of rewriting
 *  the whole file; the caller decides, and either way we report the real size so
 *  nobody is told "cleaned up" while the file is unchanged. */
export function deleteProjectRows(
  store: CodeMapStore,
  solution: string,
  opts?: { vacuum?: boolean },
): {
  deleted: ProjectFootprint | null;
  bytesBefore: number;
  bytesAfter: number;
  vacuumed: boolean;
  vacuumError?: string;
} {
  const before = projectFootprint(store, solution);
  const sizeOf = (): number => {
    try {
      return statSync(store.dbPath).size;
    } catch {
      return 0;
    }
  };
  const bytesBefore = sizeOf();
  if (!before) return { deleted: null, bytesBefore, bytesAfter: bytesBefore, vacuumed: false };
  store.db.prepare(`DELETE FROM projects WHERE id = ?`).run(before.id);
  let vacuumed = false;
  let vacuumError: string | undefined;
  if (opts?.vacuum) {
    // VACUUM cannot run inside a transaction and rewrites the file; on WAL it
    // needs the checkpoint first or the reclaim is partial. It can also lose the
    // race against another reader (SQLITE_BUSY) — and by then the DELETE has
    // already committed, so a throw here would report "delete failed" for a
    // delete that succeeded. Reclaiming disk is best-effort; the delete is not.
    try {
      store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      store.db.exec("VACUUM");
      vacuumed = true;
    } catch (e) {
      vacuumError = String((e as Error)?.message ?? e);
    }
  }
  return { deleted: before, bytesBefore, bytesAfter: sizeOf(), vacuumed, vacuumError };
}

export function pathKey(relPath: string): string {
  return relPath.replace(/\\/g, "/").toLowerCase();
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function dataDirOf(instanceRoot: string): string {
  return join(instanceRoot, "data");
}

export function ensureParentDir(p: string): void {
  mkdirSync(dirname(p), { recursive: true });
}

/**
 * Throw `EEXIST` when anything — a dangling symlink or junction included — is at `path`. Call it
 * right before an exclusive create (`wx`) of a predictable name: on Windows `wx` FOLLOWS a
 * dangling link and creates the file at its target, outside the intended directory (POSIX
 * refuses). Copy of `assertNoEntryAt` in @vortex-os/core (core/src/safe-fs.ts) — this package
 * cannot depend on core; keep the two in step.
 */
function assertNoEntryAt(path: string): void {
  try {
    lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  const err = new Error(`EEXIST: file already exists, '${path}'`) as NodeJS.ErrnoException;
  err.code = "EEXIST";
  err.path = path;
  throw err;
}
