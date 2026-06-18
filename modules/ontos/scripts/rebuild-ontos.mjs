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

const args = process.argv.slice(2);
let dataDir = resolve(process.cwd(), "data");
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
try {
  // One transaction = a TRUE rebuild: clear first (drop stale rows from deleted/
  // renamed records), then repopulate from the full walk. Atomic + fast.
  store.transaction(() => {
    store.clear();
    for (const { dir, category } of SOURCES) {
      for (const path of listMd(dir)) {
        files++;
        const { frontmatter, body } = parseFrontmatter(readFileSync(path, "utf8"));
        const res = extractDeterministic({ path, category, frontmatter, body });
        if (res.objects.length === 0) skipped++; // no recognizable fields (e.g. malformed/empty frontmatter)
        for (const o of res.objects) {
          store.upsertObject(o);
          objects++;
        }
        for (const r of res.relations) {
          store.upsertRelation(r);
          relations++;
        }
        links += res.links.length;
      }
    }
  });
  console.log(
    `[rebuild-ontos] files=${files} skipped=${skipped} objects=${objects} relations=${relations} link-candidates=${links}`,
  );
  console.log(`[rebuild-ontos] db: ${store.dbPath}`);
} finally {
  store.close();
}
