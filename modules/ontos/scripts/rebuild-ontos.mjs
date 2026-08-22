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
  // LAST: the ontos-owned record of CONFIRMED conversation knowledge (Phase-2
  // durability). Read last so every deterministic object a confirmed relation might
  // reference already exists before its FK relation is upserted.
  { dir: join(dataDir, "ontos"), category: "ontos" },
];

// FLAT listing (non-recursive): the extracted categories (_failures, decision-log,
// _memory) are flat dirs, so file basenames are unique within each — which keeps
// occurrence ids unique AND portable across machines (a full-path id would differ
// by OS path separator). Subdirectories are intentionally not descended.
function listMd(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return []; // dir absent — skip
  }
  // isFile() is false for symlinks, so a symlinked *.md is not followed out of data/.
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(".md") && e.name !== "_INDEX.md")
    .map((e) => join(dir, e.name));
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
      for (const path of listMd(dir)) {
        files++;
        const { frontmatter, body } = parseFrontmatter(readFileSync(path, "utf8"));
        const res = extractDeterministic({ path, category, frontmatter, body });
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
