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
// with no config it indexes the instance's own common code folders, so the
// command is useful with zero setup and scales to any repo by adding a target.
//
// The DB (`data/_indexes/source-map.sqlite`) is a DISPOSABLE DERIVATIVE:
// `index` fully rebuilds it; deleting it loses nothing.
//
// Extraction is regex-per-line (exported + top-level symbols, JSDoc/`//`
// summaries, package.json bin entries) — a fast honest 80%, not a compiler.
// A symbol the regexes miss is a grep away; the map's job is making the COMMON
// lookups cheap and giving the agent a primary-source pointer (file:line).

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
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
  readonly targets: readonly SourceMapTarget[];
  /** True when the targets came from `.agent/vortex.json` (vs the zero-config default). */
  readonly configured: boolean;
}

const DEFAULT_EXTENSIONS = [".ts", ".mjs", ".js", ".cjs"];
/** Zero-config scan roots — common code locations inside a knowledge instance. */
const DEFAULT_PATHS = ["data/Tools", "tools", "scripts", "src"];
const EXCLUDE_DIRS = new Set(["node_modules", "dist", ".git", "_archive", ".obsidian", "coverage", "build"]);

/** Keep only string entries of an array field; a non-array (e.g. a bare string) → undefined (defaults apply). */
function strArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === "string" && x.length > 0);
  return out.length > 0 ? out : undefined;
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
  let targets: SourceMapTarget[] = [];
  let configured = false;
  try {
    const raw = JSON.parse(readFileSync(join(instanceRoot, ".agent", "vortex.json"), "utf8")) as Record<string, unknown>;
    const sm = raw.sourceMap;
    if (sm && typeof sm === "object" && !Array.isArray(sm)) {
      const arr = (sm as Record<string, unknown>).targets;
      if (Array.isArray(arr)) {
        for (const t of arr) {
          if (!t || typeof t !== "object" || Array.isArray(t)) continue;
          const o = t as Record<string, unknown>;
          if (typeof o.solution !== "string" || o.solution.length === 0) continue;
          if (typeof o.root !== "string" || o.root.length === 0) continue;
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
          targets.push({
            solution: o.solution,
            root: o.root,
            paths: strArray(o.paths),
            extensions: strArray(o.extensions),
            system: typeof o.system === "string" && o.system.length > 0 ? o.system : undefined,
            featureRules: rules.length > 0 ? rules : undefined,
          });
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
  return { dbPath, targets, configured };
}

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

/** Open node:sqlite, or throw a CLEAR error on a runtime that predates it. */
async function openDb(dbPath: string, fresh: boolean): Promise<SqliteDb> {
  let DatabaseSync: new (p: string) => SqliteDb;
  try {
    ({ DatabaseSync } = (await import("node:sqlite")) as unknown as {
      DatabaseSync: new (p: string) => SqliteDb;
    });
  } catch {
    throw new Error("source-map needs Node >= 22.5 (the built-in node:sqlite module) — current: " + process.version);
  }
  mkdirSync(dirname(dbPath), { recursive: true });
  if (fresh) rmSync(dbPath, { force: true });
  const db = new DatabaseSync(dbPath);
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
  `);
  return db;
}

function indexTarget(db: SqliteDb, instanceRoot: string, target: SourceMapTarget, indexedAt: string, err: (s: string) => void): number {
  const root = isAbsolute(target.root) ? resolve(target.root) : resolve(instanceRoot, target.root);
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
  if (count === 0) err(`[source-map] target "${target.solution}": no symbols found (root: ${root})\n`);
  return count;
}

/** `vortex source-map index` — full rebuild of the disposable index. */
export async function runSourceMapIndex(instanceRoot: string, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const cfg = loadSourceMapConfig(instanceRoot);
  const db = await openDb(cfg.dbPath, true);
  try {
    const at = new Date().toISOString();
    let total = 0;
    for (const t of cfg.targets) {
      const n = indexTarget(db, instanceRoot, t, at, err);
      out(`[source-map] indexed ${t.solution}: ${n} symbols\n`);
      total += n;
    }
    out(`[source-map] total ${total} symbols -> ${relative(instanceRoot, cfg.dbPath).replace(/\\/g, "/")}\n`);
    if (!cfg.configured) {
      err(
        `[source-map] using the zero-config default (this instance's own code folders). ` +
          `To map YOUR programs, add to .agent/vortex.json:\n` +
          `  "sourceMap": { "targets": [{ "solution": "my-app", "root": "../my-app", "paths": ["src"] }] }\n`,
      );
    }
    return 0;
  } finally {
    db.close();
  }
}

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
  const db = await openDb(cfg.dbPath, false);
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
    if (json) {
      out(JSON.stringify(rows, null, 2) + "\n");
      return 0;
    }
    if (rows.length === 0) {
      out(`(no hits for "${term}")\n`);
      return 0;
    }
    for (const r of rows) {
      const loc = r.line ? `${r.file}:${r.line}` : String(r.file);
      out(
        `${r.name}  [${r.kind}${r.exported ? "" : ", internal"}]  ${r.system} · ${r.feature}\n  ${loc}${r.summary ? `\n  ${r.summary}` : ""}\n`,
      );
    }
    out(`\n${rows.length} hit(s)${rows.length === limit ? " (capped — raise --limit)" : ""}\n`);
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
  const db = await openDb(cfg.dbPath, false);
  try {
    const head = db.prepare("SELECT MAX(indexed_at) at, COUNT(*) n FROM symbols").get();
    out(`[source-map] ${head?.n ?? 0} symbols · indexed ${head?.at ?? "?"}\n`);
    for (const r of db
      .prepare("SELECT solution, system, COUNT(*) n FROM symbols GROUP BY solution, system ORDER BY solution, n DESC")
      .all()) {
      out(`  ${r.solution} · ${r.system}: ${r.n}\n`);
    }
    return 0;
  } finally {
    db.close();
  }
}

const USAGE =
  "usage: vortex source-map index                 — (re)build the index from .agent/vortex.json sourceMap.targets\n" +
  "       vortex source-map find <term> [--solution s] [--system s] [--feature f] [--kind k] [--json] [--limit N]\n" +
  "       vortex source-map stats                 — index freshness + per-bundle counts\n";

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
    if (argv[0] === "stats") return await runSourceMapStats(instanceRoot, out, err);
    err(USAGE);
    return argv[0] === undefined || argv[0] === "--help" ? 0 : 2;
  } catch (e) {
    err(`[source-map] error: ${(e as Error)?.message ?? e}\n`);
    return 1;
  }
}
