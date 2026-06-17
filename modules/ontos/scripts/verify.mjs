#!/usr/bin/env node
// Self-test for @vortex-os/ontos (no test framework — pure node assertions).
// Covers the sqlite store (objects, idempotent relations, alias resolution,
// hop-capped + cycle-guarded recursive traversal, recurrence count), the two
// action entry points, and the deterministic extractor (failure / decision /
// memory + an extract->upsert->guard end-to-end). Run AFTER `npm run build`.
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OntosStore, makeRelId } from "../dist/sqlite/index.js";
import { why, recurringFailureGuard } from "../dist/actions/index.js";
import { extractDeterministic } from "../dist/extract/index.js";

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

  const rAB = makeRelId("decision:A", "supersedes", "decision:B");
  store.upsertRelation({ relId: rAB, rel: "supersedes", sourceId: "decision:A", targetId: "decision:B", provenance: "deterministic", confidence: 1 });
  store.upsertRelation({ relId: makeRelId("decision:B", "supersedes", "decision:C"), rel: "supersedes", sourceId: "decision:B", targetId: "decision:C", provenance: "deterministic", confidence: 1 });
  store.addAlias("V01", "decision:A");

  check("makeRelId is deterministic (idempotent key)", () => {
    assert.equal(makeRelId("decision:A", "supersedes", "decision:B"), rAB);
  });
  check("upsertRelation is idempotent on relId (no duplicate)", () => {
    store.upsertRelation({ relId: rAB, rel: "supersedes", sourceId: "decision:A", targetId: "decision:B", provenance: "deterministic", confidence: 0.9 });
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
    assert.deepEqual(store.traverse("decision:A", { maxHops: 1, rels: ["supersedes"] }).map((s) => s.nodeId), ["decision:B"]);
  });
  check("why() walks the reasoning relations", () => {
    assert.deepEqual(why(store, "decision:A").map((s) => s.nodeId), ["decision:B", "decision:C"]);
  });
  check("traverse is cycle-guarded (terminates)", () => {
    store.upsertRelation({ relId: makeRelId("decision:C", "supersedes", "decision:A"), rel: "supersedes", sourceId: "decision:C", targetId: "decision:A", provenance: "deterministic", confidence: 1 });
    assert.deepEqual(store.traverse("decision:A", { maxHops: 3, rels: ["supersedes"] }).map((s) => s.nodeId), ["decision:B", "decision:C"]);
  });

  console.log("[verify-ontos] deterministic extractor");

  const failure1 = {
    path: "/data/_failures/2026-06-11_0308-demo-key.md",
    category: "failure",
    frontmatter: { type: "failure", recurrence_key: "demo-key", rule: "feedback_demo_rule" },
    body: "occurrence one",
  };
  const failure2 = {
    path: "/data/_failures/2026-06-13_2107-demo-key.md",
    category: "failure",
    frontmatter: { type: "failure", recurrence_key: "demo-key" },
    body: "occurrence two (no rule)",
  };

  check("extract failure: class + occurrence objects, recurs-as + covered-by", () => {
    const r = extractDeterministic(failure1);
    const ids = r.objects.map((o) => o.id).sort();
    assert.deepEqual(ids, ["problem:failure:demo-key", "problem:failure:demo-key@2026-06-11_0308-demo-key", "rule:feedback_demo_rule"]);
    const rels = r.relations.map((x) => x.rel).sort();
    assert.deepEqual(rels, ["covered-by", "recurs-as"]);
  });
  check("extract failure without rule: no covered-by", () => {
    assert.equal(extractDeterministic(failure2).relations.some((x) => x.rel === "covered-by"), false);
  });
  check("extract decision: decision object + wikilink as link candidate (not a relation)", () => {
    const r = extractDeterministic({
      path: "/data/decision-log/2026-06-18-x.md",
      category: "decision",
      frontmatter: { type: "decision-log" },
      body: "# Why X\n\nbecause of [[2026-06-17-prior|prior]].",
    });
    assert.equal(r.objects[0].id, "decision:2026-06-18-x");
    assert.equal(r.objects[0].label, "Why X");
    assert.equal(r.relations.length, 0);
    assert.equal(r.links.length, 1);
    assert.equal(r.links[0].targetRef, "2026-06-17-prior");
  });
  check("extract memory: rule object labeled by name; _INDEX skipped", () => {
    const r = extractDeterministic({ path: "/data/_memory/feedback_demo_rule.md", category: "memory", frontmatter: { name: "Demo rule" }, body: "see [[other]]" });
    assert.equal(r.objects[0].id, "rule:feedback_demo_rule");
    assert.equal(r.objects[0].label, "Demo rule");
    assert.equal(extractDeterministic({ path: "/data/_memory/_INDEX.md", category: "memory", frontmatter: {}, body: "" }).objects.length, 0);
  });
  check("end-to-end: two occurrences of one key -> guard fires at threshold 2", () => {
    for (const f of [failure1, failure2]) {
      const r = extractDeterministic(f);
      r.objects.forEach((o) => store.upsertObject(o));
      r.relations.forEach((x) => store.upsertRelation(x));
    }
    assert.equal(store.recurrenceCount("problem:failure:demo-key"), 2);
    assert.ok(recurringFailureGuard(store, "problem:failure:demo-key", 2));
    assert.equal(recurringFailureGuard(store, "problem:failure:demo-key", 3), null);
  });
  check("guard normalizes an occurrence id to its class", () => {
    assert.ok(recurringFailureGuard(store, "problem:failure:demo-key@2026-06-11_0308-demo-key", 2));
  });
  check("clear() makes rebuild a true rebuild (stale rows gone)", () => {
    store.transaction(() => store.clear());
    assert.equal(store.recurrenceCount("problem:failure:demo-key"), 0);
    assert.equal(store.getObject("decision:A"), null);
  });
} finally {
  store.close();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n[verify-ontos] ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
