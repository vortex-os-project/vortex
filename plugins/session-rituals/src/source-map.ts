// `vortex source-map` — a queryable map of the user's OWN source code, so
// "does my X do Y? where is it?" is a cheap indexed lookup instead of a manual
// grep (or worse, an unverified assertion — the recurring
// `unverified-mechanism-asserted-as-fact` failure this makes structurally
// cheaper to avoid). Deterministic, offline, dependency-free: the index lives
// in `node:sqlite` (Node >= 22.5; the command errors with a clear message on
// older runtimes — nothing else in the CLI touches it).
//
// GENERIC by design (2026-07-10 user decision): one DB serves MULTIPLE
// programs via discriminator columns —
//   solution  top-level bundle            e.g. my-framework, my-webapp
//   system    package/subsystem           nearest package.json name above the file
//   feature   functional area             per-target regex rules, else the file stem
//   kind      function | class | const | interface | type | cli-command
// plus module/file/line/signature/summary per symbol. Targets come from the
// instance's user-owned settings (`.agent/vortex.json` → `sourceMap.targets`);
// with no config it indexes the instance's own common code folders.
//
// SELF-ACTIVATING (2026-07-10 owner directive: "a new feature must ship with
// the structure that FIRES it — always design for the user who doesn't know
// the feature exists"; Codex-reviewed composition):
//   - `add-target <root>` registers a repo into the user-owned config
//     mechanically (the agent proposes it default-yes the moment code work or
//     a capability question touches an unmapped repo — see the AI-RULES
//     template) and indexes it right away.
//   - each target's git HEAD is fingerprinted at index time; `find` detects a
//     stale target and kicks a DETACHED background reindex (the answer still
//     comes from the old index, marked stale) — nobody has to remember `index`.
//   - session start can ask `staleSolutions()` and spawn the same background
//     refresh.
//   - a lock file serializes concurrent `index` runs (two sessions can race).
//
// TWO databases, deliberately separate (Codex review — the canonical index's
// product promise is "trustworthy CURRENT code facts, machine-derived"):
//   - `data/_indexes/source-map.sqlite`        — the canonical symbol index, a
//     DISPOSABLE DERIVATIVE: `index` fully rebuilds it from source.
//   - `data/_indexes/source-map-notes.sqlite`  — the conversation-note OVERLAY
//     (`note` records a capability Q&A the agent just answered from code:
//     feature ↔ file:line ↔ one-line claim, stamped with the repo fingerprint).
//     Notes are auxiliary memory, never canonical: `find` prints them AFTER
//     symbol rows, marked with their date and a stale flag once the repo moved.
//     LLM/conversation output NEVER lands in the canonical table.
//
// Extraction is regex-per-line (exported + top-level symbols, JSDoc/`//`
// summaries, package.json bin entries) — a fast honest 80%, not a compiler.

import { assertNoEntryAt } from "@vortex-os/core";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, readdirSync, statSync, writeFileSync, openSync, closeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

/** One indexing target — a program/repo this instance wants mapped. */
export interface SourceMapTarget {
  /** Top-level bundle label (e.g. the program's name). */
  readonly solution: string;
  /** Repo root — absolute, or relative to the instance root. */
  readonly root: string;
  /** Subfolders (relative to `root`) to scan. Default: ["."]. */
  readonly paths?: readonly string[];
  /** File extensions to scan. Default: .ts/.mjs/.js/.cjs. */
  readonly extensions?: readonly string[];
  /** Fallback `system` when no package.json names one. Default: `solution`. */
  readonly system?: string;
  /** Ordered feature rules: first regex (case-insensitive, tested against the
   *  repo-relative path) that matches wins. Fallback: the file stem. */
  readonly featureRules?: readonly { readonly match: string; readonly feature: string }[];
}

export interface SourceMapConfig {
  readonly dbPath: string;
  readonly notesDbPath: string;
  readonly targets: readonly SourceMapTarget[];
  /** True when the targets came from `.agent/vortex.json` (vs the zero-config default). */
  readonly configured: boolean;
}

const DEFAULT_EXTENSIONS = [".ts", ".mjs", ".js", ".cjs"];
/** Zero-config scan roots — common code locations inside a knowledge instance. */
const DEFAULT_PATHS = ["data/Tools", "tools", "scripts", "src"];
const EXCLUDE_DIRS = new Set(["node_modules", "dist", ".git", "_archive", ".obsidian", "coverage", "build"]);
/** A concurrent `index` younger than this holds the lock; older is reclaimed. */
const INDEX_LOCK_TTL_MS = 10 * 60 * 1000;

/** Keep only string entries of an array field; a non-array (e.g. a bare string) → undefined (defaults apply). */
function strArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === "string" && x.length > 0);
  return out.length > 0 ? out : undefined;
}

/** Sanitize one raw config entry to a well-shaped target, or null. */
function sanitizeTarget(t: unknown): SourceMapTarget | null {
  if (!t || typeof t !== "object" || Array.isArray(t)) return null;
  const o = t as Record<string, unknown>;
  if (typeof o.solution !== "string" || o.solution.length === 0) return null;
  if (typeof o.root !== "string" || o.root.length === 0) return null;
  const rules: { match: string; feature: string }[] = [];
  if (Array.isArray(o.featureRules)) {
    for (const r of o.featureRules) {
      if (r && typeof r === "object" && !Array.isArray(r)) {
        const ro = r as Record<string, unknown>;
        if (typeof ro.match === "string" && typeof ro.feature === "string") {
          rules.push({ match: ro.match, feature: ro.feature });
        }
      }
    }
  }
  return {
    solution: o.solution,
    root: o.root,
    paths: strArray(o.paths),
    extensions: strArray(o.extensions),
    system: typeof o.system === "string" && o.system.length > 0 ? o.system : undefined,
    featureRules: rules.length > 0 ? rules : undefined,
  };
}

/**
 * Resolve config from the instance's user-owned settings. Fail-safe TWICE over:
 * a missing/broken `vortex.json` (or `sourceMap` section) falls back to the
 * zero-config default target, and each target's FIELDS are sanitized to the
 * expected shapes (a hand-edited `paths: "src"` string or `featureRules: {}`
 * must degrade to defaults, never throw mid-index — Codex review).
 */
export function loadSourceMapConfig(instanceRoot: string): SourceMapConfig {
  const dbPath = join(instanceRoot, "data", "_indexes", "source-map.sqlite");
  const notesDbPath = join(instanceRoot, "data", "_indexes", "source-map-notes.sqlite");
  let targets: SourceMapTarget[] = [];
  let configured = false;
  try {
    const raw = JSON.parse(readFileSync(join(instanceRoot, ".agent", "vortex.json"), "utf8")) as Record<string, unknown>;
    const sm = raw.sourceMap;
    if (sm && typeof sm === "object" && !Array.isArray(sm)) {
      const arr = (sm as Record<string, unknown>).targets;
      if (Array.isArray(arr)) {
        for (const t of arr) {
          const clean = sanitizeTarget(t);
          if (clean) targets.push(clean);
        }
        configured = targets.length > 0;
      }
    }
  } catch {
    /* no/broken config → zero-config default below */
  }
  if (targets.length === 0) {
    targets = [{ solution: basename(instanceRoot), root: ".", paths: DEFAULT_PATHS }];
  }
  return { dbPath, notesDbPath, targets, configured };
}

function resolveTargetRoot(instanceRoot: string, target: SourceMapTarget): string {
  return isAbsolute(target.root) ? resolve(target.root) : resolve(instanceRoot, target.root);
}

// ── staleness fingerprint ─────────────────────────────────────────────────────

/**
 * Cheap per-target change stamp: the repo's git HEAD (one `git rev-parse`, a
 * few ms) plus a sha256 of the target's own canonical config (a changed rule
 * set / paths / root must also re-index — a LENGTH-only stamp missed same-size
 * edits, Codex review). A non-git target yields `null` — unknown, treated as
 * fresh by `find` (session start / manual `index` still refresh it).
 */
export function targetFingerprint(instanceRoot: string, target: SourceMapTarget): string | null {
  const root = resolveTargetRoot(instanceRoot, target);
  let head: string;
  try {
    head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null; // not a git repo (or git unavailable) — no cheap stamp
  }
  if (!/^[0-9a-f]{7,64}$/i.test(head)) return null;
  const cfgHash = createHash("sha256").update(JSON.stringify(target)).digest("hex").slice(0, 12);
  return `${cfgHash}:${head}`;
}

/**
 * Solutions whose stored fingerprint no longer matches the repo — need a reindex.
 * A db without `targets_meta` rows (pre-meta index, or a wiped meta) treats every
 * git-backed configured target as stale, so an OLD index self-migrates through
 * the first session start / `find` instead of reading as fresh forever (Codex).
 */
export async function staleSolutions(instanceRoot: string): Promise<string[]> {
  const cfg = loadSourceMapConfig(instanceRoot);
  if (!existsSync(cfg.dbPath)) return [];
  const gitBacked = (): string[] =>
    cfg.targets.filter((t) => targetFingerprint(instanceRoot, t) !== null).map((t) => t.solution);
  const db = await openDb(cfg.dbPath);
  try {
    const stored = new Map<string, string | null>();
    try {
      for (const r of db.prepare("SELECT solution, fingerprint FROM targets_meta").all()) {
        stored.set(String(r.solution), r.fingerprint === null ? null : String(r.fingerprint));
      }
    } catch {
      return gitBacked(); // pre-meta index — migrate via one full reindex
    }
    if (stored.size === 0) return gitBacked(); // meta never stamped — same migration path
    const stale: string[] = [];
    for (const t of cfg.targets) {
      const now = targetFingerprint(instanceRoot, t);
      if (now === null) continue; // non-git — no cheap signal, skip
      if (!stored.has(t.solution)) {
        stale.push(t.solution); // newly configured target — never indexed
      } else if (stored.get(t.solution) !== now) {
        stale.push(t.solution);
      }
    }
    return stale;
  } finally {
    db.close();
  }
}

/** Background refreshes are throttled: one spawn per cooldown window, so a
 *  persistently failing index can never become a spawn loop across queries /
 *  session starts (Codex review). Marker file mtime is the window stamp. */
const REFRESH_COOLDOWN_MS = 5 * 60 * 1000;

/** Claim the refresh window ATOMICALLY: exclusive-create (`wx`) of a per-window
 *  lock file — concurrent claimants get EEXIST, so exactly one wins even across
 *  processes (a check-then-write stamp raced; Codex round 3). The previous
 *  window's file is cleaned opportunistically by the winner. */
function refreshCooldownClaim(dbPath: string): boolean {
  const bucket = Math.floor(Date.now() / REFRESH_COOLDOWN_MS);
  const marker = `${dbPath}.refresh-cooldown.${bucket}`;
  try {
    assertNoEntryAt(marker);
    closeSync(openSync(marker, "wx"));
  } catch {
    return false; // window already claimed (or unclaimable) — skip
  }
  try {
    rmSync(`${dbPath}.refresh-cooldown.${bucket - 1}`, { force: true });
  } catch {
    /* best effort */
  }
  return true;
}

/**
 * Should the caller kick a background reindex now? True only when (a) some
 * git-backed target is stale AND (b) the cooldown window is free (claimed on
 * true). Session start routes through this; `find` inlines the same pair.
 */
export async function shouldSpawnRefresh(instanceRoot: string): Promise<boolean> {
  const cfg = loadSourceMapConfig(instanceRoot);
  if (!existsSync(cfg.dbPath)) return false;
  let stale: string[] = [];
  try {
    stale = await staleSolutions(instanceRoot);
  } catch {
    return false; // advisory only
  }
  if (stale.length === 0) return false;
  return refreshCooldownClaim(cfg.dbPath);
}

/** Detached background `vortex source-map index` (same node + bin entry). */
function spawnBackgroundIndex(instanceRoot: string): void {
  try {
    const child = spawn(process.execPath, [process.argv[1] ?? "", "source-map", "index"], {
      cwd: instanceRoot,
      env: { ...process.env, VORTEX_REPO_ROOT: instanceRoot },
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* best effort — the next explicit index still works */
  }
}

// ── indexing ─────────────────────────────────────────────────────────────────

function* walkFiles(dir: string, exts: readonly string[]): Generator<string> {
  let ents;
  try {
    ents = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of ents) {
    if (e.isDirectory()) {
      if (!EXCLUDE_DIRS.has(e.name) && !e.name.startsWith(".")) yield* walkFiles(join(dir, e.name), exts);
    } else if (e.isFile()) {
      if (e.name.endsWith(".d.ts")) continue;
      if (exts.some((x) => e.name.endsWith(x))) yield join(dir, e.name);
    }
  }
}

/** Nearest package.json `name` above `file` (stopping at the target root). */
function systemFor(file: string, targetRoot: string, fallback: string, cache: Map<string, string | null>): string {
  let dir = dirname(file);
  const stop = resolve(targetRoot);
  while (true) {
    const cached = cache.get(dir);
    if (cached !== undefined) {
      if (cached) return cached;
    } else {
      const pj = join(dir, "package.json");
      let name: string | null = null;
      if (existsSync(pj)) {
        try {
          name = (JSON.parse(readFileSync(pj, "utf8")) as { name?: string }).name ?? null;
        } catch {
          /* unreadable package.json — keep walking */
        }
      }
      cache.set(dir, name);
      if (name) return name;
    }
    if (resolve(dir) === stop) break;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return fallback;
}

function featureFor(rel: string, rules: readonly { match: string; feature: string }[], file: string): string {
  for (const r of rules) {
    try {
      if (new RegExp(r.match, "i").test(rel)) return r.feature;
    } catch {
      /* bad user regex — skip the rule */
    }
  }
  return basename(file).replace(/\.[^.]+$/, "");
}

const SYMBOL_RES: readonly { re: RegExp; kind: string; exported: number }[] = [
  { re: /^export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)/, kind: "function", exported: 1 },
  { re: /^export\s+(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/, kind: "class", exported: 1 },
  { re: /^export\s+(?:const|let)\s+([A-Za-z0-9_$]+)/, kind: "const", exported: 1 },
  { re: /^export\s+interface\s+([A-Za-z0-9_$]+)/, kind: "interface", exported: 1 },
  { re: /^export\s+type\s+([A-Za-z0-9_$]+)/, kind: "type", exported: 1 },
  { re: /^(?:async\s+)?function\s+([A-Za-z0-9_$]+)/, kind: "function", exported: 0 },
  { re: /^class\s+([A-Za-z0-9_$]+)/, kind: "class", exported: 0 },
  { re: /^const\s+([A-Z][A-Z0-9_]{2,})\s*=/, kind: "const", exported: 0 }, // top-level SHOUTY consts
];

/** The JSDoc block or `//` run directly above line `i` — the symbol's summary. */
function summaryAbove(lines: readonly string[], i: number): string | null {
  let j = i - 1;
  if (j >= 0 && lines[j]!.trim().endsWith("*/")) {
    const buf: string[] = [];
    while (j >= 0) {
      const t = lines[j]!.trim();
      buf.unshift(t.replace(/^\/?\*+\/?/, "").replace(/\*\/$/, "").trim());
      if (t.startsWith("/**") || t.startsWith("/*")) break;
      j--;
    }
    const text = buf.filter(Boolean).join(" ");
    return text.slice(0, 200) || null;
  }
  if (j >= 0 && lines[j]!.trim().startsWith("//")) {
    while (j - 1 >= 0 && lines[j - 1]!.trim().startsWith("//")) j--;
    return lines[j]!.trim().replace(/^\/\/+\s?/, "").slice(0, 200) || null;
  }
  return null;
}

/** Minimal structural type for the node:sqlite database (kept local so the
 *  module compiles against Node type sets that predate `node:sqlite`). */
interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    all(...params: unknown[]): Record<string, unknown>[];
    get(...params: unknown[]): Record<string, unknown> | undefined;
  };
  close(): void;
}

/** The `node:sqlite` specifier, assembled at runtime so NO bundler can
 *  rewrite it: tsup 8.x strips the `node:` prefix from literal dynamic
 *  imports even at `target: node18` (shipped base 0.18.28 with
 *  `import("sqlite")` — broken on every runtime), while an opaque
 *  expression is left for Node to resolve. */
const NODE_SQLITE_SPECIFIER = "node:" + "sqlite";

/** Open node:sqlite, or throw a CLEAR error on a runtime that predates it.
 *  WAL journal + a busy timeout, so a rebuild TRANSACTION publishes atomically:
 *  a concurrent `find` reads the complete old snapshot until COMMIT, never a
 *  half-wiped index (Codex review — the in-place DELETE used to race readers). */
async function openDb(dbPath: string): Promise<SqliteDb> {
  let DatabaseSync: new (p: string) => SqliteDb;
  try {
    ({ DatabaseSync } = (await import(NODE_SQLITE_SPECIFIER)) as unknown as {
      DatabaseSync: new (p: string) => SqliteDb;
    });
  } catch {
    throw new Error("source-map needs Node >= 22.5 (the built-in node:sqlite module) — current: " + process.version);
  }
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS symbols (
      id INTEGER PRIMARY KEY,
      solution TEXT NOT NULL,
      system TEXT NOT NULL,
      module TEXT NOT NULL,
      feature TEXT NOT NULL,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      exported INTEGER NOT NULL DEFAULT 0,
      signature TEXT,
      file TEXT NOT NULL,
      line INTEGER,
      summary TEXT,
      indexed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
    CREATE INDEX IF NOT EXISTS idx_symbols_feature ON symbols(feature);
    CREATE INDEX IF NOT EXISTS idx_symbols_system ON symbols(system);
    CREATE TABLE IF NOT EXISTS targets_meta (
      solution TEXT PRIMARY KEY,
      root TEXT NOT NULL,
      fingerprint TEXT,
      indexed_at TEXT NOT NULL
    );
  `);
  return db;
}

/** The conversation-note OVERLAY db — physically separate from the canonical index. */
async function openNotesDb(notesDbPath: string): Promise<SqliteDb> {
  let DatabaseSync: new (p: string) => SqliteDb;
  try {
    ({ DatabaseSync } = (await import(NODE_SQLITE_SPECIFIER)) as unknown as {
      DatabaseSync: new (p: string) => SqliteDb;
    });
  } catch {
    throw new Error("source-map needs Node >= 22.5 (the built-in node:sqlite module) — current: " + process.version);
  }
  mkdirSync(dirname(notesDbPath), { recursive: true });
  const db = new DatabaseSync(notesDbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS feature_notes (
      id INTEGER PRIMARY KEY,
      solution TEXT,
      feature TEXT NOT NULL,
      claim TEXT NOT NULL,
      file TEXT,
      line INTEGER,
      source TEXT NOT NULL DEFAULT 'conversation',
      fingerprint TEXT,
      noted_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_notes_feature ON feature_notes(feature);
  `);
  return db;
}

function indexTarget(db: SqliteDb, instanceRoot: string, target: SourceMapTarget, indexedAt: string, err: (s: string) => void): number {
  const root = resolveTargetRoot(instanceRoot, target);
  const exts = target.extensions ?? DEFAULT_EXTENSIONS;
  const rules = target.featureRules ?? [];
  const pkgCache = new Map<string, string | null>();
  const ins = db.prepare(
    "INSERT INTO symbols (solution, system, module, feature, kind, name, exported, signature, file, line, summary, indexed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
  );
  let count = 0;

  for (const sub of target.paths ?? ["."]) {
    const base = resolve(root, sub);
    if (!existsSync(base)) continue; // configured-but-absent paths are just skipped
    for (const file of walkFiles(base, exts)) {
      const rel = relative(root, file).replace(/\\/g, "/");
      const system = systemFor(file, root, target.system ?? target.solution, pkgCache);
      const feature = featureFor(rel, rules, file);
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      const lines = text.split("\n");
      const seen = new Set<string>(); // (kind:name) once per file — the definition wins
      for (let i = 0; i < lines.length; i++) {
        for (const s of SYMBOL_RES) {
          const m = s.re.exec(lines[i]!);
          if (!m) continue;
          const dedup = `${s.kind}:${m[1]}`;
          if (seen.has(dedup)) break;
          seen.add(dedup);
          ins.run(
            target.solution, system, rel, feature, s.kind, m[1], s.exported,
            lines[i]!.trim().slice(0, 200), rel, i + 1, summaryAbove(lines, i), indexedAt,
          );
          count++;
          break; // one symbol per line
        }
      }
    }
  }
  // package.json bin entries → cli-command rows. Scanned from the TARGET ROOT
  // (once, not per configured path): a repo's package.json usually sits above
  // the code folders (e.g. paths ["src"]), so a per-path scan would miss it.
  for (const pj of walkFiles(root, ["package.json"])) {
    let parsed: { name?: string; bin?: string | Record<string, string> };
    try {
      parsed = JSON.parse(readFileSync(pj, "utf8")) as typeof parsed;
    } catch {
      continue;
    }
    if (!parsed.bin) continue;
    const rel = relative(root, pj).replace(/\\/g, "/");
    const system = parsed.name ?? systemFor(pj, root, target.system ?? target.solution, pkgCache);
    const entries = typeof parsed.bin === "string" ? { [parsed.name ?? rel]: parsed.bin } : parsed.bin;
    for (const [cmd, binTarget] of Object.entries(entries)) {
      ins.run(
        target.solution, system, rel, featureFor(String(binTarget), rules, String(binTarget)), "cli-command", cmd, 1,
        `bin: ${cmd} -> ${binTarget}`, rel, null, `CLI entry point (${binTarget})`, indexedAt,
      );
      count++;
    }
  }
  db.prepare("INSERT OR REPLACE INTO targets_meta (solution, root, fingerprint, indexed_at) VALUES (?,?,?,?)").run(
    target.solution, root, targetFingerprint(instanceRoot, target), indexedAt,
  );
  if (count === 0) err(`[source-map] target "${target.solution}": no symbols found (root: ${root})\n`);
  return count;
}

/** `vortex source-map index` — full rebuild of the disposable index (lock-serialized). */
export async function runSourceMapIndex(instanceRoot: string, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const cfg = loadSourceMapConfig(instanceRoot);
  // Serialize concurrent index runs (two sessions / a background refresh + a
  // manual run). Exclusive-create; a lock older than the TTL is a crashed run.
  const lock = cfg.dbPath + ".lock";
  mkdirSync(dirname(cfg.dbPath), { recursive: true });
  try {
    assertNoEntryAt(lock);
    closeSync(openSync(lock, "wx"));
  } catch {
    try {
      if (Date.now() - statSync(lock).mtimeMs < INDEX_LOCK_TTL_MS) {
        out("[source-map] another index run is already in progress — skipping\n");
        return 0;
      }
      rmSync(lock, { force: true });
      assertNoEntryAt(lock);
      closeSync(openSync(lock, "wx"));
    } catch {
      out("[source-map] another index run is already in progress — skipping\n");
      return 0;
    }
  }
  try {
    const db = await openDb(cfg.dbPath);
    try {
      const at = new Date().toISOString();
      const lines: string[] = [];
      let total = 0;
      // One transaction wraps wipe + rebuild: concurrent readers keep the old
      // snapshot (WAL) until COMMIT publishes the new index atomically, and a
      // mid-run failure ROLLS BACK to the old index instead of leaving it empty.
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec("DELETE FROM symbols; DELETE FROM targets_meta;");
        for (const t of cfg.targets) {
          const n = indexTarget(db, instanceRoot, t, at, err);
          lines.push(`[source-map] indexed ${t.solution}: ${n} symbols\n`);
          total += n;
        }
        db.exec("COMMIT");
      } catch (e) {
        try {
          db.exec("ROLLBACK");
        } catch {
          /* already rolled back */
        }
        throw e;
      }
      for (const l of lines) out(l);
      out(`[source-map] total ${total} symbols -> ${relative(instanceRoot, cfg.dbPath).replace(/\\/g, "/")}\n`);
      if (!cfg.configured) {
        err(
          `[source-map] using the zero-config default (this instance's own code folders). ` +
            `To map YOUR programs: vortex source-map add-target <repo-root> — or edit .agent/vortex.json sourceMap.targets.\n`,
        );
      }
      return 0;
    } finally {
      db.close();
    }
  } finally {
    rmSync(lock, { force: true });
  }
}

// ── add-target: mechanical registration into the user-owned config ───────────

/**
 * `vortex source-map add-target <root> [--solution name] [--paths a,b]` —
 * append a target to `.agent/vortex.json` → sourceMap.targets and index it.
 * The agent runs this (after a default-yes proposal) the moment code work or a
 * capability question touches an unmapped repo — the activation path for users
 * who never read the docs. Safety: `vortex.json` is USER-OWNED — an unreadable
 * or unparseable file ABORTS (never clobbered), a duplicate root is a no-op,
 * and the write is atomic (tmp + rename).
 */
export async function runSourceMapAddTarget(
  instanceRoot: string,
  args: readonly string[],
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  let rootArg: string | null = null;
  let solution: string | null = null;
  let paths: string[] | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--solution" && args[i + 1]) solution = args[++i]!;
    else if (a === "--paths" && args[i + 1]) paths = args[++i]!.split(",").map((s) => s.trim()).filter(Boolean);
    else if (!a.startsWith("--") && !rootArg) rootArg = a;
  }
  if (!rootArg) {
    err("usage: vortex source-map add-target <repo-root> [--solution name] [--paths a,b]\n");
    return 2;
  }
  const absRoot = isAbsolute(rootArg) ? resolve(rootArg) : resolve(instanceRoot, rootArg);
  if (!existsSync(absRoot)) {
    err(`[source-map] root does not exist: ${absRoot}\n`);
    return 2;
  }
  const cfgPath = join(instanceRoot, ".agent", "vortex.json");
  // Config write lock: the read-modify-write below must not interleave with a
  // concurrent add-target (a lost registration / shared-tmp collision — Codex).
  // Exclusive-create; a lock older than 10s is a crashed run and is reclaimed.
  const cfgLock = cfgPath + ".lock";
  mkdirSync(dirname(cfgPath), { recursive: true });
  try {
    assertNoEntryAt(cfgLock);
    closeSync(openSync(cfgLock, "wx"));
  } catch {
    try {
      if (Date.now() - statSync(cfgLock).mtimeMs < 10_000) {
        err("[source-map] the config is being modified by another process — retry in a moment\n");
        return 1;
      }
      rmSync(cfgLock, { force: true });
      assertNoEntryAt(cfgLock);
      closeSync(openSync(cfgLock, "wx"));
    } catch {
      err("[source-map] the config is being modified by another process — retry in a moment\n");
      return 1;
    }
  }
  try {
    let raw: Record<string, unknown> = {};
    if (existsSync(cfgPath)) {
      try {
        raw = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not an object");
      } catch (e) {
        err(`[source-map] .agent/vortex.json is unreadable (${(e as Error).message}) — refusing to modify a user-owned file I cannot parse.\n`);
        return 1;
      }
    }
    const sm = (raw.sourceMap && typeof raw.sourceMap === "object" && !Array.isArray(raw.sourceMap)
      ? (raw.sourceMap as Record<string, unknown>)
      : {}) as Record<string, unknown>;
    const targets: unknown[] = Array.isArray(sm.targets) ? [...(sm.targets as unknown[])] : [];
    for (const t of targets) {
      const clean = sanitizeTarget(t);
      if (clean && resolveTargetRoot(instanceRoot, clean).toLowerCase() === absRoot.toLowerCase()) {
        out(`[source-map] already registered as "${clean.solution}" — nothing to do\n`);
        return 0;
      }
    }
    const entry: Record<string, unknown> = { solution: solution ?? basename(absRoot), root: absRoot.replace(/\\/g, "/") };
    if (paths && paths.length > 0) entry.paths = paths;
    targets.push(entry);
    sm.targets = targets;
    raw.sourceMap = sm;
    // Unique tmp name (pid + time): two writers must never share a tmp path.
    const tmp = `${cfgPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n", "utf8");
    renameSync(tmp, cfgPath);
    out(`[source-map] registered "${entry.solution}" (${absRoot}) — indexing now\n`);
  } finally {
    rmSync(cfgLock, { force: true });
  }
  return runSourceMapIndex(instanceRoot, out, err);
}

// ── note: the conversation-answer overlay (separate db, never canonical) ─────

/**
 * `vortex source-map note --feature f --claim "..." [--file p] [--line N] [--solution s]`
 * — record a capability Q&A the agent JUST answered from code, stamped with the
 * repo fingerprint so `find` can mark it stale once the code moves on.
 */
export async function runSourceMapNote(
  instanceRoot: string,
  args: readonly string[],
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const opts: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--") && args[i + 1]) opts[a.slice(2)] = args[++i]!;
  }
  if (!opts.feature || !opts.claim) {
    err('usage: vortex source-map note --feature <f> --claim "<one line>" [--file <path>] [--line N] [--solution s]\n');
    return 2;
  }
  const cfg = loadSourceMapConfig(instanceRoot);
  // Stamp with the fingerprint of the target the note belongs to (by solution,
  // else the first target) — a moved repo marks the note stale, not wrong.
  const target = cfg.targets.find((t) => t.solution === opts.solution) ?? cfg.targets[0];
  const fp = target ? targetFingerprint(instanceRoot, target) : null;
  const db = await openNotesDb(cfg.notesDbPath);
  try {
    db.prepare(
      "INSERT INTO feature_notes (solution, feature, claim, file, line, source, fingerprint, noted_at) VALUES (?,?,?,?,?,?,?,?)",
    ).run(
      opts.solution ?? target?.solution ?? null,
      opts.feature.slice(0, 80),
      opts.claim.slice(0, 300),
      opts.file ? opts.file.replace(/\\/g, "/").slice(0, 300) : null,
      opts.line ? parseInt(opts.line, 10) || null : null,
      "conversation",
      fp,
      new Date().toISOString(),
    );
    out(`[source-map] note recorded (feature: ${opts.feature})\n`);
    return 0;
  } finally {
    db.close();
  }
}

// ── querying ─────────────────────────────────────────────────────────────────

const FILTER_COLUMNS = ["solution", "system", "feature", "kind"] as const;

/** `vortex source-map find <term> [--solution|--system|--feature|--kind v] [--json] [--limit N]`. */
export async function runSourceMapFind(
  instanceRoot: string,
  args: readonly string[],
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  let term: string | null = null;
  const filters: Record<string, string> = {};
  let json = false;
  let limit = 30;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") json = true;
    else if (a === "--limit" && args[i + 1]) limit = Math.max(1, parseInt(args[++i]!, 10) || 30);
    else if (a.startsWith("--") && args[i + 1]) filters[a.slice(2)] = args[++i]!;
    else if (!term) term = a;
  }
  if (!term) {
    err("usage: vortex source-map find <term> [--solution s] [--system s] [--feature f] [--kind k] [--json] [--limit N]\n");
    return 2;
  }
  const cfg = loadSourceMapConfig(instanceRoot);
  if (!existsSync(cfg.dbPath)) {
    err("[source-map] no index yet — run: vortex source-map index\n");
    return 2;
  }

  const db = await openDb(cfg.dbPath);
  try {
    const where = ["(name LIKE ? OR summary LIKE ? OR module LIKE ?)"];
    const params: unknown[] = [`%${term}%`, `%${term}%`, `%${term}%`];
    for (const col of FILTER_COLUMNS) {
      if (filters[col]) {
        where.push(`${col} = ?`); // column names are whitelisted above — no injection surface
        params.push(filters[col]);
      }
    }
    const rows = db
      .prepare(
        `SELECT solution, system, feature, kind, name, exported, file, line, summary FROM symbols
         WHERE ${where.join(" AND ")}
         ORDER BY (name = ?) DESC, (name LIKE ?) DESC, name COLLATE NOCASE LIMIT ?`,
      )
      .all(...params, term, `${term}%`, limit);

    // Overlay notes (auxiliary, clearly separated; stale-marked when the repo moved).
    let notes: Record<string, unknown>[] = [];
    if (existsSync(cfg.notesDbPath)) {
      try {
        const ndb = await openNotesDb(cfg.notesDbPath);
        try {
          notes = ndb
            .prepare(
              `SELECT solution, feature, claim, file, line, fingerprint, noted_at FROM feature_notes
               WHERE feature LIKE ? OR claim LIKE ? OR file LIKE ? ORDER BY noted_at DESC LIMIT 10`,
            )
            .all(`%${term}%`, `%${term}%`, `%${term}%`);
        } finally {
          ndb.close();
        }
      } catch {
        /* overlay is best-effort */
      }
    }
    const fpBySolution = new Map<string, string | null>();
    for (const t of cfg.targets) fpBySolution.set(t.solution, targetFingerprint(instanceRoot, t));
    const annotated: Record<string, unknown>[] = notes.map((n) => ({
      ...n,
      stale: n.fingerprint != null && n.solution != null && fpBySolution.get(String(n.solution)) !== n.fingerprint,
    }));

    // Lazy freshness — AFTER the query (the rows above came from the old snapshot
    // either way): a stale target answers now, marked, and ONE cooldown-gated
    // detached reindex catches up in the background. Advisory, never blocking.
    let stale: string[] = [];
    try {
      stale = await staleSolutions(instanceRoot);
      if (stale.length > 0 && refreshCooldownClaim(cfg.dbPath)) spawnBackgroundIndex(instanceRoot);
    } catch {
      /* freshness is advisory — never block a query on it */
    }

    // Layering (2026-08-12 decision): source-map stays the always-on base layer;
    // when the @vortex-os/code-map add-on has an ACTIVE graph index, point the
    // reader at the deeper call-graph answers. Validated probe, still with no
    // code dependency on the add-on: the pointer must parse, name a plausible
    // generation file, and that DB must exist — a stale/corrupt marker alone
    // must not announce an active index (Codex round-2 #3).
    let codeMapActive = false;
    try {
      const idxDir = join(instanceRoot, "data", "_indexes");
      const ptr = JSON.parse(readFileSync(join(idxDir, "code-map.active.json"), "utf8")) as { file?: unknown };
      codeMapActive = typeof ptr?.file === "string" && /^code-map\.g\d+\.sqlite$/.test(ptr.file) && existsSync(join(idxDir, ptr.file));
    } catch {
      /* missing/corrupt pointer -> not active */
    }

    if (json) {
      out(JSON.stringify({ symbols: rows, notes: annotated, staleTargets: stale, codeMapActive }, null, 2) + "\n");
      return 0;
    }
    if (rows.length === 0 && annotated.length === 0) {
      out(`(no hits for "${term}")\n`);
      if (codeMapActive) out(`[deeper] code-map graph index is active — try \`code-map find <term>\` (AST index; covers more languages)\n`);
      if (stale.length > 0) out(`[source-map] stale target(s) ${stale.join(", ")} — background reindex started, retry shortly\n`);
      return 0;
    }
    for (const r of rows) {
      const loc = r.line ? `${r.file}:${r.line}` : String(r.file);
      out(
        `${r.name}  [${r.kind}${r.exported ? "" : ", internal"}]  ${r.system} · ${r.feature}\n  ${loc}${r.summary ? `\n  ${r.summary}` : ""}\n`,
      );
    }
    if (annotated.length > 0) {
      out(`\n— notes (conversation-sourced, auxiliary):\n`);
      for (const n of annotated) {
        const when = String(n.noted_at ?? "").slice(0, 10);
        const loc = n.file ? ` (${n.file}${n.line ? `:${n.line}` : ""})` : "";
        out(`  [${n.feature}] ${n.claim}${loc} — ${when}${n.stale ? " · STALE(code moved since)" : ""}\n`);
      }
    }
    out(`\n${rows.length} hit(s)${rows.length === limit ? " (capped — raise --limit)" : ""}\n`);
    if (codeMapActive) out(`[deeper] code-map graph index is active — \`code-map <callers|callees|impact> <name>\` for call-graph answers\n`);
    if (stale.length > 0) out(`[source-map] stale target(s): ${stale.join(", ")} — background reindex started\n`);
    return 0;
  } finally {
    db.close();
  }
}

/** `vortex source-map stats` — index freshness + per-bundle breakdown. */
export async function runSourceMapStats(instanceRoot: string, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const cfg = loadSourceMapConfig(instanceRoot);
  if (!existsSync(cfg.dbPath)) {
    err("[source-map] no index yet — run: vortex source-map index\n");
    return 2;
  }
  const db = await openDb(cfg.dbPath);
  try {
    const head = db.prepare("SELECT MAX(indexed_at) at, COUNT(*) n FROM symbols").get();
    out(`[source-map] ${head?.n ?? 0} symbols · indexed ${head?.at ?? "?"}\n`);
    for (const r of db
      .prepare("SELECT solution, system, COUNT(*) n FROM symbols GROUP BY solution, system ORDER BY solution, n DESC")
      .all()) {
      out(`  ${r.solution} · ${r.system}: ${r.n}\n`);
    }
    try {
      const stale = await staleSolutions(instanceRoot);
      if (stale.length > 0) out(`  stale: ${stale.join(", ")} — run \`vortex source-map index\` (or just \`find\`; it refreshes in the background)\n`);
    } catch {
      /* advisory */
    }
    return 0;
  } finally {
    db.close();
  }
}

const USAGE =
  "usage: vortex source-map index                       — (re)build the index from .agent/vortex.json sourceMap.targets\n" +
  "       vortex source-map find <term> [--solution s] [--system s] [--feature f] [--kind k] [--json] [--limit N]\n" +
  "       vortex source-map add-target <repo-root> [--solution name] [--paths a,b]  — register a repo + index it\n" +
  '       vortex source-map note --feature <f> --claim "<one line>" [--file p] [--line N]  — record an answered capability Q&A (overlay)\n' +
  "       vortex source-map stats                       — index freshness + per-bundle counts\n";

/** CLI entry — dispatched lazily from `runVortexCli`. */
export async function runSourceMapCli(
  argv: readonly string[],
  instanceRoot: string,
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  try {
    if (argv[0] === "index") return await runSourceMapIndex(instanceRoot, out, err);
    if (argv[0] === "find") return await runSourceMapFind(instanceRoot, argv.slice(1), out, err);
    if (argv[0] === "add-target") return await runSourceMapAddTarget(instanceRoot, argv.slice(1), out, err);
    if (argv[0] === "note") return await runSourceMapNote(instanceRoot, argv.slice(1), out, err);
    if (argv[0] === "stats") return await runSourceMapStats(instanceRoot, out, err);
    err(USAGE);
    return argv[0] === undefined || argv[0] === "--help" ? 0 : 2;
  } catch (e) {
    err(`[source-map] error: ${(e as Error)?.message ?? e}\n`);
    return 1;
  }
}
