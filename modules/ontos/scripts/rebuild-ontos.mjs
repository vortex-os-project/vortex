#!/usr/bin/env node
// Rebuild the ontos sqlite index from VortEX records (Phase 1, deterministic-first).
//
// TODO(phase1): walk data/ records -> extractDeterministic -> upsert into the
// OntosStore; then offer the unconfirmed candidates for human confirmation and
// write the confirmed ones back to each record's frontmatter `ontos:` block
// (§5-bis). The exact pipeline is in the instance build spec (§4).
import { resolve } from "node:path";
import { OntosStore } from "../dist/sqlite/index.js";

const dbPath = resolve(process.cwd(), "data/_indexes/ontos.sqlite");
const store = new OntosStore(dbPath);
try {
  console.log(`[rebuild-ontos] store ready at ${store.dbPath} — extraction is TODO(phase1).`);
} finally {
  store.close();
}
