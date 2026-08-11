// Index orchestration: scan -> manifest diff -> parse -> single-transaction batch
// apply -> import resolution -> effective-export fixpoint -> edge grading.
//
// Incremental batches run INSIDE the active generation as ONE transaction
// (mixed-generation reads are impossible mid-batch); full rebuilds build a fresh
// staging generation and swap the pointer (store.ts). Dirty-set capture follows
// Codex round-2 B3: everything that must be re-graded is collected BEFORE the
// deletes that would erase the evidence.

import { join } from "node:path";
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { CODE_MAP_VERSION, CodeMapStore, IndexLock, createStagingGeneration, gcGenerations, indexDirOf, nowIso, openStore } from "./store.js";
import { extract, type ExtractResult } from "./extract.js";
import { parserFor, grammarVersions } from "./languages.js";
import { gitHead, isMinifiedContent, listTargetFiles, loadTargets, readFileVerified, targetRootAbs, type CodeMapTarget, type ScannedFile } from "./scan.js";
import { loadResolveConfig } from "./projconfig.js";
import { computeEffectiveExports, resolveEdges, resolveImports } from "./resolve.js";
import { createHash } from "node:crypto";

export interface IndexOptions {
  solution?: string;
  full?: boolean;
  log?: (line: string) => void;
}

export interface ProjectSummary {
  solution: string;
  files: number;
  parsed: number;
  skipped: number;
  deleted: number;
  symbols: number;
  edges: number;
  /** raw share of edges with resolution='unresolved' (includes out-of-scope) */
  unresolvedPct: number;
  /** share that is ACTIONABLE: ambiguous / broken imports / genuine unknowns —
   *  excludes external (platform/package), local-binding and needs-type-analysis */
  actionablePct: number;
  truncated: boolean;
  fixpointConverged: boolean;
}

export interface IndexSummary {
  full: boolean;
  generation: number;
  projects: ProjectSummary[];
  ms: number;
}

interface DbFileRow {
  id: number;
  path_key: string;
  size: number;
  mtime: number;
  hash: string;
}

function configHash(target: CodeMapTarget): string {
  return createHash("sha256").update(JSON.stringify(target)).digest("hex").slice(0, 12);
}

export async function runIndex(instanceRoot: string, opts: IndexOptions = {}): Promise<IndexSummary> {
  const t0 = Date.now();
  const log = opts.log ?? (() => {});
  // A full rebuild starts from an EMPTY staging generation — restricting it to
  // one solution would activate a generation missing every other project
  // (Codex code review: silent data loss). Full is always all-targets.
  if (opts.full && opts.solution) {
    throw new Error("code-map: --full rebuilds the whole generation and cannot be combined with --solution (drop one)");
  }
  const allTargets = loadTargets(instanceRoot);
  let targets = allTargets.filter((t) => !opts.solution || t.solution === opts.solution);
  if (!targets.length) {
    throw new Error(opts.solution ? `code-map: no target named '${opts.solution}' in the code-map target list` : "code-map: no targets registered — run `code-map add-target <root>` first");
  }
  const lock = IndexLock.acquire(indexDirOf(instanceRoot));
  if (!lock) throw new Error("code-map: another indexer is running (live heartbeat) — try again later");

  let store: CodeMapStore | null = null;
  let full = Boolean(opts.full);
  try {
    if (!full) {
      store = await openStore(instanceRoot);
      if (store.needsRebuildForVersion()) {
        // schema/extractor version changed: escalate to a full all-targets
        // rebuild in a fresh generation — never reset the active DB in place.
        log(`index version changed (want v${String(CODE_MAP_VERSION)}) — full rebuild of all targets`);
        store.close();
        store = null;
        full = true;
        targets = allTargets;
      }
    }
    if (!store) store = await createStagingGeneration(instanceRoot);
    const projects: ProjectSummary[] = [];
    for (const target of targets) {
      projects.push(await indexProject(store, instanceRoot, target, full, log));
    }
    if (full) {
      store.activate(); // close + rename + pointer swap + GC
    } else {
      store.close();
      gcGenerations(indexDirOf(instanceRoot));
    }
    const summary: IndexSummary = { full, generation: store.gen, projects, ms: Date.now() - t0 };
    appendRunLog(instanceRoot, opts.solution ?? null, summary);
    return summary;
  } catch (e) {
    try {
      store?.close();
    } catch {
      /* already closed */
    }
    throw e;
  } finally {
    lock.release();
  }
}

async function indexProject(store: CodeMapStore, instanceRoot: string, target: CodeMapTarget, full: boolean, log: (l: string) => void): Promise<ProjectSummary> {
  const db = store.db;
  const rootAbs = targetRootAbs(instanceRoot, target);
  const { files: scanned, truncated, viaGit } = listTargetFiles(rootAbs, target);
  log(`[${target.solution}] scan: ${scanned.length} files (${viaGit ? "git" : "walk"}${truncated ? ", TRUNCATED at budget cap" : ""})`);

  // project row — config_hash covers target options AND the resolve config
  // (tsconfig aliases / package names / PSR-4 / py roots): editing tsconfig or
  // composer.json re-resolves the whole project on the next incremental run
  const vcs = gitHead(rootAbs);
  const rcfg = loadResolveConfig(rootAbs);
  const cfgHash = configHash(target) + ":" + rcfg.hash;
  const prevCfg = (db.prepare(`SELECT config_hash FROM projects WHERE solution = ? AND root = ?`).get(target.solution, target.root) as { config_hash: string } | undefined)?.config_hash;
  const cfgChanged = !full && prevCfg !== undefined && prevCfg !== cfgHash;
  if (cfgChanged) log(`[${target.solution}] resolve config changed — re-resolving the whole project`);
  // the NEW config_hash is recorded only WITH the re-resolution results (inside
  // the batch transaction below) — writing it up front would let a crash strand
  // the old resolution under the new hash, silently skipping the re-resolve
  // forever (Codex P1b #1). The upsert here keeps the stored hash on conflict.
  db.prepare(
    `INSERT INTO projects (solution, root, vcs_head, dirty, config_hash, indexed_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(solution, root) DO UPDATE SET vcs_head = excluded.vcs_head, dirty = excluded.dirty`,
  ).run(target.solution, target.root, vcs.head, vcs.dirty ? 1 : 0, cfgHash, nowIso());
  const projectId = (db.prepare(`SELECT id FROM projects WHERE solution = ? AND root = ?`).get(target.solution, target.root) as { id: number }).id;

  // manifest diff
  const dbFiles = new Map<string, DbFileRow>();
  for (const row of db.prepare(`SELECT id, path_key, size, mtime, hash FROM files WHERE project_id = ?`).all(projectId) as DbFileRow[]) {
    dbFiles.set(row.path_key, row);
  }
  const scannedKeys = new Set(scanned.map((f) => f.key));
  const deletedIds: number[] = [];
  for (const [key, row] of dbFiles) {
    if (!scannedKeys.has(key)) deletedIds.push(row.id);
  }
  const toParse: Array<{ f: ScannedFile; oldId: number | null }> = [];
  for (const f of scanned) {
    const prev = dbFiles.get(f.key);
    if (!prev) {
      toParse.push({ f, oldId: null });
    } else if (prev.size !== f.size || prev.mtime !== f.mtime) {
      toParse.push({ f, oldId: prev.id }); // hash confirms later (probably-changed)
    }
  }

  // parse phase (outside the write transaction; extraction results are compact)
  interface ParsedFile {
    f: ScannedFile;
    oldId: number | null;
    hash: string;
    status: "ok" | "partial" | "skipped";
    errors: number;
    ex: ExtractResult | null;
  }
  const parsed: ParsedFile[] = [];
  let unchangedAfterHash = 0;
  for (const item of toParse) {
    const read = readFileVerified(join(rootAbs, item.f.relPath));
    if (!read) continue; // vanished mid-scan — next run picks it up
    const prev = item.oldId !== null ? dbFiles.get(item.f.key) : null;
    if (prev && prev.hash === read.hash) {
      // content identical (e.g. git checkout touched mtime) — refresh stat only
      db.prepare(`UPDATE files SET size = ?, mtime = ? WHERE id = ?`).run(read.size, read.mtime, prev.id);
      unchangedAfterHash++;
      continue;
    }
    if (isMinifiedContent(read.content)) {
      parsed.push({ f: item.f, oldId: item.oldId, hash: read.hash, status: "skipped", errors: 0, ex: null });
      continue;
    }
    const parser = await parserFor(item.f.lang);
    const tree = parser.parse(read.content);
    if (!tree) {
      parsed.push({ f: item.f, oldId: item.oldId, hash: read.hash, status: "skipped", errors: 0, ex: null });
      continue;
    }
    let ex: ExtractResult | null = null;
    try {
      ex = extract(tree.rootNode, item.f.lang);
    } catch (e) {
      // ONLY pathological-nesting stack overflows are survivable-by-skip; any
      // other extractor error is a bug that must surface, not hide as
      // 'skipped' (Codex round-2 B5).
      if (!(e instanceof RangeError)) {
        tree.delete();
        throw e;
      }
      ex = null;
    }
    tree.delete();
    if (!ex) {
      parsed.push({ f: item.f, oldId: item.oldId, hash: read.hash, status: "skipped", errors: 1, ex: null });
      continue;
    }
    parsed.push({ f: item.f, oldId: item.oldId, hash: read.hash, status: ex.errorCount > 0 ? "partial" : "ok", errors: ex.errorCount, ex });
  }
  log(`[${target.solution}] parse: ${parsed.length} changed (${unchangedAfterHash} mtime-only), ${deletedIds.length} deleted`);

  // cfgChanged bypasses the no-op shortcut: a tsconfig/composer edit changes
  // ZERO source files yet must re-resolve every import and re-grade every edge
  if (!parsed.length && !deletedIds.length && !full && !cfgChanged) {
    const stats = edgeStats(db, projectId);
    return {
      solution: target.solution, files: scanned.length, parsed: 0, skipped: 0, deleted: 0,
      symbols: stats.symbols, edges: stats.edges, unresolvedPct: stats.unresolvedPct, actionablePct: stats.actionablePct,
      truncated, fixpointConverged: true,
    };
  }

  // ── single-transaction batch apply ──────────────────────────────────────────
  const grammarProvenance = "rr@1 " + Object.entries(grammarVersions()).map(([k, v]) => `${k}@${v}`).join(" ");
  db.exec("BEGIN IMMEDIATE");
  let fixpointConverged = true;
  try {
    const replacedIds = parsed.filter((p) => p.oldId !== null).map((p) => p.oldId as number);
    const goneIds = [...deletedIds, ...replacedIds];

    // B3: capture the dirty evidence BEFORE deleting it — including a snapshot
    // of the project's effective exports, whose post-recompute DIFF catches
    // alias/wildcard reexport shifts that raw definition names miss (Codex:
    // `export {foo as bar}` — foo changes, bar edges must re-grade).
    db.exec(`CREATE TEMP TABLE IF NOT EXISTS ee_before (file_id INTEGER, name TEXT, symbol_id INTEGER)`);
    db.exec(`DELETE FROM ee_before`);
    db.prepare(
      `INSERT INTO ee_before SELECT ee.file_id, ee.name, ee.symbol_id FROM effective_exports ee
       JOIN files f ON f.id = ee.file_id WHERE f.project_id = ?`,
    ).run(projectId);
    const dirtyNames = new Set<string>();
    const dirtyImporterIds = new Set<number>();
    if (goneIds.length) {
      const idList = goneIds.join(",");
      for (const r of db.prepare(`SELECT DISTINCT name FROM symbols WHERE file_id IN (${idList})`).all() as Array<{ name: string }>) {
        dirtyNames.add(r.name);
      }
      for (const r of db.prepare(`SELECT DISTINCT file_id FROM imports WHERE resolved_file_id IN (${idList})`).all() as Array<{ file_id: number }>) {
        dirtyImporterIds.add(r.file_id);
      }
    }

    // apply deletes (cascades symbols/imports/edges of those files; edges FROM
    // other files pointing at deleted symbols become dst NULL via FK — caught by
    // the `nulled` scope below).
    if (goneIds.length) db.prepare(`DELETE FROM files WHERE id IN (${goneIds.join(",")})`).run();

    // insert files + rows
    const insFile = db.prepare(
      `INSERT INTO files (project_id, path, path_key, lang, hash, size, mtime, parse_status, parse_errors, parsed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insSym = db.prepare(
      `INSERT INTO symbols (file_id, name, qualified_name, kind, start_byte, end_byte, line, col, end_line, exported, signature, doc, container_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insImp = db.prepare(
      `INSERT INTO imports (file_id, kind, module_specifier, imported_name, local_alias, exported_name, line, candidate_path, resolved_file_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    );
    db.exec(`DROP TABLE IF EXISTS staging_edges`); // schema may differ from an older session's temp table
    db.exec(`CREATE TEMP TABLE staging_edges (
      file_id INTEGER, kind TEXT, src_symbol_id INTEGER, line INTEGER, col INTEGER, byte INTEGER,
      dst_name TEXT, receiver TEXT, receiver_type TEXT, provenance TEXT)`);
    const insStage = db.prepare(
      `INSERT INTO staging_edges (file_id, kind, src_symbol_id, line, col, byte, dst_name, receiver, receiver_type, provenance) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const newFileIds: number[] = [];
    const newFileBaseKeys: string[] = [];
    let symbolCount = 0;
    for (const p of parsed) {
      const fileId = Number(
        insFile.run(projectId, p.f.relPath, p.f.key, p.f.lang, p.hash, p.f.size, p.f.mtime, p.status, p.errors, nowIso()).lastInsertRowid,
      );
      newFileIds.push(fileId);
      if (p.oldId === null) {
        // every shape an importer's stored candidate_path might have used for
        // this new file: raw key, extension-stripped, dir form of index/__init__
        const stripped = p.f.key.replace(/\.(ts|tsx|mts|cts|js|mjs|cjs|jsx|py|php)$/, "");
        newFileBaseKeys.push(p.f.key);
        if (stripped !== p.f.key) newFileBaseKeys.push(stripped);
        if (stripped.endsWith("/index")) newFileBaseKeys.push(stripped.slice(0, -"/index".length));
        if (stripped.endsWith("/__init__")) newFileBaseKeys.push(stripped.slice(0, -"/__init__".length));
      }
      if (!p.ex) continue;

      // symbols first (container mapping by array index), qualified names from the chain
      const symDbIds: number[] = [];
      for (const s of p.ex.symbols) {
        const containerDbId = s.containerIdx >= 0 ? symDbIds[s.containerIdx] : null;
        const qparts: string[] = [s.name];
        for (let c = s.containerIdx; c >= 0; c = p.ex.symbols[c].containerIdx) qparts.unshift(p.ex.symbols[c].name);
        const id = Number(
          insSym.run(fileId, s.name, qparts.join("."), s.kind, s.startByte, s.endByte, s.line, s.col, s.endLine, s.exported ? 1 : 0, s.signature, s.doc, containerDbId).lastInsertRowid,
        );
        symDbIds.push(id);
        symbolCount++;
      }
      for (const imp of p.ex.imports) {
        insImp.run(fileId, imp.kind, imp.moduleSpecifier, imp.importedName, imp.localAlias, imp.exportedName, imp.line, null);
      }
      for (const e of p.ex.edges) {
        insStage.run(fileId, e.kind, e.containerIdx >= 0 ? symDbIds[e.containerIdx] : null, e.line, e.col, e.byte, e.name, e.receiver, e.receiverType, e.provenance);
      }
    }

    // dirtyNames = names captured from deleted/replaced files (pre-delete, above)
    // UNION names the new content defines/exports.
    for (const p of parsed) {
      if (!p.ex) continue;
      for (const s of p.ex.symbols) dirtyNames.add(s.name);
      for (const imp of p.ex.imports) if (imp.exportedName) dirtyNames.add(imp.exportedName);
    }

    // reference-edge volume control: calls always; references only when the name
    // exists as a project symbol OR as one of the file's import aliases.
    db.prepare(
      `INSERT INTO edges (project_id, kind, src_file_id, src_symbol_id, src_line, src_col, src_byte, dst_name, receiver, receiver_type, dst_symbol_id, dst_file_id, resolution, resolution_reason, candidates, provenance)
       SELECT ?, se.kind, se.file_id, se.src_symbol_id, se.line, se.col, se.byte, se.dst_name, se.receiver, se.receiver_type, NULL, NULL, 'unresolved', 'pending', 0, se.provenance || ' ' || ?
       FROM staging_edges se
       WHERE se.kind = 'call'
          OR EXISTS (SELECT 1 FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.project_id = ? AND s.name = se.dst_name)
          OR EXISTS (SELECT 1 FROM imports i WHERE i.file_id = se.file_id AND i.local_alias = se.dst_name)`,
    ).run(projectId, grammarProvenance, projectId);
    db.exec(`DELETE FROM staging_edges`);

    // B3.4: a NEW file may satisfy imports that previously failed to resolve —
    // or OUTRANK an already-resolved candidate (foo.ts arriving next to
    // foo/index.ts), so ALREADY-resolved imports re-resolve too (round-2 B3).
    if (newFileBaseKeys.length) {
      const q = db.prepare(`SELECT DISTINCT i.file_id FROM imports i JOIN files f ON f.id = i.file_id WHERE f.project_id = ? AND i.candidate_path = ?`);
      for (const base of newFileBaseKeys) {
        for (const r of q.all(projectId, base) as Array<{ file_id: number }>) dirtyImporterIds.add(r.file_id);
      }
      // candidate_path stores only the FIRST (highest-priority) candidate, so
      // a new file satisfying a LOWER-priority alias target / index fallback
      // would be missed — for UNRESOLVED imports and for RESOLVED multi-
      // candidate (non-relative) imports, whose current answer a new file can
      // OUTRANK, re-resolve the importer (Codex P1b rounds 1 #2 / 2 #1).
      // Relative imports keep the precise candidate_path hook above.
      for (const r of db
        .prepare(
          `SELECT DISTINCT i.file_id FROM imports i JOIN files f ON f.id = i.file_id
           WHERE f.project_id = ? AND i.module_specifier IS NOT NULL
             AND (i.resolved_file_id IS NULL
                  OR (i.module_specifier NOT LIKE './%' AND i.module_specifier NOT LIKE '../%'))`,
        )
        .all(projectId) as Array<{ file_id: number }>) {
        dirtyImporterIds.add(r.file_id);
      }
    }

    // resolution passes (order per design §4.6); a changed resolve config
    // re-resolves EVERY import and re-grades EVERY edge of the project
    const importScope = full || cfgChanged ? null : [...new Set([...newFileIds, ...dirtyImporterIds])];
    resolveImports(store, projectId, importScope && importScope.length ? importScope : full || cfgChanged ? null : newFileIds, rcfg);
    const fp = computeEffectiveExports(store, projectId);
    fixpointConverged = fp.converged;
    if (!full) {
      // effective-export DIFF -> names whose visibility changed (alias/wildcard
      // shifts included), then expand each through import aliases so edges that
      // used a different LOCAL name are re-graded too (design §4.5 alias chain).
      db.exec(`CREATE TEMP TABLE IF NOT EXISTS ee_changed (name TEXT PRIMARY KEY) WITHOUT ROWID`);
      db.exec(`DELETE FROM ee_changed`);
      db.prepare(
        `INSERT OR IGNORE INTO ee_changed (name)
         SELECT name FROM (
           SELECT file_id, name, symbol_id FROM ee_before
           EXCEPT
           SELECT ee.file_id, ee.name, ee.symbol_id FROM effective_exports ee JOIN files f ON f.id = ee.file_id WHERE f.project_id = ?1
         )
         UNION
         SELECT name FROM (
           SELECT ee.file_id, ee.name, ee.symbol_id FROM effective_exports ee JOIN files f ON f.id = ee.file_id WHERE f.project_id = ?1
           EXCEPT
           SELECT file_id, name, symbol_id FROM ee_before
         )`,
      ).run(projectId);
      for (const r of db.prepare(`SELECT name FROM ee_changed`).all() as Array<{ name: string }>) dirtyNames.add(r.name);
      for (const r of db
        .prepare(
          `SELECT DISTINCT i.local_alias AS a FROM imports i JOIN files f ON f.id = i.file_id
           WHERE f.project_id = ? AND i.local_alias IS NOT NULL AND i.imported_name IN (SELECT name FROM ee_changed)`,
        )
        .all(projectId) as Array<{ a: string }>) {
        dirtyNames.add(r.a);
      }
    }
    // Importer files whose bindings were re-resolved need their edges re-graded
    // even when ee_changed is empty — e.g. the module now resolves but lacks the
    // name: module-unresolved must become name-not-exported (round-2 B4).
    const edgeFileScope = [...new Set([...newFileIds, ...dirtyImporterIds])];
    resolveEdges(store, projectId, full || cfgChanged ? null : { fileIds: edgeFileScope, names: [...dirtyNames], nulled: true });

    db.prepare(`UPDATE projects SET indexed_at = ?, config_hash = ? WHERE id = ?`).run(nowIso(), cfgHash, projectId);
    db.exec("COMMIT");
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* txn already gone */
    }
    throw e;
  }

  const stats = edgeStats(db, projectId);
  return {
    solution: target.solution,
    files: scanned.length,
    parsed: parsed.length,
    skipped: parsed.filter((p) => p.status === "skipped").length,
    deleted: deletedIds.length,
    symbols: stats.symbols,
    edges: stats.edges,
    unresolvedPct: stats.unresolvedPct,
    actionablePct: stats.actionablePct,
    truncated,
    fixpointConverged,
  };
}

/** Run history — one JSON line per index run, DELIBERATELY OUTSIDE the sqlite:
 *  the index is a disposable derivative (full rebuilds swap to a fresh
 *  generation file), while run history is a LOG that must survive rebuilds.
 *  Best-effort: a failed append never fails the index. Capped by rewrite. */
const RUNS_FILE = "code-map.runs.jsonl";
const RUNS_KEEP = 200;
function appendRunLog(instanceRoot: string, solution: string | null, s: IndexSummary): void {
  try {
    const path = join(indexDirOf(instanceRoot), RUNS_FILE);
    const line = JSON.stringify({
      at: nowIso(),
      full: s.full,
      solution,
      ms: s.ms,
      generation: s.generation,
      projects: s.projects.map((p) => ({
        solution: p.solution, files: p.files, parsed: p.parsed, deleted: p.deleted,
        symbols: p.symbols, edges: p.edges, actionablePct: p.actionablePct,
      })),
    });
    appendFileSync(path, line + "\n", "utf8");
    // cap: rewrite keeping the newest RUNS_KEEP lines once the file grows past ~2×
    try {
      if (statSync(path).size > 512 * 1024) {
        const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
        if (lines.length > RUNS_KEEP) writeFileSync(path, lines.slice(-RUNS_KEEP).join("\n") + "\n", "utf8");
      }
    } catch { /* cap is best-effort too */ }
  } catch {
    /* history must never break indexing */
  }
}

function edgeStats(db: CodeMapStore["db"], projectId: number): { symbols: number; edges: number; unresolvedPct: number; actionablePct: number } {
  const symbols = (db.prepare(`SELECT COUNT(*) AS n FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.project_id = ?`).get(projectId) as { n: number }).n;
  const edges = (db.prepare(`SELECT COUNT(*) AS n FROM edges WHERE project_id = ?`).get(projectId) as { n: number }).n;
  const unresolved = (db.prepare(`SELECT COUNT(*) AS n FROM edges WHERE project_id = ? AND resolution = 'unresolved'`).get(projectId) as { n: number }).n;
  // actionable = a human/agent could actually fix or disambiguate these:
  // ambiguous candidates, broken relative imports, genuine unknowns. External
  // platform/package surface, local callbacks and needs-type receivers are
  // out of static v1 scope BY DESIGN and would only inflate the number.
  const actionable = (db.prepare(
    `SELECT COUNT(*) AS n FROM edges WHERE project_id = ? AND resolution = 'unresolved'
       AND (resolution_reason LIKE 'ambiguous%' OR resolution_reason IN ('module-unresolved','name-not-exported','no-candidate'))`,
  ).get(projectId) as { n: number }).n;
  return {
    symbols,
    edges,
    unresolvedPct: edges ? Math.round((unresolved / edges) * 1000) / 10 : 0,
    actionablePct: edges ? Math.round((actionable / edges) * 1000) / 10 : 0,
  };
}
