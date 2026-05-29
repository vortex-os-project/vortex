#!/usr/bin/env node
// One-shot CLI — rebuild the memory vector index from the sqlite store.
// Usage from a vortex instance root:
//   npx rebuild-memory-vector                        # default paths + local embedder
//   npx rebuild-memory-vector --db <p>
//
// Phase 11c (2026-05-29): vectors live in the same memory.sqlite as the
// sqlite namespace (operator decision 3), so rebuilding vectors only needs
// the DB path. The default local embedder downloads its model (~90 MB) on
// first run and caches it — expect a one-time delay on a cold cache.
//
// Run `rebuild-memory-sqlite` first if the sqlite store is empty/stale;
// the vector index is derived from it.

import { resolve } from "node:path";
import { MemorySqliteStore } from "../dist/sqlite/index.js";
import { MemoryVectorStore, createLocalEmbedder } from "../dist/vector/index.js";

const args = process.argv.slice(2);
let dbPath = resolve(process.cwd(), "data/_indexes/memory.sqlite");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--db" && i + 1 < args.length) {
    dbPath = resolve(args[++i]);
  } else if (args[i] === "--help" || args[i] === "-h") {
    console.log("Usage: rebuild-memory-vector [--db <p>]");
    process.exit(0);
  }
}

console.log(`[rebuild-vector] sqlite db: ${dbPath}`);
console.log(`[rebuild-vector] embedder:  local (downloads model on first run)`);

const sqlite = new MemorySqliteStore(dbPath);
const vector = new MemoryVectorStore({ db: dbPath });
const embed = createLocalEmbedder();
try {
  const result = await vector.rebuild(sqlite, embed);
  console.log(
    `[rebuild-vector] indexed=${result.indexed} skipped=${result.skipped} pruned=${result.pruned}`,
  );
} finally {
  vector.close();
  sqlite.close();
}
