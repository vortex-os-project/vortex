#!/usr/bin/env node
// One-shot CLI — rebuild the memory vector index (and optionally session vectors).
// Usage from a vortex instance root:
//   npx rebuild-memory-vector                    # memory vectors only
//   npx rebuild-memory-vector --sessions         # memory + session-archive vectors
//   npx rebuild-memory-vector --sessions-only    # session vectors only
//   npx rebuild-memory-vector --data-dir <p> --db <p>
//
// Phase 11c + follow-up (2026-05-29): memory and session vectors share the
// same memory.sqlite (operator decision 3). Session vectors are topic chunks
// found by embedding-similarity segmentation. The default local embedder
// downloads its model (~470 MB multilingual) on first run and caches it.
// Run `rebuild-memory-sqlite` first if the sqlite store is empty/stale.

import { resolve, join } from "node:path";
import { MemorySqliteStore } from "../dist/sqlite/index.js";
import { MemoryVectorStore, createLocalEmbedder } from "../dist/vector/index.js";
import { SessionArchiveStore } from "../dist/sessionArchive/index.js";
import { resolveInstanceDataDir } from "./instance-root.mjs";

const args = process.argv.slice(2);
// Default: the enclosing instance, not the cwd (see instance-root.mjs).
// An explicit --data-dir below still overrides it.
let dataDir = resolveInstanceDataDir(resolve(process.cwd(), "data"));
let dbPath = null;
let doSessions = false;
let sessionsOnly = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--data-dir" && i + 1 < args.length) dataDir = resolve(args[++i]);
  else if (args[i] === "--db" && i + 1 < args.length) dbPath = resolve(args[++i]);
  else if (args[i] === "--sessions") doSessions = true;
  else if (args[i] === "--sessions-only") { doSessions = true; sessionsOnly = true; }
  else if (args[i] === "--help" || args[i] === "-h") {
    console.log("Usage: rebuild-memory-vector [--sessions | --sessions-only] [--data-dir <p>] [--db <p>]");
    process.exit(0);
  }
}
if (!dbPath) dbPath = join(dataDir, "_indexes", "memory.sqlite");

console.log(`[rebuild-vector] data dir:  ${dataDir}`);
console.log(`[rebuild-vector] sqlite db: ${dbPath}`);
console.log(`[rebuild-vector] embedder:  local (downloads model on first run)`);

const embed = createLocalEmbedder();
const vector = new MemoryVectorStore({ db: dbPath });
try {
  if (!sessionsOnly) {
    const sqlite = new MemorySqliteStore(dbPath);
    try {
      // Full rebuild: force re-embed of every memory (the escape hatch for an
      // embedder/model change, which content-hash incremental can't detect).
      const r = await vector.rebuild(sqlite, embed, { force: true });
      console.log(`[rebuild-vector] memory: indexed=${r.indexed} skipped=${r.skipped} pruned=${r.pruned}`);
    } finally {
      sqlite.close();
    }
  }
  if (doSessions) {
    const sessions = new SessionArchiveStore(dataDir);
    try {
      const r = await vector.rebuildSessions(sessions, embed);
      console.log(`[rebuild-vector] sessions: sessions=${r.sessions} chunks=${r.chunks} pruned=${r.prunedSessions}`);
    } finally {
      sessions.close();
    }
  }
} finally {
  vector.close();
}
