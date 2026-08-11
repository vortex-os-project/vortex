// Resolution pass: honest grading of every call/reference edge.
//
//   resolved   — (1) single same-file definition, (2) import binding whose module
//                resolved (relative path) AND whose target effectively exports the
//                name, (3) self/this method found on the containing class.
//   inferred   — receiver-less name matching EXACTLY ONE effective export in the
//                project. Receiver calls (obj.m()) are NEVER globally inferred
//                (Codex round-1) — candidates are counted, grade stays unresolved.
//   unresolved — everything else, with reason + candidate count preserved.
//
// Effective exports (Codex round-2 B2): what a file REALLY exports = its own
// exported symbols + names pulled in via reexport/wildcard chains, computed to a
// fixpoint (bounded; cycles surface as an unfinished round and simply stop).
// v1 module resolution covers RELATIVE specifiers only; package roots, tsconfig
// paths, PSR-4, classpath and Go modules stay unresolved (v2 resolvers).

import type { CodeMapStore } from "./store.js";
import { pathKey } from "./store.js";
import type { LangId } from "./languages.js";
import { builtinsFor } from "./builtins.js";
import type { ResolveConfig } from "./projconfig.js";

const JS_EXT_CANDIDATES = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx", "/index.ts", "/index.tsx", "/index.js", "/index.mjs"];

// Node builtin module names — never candidates for project files (P1b #6).
// From the runtime itself so the list never goes stale (round-2 #8).
import { builtinModules } from "node:module";
const NODE_BUILTIN_MODULES = new Set(builtinModules.map((m) => m.replace(/^node:/, "")));

/** Candidates for a target that IS the project root ("" base). */
const ROOT_INDEX_CANDIDATES = ["index.ts", "index.tsx", "index.js", "index.mjs"];

/** Every on-disk shape a normalized JS/TS base path may denote (extensions,
 *  index files, and the TS-ESM compiled-name idiom). */
function jsFileCandidates(base: string): string[] {
  const out = JS_EXT_CANDIDATES.map((ext) => pathKey(base + ext));
  // TS ESM idiom: source says `./store.js` (the COMPILED name) while the
  // file on disk is store.ts — swap the JS extension for its TS family
  // (extension-SPECIFIC per the TS resolution reference: .mjs pairs with
  // .mts only, never .ts — Codex round-2 #7). The literal on-disk .js
  // still wins when both exist: the index models what the runtime loads.
  const TS_SWAPS: Record<string, string[]> = { ".js": [".ts", ".tsx"], ".jsx": [".tsx", ".ts"], ".mjs": [".mts"], ".cjs": [".cts"] };
  const m = /\.(mjs|cjs|jsx|js)$/.exec(base);
  if (m) {
    const stem = base.slice(0, -m[0].length);
    for (const ext of TS_SWAPS["." + m[1]] ?? []) out.push(pathKey(stem + ext));
  }
  return out;
}
const FIXPOINT_MAX_ROUNDS = 32; // legit deep reexport chains, not only cycles (Codex)

function dirOf(relPath: string): string {
  const i = relPath.lastIndexOf("/");
  return i < 0 ? "" : relPath.slice(0, i);
}

/** Join + normalize a relative specifier against the importer's directory.
 *  Returns null when the path escapes the project root. */
function joinRel(baseDir: string, spec: string): string | null {
  const parts = (baseDir ? baseDir.split("/") : []).concat(spec.replace(/\\/g, "/").split("/"));
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!out.length) return null;
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out.join("/");
}

/** Candidate path keys an importer's specifier may denote. Relative specifiers
 *  resolve against the importer's directory; with a ResolveConfig (P1b), bare
 *  specifiers also try tsconfig aliases/baseUrl, workspace package names,
 *  Python source roots and PHP PSR-4. Candidates only — a candidate resolves
 *  when the file actually exists in the project. */
export function moduleCandidates(importerRelPath: string, spec: string, lang: LangId, cfg: ResolveConfig | null = null): string[] {
  const dir = dirOf(importerRelPath);
  switch (lang) {
    case "javascript":
    case "typescript":
    case "tsx": {
      if (spec.startsWith("./") || spec.startsWith("../")) {
        const base = joinRel(dir, spec);
        return base === null ? [] : jsFileCandidates(base);
      }
      if (!cfg) return [];
      // Node builtin modules never map to project files — a project dir that
      // happens to be named `fs` must not capture them (Codex P1b #6)
      if (spec.startsWith("node:") || NODE_BUILTIN_MODULES.has(spec.split("/")[0])) return [];
      const out: string[] = [];
      const importerKey = pathKey(importerRelPath);
      // (1) tsconfig paths/baseUrl — TS semantics: the DEEPEST config whose
      // dir contains the importer GOVERNS it outright (an alias-less nested
      // config shields its subtree from parent aliases — round-2 #2), and
      // within that config the MOST SPECIFIC single pattern is chosen
      // (exact > longest prefix > longest suffix), never tried cumulatively.
      let governing: string | null = null;
      for (const d of cfg.tsConfigDirs) {
        if (d !== "" && !importerKey.startsWith(d + "/")) continue;
        if (governing === null || d.length > governing.length) governing = d;
      }
      let best: (typeof cfg.tsAliases)[number] | null = null;
      if (governing !== null) {
        for (const a of cfg.tsAliases) {
          if (a.scopeDir !== governing) continue;
          if (a.exact) {
            if (spec !== a.prefix) continue;
          } else {
            if (!spec.startsWith(a.prefix) || !spec.endsWith(a.suffix) || spec.length < a.prefix.length + a.suffix.length) continue;
          }
          if (
            !best ||
            Number(a.exact) > Number(best.exact) ||
            (a.exact === best.exact && (a.prefix.length > best.prefix.length || (a.prefix.length === best.prefix.length && a.suffix.length > best.suffix.length)))
          ) {
            best = a;
          }
        }
      }
      if (best) {
        const wildcard = best.exact ? null : spec.slice(best.prefix.length, spec.length - best.suffix.length || undefined);
        for (const t of best.targets) {
          const base = joinRel("", wildcard !== null ? t.replace("*", wildcard) : t);
          if (base === null) continue;
          out.push(...(base === "" ? ROOT_INDEX_CANDIDATES.map((c) => pathKey(c)) : jsFileCandidates(base)));
        }
      }
      // (2) workspace package names: '@scope/pkg' or '@scope/pkg/subpath'
      for (const p of cfg.packages) {
        if (spec !== p.name && !spec.startsWith(p.name + "/")) continue;
        const sub = spec === p.name ? null : spec.slice(p.name.length + 1);
        if (sub) {
          const base = joinRel(p.dir, "./" + sub);
          if (base) out.push(...jsFileCandidates(base));
        } else {
          for (const main of p.mains) {
            const base = joinRel(p.dir, "./" + main);
            if (base) out.push(...jsFileCandidates(base));
          }
          for (const idx of ["index", "src/index"]) {
            const base = joinRel(p.dir, "./" + idx);
            if (base) out.push(...jsFileCandidates(base));
          }
        }
        break; // longest name matched first (config is sorted)
      }
      return [...new Set(out)];
    }
    case "python": {
      const m = /^(\.+)(.*)$/.exec(spec);
      if (m) {
        const ups = m[1].length - 1;
        let d = dir;
        for (let i = 0; i < ups; i++) {
          if (!d) return []; // climbed past the project root — invalid import, never clamp (Codex P1b #5)
          d = dirOf(d);
        }
        const tail = m[2].replace(/^\./, "").replace(/\./g, "/");
        const base = tail ? (d ? d + "/" + tail : tail) : d;
        // package (dir/__init__.py) outranks a same-name module — FileFinder
        // checks directories before file extensions (Codex P1b #5)
        return [pathKey(base + "/__init__.py"), pathKey(base + ".py")];
      }
      if (!cfg) return [];
      // ABSOLUTE import: configured source roots FIRST (project root, then
      // conventional src dirs), the importer's own directory LAST — a script-
      // layout heuristic must never outrank a real package root (Codex P1b #4)
      const tail = spec.replace(/\./g, "/");
      const roots = [...new Set([...cfg.pyRoots, dir])];
      const out: string[] = [];
      for (const r of roots) {
        const base = r ? r + "/" + tail : tail;
        out.push(pathKey(base + "/__init__.py"), pathKey(base + ".py"));
      }
      return [...new Set(out)];
    }
    case "php": {
      // namespace `use` (backslashed OR a bare class name when an empty-prefix
      // mapping exists) resolves through composer PSR-4 (P1b); require/include
      // with a relative or bare path stays path-based. Composer semantics:
      // longest prefix first but SHORTER prefixes stay as fallbacks — file
      // existence decides, so all matching mappings contribute candidates
      // (Codex P1b #7).
      const psr4Candidates = (): string[] => {
        if (!cfg) return [];
        const out: string[] = [];
        for (const e of cfg.psr4) {
          if (!spec.startsWith(e.nsPrefix)) continue;
          const rest = spec.slice(e.nsPrefix.length).replace(/\\/g, "/");
          if (!rest) continue;
          for (const d of e.dirs) out.push(pathKey((d ? d + "/" : "") + rest + ".php"));
        }
        return out;
      };
      if (spec.includes("\\")) return psr4Candidates();
      const cleaned = spec.replace(/^\.\//, "");
      const base = spec.startsWith("../") || spec.startsWith("./") ? joinRel(dir, spec) : joinRel(dir, "./" + cleaned);
      const pathCands = base === null ? [] : [pathKey(base)];
      // a bare `use Foo` (global class) is reachable through an empty-prefix
      // PSR-4 mapping — path candidates first (require specs carry extensions)
      return [...pathCands, ...psr4Candidates()];
    }
    default:
      return []; // java/go: package-based (still v2)
  }
}

/** Primary candidate stored on the imports row — the hook that lets a NEWLY
 *  CREATED file mark its importers dirty (round-2 B3.4). */
export function primaryCandidate(importerRelPath: string, spec: string, lang: LangId, cfg: ResolveConfig | null = null): string | null {
  const c = moduleCandidates(importerRelPath, spec, lang, cfg);
  return c.length ? c[0].replace(/\.(ts|tsx|js|mjs|cjs|jsx|py)$/, "") : null;
}

/** Re-resolve imports.resolved_file_id (+candidate_path) for the given files. */
export function resolveImports(store: CodeMapStore, projectId: number, fileIds: number[] | null, cfg: ResolveConfig | null = null): void {
  const db = store.db;
  const where = fileIds ? `AND i.file_id IN (${fileIds.join(",")})` : "";
  const rows = db
    .prepare(
      `SELECT i.id, i.module_specifier AS spec, f.path, f.lang FROM imports i
       JOIN files f ON f.id = i.file_id
       WHERE f.project_id = ? AND i.module_specifier IS NOT NULL ${where}`,
    )
    .all(projectId) as Array<{ id: number; spec: string; path: string; lang: LangId }>;
  const byKey = db.prepare(`SELECT id FROM files WHERE project_id = ? AND path_key = ?`);
  const update = db.prepare(`UPDATE imports SET resolved_file_id = ?, candidate_path = ? WHERE id = ?`);
  for (const row of rows) {
    const candidates = moduleCandidates(row.path.replace(/\\/g, "/"), row.spec, row.lang, cfg);
    let resolved: number | null = null;
    for (const key of candidates) {
      const hit = byKey.get(projectId, key) as { id: number } | undefined;
      if (hit) {
        resolved = hit.id;
        break;
      }
    }
    update.run(resolved, primaryCandidate(row.path.replace(/\\/g, "/"), row.spec, row.lang, cfg), row.id);
  }
}

/** Rebuild effective_exports for a whole project to a fixpoint. v1 recomputes the
 *  project (a few set-based passes) rather than tracking a minimal dirty set —
 *  correctness first; the batch is one transaction either way. */
export function computeEffectiveExports(store: CodeMapStore, projectId: number): { rounds: number; converged: boolean } {
  const db = store.db;
  db.prepare(`DELETE FROM effective_exports WHERE file_id IN (SELECT id FROM files WHERE project_id = ?)`).run(projectId);
  // Seed 1: symbols flagged exported at extraction time.
  db.prepare(
    `INSERT OR IGNORE INTO effective_exports (file_id, name, symbol_id, via_file_id, depth)
     SELECT s.file_id, s.name, s.id, NULL, 0 FROM symbols s
     JOIN files f ON f.id = s.file_id
     WHERE f.project_id = ? AND s.exported = 1 AND s.container_id IS NULL`,
  ).run(projectId);
  // Seed 2: explicit export rows (export lists, CommonJS exports.foo) joined to a
  // same-file top-level symbol when one exists.
  db.prepare(
    `INSERT OR IGNORE INTO effective_exports (file_id, name, symbol_id, via_file_id, depth)
     SELECT i.file_id, i.exported_name,
            (SELECT s.id FROM symbols s WHERE s.file_id = i.file_id AND s.name = i.exported_name AND s.container_id IS NULL LIMIT 1),
            NULL, 0
     FROM imports i JOIN files f ON f.id = i.file_id
     WHERE f.project_id = ? AND i.kind = 'export' AND i.exported_name IS NOT NULL`,
  ).run(projectId);

  // Fixpoint over reexports (named + wildcard). Conflict policy (Codex): an own
  // export (depth 0) always wins over star-exports (ESM semantics); two DIFFERENT
  // reexported origins for the same name mark the symbol ambiguous (symbol_id
  // NULL) so the edge grader can refuse to call it `resolved`.
  const named = db.prepare(
    `INSERT INTO effective_exports (file_id, name, symbol_id, via_file_id, depth)
     SELECT i.file_id, COALESCE(i.exported_name, i.imported_name), ee.symbol_id, i.resolved_file_id, ee.depth + 1
     FROM imports i
     JOIN effective_exports ee ON ee.file_id = i.resolved_file_id AND (ee.name = i.imported_name OR i.imported_name = '*')
     JOIN files f ON f.id = i.file_id
     WHERE f.project_id = ? AND i.kind = 'reexport' AND i.resolved_file_id IS NOT NULL
       AND i.imported_name IS NOT NULL AND i.imported_name != '*' AND ee.depth < ?
     ON CONFLICT(file_id, name) DO UPDATE SET symbol_id = NULL
       WHERE effective_exports.depth > 0 AND effective_exports.symbol_id IS NOT NULL
         AND effective_exports.symbol_id IS NOT excluded.symbol_id`,
  );
  const wildcard = db.prepare(
    `INSERT INTO effective_exports (file_id, name, symbol_id, via_file_id, depth)
     SELECT i.file_id, ee.name, ee.symbol_id, i.resolved_file_id, ee.depth + 1
     FROM imports i
     JOIN effective_exports ee ON ee.file_id = i.resolved_file_id
     JOIN files f ON f.id = i.file_id
     WHERE f.project_id = ? AND i.kind = 'reexport' AND i.imported_name = '*'
       AND i.resolved_file_id IS NOT NULL AND ee.name != 'default' AND ee.depth < ?
     ON CONFLICT(file_id, name) DO UPDATE SET symbol_id = NULL
       WHERE effective_exports.depth > 0 AND effective_exports.symbol_id IS NOT NULL
         AND effective_exports.symbol_id IS NOT excluded.symbol_id`,
  );
  let rounds = 0;
  for (; rounds < FIXPOINT_MAX_ROUNDS; rounds++) {
    const a = named.run(projectId, FIXPOINT_MAX_ROUNDS).changes as number;
    const b = wildcard.run(projectId, FIXPOINT_MAX_ROUNDS).changes as number;
    if (a + b === 0) return { rounds: rounds + 1, converged: true };
  }
  // One extra probe AT ONE EXTRA DEPTH: probing at the same depth cap would
  // report false convergence for chains longer than the cap (their next level
  // is blocked by `ee.depth < cap`, not by having converged) — Codex round-3.
  // Probe inserts are legitimate depth-(cap+1) facts, so mutation is harmless.
  const pa = named.run(projectId, FIXPOINT_MAX_ROUNDS + 1).changes as number;
  const pb = wildcard.run(projectId, FIXPOINT_MAX_ROUNDS + 1).changes as number;
  return { rounds, converged: pa + pb === 0 };
}

const SELF_RECEIVERS = new Set(["this", "self", "$this", "static", "parent", "super", "cls"]);

export interface EdgeScope {
  fileIds?: number[]; // re-resolve edges whose src file is in this set
  names?: string[]; // …or whose dst_name is in this set
  nulled?: boolean; // …or whose dst_symbol_id was SET NULL by deletions
}

/** Grade edges. Chunked row iteration with prepared lookups — deliberately NOT a
 *  whole-graph in-memory Map (Codex round-1 memory blowup warning). */
export function resolveEdges(store: CodeMapStore, projectId: number, scope: EdgeScope | null): { resolvedN: number; inferredN: number; unresolvedN: number } {
  const db = store.db;
  const conds: string[] = [];
  if (scope) {
    const parts: string[] = [];
    if (scope.fileIds?.length) parts.push(`e.src_file_id IN (${scope.fileIds.join(",")})`); // internal numeric ids
    if (scope.names?.length) {
      // temp table instead of a giant SQL literal list: stable plans, no
      // parser/OOM DoS from hostile identifier names (Codex code review)
      db.exec(`CREATE TEMP TABLE IF NOT EXISTS dirty_names (name TEXT PRIMARY KEY) WITHOUT ROWID`);
      db.exec(`DELETE FROM dirty_names`);
      const ins = db.prepare(`INSERT OR IGNORE INTO dirty_names (name) VALUES (?)`);
      for (const n of scope.names) ins.run(n);
      parts.push(`e.dst_name IN (SELECT name FROM dirty_names)`);
      // a typed-receiver edge depends on the TYPE's definition too: renaming
      // class T must re-grade every `x.m()` that resolved through T (P1a)
      parts.push(`e.receiver_type IN (SELECT name FROM dirty_names)`);
      // PHP names are case-insensitive: a `$p->START()` edge must re-grade
      // when method `start` changes (round-3 #6) — php rows only, NOCASE
      parts.push(`(f.lang = 'php' AND EXISTS (SELECT 1 FROM dirty_names dn WHERE dn.name = e.dst_name COLLATE NOCASE OR dn.name = e.receiver_type COLLATE NOCASE))`);
    }
    if (scope.nulled) parts.push(`(e.dst_symbol_id IS NULL AND e.resolution = 'resolved')`);
    if (!parts.length) return { resolvedN: 0, inferredN: 0, unresolvedN: 0 };
    conds.push(`(${parts.join(" OR ")})`);
  }
  const where = conds.length ? `AND ${conds.join(" AND ")}` : "";

  const localDef = db.prepare(
    `SELECT id, container_id FROM symbols WHERE file_id = ? AND name = ? AND container_id IS NULL`,
  );
  const importBinding = db.prepare(
    `SELECT i.resolved_file_id AS fid, i.imported_name AS orig, i.module_specifier AS spec FROM imports i
     WHERE i.file_id = ? AND i.kind = 'import' AND i.local_alias = ? LIMIT 1`,
  );
  const effExport = db.prepare(
    `SELECT symbol_id FROM effective_exports WHERE file_id = ? AND name = ? LIMIT 1`,
  );
  const globalMatches = db.prepare(
    `SELECT ee.file_id, ee.symbol_id FROM effective_exports ee
     JOIN files f ON f.id = ee.file_id
     WHERE f.project_id = ? AND ee.name = ? LIMIT 25`,
  );
  const symbolById = db.prepare(`SELECT id, kind, container_id, file_id FROM symbols WHERE id = ?`);
  // kind-filtered: a nested class or class-level field of the same name must
  // never be confirmed as a call destination (Codex P1a #8; static/instance
  // mismatch within methods is a documented v2 residual — same class, same name)
  const methodOnClass = db.prepare(
    `SELECT id FROM symbols WHERE container_id = ? AND name = ? AND kind IN ('method','function') LIMIT 2`,
  );
  // PHP class and method names are case-INsensitive by language semantics —
  // `phpengine $e` legitimately names PhpEngine (Codex P1a round-2 #8)
  const methodOnClassCI = db.prepare(
    `SELECT id FROM symbols WHERE container_id = ? AND name = ? COLLATE NOCASE AND kind IN ('method','function') LIMIT 2`,
  );
  // class-kind filter INSIDE the SQL: a LIMIT applied before the kind filter
  // could hide the real class behind same-name non-class symbols (P1a #9)
  const classLocal = db.prepare(
    `SELECT id, file_id FROM symbols WHERE file_id = ? AND name = ? AND container_id IS NULL
     AND kind IN ('class','interface','trait','enum','record') LIMIT 2`,
  );
  const classLocalCI = db.prepare(
    `SELECT id, file_id FROM symbols WHERE file_id = ? AND name = ? COLLATE NOCASE AND container_id IS NULL
     AND kind IN ('class','interface','trait','enum','record') LIMIT 2`,
  );
  const update = db.prepare(
    `UPDATE edges SET dst_symbol_id = ?, dst_file_id = ?, resolution = ?, resolution_reason = ?, candidates = ? WHERE id = ?`,
  );

  const CLASS_KINDS = new Set(["class", "interface", "trait", "enum", "record"]);

  /** Resolve a receiver's declared TYPE name to a class-kind symbol, from the
   *  edge's file: (1) unique same-file top-level class, (2) an import binding
   *  of that name through the effective-export chain. No global inference —
   *  a type is only honored when its origin is provable (P1a). */
  // per-run memo: many edges in one file share the same receiver type — the
  // 5-statement chain per edge is wasteful without it (Codex P1a #11)
  const typedClassCache = new Map<string, { id: number; file_id: number } | null>();
  const resolveClassByName = (srcFileId: number, typeName: string, ci: boolean): { id: number; file_id: number } | null => {
    const key = (ci ? "i" : "s") + srcFileId + ":" + typeName;
    const hit = typedClassCache.get(key);
    if (hit !== undefined) return hit;
    let out: { id: number; file_id: number } | null = null;
    const locals = (ci ? classLocalCI : classLocal).all(srcFileId, typeName) as Array<{ id: number; file_id: number }>;
    if (locals.length === 1) out = locals[0];
    else if (locals.length === 0) {
      const binding = importBinding.get(srcFileId, typeName) as { fid: number | null; orig: string | null } | undefined;
      if (binding && binding.fid !== null) {
        const lookupName = binding.orig === "*" || binding.orig === null ? typeName : binding.orig;
        const target = effExport.get(binding.fid, lookupName) as { symbol_id: number | null } | undefined;
        if (target && target.symbol_id !== null) {
          const sym = symbolById.get(target.symbol_id) as { id: number; kind: string; file_id: number } | undefined;
          if (sym && CLASS_KINDS.has(sym.kind)) out = { id: sym.id, file_id: sym.file_id };
        }
      }
    } // >1 same-file classes: ambiguous — never guess a type
    typedClassCache.set(key, out);
    return out;
  };

  let resolvedN = 0;
  let inferredN = 0;
  let unresolvedN = 0;
  let lastId = 0;
  for (;;) {
    const rows = db
      .prepare(
        `SELECT e.id, e.src_file_id, e.src_symbol_id, e.dst_name, e.receiver, e.receiver_type, e.provenance, f.lang FROM edges e
         JOIN files f ON f.id = e.src_file_id
         WHERE e.project_id = ? AND e.id > ? ${where} ORDER BY e.id LIMIT 2000`,
      )
      .all(projectId, lastId) as Array<{ id: number; src_file_id: number; src_symbol_id: number | null; dst_name: string; receiver: string | null; receiver_type: string | null; provenance: string; lang: LangId }>;
    if (!rows.length) break;
    for (const e of rows) {
      lastId = e.id;
      let dstSym: number | null = null;
      let dstFile: number | null = null;
      let resolution = "unresolved";
      let reason = "no-candidate";
      let candidates = 0;
      const builtins = builtinsFor(e.lang);
      // extractor scope tags ride the FIRST provenance token ("js:call+local
      // rr@1 …") — matched on that token only, so no other provenance content
      // can ever collide with them (Codex round-1 #10)
      const tag0 = e.provenance.split(" ", 1)[0];
      const calleeLocal = tag0.endsWith("+local");
      const receiverLocal = tag0.endsWith("+rlocal");

      // calls to a function-locally-bound name (params, local vars) — the
      // extractor tagged them `+local`: statically unknowable by design, not a
      // resolution failure. Keep them out of every other lookup (a local
      // binding shadows module scope).
      if (calleeLocal) {
        update.run(null, null, "unresolved", "local-binding", 0, e.id);
        unresolvedN++;
        continue;
      }

      const receiverIsSelf = e.receiver !== null && SELF_RECEIVERS.has(e.receiver);
      if (e.receiver !== null && receiverIsSelf && e.src_symbol_id !== null) {
        // (3) self/this method on the containing class
        let cur = symbolById.get(e.src_symbol_id) as { id: number; kind: string; container_id: number | null } | undefined;
        for (let hop = 0; cur && hop < 6 && !CLASS_KINDS.has(cur.kind); hop++) {
          cur = cur.container_id === null ? undefined : (symbolById.get(cur.container_id) as typeof cur);
        }
        if (cur && CLASS_KINDS.has(cur.kind)) {
          const methods = methodOnClass.all(cur.id, e.dst_name) as Array<{ id: number }>;
          if (methods.length === 1) {
            dstSym = methods[0].id;
            dstFile = e.src_file_id;
            resolution = "resolved";
            reason = "self-method";
          } else if (methods.length > 1) {
            reason = `ambiguous-method(${methods.length})`;
            candidates = methods.length;
          } else {
            reason = "method-not-found"; // inherited methods need type analysis (v2)
          }
        } else {
          reason = "no-containing-class";
        }
      } else if (e.receiver !== null) {
        // (2.5) declared-type receiver first (P1a): extraction saw the
        // receiver's declared/new-bound type — resolve the TYPE to a class,
        // then the method on it. A capture that is not provably a class falls
        // through to the untyped classification unchanged.
        let typedHandled = false;
        if (e.receiver_type !== null) {
          const ci = e.lang === "php"; // PHP names are case-insensitive
          const cls = resolveClassByName(e.src_file_id, e.receiver_type, ci);
          if (cls) {
            typedHandled = true;
            const methods = (ci ? methodOnClassCI : methodOnClass).all(cls.id, e.dst_name) as Array<{ id: number }>;
            if (methods.length === 1) {
              dstSym = methods[0].id;
              dstFile = cls.file_id;
              resolution = "resolved";
              reason = "receiver-typed";
            } else if (methods.length > 1) {
              reason = `ambiguous-method(${methods.length})`;
              candidates = methods.length;
            } else {
              // the class is known but the method is not ON it — inherited/
              // mixin methods need hierarchy analysis (v2); distinct from
              // receiver-unknown, and the class's file is still a pointer
              reason = "typed-method-not-found";
              dstFile = cls.file_id;
            }
          }
        }
        if (typedHandled) {
          // graded by the typed path above
        } else {
        // receiver call: NEVER globally inferred; count candidates for the agent
        const g = globalMatches.all(projectId, e.dst_name) as Array<{ file_id: number; symbol_id: number | null }>;
        candidates = g.length;
        if (receiverLocal) {
          // the receiver is a function-local binding — a parameter named
          // `console` is NOT the platform console; classification order puts
          // the local fact above every global guess (Codex round-1 #6)
          reason = "receiver-local";
        } else {
          // an import-bound receiver outranks the builtin guess (a project
          // import named `JSON` is the project's JSON, not the platform's)
          const rb = importBinding.get(e.src_file_id, e.receiver) as { fid: number | null; spec: string | null } | undefined;
          if (rb) {
            if (rb.fid !== null) {
              reason = "receiver-unknown"; // project module object — member resolution is v2
            } else if (rb.spec !== null && !rb.spec.startsWith(".")) {
              // external (package/stdlib) module object: fs.readFileSync,
              // path.join — out of project scope by design (v2 resolves these)
              reason = "receiver-external";
            } else {
              // a RELATIVE receiver import that did not resolve is a broken
              // import — actionable, do not launder it into needs-type
              // (Codex round-2 #5)
              reason = "module-unresolved";
            }
          } else if ((localDef.all(e.src_file_id, e.receiver) as unknown[]).length > 0) {
            // a same-file top-level binding named like a builtin is the
            // PROJECT's object (`const console = makeConsole()`), never the
            // platform's (Codex round-2 #5)
            reason = "receiver-unknown";
          } else if (builtins.has(e.receiver)) {
            // console.log / Math.max / JSON.stringify — platform surface
            reason = "receiver-builtin";
          } else {
            reason = "receiver-unknown";
          }
        }
        }
      } else {
        // (1) single same-file top-level definition
        const locals = localDef.all(e.src_file_id, e.dst_name) as Array<{ id: number }>;
        if (locals.length === 1) {
          dstSym = locals[0].id;
          dstFile = e.src_file_id;
          resolution = "resolved";
          reason = "local-def";
        } else if (locals.length > 1) {
          reason = `ambiguous-local(${locals.length})`;
          candidates = locals.length;
        } else {
          // (2) import binding
          const binding = importBinding.get(e.src_file_id, e.dst_name) as { fid: number | null; orig: string | null; spec: string | null } | undefined;
          if (binding) {
            if (binding.fid === null) {
              // a RELATIVE specifier that did not resolve is a broken import
              // (actionable); a bare/package/stdlib specifier is out of v1
              // scope by design (package resolution = v2) — separate the two.
              reason = binding.spec !== null && !binding.spec.startsWith(".") ? "external-module" : "module-unresolved";
            } else {
              const lookupName = binding.orig === "*" || binding.orig === null ? e.dst_name : binding.orig;
              const target = effExport.get(binding.fid, lookupName) as { symbol_id: number | null } | undefined;
              if (target) {
                dstSym = target.symbol_id;
                // point at the symbol's OWN file (a reexport chain would otherwise
                // leave dst_file at the barrel, not the origin)
                const origin = dstSym !== null ? (symbolById.get(dstSym) as { file_id: number } | undefined) : undefined;
                dstFile = origin?.file_id ?? binding.fid;
                if (dstSym !== null) {
                  resolution = "resolved";
                  reason = "import-binding";
                } else {
                  // export exists but is not pinned to a definition (expression
                  // export or an ambiguous star-export collision) — never claim
                  // `resolved` without a definition to point at (Codex).
                  resolution = "inferred";
                  reason = "export-no-symbol";
                }
              } else {
                dstFile = binding.fid;
                reason = "name-not-exported";
              }
            }
          } else {
            // global uniqueness over effective exports
            const g = globalMatches.all(projectId, e.dst_name) as Array<{ file_id: number; symbol_id: number | null }>;
            candidates = g.length;
            if (g.length === 1) {
              dstSym = g[0].symbol_id;
              dstFile = g[0].file_id;
              resolution = "inferred";
              reason = "unique-global";
            } else if (g.length > 1) {
              reason = `ambiguous(${g.length})`;
            } else if (builtins.has(e.dst_name)) {
              // no project candidate AND a known platform global — the project
              // symbol always wins first (g.length check above), so this can
              // never shadow real project code.
              reason = "global-builtin";
            }
          }
        }
      }
      update.run(dstSym, dstFile, resolution, reason, candidates, e.id);
      if (resolution === "resolved") resolvedN++;
      else if (resolution === "inferred") inferredN++;
      else unresolvedN++;
    }
  }
  return { resolvedN, inferredN, unresolvedN };
}
