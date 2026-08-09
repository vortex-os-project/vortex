// CLI: `code-map <index|find|callers|callees|refs|impact|status|add-target|export>`
//
// Output contract (design §6): every answer carries file:line + the resolution
// grade; inferred/unresolved answers carry the reason and candidate count so the
// agent can relay them as "likely/candidate", never as fact. Multi-SELECT reads
// run inside one read transaction (consistent snapshot under WAL).

import { readFileSync, renameSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { openStore, type CodeMapStore } from "./store.js";
import { runIndex } from "./indexer.js";

type Out = (line: string) => void;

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
  readTxn(store, () => {
    const syms = findSymbols(store, name);
    if (!syms.length) {
      out(`no symbol named '${name}' in the index`);
      return;
    }
    for (const s of syms) out(fmtSym(s));
  });
}

async function cmdCallers(store: CodeMapStore, arg: string, out: Out): Promise<void> {
  readTxn(store, () => {
    const sym = requireOneSymbol(store, arg, out);
    if (!sym) return;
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
  });
}

async function cmdCallees(store: CodeMapStore, arg: string, out: Out): Promise<void> {
  readTxn(store, () => {
    const sym = requireOneSymbol(store, arg, out);
    if (!sym) return;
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
  });
}

async function cmdRefs(store: CodeMapStore, arg: string, out: Out): Promise<void> {
  readTxn(store, () => {
    const m = /^(.+):(\d+)$/.exec(arg);
    let name = arg;
    let symId: number | null = null;
    if (m) {
      const sym = requireOneSymbol(store, arg, out);
      if (!sym) return;
      name = sym.name;
      symId = sym.id;
    }
    out(`references to '${name}'${symId ? " (pinned to file:line symbol; unpinned same-name rows included below)" : ""}`);
    const rows = store.db
      .prepare(
        `SELECT e.kind, e.src_line, e.receiver, e.resolution, e.resolution_reason, e.candidates, f.path, p.solution
         FROM edges e JOIN files f ON f.id = e.src_file_id JOIN projects p ON p.id = e.project_id
         WHERE e.dst_name = ? ${symId ? "" : ""} ORDER BY (e.resolution = 'resolved') DESC, f.path, e.src_line LIMIT 800`,
      )
      .all(name) as Array<{ kind: string; src_line: number; receiver: string | null; resolution: string; resolution_reason: string; candidates: number; path: string; solution: string }>;
    if (!rows.length) out(`  (none in the index)`);
    for (const r of rows) {
      out(`  [${r.kind}] ${r.solution}:${r.path}:${r.src_line}${r.receiver ? ` (${r.receiver}.)` : ""}${gradeNote(r.resolution, r.resolution_reason, r.candidates)}`);
    }
  });
}

async function cmdImpact(store: CodeMapStore, arg: string, out: Out): Promise<void> {
  readTxn(store, () => {
    const db = store.db;
    // seed file set: a symbol arg starts from its resolved/inferred referrers
    let seedFiles = new Map<number, string>(); // id -> path
    const m = /^(.+):(\d+)$/.exec(arg);
    const asSymbol = findSymbols(store, arg);
    if (asSymbol.length === 1 || m) {
      const sym = requireOneSymbol(store, arg, out);
      if (!sym) return;
      out(`impact candidates for symbol ${fmtSym(sym)}`);
      const direct = db
        .prepare(
          `SELECT DISTINCT e.src_file_id AS id, f.path FROM edges e JOIN files f ON f.id = e.src_file_id
           WHERE e.dst_symbol_id = ? AND e.resolution IN ('resolved','inferred') LIMIT 300`,
        )
        .all(sym.id) as Array<{ id: number; path: string }>;
      for (const d of direct) seedFiles.set(d.id, d.path);
      out(`  direct referrers (graded): ${direct.length} file(s)`);
      for (const d of direct) out(`    ${d.path}`);
      seedFiles.set(sym.file_id, sym.path);
    } else {
      const fileRow = db
        .prepare(`SELECT id, path FROM files WHERE path_key LIKE ? LIMIT 2`)
        .all(`%${arg.replace(/\\/g, "/").toLowerCase()}`) as Array<{ id: number; path: string }>;
      if (fileRow.length !== 1) {
        out(fileRow.length ? `ambiguous file '${arg}' — be more specific` : `no file matching '${arg}' in the index`);
        return;
      }
      out(`impact candidates for file ${fileRow[0].path}`);
      seedFiles.set(fileRow[0].id, fileRow[0].path);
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
  });
}

async function cmdStatus(store: CodeMapStore, out: Out): Promise<void> {
  readTxn(store, () => {
    const db = store.db;
    const projects = db.prepare(`SELECT id, solution, root, vcs_head, dirty, indexed_at FROM projects ORDER BY solution`).all() as Array<{
      id: number; solution: string; root: string; vcs_head: string | null; dirty: number; indexed_at: string | null;
    }>;
    if (!projects.length) {
      out("index is empty — register a target with `code-map add-target <root>` then `code-map index`");
      return;
    }
    let dbSize = 0;
    try {
      dbSize = statSync(store.dbPath).size;
    } catch { /* fine */ }
    out(`generation g${store.gen} · db ${(dbSize / 1024 / 1024).toFixed(1)}MB · ${store.dbPath}`);
    for (const p of projects) {
      const files = (db.prepare(`SELECT COUNT(*) AS n FROM files WHERE project_id = ?`).get(p.id) as { n: number }).n;
      const syms = (db.prepare(`SELECT COUNT(*) AS n FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.project_id = ?`).get(p.id) as { n: number }).n;
      const edges = (db.prepare(`SELECT COUNT(*) AS n FROM edges WHERE project_id = ?`).get(p.id) as { n: number }).n;
      out(`\n${p.solution} (${p.root}) — indexed ${p.indexed_at ?? "never"} · head ${p.vcs_head?.slice(0, 8) ?? "non-git"}${p.dirty ? " (dirty)" : ""}`);
      out(`  files ${files} · symbols ${syms} · edges ${edges}`);
      // Category buckets over resolution_reason — "unresolved" alone conflates
      // failures with things no static v1 pass could or should resolve:
      //   ok         resolved + inferred
      //   external   platform/package surface (out of project scope by design)
      //   local      calls to function-local bindings (callbacks — unknowable)
      //   needs-type receiver calls needing type analysis (v2)
      //   ambiguous  several same-name candidates (needs qualification)
      //   broken     relative import that does not resolve / name not exported
      //   unknown    genuine no-candidate remainder
      const perLang = db
        .prepare(
          `SELECT f.lang, COUNT(DISTINCT f.id) AS files, COUNT(e.id) AS total,
                  SUM(CASE WHEN e.resolution IN ('resolved','inferred') THEN 1 ELSE 0 END) AS ok,
                  SUM(CASE WHEN e.resolution_reason IN ('external-module','global-builtin','receiver-builtin','receiver-external') THEN 1 ELSE 0 END) AS external,
                  SUM(CASE WHEN e.resolution_reason IN ('local-binding','receiver-local') THEN 1 ELSE 0 END) AS localb,
                  SUM(CASE WHEN e.resolution_reason IN ('receiver-unknown','method-not-found','no-containing-class') THEN 1 ELSE 0 END) AS needstype,
                  -- note: module-unresolved includes broken RECEIVER imports too (round-2 #5)
                  SUM(CASE WHEN e.resolution_reason LIKE 'ambiguous%' THEN 1 ELSE 0 END) AS ambig,
                  SUM(CASE WHEN e.resolution_reason IN ('module-unresolved','name-not-exported') THEN 1 ELSE 0 END) AS broken,
                  SUM(CASE WHEN e.resolution_reason = 'no-candidate' THEN 1 ELSE 0 END) AS unknown
           FROM files f LEFT JOIN edges e ON e.src_file_id = f.id
           WHERE f.project_id = ? GROUP BY f.lang ORDER BY files DESC`,
        )
        .all(p.id) as Array<{ lang: string; files: number; total: number; ok: number | null; external: number | null; localb: number | null; needstype: number | null; ambig: number | null; broken: number | null; unknown: number | null }>;
      for (const l of perLang) {
        if (!l.total) {
          out(`  ${l.lang}: ${l.files} files, 0 edges`);
          continue;
        }
        const pct = (n: number | null): string => `${Math.round(((n ?? 0) / l.total) * 100)}%`;
        out(`  ${l.lang}: ${l.files} files, ${l.total} edges — ok ${pct(l.ok)} · external ${pct(l.external)} · local ${pct(l.localb)} · needs-type ${pct(l.needstype)} · ambiguous ${pct(l.ambig)} · broken ${pct(l.broken)} · unknown ${pct(l.unknown)}`);
      }
      out(`  freshness: manifest-checked at index time; run \`code-map index\` to refresh (this readout is probably-fresh, not verified)`);
    }
  });
}

async function cmdAddTarget(instanceRoot: string, root: string, solutionArg: string | undefined, out: Out): Promise<void> {
  const cfgPath = join(instanceRoot, ".agent", "vortex.json");
  let cfg: Record<string, unknown> = {};
  try {
    cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
  } catch {
    /* start fresh */
  }
  const codeMap = (cfg.codeMap ?? {}) as { targets?: Array<Record<string, unknown>> };
  const targets = Array.isArray(codeMap.targets) ? codeMap.targets : [];
  const solution = solutionArg ?? root.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "project";
  if (targets.some((t) => t.root === root)) {
    out(`target with root '${root}' already registered — no change`);
    return;
  }
  targets.push({ solution, root });
  (cfg as Record<string, unknown>).codeMap = { ...codeMap, targets };
  const tmp = cfgPath + ".tmp-" + process.pid;
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n");
  renameSync(tmp, cfgPath);
  out(`registered code-map target '${solution}' -> ${root}`);
  out(`indexing now…`);
  const summary = await runIndex(instanceRoot, { solution, full: false, log: out });
  for (const p of summary.projects) {
    out(`[${p.solution}] files ${p.files} · symbols ${p.symbols} · edges ${p.edges} · actionable-unresolved ${p.actionablePct}%`);
  }
}

async function cmdExport(store: CodeMapStore, file: string, out: Out): Promise<void> {
  readTxn(store, () => {
    const db = store.db;
    const projects = db.prepare(`SELECT id, solution, root, indexed_at FROM projects`).all() as Array<{ id: number; solution: string; root: string; indexed_at: string | null }>;
    const payload = {
      exportedAt: new Date().toISOString(),
      generation: store.gen,
      projects: projects.map((p) => ({
        solution: p.solution,
        root: p.root,
        indexedAt: p.indexed_at,
        symbols: (db.prepare(`SELECT COUNT(*) AS n FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.project_id = ?`).get(p.id) as { n: number }).n,
        edges: (db.prepare(`SELECT COUNT(*) AS n FROM edges WHERE project_id = ?`).get(p.id) as { n: number }).n,
        exportedSymbols: db
          .prepare(
            `SELECT s.name, s.kind, f.path, s.line FROM symbols s JOIN files f ON f.id = s.file_id
             WHERE f.project_id = ? AND s.exported = 1 AND s.container_id IS NULL ORDER BY f.path LIMIT 5000`,
          )
          .all(p.id),
      })),
    };
    writeFileSync(file, JSON.stringify(payload, null, 2));
    out(`exported summary to ${file}`);
  });
}

const USAGE = `code-map — multi-language code graph (files · symbols · imports · calls · references)

  code-map index [--solution <s>] [--full]     (re)index registered targets
  code-map find <name>                          locate symbol definitions
  code-map callers <name|file:line>             who calls this symbol
  code-map callees <name|file:line>             what this symbol calls
  code-map refs <name|file:line>                every graded reference
  code-map impact <file|symbol>                 change-impact candidates (2 hops)
  code-map status                               index health + unresolved ratios
  code-map add-target <root> [--solution <s>]   register + index a repo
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
          await cmdStatus(store, out);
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
