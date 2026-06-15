#!/usr/bin/env node
// One-shot CLI — rebuild the memory sqlite index from data/_memory/*.md.
// Usage from a vortex instance root:
//   npx rebuild-memory-sqlite                       # default paths
//   npx rebuild-memory-sqlite --memory-dir <p> --db <p>
//
// Operator decision 4 (2026-05-29): rebuild is a one-shot CLI, not a
// filesystem watcher. Watcher waits until Phase 11c lands and we know
// whether reactive update is needed for the recall pipeline.

import { resolve } from "node:path";
import { MemorySqliteStore, rebuildFromMemoryDir } from "../dist/sqlite/index.js";

const args = process.argv.slice(2);
let memoryDir = resolve(process.cwd(), "data/_memory");
let dbPath = resolve(process.cwd(), "data/_indexes/memory.sqlite");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--memory-dir" && i + 1 < args.length) {
    memoryDir = resolve(args[++i]);
  } else if (args[i] === "--db" && i + 1 < args.length) {
    dbPath = resolve(args[++i]);
  } else if (args[i] === "--help" || args[i] === "-h") {
    console.log("Usage: rebuild-memory-sqlite [--memory-dir <p>] [--db <p>]");
    process.exit(0);
  }
}

console.log(`[rebuild] memory dir: ${memoryDir}`);
console.log(`[rebuild] sqlite db:  ${dbPath}`);

const store = new MemorySqliteStore(dbPath);
try {
  const result = await rebuildFromMemoryDir(store, memoryDir);
  console.log(
    `[rebuild] scanned=${result.scanned} upserted=${result.upserted} skipped=${result.skipped} deleted=${result.deleted}`,
  );
} finally {
  store.close();
}
