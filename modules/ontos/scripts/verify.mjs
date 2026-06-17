#!/usr/bin/env node
// Self-test for @vortex-os/ontos (no test framework — pure node assertions).
// Exercises the sqlite store end-to-end: objects, idempotent relations, alias
// resolution, recursive hop-capped + cycle-guarded traversal, recurrence count,
// and the two action entry points. Proves the lightweight DB does the job (no
// graph DB needed). Run AFTER `npm run build` (imports from dist/).
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OntosStore, makeRelId } from "../dist/sqlite/index.js";
import { why, recurringFailureGuard } from "../dist/actions/index.js";

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.message}`);
    failed++;
  }
}

const tmp = mkdtempSync(join(tmpdir(), "vortex-ontos-"));
const store = new OntosStore(join(tmp, "ontos.sqlite"));
try {
  console.log("[verify-ontos] sqlite store");

  store.upsertObject({ id: "decision:A", type: "decision", label: "A" });
  store.upsertObject({ id: "decision:B", type: "decision", label: "B" });
  store.upsertObject({ id: "decision:C", type: "decision", label: "C" });
  store.upsertObject({
    id: "problem:failure:dist-trap",
    type: "problem",
    subtype: "failure",
    label: "dist trap",
  });
  store.upsertObject({
    id: "problem:failure:dist-trap-2",
    type: "problem",
    subtype: "failure",
    label: "dist trap (recurrence)",
  });

  const rAB = makeRelId("decision:A", "supersedes", "decision:B");
  store.upsertRelation({
    relId: rAB,
    rel: "supersedes",
    sourceId: "decision:A",
    targetId: "decision:B",
    provenance: "deterministic",
    confidence: 1,
  });
  store.upsertRelation({
    relId: makeRelId("decision:B", "supersedes", "decision:C"),
    rel: "supersedes",
    sourceId: "decision:B",
    targetId: "decision:C",
    provenance: "deterministic",
    confidence: 1,
  });
  store.upsertRelation({
    relId: makeRelId("problem:failure:dist-trap", "recurs-as", "problem:failure:dist-trap-2"),
    rel: "recurs-as",
    sourceId: "problem:failure:dist-trap",
    targetId: "problem:failure:dist-trap-2",
    provenance: "deterministic",
    confidence: 1,
  });
  store.addAlias("V01", "decision:A");

  check("makeRelId is deterministic (idempotent key)", () => {
    assert.equal(makeRelId("decision:A", "supersedes", "decision:B"), rAB);
  });
  check("upsertRelation is idempotent on relId (no duplicate)", () => {
    store.upsertRelation({
      relId: rAB,
      rel: "supersedes",
      sourceId: "decision:A",
      targetId: "decision:B",
      provenance: "deterministic",
      confidence: 0.9,
    });
    assert.equal(store.neighbors("decision:A", ["supersedes"]).length, 1);
  });
  check("getObject round-trips", () => {
    assert.equal(store.getObject("decision:A")?.label, "A");
    assert.equal(store.getObject("nope"), null);
  });
  check("resolveAlias: object id wins, then alias, else null", () => {
    assert.equal(store.resolveAlias("decision:A"), "decision:A");
    assert.equal(store.resolveAlias("V01"), "decision:A");
    assert.equal(store.resolveAlias("unknown"), null);
  });
  check("traverse: 2-hop chain A->B->C, ordered by depth", () => {
    const steps = store.traverse("decision:A", { maxHops: 3, rels: ["supersedes"] });
    assert.deepEqual(steps.map((s) => s.nodeId), ["decision:B", "decision:C"]);
    assert.equal(steps[1].depth, 2);
    assert.deepEqual(steps[1].path, ["decision:A", "decision:B", "decision:C"]);
  });
  check("traverse: hop cap honored (maxHops=1 -> only B)", () => {
    const ids = store.traverse("decision:A", { maxHops: 1, rels: ["supersedes"] }).map((s) => s.nodeId);
    assert.deepEqual(ids, ["decision:B"]);
  });
  check("why() walks the reasoning relations", () => {
    assert.deepEqual(why(store, "decision:A").map((s) => s.nodeId), ["decision:B", "decision:C"]);
  });
  check("recurringFailureGuard fires at/over threshold, null below", () => {
    const hit = recurringFailureGuard(store, "problem:failure:dist-trap", 1);
    assert.ok(hit && hit.recurrence >= 1);
    assert.equal(recurringFailureGuard(store, "problem:failure:dist-trap", 5), null);
  });

  // Introduce a cycle (C supersedes A) — traversal must terminate, not loop.
  store.upsertRelation({
    relId: makeRelId("decision:C", "supersedes", "decision:A"),
    rel: "supersedes",
    sourceId: "decision:C",
    targetId: "decision:A",
    provenance: "deterministic",
    confidence: 1,
  });
  check("traverse is cycle-guarded (terminates; no node revisits its path)", () => {
    const steps = store.traverse("decision:A", { maxHops: 3, rels: ["supersedes"] });
    assert.deepEqual(steps.map((s) => s.nodeId), ["decision:B", "decision:C"]);
  });
} finally {
  store.close();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n[verify-ontos] ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
