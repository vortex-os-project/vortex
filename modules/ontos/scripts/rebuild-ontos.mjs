#!/usr/bin/env node
// Rebuild the ontos sqlite index from a VortEX instance's records (Phase 1,
// deterministic — no LLM, read-only on your files). Walks the record dirs,
// parses frontmatter, runs deterministic extraction, and upserts objects +
// typed relations. Untyped wikilink candidates are counted but not stored
// (they need human typing/confirmation — that lands with the confirm UX).
//
// The walk/extract/upsert core lives in src/rebuild.ts (rebuildDeterministic) so the
// extraction-sync reconcile can run the same rebuild inside its own transaction; this
// script is the CLI wrapper and keeps its output unchanged.
//
// Usage:  rebuild-ontos [--data-dir <dir>] [--db <path>] [--full]
//   --full (sync mode): ignore the source-hash cache and re-hash every source (design §17).
import { join, resolve } from "node:path";
import { OntosStore } from "../dist/sqlite/index.js";
import { rebuildDeterministic, rebuildPreflight, rebuildSources } from "../dist/rebuild.js";
import { resolveInstanceDataDir } from "./instance-root.mjs";
import { syncEnabledFromConfig } from "../dist/config.js";

const args = process.argv.slice(2);
// Default: the enclosing instance, not the cwd (see instance-root.mjs).
// An explicit --data-dir below still overrides it.
let dataDir = resolveInstanceDataDir(resolve(process.cwd(), "data"));
let dbPath = null;
let fullVerify = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--data-dir" && args[i + 1]) dataDir = resolve(args[++i]);
  else if (args[i] === "--db" && args[i + 1]) dbPath = resolve(args[++i]);
  else if (args[i] === "--full") fullVerify = true;
}
if (!dbPath) dbPath = join(dataDir, "_indexes", "ontos.sqlite");

// GLOBAL PREFLIGHT — before opening the store, never mid-insert (see src/rebuild.ts).
// Refuse loudly instead of writing a merged graph (cross-review demanded a preflight).
const pf = rebuildPreflight(rebuildSources(dataDir));
if (pf.clashes.length > 0) {
  console.error(`[rebuild-ontos] ABORTED — ${pf.clashes.length} id collision(s); nothing was written.`);
  for (const c of pf.clashes.slice(0, 10)) console.error(`  ${c.key}
    ${c.first}
    ${c.second}`);
  process.exit(1);
}
// EXTRACTION SYNC (opt-in: ontos.sync.enabled === true): the FULL reconcile — deterministic rebuild
// + projection reset + replay of every artifact/verdict file, in one transaction (design §7).
if (syncEnabledFromConfig(dataDir)) {
  const { runRebuildSync } = await import("./sync-mode.mjs");
  process.exit(runRebuildSync({ dataDir, dbPath, fullVerify }));
}
const store = new OntosStore(dbPath);
try {
  // One transaction = a TRUE rebuild: clear first (drop stale rows from deleted/
  // renamed records), then repopulate from the full walk. Atomic + fast.
  let res;
  store.transaction(() => {
    res = rebuildDeterministic(store, dataDir);
  });
  const { files, skipped, objects, relations, orphanList, diagnostics, candGeneration, candSeen, candStaled } = res;
  console.log(
    `[rebuild-ontos] files=${files} skipped=${skipped} objects=${objects} relations=${relations} orphan-relations-skipped=${orphanList.length} link-candidates=${candSeen}(gen ${candGeneration}, stale +${candStaled}) relation-diagnostics=${diagnostics.length}`,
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
