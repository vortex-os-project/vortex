#!/usr/bin/env node
// Rebuild the ontos sqlite index from a VortEX instance's records (Phase 1,
// deterministic — no LLM, read-only on your files). Walks the record dirs,
// parses frontmatter, runs deterministic extraction, and upserts objects +
// typed relations. Untyped wikilink candidates are counted but not stored
// (they need human typing/confirmation — that lands with the confirm UX).
//
// Usage:  rebuild-ontos [--data-dir <dir>] [--db <path>]
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { OntosStore } from "../dist/sqlite/index.js";
import { extractDeterministic } from "../dist/extract/index.js";
import { parseFrontmatter } from "../dist/internal/frontmatter.js";
import { resolveInstanceDataDir } from "./instance-root.mjs";

const args = process.argv.slice(2);
// Default: the enclosing instance, not the cwd (see instance-root.mjs).
// An explicit --data-dir below still overrides it.
let dataDir = resolveInstanceDataDir(resolve(process.cwd(), "data"));
let dbPath = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--data-dir" && args[i + 1]) dataDir = resolve(args[++i]);
  else if (args[i] === "--db" && args[i + 1]) dbPath = resolve(args[++i]);
}
if (!dbPath) dbPath = join(dataDir, "_indexes", "ontos.sqlite");

const SOURCES = [
  { dir: join(dataDir, "_failures"), category: "failure" },
  { dir: join(dataDir, "decision-log"), category: "decision" },
  { dir: join(dataDir, "_memory"), category: "memory" },
  { dir: join(dataDir, "runbooks"), category: "runbook" },
  // The user's OWN documents (0.4.0). These are NESTED trees — the walker recurses and ids are
  // root-relative, which is what makes them collectable at all (a flat scan found 0 of 223 in
  // Projects). Each category must also carry a privacy default in privacy.ts; personal records
  // and worklogs default to private, so nothing from them can reach a second vendor.
  { dir: join(dataDir, "Projects"), category: "project" },
  { dir: join(dataDir, "Reference"), category: "reference" },
  { dir: join(dataDir, "Reports"), category: "report" },
  { dir: join(dataDir, "Personal-Records"), category: "personal-record" },
  // Worklogs yield NO deterministic objects (extractDeterministic's default branch) — they are
  // walked ONLY so the `ontos:` writeback block survives a rebuild. Worklog enrichment proposals
  // carry the worklog as evidence_path, so confirming one writes the block INTO the worklog;
  // without this root that confirmed relation vanished on the next rebuild (Codex review
  // 2026-10-14).
  { dir: join(dataDir, "worklog"), category: "worklog" },
  // LAST: the ontos-owned record of CONFIRMED conversation knowledge (Phase-2
  // durability). Read last so every deterministic object a confirmed relation might
  // reference already exists before its FK relation is upserted.
  { dir: join(dataDir, "ontos"), category: "ontos" },
];

// SORTED RECURSIVE listing. It used to be a flat readdir, which meant a nested source
// (Projects/, worklog/) contributed NOTHING: measured 2026-08-23, Projects had 0 files at
// its top level and 223 below it. Two properties make the recursion safe:
//   * SYMLINKS ARE NEVER FOLLOWED — withFileTypes uses lstat semantics, so a symlinked
//     file is not isFile() and a symlinked directory is not isDirectory(). Nothing outside
//     the root can be reached, and a self- or parent-pointing link cannot loop, WITHOUT a
//     realpath containment check (the check would only re-prove what we never do).
//   * IDS STAY STABLE for what already exists — the slug is the path RELATIVE to the source
//     root, so a file sitting directly in the root has a slug equal to its basename, which
//     is byte-identical to the legacy basename id. Only nested files get a path-shaped slug,
//     which is exactly what stops the 12 measured basename collisions from merging records.
// Sorted at every level so a rebuild is deterministic (same input -> same order -> same log).
function listRecords(root) {
  const out = [];
  const walk = (dir, relParts) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // dir absent / unreadable — skip, same as the old flat behaviour
    }
    for (const e of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        walk(abs, [...relParts, e.name]);
      } else if (e.isFile() && e.name.endsWith(".md") && e.name !== "_INDEX.md") {
        const slug = [...relParts, e.name.slice(0, -3)].join("/");
        out.push({ path: abs, slug });
      }
    }
  };
  walk(root, []);
  return out;
}
// GLOBAL PREFLIGHT — before opening the store, never mid-insert. Two different records
// resolving to one id would MERGE them silently (one object, the other's relations grafted
// on), and the merge is invisible afterwards. Path-relative slugs make a collision within a
// source root impossible by construction, so this exists to catch the case the walker can
// still produce: the SAME file reachable twice, or a category listed twice in SOURCES.
// Refuse loudly instead of writing a merged graph (cross-review demanded a preflight).
function preflight(sources) {
  const seen = new Map(); // `${category}:${slug}` -> first path
  const clashes = [];
  for (const { dir, category } of sources) {
    for (const { path, slug } of listRecords(dir)) {
      const key = `${category}:${slug}`;
      const first = seen.get(key);
      if (first !== undefined) clashes.push({ key, first, second: path });
      else seen.set(key, path);
    }
  }
  return { total: seen.size, clashes };
}

const pf = preflight(SOURCES);
if (pf.clashes.length > 0) {
  console.error(`[rebuild-ontos] ABORTED — ${pf.clashes.length} id collision(s); nothing was written.`);
  for (const c of pf.clashes.slice(0, 10)) console.error(`  ${c.key}
    ${c.first}
    ${c.second}`);
  process.exit(1);
}
const store = new OntosStore(dbPath);
let files = 0;
let skipped = 0;
let objects = 0;
let relations = 0;
let links = 0;
let candGeneration = 0;
let candSeen = 0;
let candStaled = 0;
try {
  // One transaction = a TRUE rebuild: clear first (drop stale rows from deleted/
  // renamed records), then repopulate from the full walk. Atomic + fast.
  let orphanRels = 0;
  const orphanList = [];
  const diagnostics = [];
  store.transaction(() => {
    store.clear();
    // TWO-PASS: extract every file, upsert ALL objects, THEN all relations. A relation's
    // endpoints may live in a DIFFERENT file (cross-file `supersedes`, or a confirmed
    // relation re-derived from a source record's `ontos:` block whose target is elsewhere).
    // FKs are ON, so inserting a relation before its target object exists would abort the
    // whole rebuild — objects-first guarantees both ends are present.
    const allObjects = [];
    const allRelations = [];
    const allLinks = []; // untyped [[wikilink]] candidates (0.4.0) — persisted, no longer discarded
    for (const { dir, category } of SOURCES) {
      for (const { path, slug } of listRecords(dir)) {
        files++;
        const { frontmatter, body } = parseFrontmatter(readFileSync(path, "utf8"));
        const res = extractDeterministic({ path, slug, category, frontmatter, body });
        if (res.objects.length === 0 && res.relations.length === 0) skipped++; // nothing recognizable
        allObjects.push(...res.objects);
        allRelations.push(...res.relations);
        if (res.diagnostics) diagnostics.push(...res.diagnostics);
        links += res.links.length;
        allLinks.push(...res.links);
      }
    }
    for (const o of allObjects) {
      store.upsertObject(o);
      objects++;
    }
    for (const r of allRelations) {
      // Resilient: a relation pointing at an endpoint with no deterministic object (e.g. a
      // confirmed relation to an LLM-only node that has no record) would FK-fail. Skip+count
      // ONLY that orphan case; rethrow anything else (the unconfirmed-llm guard, a schema/
      // programmer error) so a real bug is never silently swallowed. A SQLite FK violation uses
      // ABORT — it backs out just the failed statement and leaves the transaction usable.
      try {
        store.upsertRelation(r);
        relations++;
      } catch (e) {
        const code = e && e.code;
        const msg = (e && e.message) || "";
        if (code === "SQLITE_CONSTRAINT_FOREIGNKEY" || /FOREIGN KEY constraint failed/i.test(msg)) {
          orphanRels++;
          orphanList.push(r);
        } else {
          throw e;
        }
      }
    }
    // Untyped wikilink candidates (0.4.0). Same transaction as the graph, but a
    // DIFFERENT lifecycle: candidates are never cleared by clear() (they carry human
    // verdicts), so they are reconciled by generation instead — bump once, upsert every
    // sighting, then stamp whatever was not seen this run as stale.
    candGeneration = store.nextCandidateGeneration();
    for (const l of allLinks) {
      store.upsertLinkCandidate(
        {
          sourceId: l.sourceId,
          targetRef: l.targetRef,
          evidencePath: l.evidence,
          anchor: l.anchor ?? "",
          occurrences: l.occurrences ?? 1,
        },
        candGeneration,
      );
      candSeen++;
    }
    candStaled = store.markUnseenCandidatesStale(candGeneration, new Date().toISOString());

  });
  console.log(
    `[rebuild-ontos] files=${files} skipped=${skipped} objects=${objects} relations=${relations} orphan-relations-skipped=${orphanRels} link-candidates=${candSeen}(gen ${candGeneration}, stale +${candStaled}) relation-diagnostics=${diagnostics.length}`,
  );
  // Loud, per-entry surfacing so an authoring mistake in a `relations:` field is
  // visible, not silently dropped (rejected entries) or quietly counted (a typed
  // target pointing at a record that doesn't exist → FK orphan). Capped to keep
  // the rebuild output readable.
  const CAP = 20;
  for (const d of diagnostics.slice(0, CAP)) {
    console.warn(`  [relations: rejected] ${d.source}: ${d.rel} -> ${d.target} — ${d.reason}`);
  }
  if (diagnostics.length > CAP) console.warn(`  …and ${diagnostics.length - CAP} more rejected relation(s)`);
  for (const r of orphanList.slice(0, CAP)) {
    // Endpoint-neutral: an FK orphan can be a missing SOURCE or TARGET object. Include the
    // evidence path so an authored `relations:` entry is traceable to its record.
    console.warn(`  [relation orphaned] ${r.sourceId} ${r.rel} ${r.targetId} — endpoint object not found${r.evidence ? ` (from ${r.evidence})` : ""}`);
  }
  if (orphanList.length > CAP) console.warn(`  …and ${orphanList.length - CAP} more orphaned relation(s)`);
  console.log(`[rebuild-ontos] db: ${store.dbPath}`);
} finally {
  store.close();
}
