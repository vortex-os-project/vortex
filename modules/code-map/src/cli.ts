// CLI: `code-map <index|find|callers|callees|refs|impact|status|add-target|export>`
//
// Output contract (design §6): every answer carries file:line + the resolution
// grade; inferred/unresolved answers carry the reason and candidate count so the
// agent can relay them as "likely/candidate", never as fact. Multi-SELECT reads
// run inside one read transaction (consistent snapshot under WAL).

import { writeFileSync, statSync, readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  openStore,
  CODE_MAP_VERSION,
  deleteProjectRows,
  projectFootprint,
  type CodeMapStore,
  type ProjectFootprint,
} from "./store.js";
import { runIndex } from "./indexer.js";
import { addTarget, removeTarget, loadTargets, targetRootAbs, gitHead } from "./scan.js";

type Out = (line: string) => void;

/** Analyzer (package) version — part of every artifact's reproducibility stamp. */
function analyzerVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

/** Cross-file resolution maturity per language (mirrors resolve.ts moduleCandidates).
 *  Queries print these so an empty/thin answer is never mistaken for "no callers" —
 *  in these languages the graph is structurally under-connected in v1. */
const CROSSFILE_GAP: Record<string, string> = {
  php: "php: cross-file resolution covers require/include paths only (namespace `use` needs autoloader mapping — v2); cross-file callers/impact are under-reported",
  java: "java: cross-file resolution is not implemented in v1 (package-based imports — v2); cross-file callers/impact are structurally under-reported",
  go: "go: cross-file resolution is not implemented in v1 (package-based imports — v2); cross-file callers/impact are structurally under-reported",
};

/** Empty-index hint: distinguishes "no such symbol" from "nothing was analyzed". */
function emptyIndexHint(store: CodeMapStore): string | null {
  const n = (store.db.prepare(`SELECT COUNT(*) AS n FROM files`).get() as { n: number }).n;
  return n === 0 ? "note: the index is EMPTY — register a target with `code-map add-target <root>` then `code-map index`" : null;
}

/** Analysis-blind-spot notes for a located symbol: language gaps + method
 *  receiver blindness. "No rows" without these notes would read as evidence.
 *  DB-only — safe inside a read transaction. */
function coverageNotes(store: CodeMapStore, sym: SymbolRow): string[] {
  const notes: string[] = [];
  const lang = (store.db.prepare(`SELECT lang FROM files WHERE id = ?`).get(sym.file_id) as { lang: string } | undefined)?.lang;
  if (lang && CROSSFILE_GAP[lang]) notes.push(`note: ${CROSSFILE_GAP[lang]}`);
  if (sym.kind === "method") {
    // Project-scoped on purpose: common method names (run/get/close) exist in
    // every indexed repo, and a cross-project count is not a candidate set
    // (Codex round-1 #5). The project_id prefix also matches idx_edges_dstname.
    const n = (
      store.db
        .prepare(
          `SELECT COUNT(*) AS n FROM edges WHERE project_id = (SELECT project_id FROM files WHERE id = ?)
           AND dst_name = ? AND kind = 'call' AND resolution = 'unresolved'
           AND resolution_reason IN ('receiver-unknown','method-not-found','no-containing-class','typed-method-not-found')`,
        )
        .get(sym.file_id, sym.name) as { n: number }
    ).n;
    notes.push(
      `note: '${sym.name}' is a METHOD — declared-type receivers resolve, but UNTYPED receivers and inherited methods do not — ` +
        (n > 0
          ? `${n} unresolved receiver call site(s) of this name exist in this project and MAY belong here (\`code-map refs ${sym.name}\`)`
          : `an empty caller list here is weak evidence, not proof of no callers`),
    );
  }
  return notes;
}

// ── freshness (verified against the repo's CURRENT state, honestly bounded) ──────

export type WorkingTree = "clean" | "dirty-now" | "dirty-at-index" | "dirty-both" | "unknown";
export interface Freshness {
  /** true = repo head moved since indexing; null = unverifiable (non-git / git failed). */
  headStale: boolean | null;
  workingTree: WorkingTree;
  verdict: "verified" | "stale" | "working-tree-ahead" | "index-from-uncommitted" | "unverifiable";
}

/** Pure verdict — exported for the verify suite. A boolean dirty flag cannot
 *  prove two dirty working trees equal, so dirty-both is UNVERIFIABLE, never
 *  "verified" (Codex round-1 #2: stale=false must not overclaim). */
export function freshnessVerdict(
  indexedHead: string | null,
  dirtyAtIndex: boolean,
  currentHead: string | null,
  currentDirty: boolean | null,
): Freshness {
  const headStale = indexedHead && currentHead ? indexedHead !== currentHead : null;
  const workingTree: WorkingTree =
    currentDirty == null ? "unknown"
    : dirtyAtIndex && currentDirty ? "dirty-both"
    : dirtyAtIndex ? "dirty-at-index"
    : currentDirty ? "dirty-now"
    : "clean";
  let verdict: Freshness["verdict"];
  if (headStale === null) verdict = "unverifiable";
  else if (headStale) verdict = "stale";
  else if (workingTree === "clean") verdict = "verified";
  else if (workingTree === "dirty-now") verdict = "working-tree-ahead";
  else if (workingTree === "dirty-at-index") verdict = "index-from-uncommitted";
  else verdict = "unverifiable"; // dirty-both / unknown
  return { headStale, workingTree, verdict };
}

function freshnessHuman(f: Freshness, indexedHead: string | null, currentHead: string | null): string {
  const ih = indexedHead?.slice(0, 8);
  const ch = currentHead?.slice(0, 8);
  switch (f.verdict) {
    case "stale":
      return `freshness: STALE — indexed ${ih}, repo now at ${ch} — run \`code-map index\``;
    case "verified":
      return `freshness: verified current (head ${ch}, clean)`;
    case "working-tree-ahead":
      return `freshness: head matches (${ch}) but the repo has uncommitted changes the index has not seen — run \`code-map index\``;
    case "index-from-uncommitted":
      return `freshness: head matches (${ch}) but the index was built from uncommitted changes that are gone now — run \`code-map index\``;
    default:
      return `freshness: unverifiable (non-git root, git unavailable, or both trees dirty) — re-run \`code-map index\` for current-state answers`;
  }
}

interface ProjectVcs {
  solution: string;
  root: string;
  vcs_head: string | null;
  dirty: number;
}

/** DB-only project lookup for a file — call INSIDE the read transaction. */
function projectVcsOf(store: CodeMapStore, fileId: number): ProjectVcs | null {
  return (
    (store.db
      .prepare(`SELECT p.solution, p.root, p.vcs_head, p.dirty FROM projects p JOIN files f ON f.project_id = p.id WHERE f.id = ?`)
      .get(fileId) as ProjectVcs | undefined) ?? null
  );
}

/** Distinct project contexts for a result set's files — DB-only, inside txn.
 *  Capped: a multi-project answer gets one freshness line per project, max 3. */
function projectVcsOfFiles(store: CodeMapStore, fileIds: number[]): ProjectVcs[] {
  const seen = new Set<string>();
  const list: ProjectVcs[] = [];
  for (const id of fileIds) {
    const ctx = projectVcsOf(store, id);
    if (ctx && !seen.has(ctx.root)) {
      seen.add(ctx.root);
      list.push(ctx);
      if (list.length >= 3) break;
    }
  }
  return list;
}

/** Git check + note — call OUTSIDE the transaction (gitHead can take seconds;
 *  holding a read snapshot that long delays WAL checkpoints — Codex round-1 #1).
 *  Emits on EVERY located result — including "unverifiable", which must never
 *  be silent (round-1 #3 / round-2 #1). A null ctx means the query located no
 *  symbol at all (its own message already printed) — the only silent case;
 *  a located file always has a project row (FK integrity). */
function emitFreshnessNote(ctx: ProjectVcs | null, out: Out, indent: string, label = false): void {
  if (!ctx) return;
  let currentHead: string | null = null;
  let currentDirty: boolean | null = null;
  try {
    const now = gitHead(ctx.root);
    currentHead = now.head;
    currentDirty = now.head ? now.dirty : null;
  } catch {
    /* fall through to unverifiable */
  }
  const f = freshnessVerdict(ctx.vcs_head, !!ctx.dirty, currentHead, currentDirty);
  out(`${indent}note: ${label ? `[${ctx.solution}] ` : ""}${freshnessHuman(f, ctx.vcs_head, currentHead)}`);
}

interface SymbolRow {
  id: number;
  name: string;
  qualified_name: string | null;
  kind: string;
  line: number;
  end_line: number;
  exported: number;
  signature: string | null;
  path: string;
  solution: string;
  file_id: number;
}

function findSymbols(store: CodeMapStore, arg: string): SymbolRow[] {
  const db = store.db;
  const base =
    `SELECT s.id, s.name, s.qualified_name, s.kind, s.line, s.end_line, s.exported, s.signature, f.path, f.id AS file_id, p.solution
     FROM symbols s JOIN files f ON f.id = s.file_id JOIN projects p ON p.id = f.project_id`;
  const m = /^(.+):(\d+)$/.exec(arg);
  if (m) {
    const [, pathPart, lineStr] = m;
    const line = Number(lineStr);
    return db
      .prepare(`${base} WHERE f.path_key LIKE ? AND s.line <= ? AND s.end_line >= ? ORDER BY (s.end_line - s.line) ASC LIMIT 5`)
      .all(`%${pathPart.replace(/\\/g, "/").toLowerCase()}`, line, line) as SymbolRow[];
  }
  return db.prepare(`${base} WHERE s.name = ? OR s.qualified_name = ? ORDER BY s.exported DESC, f.path LIMIT 50`).all(arg, arg) as SymbolRow[];
}

function fmtSym(s: SymbolRow): string {
  return `${s.qualified_name ?? s.name} [${s.kind}${s.exported ? ", exported" : ""}] ${s.solution}:${s.path}:${s.line}` + (s.signature ? ` — ${s.signature}` : "");
}

function requireOneSymbol(store: CodeMapStore, arg: string, out: Out): SymbolRow | null {
  const syms = findSymbols(store, arg);
  if (!syms.length) {
    out(`no symbol found for '${arg}' — try \`code-map find <name>\` or check \`code-map status\``);
    const empty = emptyIndexHint(store);
    if (empty) out(empty);
    return null;
  }
  if (syms.length > 1 && !/:\d+$/.test(arg)) {
    out(`'${arg}' is ambiguous (${syms.length} definitions) — qualify with file:line:`);
    for (const s of syms) out(`  ${fmtSym(s)}`);
    return null;
  }
  return syms[0];
}

function gradeNote(resolution: string, reason: string, candidates: number): string {
  if (resolution === "resolved") return "";
  return ` [${resolution}: ${reason}${candidates ? `, candidates=${candidates}` : ""}]`;
}

function readTxn<T>(store: CodeMapStore, fn: () => T): T {
  store.db.exec("BEGIN");
  try {
    return fn();
  } finally {
    store.db.exec("COMMIT");
  }
}

// ── commands ─────────────────────────────────────────────────────────────────────

async function cmdFind(store: CodeMapStore, name: string, out: Out): Promise<void> {
  const ctxs = readTxn(store, (): ProjectVcs[] => {
    const syms = findSymbols(store, name);
    if (!syms.length) {
      out(`no symbol named '${name}' in the index`);
      const empty = emptyIndexHint(store);
      if (empty) out(empty);
      return [];
    }
    for (const s of syms) out(fmtSym(s));
    return projectVcsOfFiles(store, syms.map((s) => s.file_id));
  });
  for (const c of ctxs) emitFreshnessNote(c, out, "", ctxs.length > 1);
}

async function cmdCallers(store: CodeMapStore, arg: string, out: Out): Promise<void> {
  const freshCtx = readTxn(store, (): ProjectVcs | null => {
    const sym = requireOneSymbol(store, arg, out);
    if (!sym) return null;
    out(`callers of ${fmtSym(sym)}`);
    const rows = store.db
      .prepare(
        `SELECT e.kind, e.src_line, e.resolution, e.resolution_reason, e.candidates, f.path, p.solution,
                (SELECT COALESCE(s2.qualified_name, s2.name) FROM symbols s2 WHERE s2.id = e.src_symbol_id) AS via
         FROM edges e JOIN files f ON f.id = e.src_file_id JOIN projects p ON p.id = e.project_id
         WHERE e.dst_symbol_id = ? AND e.kind = 'call' ORDER BY f.path, e.src_line LIMIT 500`,
      )
      .all(sym.id) as Array<{ kind: string; src_line: number; resolution: string; resolution_reason: string; candidates: number; path: string; solution: string; via: string | null }>;
    for (const r of rows) {
      out(`  ${r.solution}:${r.path}:${r.src_line}${r.via ? ` in ${r.via}` : ""}${gradeNote(r.resolution, r.resolution_reason, r.candidates)}`);
    }
    // honest tail: same-name call sites the resolver could NOT pin to this symbol
    const loose = store.db
      .prepare(
        `SELECT COUNT(*) AS n FROM edges e WHERE e.dst_name = ? AND e.kind = 'call' AND (e.dst_symbol_id IS NULL OR e.dst_symbol_id != ?)`,
      )
      .get(sym.name, sym.id) as { n: number };
    if (loose.n > 0) out(`  (+${loose.n} same-name call sites not attributed to this symbol — \`code-map refs ${sym.name}\` lists them with grades)`);
    if (!rows.length && loose.n === 0) out(`  (none in the index)`);
    for (const n of coverageNotes(store, sym)) out(`  ${n}`);
    return projectVcsOf(store, sym.file_id);
  });
  emitFreshnessNote(freshCtx, out, "  ");
}

async function cmdCallees(store: CodeMapStore, arg: string, out: Out): Promise<void> {
  const freshCtx = readTxn(store, (): ProjectVcs | null => {
    const sym = requireOneSymbol(store, arg, out);
    if (!sym) return null;
    out(`callees of ${fmtSym(sym)}`);
    const rows = store.db
      .prepare(
        `SELECT e.dst_name, e.receiver, e.src_line, e.resolution, e.resolution_reason, e.candidates,
                (SELECT f2.path FROM files f2 WHERE f2.id = e.dst_file_id) AS dst_path,
                (SELECT s2.line FROM symbols s2 WHERE s2.id = e.dst_symbol_id) AS dst_line
         FROM edges e
         WHERE e.kind = 'call' AND e.src_symbol_id IN (SELECT id FROM symbols WHERE id = ? OR container_id = ?)
         ORDER BY e.src_line LIMIT 500`,
      )
      .all(sym.id, sym.id) as Array<{ dst_name: string; receiver: string | null; src_line: number; resolution: string; resolution_reason: string; candidates: number; dst_path: string | null; dst_line: number | null }>;
    if (!rows.length) out(`  (none in the index)`);
    for (const r of rows) {
      const target = r.dst_path ? ` -> ${r.dst_path}:${r.dst_line ?? "?"}` : "";
      out(`  L${r.src_line}: ${r.receiver ? r.receiver + "." : ""}${r.dst_name}${target}${gradeNote(r.resolution, r.resolution_reason, r.candidates)}`);
    }
    const lang = (store.db.prepare(`SELECT lang FROM files WHERE id = ?`).get(sym.file_id) as { lang: string } | undefined)?.lang;
    if (lang && CROSSFILE_GAP[lang]) out(`  note: ${CROSSFILE_GAP[lang]}`);
    return projectVcsOf(store, sym.file_id);
  });
  emitFreshnessNote(freshCtx, out, "  ");
}

async function cmdRefs(store: CodeMapStore, arg: string, out: Out): Promise<void> {
  const ctxs = readTxn(store, (): ProjectVcs[] => {
    const m = /^(.+):(\d+)$/.exec(arg);
    let name = arg;
    let symId: number | null = null;
    let pinnedFileId: number | null = null;
    if (m) {
      const sym = requireOneSymbol(store, arg, out);
      if (!sym) return [];
      name = sym.name;
      symId = sym.id;
      pinnedFileId = sym.file_id;
    }
    out(`references to '${name}'${symId ? " (pinned to file:line symbol; unpinned same-name rows included below)" : ""}`);
    const rows = store.db
      .prepare(
        `SELECT e.kind, e.src_line, e.src_file_id, e.receiver, e.resolution, e.resolution_reason, e.candidates, f.path, p.solution
         FROM edges e JOIN files f ON f.id = e.src_file_id JOIN projects p ON p.id = e.project_id
         WHERE e.dst_name = ? ${symId ? "" : ""} ORDER BY (e.resolution = 'resolved') DESC, f.path, e.src_line LIMIT 800`,
      )
      .all(name) as Array<{ kind: string; src_line: number; src_file_id: number; receiver: string | null; resolution: string; resolution_reason: string; candidates: number; path: string; solution: string }>;
    if (!rows.length) out(`  (none in the index)`);
    for (const r of rows) {
      out(`  [${r.kind}] ${r.solution}:${r.path}:${r.src_line}${r.receiver ? ` (${r.receiver}.)` : ""}${gradeNote(r.resolution, r.resolution_reason, r.candidates)}`);
    }
    // Freshness keys off the projects actually ANSWERING: the pinned symbol's
    // project FIRST, then each project among the returned rows — a pinned query
    // still lists same-name rows from other projects (round-3 #1). Deduped and
    // capped in the helper.
    const ids = pinnedFileId != null ? [pinnedFileId, ...rows.map((r) => r.src_file_id)] : rows.map((r) => r.src_file_id);
    return projectVcsOfFiles(store, ids);
  });
  for (const c of ctxs) emitFreshnessNote(c, out, "  ", ctxs.length > 1);
}

/** Where a symbol is actually used, and how much of that the index could NOT see.
 *
 *  Split out of cmdImpact because the two answers have different shapes: this one
 *  is site-level and precise (file:line you can jump to); the file-level hop
 *  expansion below it is a deliberately wider net. Printing them as one flat list
 *  is what made the old output read as "43 files, all equally suspicious".
 */
function reportSymbolUsage(store: CodeMapStore, sym: SymbolRow, out: Out): void {
  const db = store.db;
  const SITE_CAP = 400;
  const sites = db
    .prepare(
      // The declaration itself is recorded as a reference to itself; that is not a
      // USE and listing it makes the definition file look like a caller. Excluded by
      // exact position, so a recursive call elsewhere in the body still counts.
      `SELECT f.id AS file_id, f.path, e.src_line, e.kind, e.resolution
       FROM edges e JOIN files f ON f.id = e.src_file_id
       WHERE e.dst_symbol_id = ? AND e.resolution IN ('resolved','inferred')
         AND NOT (e.src_file_id = ? AND e.src_line = ?)
       ORDER BY f.path, e.src_line LIMIT ${SITE_CAP + 1}`,
    )
    .all(sym.id, sym.file_id, sym.line) as Array<{ file_id: number; path: string; src_line: number; kind: string; resolution: string }>;
  const truncated = sites.length > SITE_CAP;
  if (truncated) sites.length = SITE_CAP;

  const byFile = new Map<string, typeof sites>();
  for (const s of sites) {
    const key = String(s.path).replace(/\\/g, "/");
    if (!byFile.has(key)) byFile.set(key, []);
    byFile.get(key)!.push(s);
  }
  const ranked = [...byFile.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));

  out(`  confirmed use: ${sites.length} site(s) in ${byFile.size} file(s)${truncated ? ` (capped at ${SITE_CAP})` : ""}`);
  const SHOW = 12;
  for (const [path, ss] of ranked.slice(0, SHOW)) {
    const lines = ss.map((s) => s.src_line);
    const shown = lines.slice(0, 5).join(",") + (lines.length > 5 ? `,+${lines.length - 5}` : "");
    const kinds = [...new Set(ss.map((s) => s.kind))].join("/");
    const grades = [...new Set(ss.map((s) => s.resolution))].join("/");
    out(`    ${path}:${shown}  (${ss.length} ${kinds}, ${grades})`);
  }
  if (ranked.length > SHOW) out(`    …and ${ranked.length - SHOW} more file(s)`);

  // "areas touched" — first two path segments. Coarse on purpose: it answers
  // "which parts of the tree does this change reach" without pretending the
  // directory layout is the architecture.
  const areas = [...new Set([...byFile.keys()].map((p) => p.split("/").slice(0, 2).join("/")))].sort();
  if (areas.length) out(`  areas touched: ${areas.join(" · ")}`);

  // ── what the index could NOT see ────────────────────────────────────────────
  const projectId = (db.prepare(`SELECT project_id AS p FROM files WHERE id = ?`).get(sym.file_id) as { p: number }).p;
  const twins = db
    .prepare(
      `SELECT f.path, s.line FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE s.name = ? AND f.project_id = ? AND s.id <> ? ORDER BY f.path LIMIT 10`,
    )
    .all(sym.name, projectId, sym.id) as Array<{ path: string; line: number }>;
  const byName = db
    .prepare(
      `SELECT e.resolution_reason AS reason, COUNT(*) AS n, COUNT(DISTINCT e.src_file_id) AS files
       FROM edges e WHERE e.project_id = ? AND e.dst_name = ? AND e.resolution = 'unresolved'
       GROUP BY e.resolution_reason ORDER BY n DESC`,
    )
    .all(projectId, sym.name) as Array<{ reason: string; n: number; files: number }>;
  const reexports = (db.prepare(`SELECT COUNT(*) AS n FROM effective_exports WHERE symbol_id = ?`).get(sym.id) as { n: number }).n;
  const unknown = byName.reduce((a, r) => a + r.n, 0);

  out(`  blind spots:`);
  if (twins.length) {
    out(`    ${twins.length} other definition(s) named '${sym.name}' in this project — some unresolved sites below may belong to them:`);
    for (const t of twins) out(`      ${String(t.path).replace(/\\/g, "/")}:${t.line}`);
  }
  if (unknown) {
    out(`    ${unknown} call/reference site(s) named '${sym.name}' the index could not pin to any definition (${byName.reduce((a, r) => a + r.files, 0)} file(s)):`);
    for (const r of byName) out(`      ${r.reason}: ${r.n}`);
  }
  if (reexports > 1) out(`    re-exported through ${reexports - 1} other file(s) — importers may reach it under a different path`);
  if (!twins.length && !unknown && reexports <= 1) out(`    none detected for this symbol`);

  // The line that decides how the whole answer is read. An empty or short list
  // must never be taken for "nothing else is affected".
  if (unknown > 0 || truncated) {
    out(`  verdict: ${sites.length} confirmed / ${unknown} unknown — TREAT THIS AS A LOWER BOUND. Read the unknown sites before concluding.`);
  } else if (reexports > 1) {
    // Not a lower bound for THIS symbol's sites, but a caller reaching it through a
    // re-export barrel is easy to miss when grepping for the defining path.
    out(`  verdict: ${sites.length} confirmed / 0 unknown — complete for CALL and REFERENCE edges, but it is re-exported: importers may name it via the barrel, not this file.`);
  } else {
    out(`  verdict: ${sites.length} confirmed / 0 unknown — this list is likely complete for CALL and REFERENCE edges.`);
  }
}

async function cmdImpact(store: CodeMapStore, arg: string, out: Out): Promise<void> {
  const freshCtx = readTxn(store, (): ProjectVcs | null => {
    const db = store.db;
    // seed file set: a symbol arg starts from its resolved/inferred referrers.
    // seedOriginFileId is the file the QUERY is about (the symbol's own file /
    // the named file) — blind-spot and freshness notes key off it, never off
    // whichever referrer happened to come back first (Codex round-1 #4).
    let seedFiles = new Map<number, string>(); // id -> path
    let seedSym: SymbolRow | null = null;
    let seedOriginFileId: number;
    const m = /^(.+):(\d+)$/.exec(arg);
    const asSymbol = findSymbols(store, arg);
    const fileHit = db
      .prepare(`SELECT id, path FROM files WHERE path_key LIKE ? LIMIT 2`)
      .all(`%${arg.replace(/\\/g, "/").toLowerCase()}`) as Array<{ id: number; path: string }>;
    // An AMBIGUOUS symbol name must not fall through to the file branch. It used to:
    // `impact parseFrontmatter` (3 definitions) printed "no file matching
    // 'parseFrontmatter'", which reads as "not indexed" when the real answer is
    // "say which one". Route it to requireOneSymbol, whose message lists the choices.
    const asSymbolQuery = asSymbol.length === 1 || !!m || (asSymbol.length > 1 && fileHit.length !== 1);
    if (asSymbolQuery) {
      const sym = requireOneSymbol(store, arg, out);
      if (!sym) return null;
      seedSym = sym;
      seedOriginFileId = sym.file_id;
      out(`impact of ${fmtSym(sym)}`);
      // Precise, actionable part first; the file-level hops below are the wider net.
      reportSymbolUsage(store, sym, out);
      const direct = db
        .prepare(
          `SELECT DISTINCT e.src_file_id AS id, f.path FROM edges e JOIN files f ON f.id = e.src_file_id
           WHERE e.dst_symbol_id = ? AND e.resolution IN ('resolved','inferred') LIMIT 300`,
        )
        .all(sym.id) as Array<{ id: number; path: string }>;
      for (const d of direct) seedFiles.set(d.id, d.path);
      seedFiles.set(sym.file_id, sym.path);
      out(`  wider net — files reachable in 2 file-level hops (over-approximate):`);
    } else {
      if (fileHit.length !== 1) {
        out(
          fileHit.length
            ? `ambiguous file '${arg}' — be more specific`
            : `no symbol or file matching '${arg}' in the index — try \`code-map find <name>\``,
        );
        const empty = emptyIndexHint(store);
        if (empty) out(empty);
        return null;
      }
      out(`impact candidates for file ${fileHit[0].path}`);
      seedFiles.set(fileHit[0].id, fileHit[0].path);
      seedOriginFileId = fileHit[0].id;
    }

    // fixed 2-hop reverse expansion over BOTH adjacency sources (round-2 note):
    // imports.resolved_file_id -> importer, and edges.dst_file_id -> src file.
    const CAP = 200;
    const seen = new Set<number>(seedFiles.keys());
    let frontier = [...seedFiles.keys()];
    for (let hop = 1; hop <= 2 && frontier.length; hop++) {
      const list = frontier.join(",");
      const next = db
        .prepare(
          `SELECT DISTINCT f.id, f.path FROM (
             SELECT i.file_id AS id FROM imports i WHERE i.resolved_file_id IN (${list})
             UNION SELECT e.src_file_id AS id FROM edges e WHERE e.dst_file_id IN (${list})
           ) src JOIN files f ON f.id = src.id LIMIT ${CAP}`,
        )
        .all() as Array<{ id: number; path: string }>;
      frontier = [];
      for (const n of next) {
        if (seen.has(n.id)) continue;
        seen.add(n.id);
        frontier.push(n.id);
        out(`  hop${hop}: ${n.path} (file-level, over-approximate)`);
      }
      if (seen.size >= CAP) {
        out(`  (capped at ${CAP} files — narrow the query)`);
        break;
      }
    }
    out(`total candidate files: ${seen.size} (file-level hops are an over-approximation by design)`);
    // Blind-spot notes: over-approximate hops still UNDER-report when the SEED's
    // language has no cross-file candidates in v1, or the seed is a method —
    // emitted even when there are zero referrers (that empty result is exactly
    // the case that must not read as "no impact").
    const seedLang = (db.prepare(`SELECT lang FROM files WHERE id = ?`).get(seedOriginFileId) as { lang: string } | undefined)?.lang;
    if (seedLang && CROSSFILE_GAP[seedLang]) out(`note: ${CROSSFILE_GAP[seedLang]}`);
    if (seedSym?.kind === "method") for (const n of coverageNotes(store, seedSym).filter((s) => s.includes("METHOD"))) out(n);
    return projectVcsOf(store, seedOriginFileId);
  });
  emitFreshnessNote(freshCtx, out, "");
}

// ── shared status collection (status / status --json / export share one truth) ────

interface LangBuckets {
  lang: string;
  files: number;
  edges: number;
  ok: number;
  external: number;
  local: number;
  needsType: number;
  ambiguous: number;
  broken: number;
  unknown: number;
}

/** DB-derived project status — collected INSIDE the short read transaction. */
interface ProjectStatusDb {
  id: number;
  solution: string;
  root: string;
  indexedAt: string | null;
  indexedHead: string | null;
  dirtyAtIndex: boolean;
  files: number;
  symbols: number;
  edges: number;
  parseStatus: Record<string, number>;
  langs: LangBuckets[];
}


/** Reproducibility stamp shared by status --json and export — the minimum a
 *  reader needs to know WHICH code, WHICH analyzer and HOW complete (P0). */
function indexMeta(store: CodeMapStore): { schemaVersion: number; generation: number; codeMapVersion: number; analyzerVersion: string } {
  return { schemaVersion: 1, generation: store.gen, codeMapVersion: CODE_MAP_VERSION, analyzerVersion: analyzerVersion() };
}

/** DB-only collection — batched GROUP BY project_id queries (one pass per
 *  table, not 5 statements per project), run INSIDE the read transaction. */
function collectProjectsDb(store: CodeMapStore): ProjectStatusDb[] {
  const db = store.db;
  const projects = db.prepare(`SELECT id, solution, root, vcs_head, dirty, indexed_at FROM projects ORDER BY solution`).all() as Array<{
    id: number; solution: string; root: string; vcs_head: string | null; dirty: number; indexed_at: string | null;
  }>;
  const fileCounts = new Map<number, number>();
  const parseStatus = new Map<number, Record<string, number>>();
  for (const r of db.prepare(`SELECT project_id AS pid, parse_status AS s, COUNT(*) AS n FROM files GROUP BY project_id, parse_status`).all() as Array<{ pid: number; s: string; n: number }>) {
    fileCounts.set(r.pid, (fileCounts.get(r.pid) ?? 0) + r.n);
    const ps = parseStatus.get(r.pid) ?? {};
    ps[r.s] = r.n;
    parseStatus.set(r.pid, ps);
  }
  const symCounts = new Map<number, number>();
  for (const r of db.prepare(`SELECT f.project_id AS pid, COUNT(*) AS n FROM symbols s JOIN files f ON f.id = s.file_id GROUP BY f.project_id`).all() as Array<{ pid: number; n: number }>) {
    symCounts.set(r.pid, r.n);
  }
  const edgeCounts = new Map<number, number>();
  for (const r of db.prepare(`SELECT project_id AS pid, COUNT(*) AS n FROM edges GROUP BY project_id`).all() as Array<{ pid: number; n: number }>) {
    edgeCounts.set(r.pid, r.n);
  }
  // Category buckets over resolution_reason — "unresolved" alone conflates
  // failures with things no static v1 pass could or should resolve:
  //   ok         resolved + inferred
  //   external   platform/package surface (out of project scope by design)
  //   local      calls to function-local bindings (callbacks — unknowable)
  //   needs-type receiver calls needing type analysis (v2)
  //   ambiguous  several same-name candidates (needs qualification)
  //   broken     relative import that does not resolve / name not exported
  //   unknown    genuine no-candidate remainder
  const langRows = db
    .prepare(
      `SELECT f.project_id AS pid, f.lang, COUNT(DISTINCT f.id) AS files, COUNT(e.id) AS total,
              SUM(CASE WHEN e.resolution IN ('resolved','inferred') THEN 1 ELSE 0 END) AS ok,
              SUM(CASE WHEN e.resolution_reason IN ('external-module','global-builtin','receiver-builtin','receiver-external') THEN 1 ELSE 0 END) AS external,
              SUM(CASE WHEN e.resolution_reason IN ('local-binding','receiver-local') THEN 1 ELSE 0 END) AS localb,
              SUM(CASE WHEN e.resolution_reason IN ('receiver-unknown','method-not-found','no-containing-class','typed-method-not-found') THEN 1 ELSE 0 END) AS needstype,
              -- note: module-unresolved includes broken RECEIVER imports too (round-2 #5)
              SUM(CASE WHEN e.resolution_reason LIKE 'ambiguous%' THEN 1 ELSE 0 END) AS ambig,
              SUM(CASE WHEN e.resolution_reason IN ('module-unresolved','name-not-exported') THEN 1 ELSE 0 END) AS broken,
              SUM(CASE WHEN e.resolution_reason = 'no-candidate' THEN 1 ELSE 0 END) AS unknown
       FROM files f LEFT JOIN edges e ON e.src_file_id = f.id
       GROUP BY f.project_id, f.lang ORDER BY files DESC`,
    )
    .all() as Array<{ pid: number; lang: string; files: number; total: number; ok: number | null; external: number | null; localb: number | null; needstype: number | null; ambig: number | null; broken: number | null; unknown: number | null }>;
  const langsByProject = new Map<number, LangBuckets[]>();
  for (const l of langRows) {
    const list = langsByProject.get(l.pid) ?? [];
    list.push({
      lang: l.lang,
      files: l.files,
      edges: l.total,
      ok: l.ok ?? 0,
      external: l.external ?? 0,
      local: l.localb ?? 0,
      needsType: l.needstype ?? 0,
      ambiguous: l.ambig ?? 0,
      broken: l.broken ?? 0,
      unknown: l.unknown ?? 0,
    });
    langsByProject.set(l.pid, list);
  }
  return projects.map((p) => ({
    id: p.id,
    solution: p.solution,
    root: p.root,
    indexedAt: p.indexed_at,
    indexedHead: p.vcs_head,
    dirtyAtIndex: !!p.dirty,
    files: fileCounts.get(p.id) ?? 0,
    symbols: symCounts.get(p.id) ?? 0,
    edges: edgeCounts.get(p.id) ?? 0,
    parseStatus: parseStatus.get(p.id) ?? {},
    langs: langsByProject.get(p.id) ?? [],
  }));
}

/** Git verification — OUTSIDE the transaction. One `rev-parse` per project.
 *  Generic so callers that decorate rows (export adds exportedSymbols) keep
 *  their extra fields in the type. */
function verifyProjectsFreshness<T extends ProjectStatusDb>(rows: T[]): Array<T & { currentHead: string | null; currentDirty: boolean | null; freshness: Freshness }> {
  return rows.map((p) => {
    let currentHead: string | null = null;
    let currentDirty: boolean | null = null;
    try {
      const now = gitHead(p.root);
      currentHead = now.head;
      currentDirty = now.head ? now.dirty : null;
    } catch {
      /* advisory — verdict becomes unverifiable */
    }
    return { ...p, currentHead, currentDirty, freshness: freshnessVerdict(p.indexedHead, p.dirtyAtIndex, currentHead, currentDirty) };
  });
}

async function cmdStatus(store: CodeMapStore, out: Out, json: boolean): Promise<void> {
  const dbRows = readTxn(store, () => collectProjectsDb(store));
  const projects = verifyProjectsFreshness(dbRows);
  let dbSize = 0;
  try {
    dbSize = statSync(store.dbPath).size;
  } catch { /* fine */ }
  if (json) {
    out(JSON.stringify({ ...indexMeta(store), dbPath: store.dbPath, dbSizeBytes: dbSize, projects: projects.map(({ id: _id, ...rest }) => rest) }, null, 2));
    return;
  }
  if (!projects.length) {
    out("index is empty — register a target with `code-map add-target <root>` then `code-map index`");
    return;
  }
  out(`generation g${store.gen} · analyzer v${analyzerVersion()} (index v${CODE_MAP_VERSION}) · db ${(dbSize / 1024 / 1024).toFixed(1)}MB · ${store.dbPath}`);
  for (const p of projects) {
    out(`\n${p.solution} (${p.root}) — indexed ${p.indexedAt ?? "never"} · head ${p.indexedHead?.slice(0, 8) ?? "non-git"}${p.dirtyAtIndex ? " (dirty)" : ""}`);
    const ps = Object.entries(p.parseStatus).filter(([k]) => k !== "ok").map(([k, v]) => `${k} ${v}`).join(" · ");
    out(`  files ${p.files}${ps ? ` (${ps})` : ""} · symbols ${p.symbols} · edges ${p.edges}`);
    for (const l of p.langs) {
      if (!l.edges) {
        out(`  ${l.lang}: ${l.files} files, 0 edges`);
        continue;
      }
      const pct = (n: number): string => `${Math.round((n / l.edges) * 100)}%`;
      out(`  ${l.lang}: ${l.files} files, ${l.edges} edges — ok ${pct(l.ok)} · external ${pct(l.external)} · local ${pct(l.local)} · needs-type ${pct(l.needsType)} · ambiguous ${pct(l.ambiguous)} · broken ${pct(l.broken)} · unknown ${pct(l.unknown)}`);
    }
    out(`  ${freshnessHuman(p.freshness, p.indexedHead, p.currentHead)}`);
  }
}

async function cmdAddTarget(instanceRoot: string, root: string, solutionArg: string | undefined, out: Out): Promise<void> {
  const solution = solutionArg ?? root.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "project";
  // Writes the machine-local target list (per-PC), NOT the synced .agent/vortex.json.
  const { added } = addTarget(instanceRoot, { solution, root });
  if (!added) {
    out(`target with root '${root}' already registered — no change`);
    return;
  }
  out(`registered code-map target '${solution}' -> ${root}`);
  out(`indexing now…`);
  const summary = await runIndex(instanceRoot, { solution, full: false, log: out });
  for (const p of summary.projects) {
    out(`[${p.solution}] files ${p.files} · symbols ${p.symbols} · edges ${p.edges} · actionable-unresolved ${p.actionablePct}%`);
  }
}

/** Remove an analysis: unregister the target and/or drop its rows from the index.
 *
 *  Destructive, so it is a two-step by default — without `--yes` it only reports
 *  what WOULD go. The registry entry and the indexed rows are separate things and
 *  either can be missing (a target registered but never indexed; an old analysis
 *  whose target was already dropped), so both are looked up and reported
 *  independently rather than assumed to travel together. */
async function cmdRemoveTarget(
  instanceRoot: string,
  selector: string,
  opts: { yes: boolean; keepIndex: boolean; vacuum: boolean },
  out: Out,
): Promise<number> {
  const targets = loadTargets(instanceRoot);
  const looksLikePath = /[\\/]/.test(selector) || /^[A-Za-z]:/.test(selector) || selector === ".";
  const registered = targets.find(
    (t) => t.solution === selector || (looksLikePath && targetRootAbs(instanceRoot, t) === resolve(instanceRoot, selector)),
  );
  const solution = registered?.solution ?? selector;

  const store = await openStore(instanceRoot);
  let footprint: ProjectFootprint | null = null;
  try {
    footprint = projectFootprint(store, solution);
    if (!registered && !footprint) {
      out(`nothing named '${selector}' is registered or indexed — no change`);
      store.close();
      return 1;
    }
    out(`target '${solution}'${registered ? ` -> ${registered.root}` : " (not in the target list)"}`);
    out(
      footprint
        ? `  indexed: files ${footprint.files} · symbols ${footprint.symbols} · edges ${footprint.edges}`
        : `  indexed: nothing (never analyzed, or already removed)`,
    );
    if (!opts.yes) {
      out(`\nnothing was deleted. re-run with --yes to remove${opts.keepIndex ? " the registration" : " the registration and the analysis"}.`);
      store.close();
      return 0;
    }
    if (!opts.keepIndex && footprint) {
      const r = deleteProjectRows(store, solution, { vacuum: opts.vacuum });
      const mb = (b: number): string => `${(b / 1024 / 1024).toFixed(1)}MB`;
      out(`deleted analysis: files ${r.deleted?.files} · symbols ${r.deleted?.symbols} · edges ${r.deleted?.edges}`);
      if (r.vacuumed) out(`  db ${mb(r.bytesBefore)} -> ${mb(r.bytesAfter)} (vacuumed)`);
      else if (r.vacuumError) out(`  db ${mb(r.bytesAfter)} — DELETE succeeded; vacuum could not run (${r.vacuumError})`);
      else out(`  db ${mb(r.bytesAfter)} — freed pages are reused by the next index, not returned to disk (use --vacuum to shrink the file)`);
    } else if (opts.keepIndex) {
      out(`kept the indexed rows (--keep-index)`);
    }
  } finally {
    store.close();
  }
  if (registered) {
    const { removed } = removeTarget(instanceRoot, selector);
    out(removed ? `unregistered target '${removed.solution}'` : `target was already gone from the list`);
  }
  return 0;
}

async function cmdExport(store: CodeMapStore, file: string, out: Out): Promise<void> {
  // DB reads inside the short transaction; git verification and the file write
  // happen AFTER commit (Codex round-1 #1 — no process spawns / IO in the txn).
  const collected = readTxn(store, () => {
    const db = store.db;
    return collectProjectsDb(store).map((p) => ({
      ...p,
      exportedSymbols: db
        .prepare(
          `SELECT s.name, s.kind, f.path, s.line FROM symbols s JOIN files f ON f.id = s.file_id
           WHERE f.project_id = ? AND s.exported = 1 AND s.container_id IS NULL ORDER BY f.path LIMIT 5000`,
        )
        .all(p.id),
    }));
  });
  // JSON is the CANONICAL artifact (HTML renders FROM it — decision 2026-08-12):
  // every export carries the reproducibility stamp (which code, which analyzer,
  // how complete) so two exports are comparable and an old one is explainable.
  const payload = {
    ...indexMeta(store),
    exportedAt: new Date().toISOString(),
    projects: verifyProjectsFreshness(collected).map(({ id: _id, ...rest }) => rest),
  };
  writeFileSync(file, JSON.stringify(payload, null, 2));
  out(`exported summary to ${file} (schema v${payload.schemaVersion}, analyzer v${payload.analyzerVersion})`);
}

const USAGE = `code-map — multi-language code graph (files · symbols · imports · calls · references)

  code-map index [--solution <s>] [--full]     (re)index registered targets
  code-map find <name>                          locate symbol definitions
  code-map callers <name|file:line>             who calls this symbol
  code-map callees <name|file:line>             what this symbol calls
  code-map refs <name|file:line>                every graded reference
  code-map impact <symbol|file:line>            where it is used + what could NOT be seen
  code-map impact <file>                        file-level candidates (2 hops, over-approximate)
  code-map status [--json]                      index health + VERIFIED freshness + unresolved ratios
  code-map add-target <root> [--solution <s>]   register + index a repo
  code-map remove-target <solution|root>        drop an analysis — DRY RUN unless --yes
                       [--yes] [--keep-index] [--vacuum]
  code-map export --json <file>                 data-contract summary JSON

Grades: resolved = pinned to a definition · inferred = single global candidate ·
unresolved = name preserved with reason/candidates (never silently dropped).`;

export async function runCodeMapCli(argv: string[], instanceRoot: string, out: Out, err: Out): Promise<number> {
  const [cmd, ...rest] = argv;
  const flag = (name: string): string | undefined => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  try {
    switch (cmd) {
      case "index": {
        const summary = await runIndex(instanceRoot, { solution: flag("--solution"), full: rest.includes("--full"), log: out });
        for (const p of summary.projects) {
          out(
            `[${p.solution}] files ${p.files} · parsed ${p.parsed} (skipped ${p.skipped}) · deleted ${p.deleted} · symbols ${p.symbols} · edges ${p.edges} · actionable-unresolved ${p.actionablePct}% (raw unresolved ${p.unresolvedPct}% — \`code-map status\` breaks it down)` +
              (p.truncated ? " · TRUNCATED (file budget)" : "") +
              (p.fixpointConverged ? "" : " · reexport fixpoint NOT converged (cycle?)"),
          );
        }
        out(`done in ${(summary.ms / 1000).toFixed(1)}s (generation g${summary.generation}${summary.full ? ", full rebuild" : ""})`);
        return 0;
      }
      case "find":
      case "callers":
      case "callees":
      case "refs":
      case "impact": {
        if (!rest[0]) {
          err(`usage: code-map ${cmd} <arg>`);
          return 1;
        }
        const store = await openStore(instanceRoot, { readonly: true });
        try {
          if (cmd === "find") await cmdFind(store, rest[0], out);
          else if (cmd === "callers") await cmdCallers(store, rest[0], out);
          else if (cmd === "callees") await cmdCallees(store, rest[0], out);
          else if (cmd === "refs") await cmdRefs(store, rest[0], out);
          else await cmdImpact(store, rest[0], out);
        } finally {
          store.close();
        }
        return 0;
      }
      case "status": {
        const store = await openStore(instanceRoot, { readonly: true });
        try {
          await cmdStatus(store, out, rest.includes("--json"));
        } finally {
          store.close();
        }
        return 0;
      }
      case "add-target": {
        if (!rest[0]) {
          err("usage: code-map add-target <root> [--solution <name>]");
          return 1;
        }
        await cmdAddTarget(instanceRoot, rest[0], flag("--solution"), out);
        return 0;
      }
      case "remove-target": {
        if (!rest[0]) {
          err("usage: code-map remove-target <solution|root> [--yes] [--keep-index] [--vacuum]");
          return 1;
        }
        return await cmdRemoveTarget(
          instanceRoot,
          rest[0],
          { yes: rest.includes("--yes"), keepIndex: rest.includes("--keep-index"), vacuum: rest.includes("--vacuum") },
          out,
        );
      }
      case "export": {
        const file = flag("--json");
        if (!file) {
          err("usage: code-map export --json <file>");
          return 1;
        }
        const store = await openStore(instanceRoot, { readonly: true });
        try {
          await cmdExport(store, file, out);
        } finally {
          store.close();
        }
        return 0;
      }
      default:
        out(USAGE);
        return cmd ? 1 : 0;
    }
  } catch (e) {
    err(`code-map: ${(e as Error).message}`);
    return 1;
  }
}
