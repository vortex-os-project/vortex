#!/usr/bin/env node
// Self-test for @vortex-os/ontos (no test framework — pure node assertions).
// Covers the sqlite store (objects, idempotent relations, alias resolution,
// hop-capped + cycle-guarded recursive traversal, recurrence count), the two
// action entry points, and the deterministic extractor (failure / decision /
// memory + an extract->upsert->guard end-to-end). Run AFTER `npm run build`.
import assert from "node:assert";
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { execFileSync, spawnSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import Database from "better-sqlite3";
import { OntosStore, makeRelId } from "../dist/sqlite/index.js";
import { why, recurringFailureGuard, proposalHints, guardEligibleProposals } from "../dist/actions/index.js";
import { crossVendorEgressFromConfig, crossVendorEgressFromConfigObject } from "../dist/index.js";
import { extractDeterministic } from "../dist/extract/index.js";
import { rebuildSources } from "../dist/rebuild.js";
import {
  ingestProposals,
  validateProposal,
  buildEnrichmentRequest,
  extractionHash,
  needsEnrichment,
  typeFromId,
  parseTranscript,
  chunkMessages,
  anchorValid,
  quoteHash,
  buildConversationRequest,
  createLocalResolver,
  ingestConversationProposals,
  validateObjectProposal,
  tierObjectProposal,
  ingestObjectProposals,
  classifySensitivity,
  candidateSensitivity,
  crossVendorEgressEligible,
  egressPayload,
  QUOTE_EGRESS_CAP,
  deriveConversationUse,
  deriveGuardEligible,
  applyDecay,
  clampToParent,
  initialScore,
  evidenceKindFromVerifiedBy,
  sameUtcDay,
  SCORE,
  enrichmentStatus,
  conversationBacklog,
  recordDate,
  writeExtractionRun,
  readExtractionRun,
  clearExtractionRun,
  isSafeModelId,
  parseEconomyModelPolicy,
  selectCodexEconomyModel,
  resolveEconomyModel,
} from "../dist/enrich/index.js";
import { writebackRelation, confirmAndWriteback } from "../dist/writeback.js";
import { writeConversationRecord, serializeConversationRecord, readConversationRecord } from "../dist/conversation-record.js";
import { parseFrontmatter } from "../dist/internal/frontmatter.js";
import { makeCandId } from "../dist/sqlite/store.js";
import { classifyPrivacyValue, privacyForRecord } from "../dist/privacy.js";
import { domainRangeViolated, DOMAIN_RANGE, RELATION_TYPES } from "../dist/enrich/domain-range.js";
import { pendingLinkCandidates } from "../dist/enrich/index.js";
import * as sync from "../dist/sync/index.js";
import { verdictWrittenMessage } from "./sync-mode.mjs";
import { cpSync, statSync, symlinkSync, readdirSync, rmdirSync, unlinkSync, writeSync, utimesSync, renameSync } from "node:fs";
import { relative, sep } from "node:path";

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
  console.log("[verify-ontos] economy model policy");
  const modelPolicy = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "model-policy.json"), "utf8"));
  const futureCatalog = {
    models: [
      { slug: "gpt-9-frontier", description: "Most capable", visibility: "list", priority: 1 },
      { slug: "gpt-9-nano", description: "Cheapest model", visibility: "list", priority: 4 },
      { slug: "review-mini", description: "Cost-efficient auto-review", visibility: "list", priority: 2 },
    ],
  };
  check("economy policy resolves the Claude family alias", () => {
    assert.equal(resolveEconomyModel("claude", modelPolicy), "haiku");
  });
  check("economy policy selects a future cheap Codex model and excludes auto-review", () => {
    assert.equal(selectCodexEconomyModel(futureCatalog, modelPolicy), "gpt-9-nano");
  });
  check("economy policy rejects regex-like signals and unsafe model ids", () => {
    assert.equal(isSafeModelId("mini;whoami"), false);
    assert.throws(() => parseEconomyModelPolicy({
      ...modelPolicy,
      codex: { ...modelPolicy.codex, economySignals: [".*"] },
    }), /invalid economy model signals/);
  });
  check("resolve-ontos-model CLI exposes the Claude economy alias", () => {
    const result = spawnSync(process.execPath, [
      join(dirname(fileURLToPath(import.meta.url)), "resolve-economy-model.mjs"),
      "--backend", "claude", "--json",
    ], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { backend: "claude", model: "haiku", policy: "economy" });
  });
  check("package exports and ships the economy policy + resolver bin", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    assert.equal(pkg.exports["./model-policy.json"], "./model-policy.json");
    assert.equal(pkg.bin["resolve-ontos-model"], "scripts/resolve-economy-model.mjs");
    assert.ok(pkg.files.includes("model-policy.json"));
    assert.ok(pkg.files.includes("scripts/resolve-economy-model.mjs"));
    assert.ok(existsSync(join(root, "model-policy.json")));
    assert.ok(existsSync(join(root, "scripts", "resolve-economy-model.mjs")));
  });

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
  check("extract doc: no title field → labeled by the body's H1, not the file name", () => {
    // The H1 pattern read /^#s+/ (a missing backslash), so a doc without `title:` fell back to
    // its file name unless the heading happened to start with "#s".
    const doc = (body, frontmatter = {}) =>
      extractDeterministic({ path: "/data/projects/a/meeting-notes.md", category: "project", frontmatter, body }).objects[0].label;
    assert.equal(doc("# 주간 회의 메모\n\n본문"), "주간 회의 메모");
    assert.equal(doc("intro\n\n#  Design review  \n"), "Design review");
    assert.equal(doc("#section-without-space\n"), "meeting-notes", "a '#word' line is not a heading");
    assert.equal(doc("# Body heading\n", { title: "Front title" }), "Front title", "title: still wins");
    assert.equal(doc("no heading here"), "meeting-notes");
  });
  check("extract runbook: action object labeled by H1; _INDEX skipped; wikilinks as candidates", () => {
    const r = extractDeterministic({ path: "/data/runbooks/restore-db.md", category: "runbook", frontmatter: {}, body: "# Restore the DB\nsteps... see [[backup-policy]]" });
    assert.equal(r.objects[0].id, "action:restore-db");
    assert.equal(r.objects[0].type, "action");
    assert.equal(r.objects[0].label, "Restore the DB");
    assert.equal(r.relations.length, 0);
    assert.equal(r.links[0].targetRef, "backup-policy"); // wikilink = candidate, not a relation
    assert.equal(extractDeterministic({ path: "/data/runbooks/_INDEX.md", category: "runbook", frontmatter: {}, body: "" }).objects.length, 0);
  });
  check("extract decision relations: field -> typed deterministic relations", () => {
    const r = extractDeterministic({
      path: "/data/decision-log/2026-06-23-vocab.md",
      category: "decision",
      frontmatter: {
        type: "decision-log",
        relations: [
          { applies: "feedback_codex" }, // bare slug, applies range = [rule] -> rule:feedback_codex
          { "builds-on": "decision:2026-06-20-prior" }, // typed
          { "relates-to": "rule:some_rule" }, // cross-type, legal because relates-to is any/any
        ],
      },
      body: "# Vocab\n\nsee [[2026-06-20-prior]].",
    });
    const rels = r.relations.map((x) => `${x.rel} ${x.sourceId} -> ${x.targetId}`).sort();
    assert.deepEqual(rels, [
      "applies decision:2026-06-23-vocab -> rule:feedback_codex",
      "builds-on decision:2026-06-23-vocab -> decision:2026-06-20-prior",
      "relates-to decision:2026-06-23-vocab -> rule:some_rule",
    ]);
    assert.equal(r.relations.every((x) => x.provenance === "deterministic" && x.confidence === 1), true);
    assert.equal(r.diagnostics ?? undefined, undefined); // all valid -> no diagnostics
    assert.equal(r.links.length, 1); // body wikilink still a candidate, untouched
  });
  check("extract relations: field -> rejected entries become diagnostics, not relations", () => {
    const r = extractDeterministic({
      path: "/data/decision-log/2026-06-23-bad.md",
      category: "decision",
      frontmatter: {
        type: "decision-log",
        relations: [
          { frobnicate: "rule:x" }, // unknown relation type
          { "builds-on": "bareslug" }, // ambiguous (range = decision|rule), needs typed id
          { applies: "decision:foo" }, // domain/range violation (applies range = rule, target is a decision)
          { "relates-to": "rule:ok" }, // one valid entry survives
        ],
      },
      body: "# Bad",
    });
    assert.equal(r.relations.length, 1);
    assert.equal(r.relations[0].targetId, "rule:ok");
    const reasons = (r.diagnostics ?? []).map((d) => `${d.rel}:${d.reason}`).sort();
    assert.deepEqual(reasons, [
      "applies:domain/range violation (decision applies decision)",
      "builds-on:ambiguous target — write a typed id (type:slug)",
      "frobnicate:unknown relation type",
    ]);
  });
  check("relations: malformed typed target (bad prefix / empty slug) is rejected, not re-prefixed", () => {
    const r = extractDeterministic({
      path: "/data/decision-log/2026-06-23-typo.md",
      category: "decision",
      frontmatter: {
        type: "decision-log",
        relations: [
          { applies: "decison:foo" }, // typo'd prefix (not an object type) — must NOT become rule:decison:foo
          { "builds-on": "rule:" }, // empty slug
          { applies: "feedback_ok" }, // valid bare slug survives
        ],
      },
      body: "# Typo",
    });
    assert.equal(r.relations.length, 1);
    assert.equal(r.relations[0].targetId, "rule:feedback_ok");
    const reasons = (r.diagnostics ?? []).map((d) => d.reason).sort();
    assert.deepEqual(reasons, [
      "malformed typed target (expected type:slug)",
      "malformed typed target (expected type:slug)",
    ]);
  });
  check("relations: a non-list field is surfaced as a diagnostic (not silently dropped)", () => {
    const r = extractDeterministic({
      path: "/data/decision-log/2026-06-23-shape.md",
      category: "decision",
      frontmatter: { type: "decision-log", relations: { applies: "rule:x" } }, // map, not a list
      body: "# Shape",
    });
    assert.equal(r.relations.length, 0);
    assert.equal((r.diagnostics ?? []).length, 1);
    assert.match(r.diagnostics[0].reason, /must be a list/);
  });
  check("relations: field applies to memory (rule source) with correct domain check", () => {
    const r = extractDeterministic({
      path: "/data/_memory/feedback_a.md",
      category: "memory",
      frontmatter: { name: "Rule A", relations: [{ "builds-on": "rule:feedback_b" }] },
      body: "body",
    });
    assert.equal(r.relations.length, 1);
    assert.equal(r.relations[0].rel, "builds-on");
    assert.equal(r.relations[0].sourceId, "rule:feedback_a");
    assert.equal(r.relations[0].targetId, "rule:feedback_b");
  });
  check("why() walks builds-on + applies, excludes relates-to", () => {
    const s = new OntosStore(":memory:");
    try {
      for (const o of [
        { id: "decision:W", type: "decision", label: "W" },
        { id: "decision:X", type: "decision", label: "X" },
        { id: "rule:R", type: "rule", label: "R" },
        { id: "decision:N", type: "decision", label: "N" },
      ])
        s.upsertObject(o);
      const det = (sourceId, rel, targetId) => ({ relId: makeRelId(sourceId, rel, targetId), rel, sourceId, targetId, provenance: "deterministic", confidence: 1, confirmed: null, evidence: "t" });
      s.upsertRelation(det("decision:W", "builds-on", "decision:X")); // lineage -> walked
      s.upsertRelation(det("decision:W", "applies", "rule:R")); // rule applied -> walked
      s.upsertRelation(det("decision:W", "relates-to", "decision:N")); // generic -> NOT walked
      const reached = why(s, "decision:W").map((x) => x.nodeId).sort();
      assert.deepEqual(reached, ["decision:X", "rule:R"]);
    } finally {
      s.close();
    }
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
  check("guard joins remedies from the trusted graph (covered-by/resolved-by, dedup, type filter, sorted)", () => {
    const det = (sourceId, rel, targetId) => ({
      relId: makeRelId(sourceId, rel, targetId),
      rel,
      sourceId,
      targetId,
      provenance: "deterministic",
      confidence: 1,
      confirmed: null,
      evidence: "t",
    });
    store.upsertObject({ id: "rule:feedback_demo_b", type: "rule", label: "demo rule B" });
    store.upsertObject({ id: "rule:feedback_demo_a", type: "rule", label: "demo rule A" });
    store.upsertObject({ id: "action:demo-runbook", type: "action", label: "demo runbook" });
    store.upsertObject({ id: "decision:not-a-rule", type: "decision", label: "not a rule" });
    store.upsertRelation(det("problem:failure:demo-key", "covered-by", "rule:feedback_demo_b"));
    store.upsertRelation(det("problem:failure:demo-key", "covered-by", "rule:feedback_demo_a"));
    store.upsertRelation(det("problem:failure:demo-key", "resolved-by", "action:demo-runbook"));
    // a mis-typed covered-by target must be dropped, never shown as a remedy
    store.upsertRelation(det("problem:failure:demo-key", "covered-by", "decision:not-a-rule"));
    const hit = recurringFailureGuard(store, "problem:failure:demo-key", 2);
    assert.ok(hit);
    assert.deepEqual(hit.coveredBy, [
      { id: "rule:feedback_demo_a", label: "demo rule A" },
      { id: "rule:feedback_demo_b", label: "demo rule B" },
      // from the failure fixtures' own `rule:` frontmatter (extracted earlier in this suite)
      { id: "rule:feedback_demo_rule", label: "feedback_demo_rule" },
    ]); // sorted by id, decision dropped
    assert.deepEqual(hit.resolvedBy, [{ id: "action:demo-runbook", label: "demo runbook" }]);
    // an occurrence id resolves to the class and carries the same remedies
    const viaOcc = recurringFailureGuard(store, "problem:failure:demo-key@2026-06-11_0308-demo-key", 2);
    assert.deepEqual(viaOcc?.coveredBy, hit.coveredBy);
    // a class the graph never saw → null, no throw
    assert.equal(recurringFailureGuard(store, "problem:failure:never-seen", 2), null);
  });
  check("openReadonly reads an existing index, never creates one, and rejects a missing path", () => {
    const roPath = join(tmp, "readonly-fixture.sqlite");
    const w = new OntosStore(roPath);
    w.upsertObject({ id: "rule:ro-demo", type: "rule", label: "ro demo" });
    w.close(); // close checkpoints WAL — steady state for a hook-latency reader
    const ro = OntosStore.openReadonly(roPath);
    try {
      assert.equal(ro.getObject("rule:ro-demo")?.label, "ro demo");
      assert.throws(() => ro.upsertObject({ id: "rule:nope", type: "rule", label: "nope" })); // readonly refuses writes
    } finally {
      ro.close();
    }
    assert.throws(() => OntosStore.openReadonly(join(tmp, "does-not-exist.sqlite"))); // fileMustExist
  });
  check("openReadonly coexists with a LIVE writer (WAL) — reads or fails fast, never hangs", () => {
    const livePath = join(tmp, "readonly-live.sqlite");
    const w = new OntosStore(livePath);
    w.upsertObject({ id: "rule:live-demo", type: "rule", label: "live demo" });
    let ro = null;
    try {
      // With the writer still open (WAL + -shm on disk), a read-only reader either
      // attaches and reads, or throws immediately (timeout: 0) — both are the
      // fail-open contract for a hook-latency caller; hanging is the only failure.
      ro = OntosStore.openReadonly(livePath);
      assert.equal(ro.getObject("rule:live-demo")?.label, "live demo");
    } catch {
      /* immediate throw accepted */
    } finally {
      try {
        ro?.close();
      } catch {
        /* ignore */
      }
      w.close();
    }
  });
  check("clear() makes rebuild a true rebuild (stale rows gone)", () => {
    store.transaction(() => store.clear());
    assert.equal(store.recurrenceCount("problem:failure:demo-key"), 0);
    assert.equal(store.getObject("decision:A"), null);
  });

  // ---- 0.2.0 agent-mediated LLM enrichment (proposals, separate from the graph) ----
  console.log("[verify-ontos] enrichment (0.2.0)");
  const es = new OntosStore(join(tmp, "enrich.sqlite"));
  try {
    // Typed objects exist so proposals can resolve + pass domain/range.
    es.upsertObject({ id: "problem:failure:dist-trap", type: "problem", subtype: "failure", label: "dist trap" });
    es.upsertObject({ id: "rule:feedback_build_first", type: "rule", label: "build first" });
    es.upsertObject({ id: "decision:2026-06-17-x", type: "decision", label: "X" });
    es.upsertObject({ id: "decision:2026-06-10-y", type: "decision", label: "Y" });
    es.upsertObject({ id: "component:vortex-os/base", type: "component", subtype: "repo", label: "base" });

    const raw = (o) => ({ evidencePath: "/data/worklog/x.md", confidence: 0.8, verifier: "self", agreed: true, ...o });

    check("validate: unknown relation type rejected", () => {
      const r = validateProposal(raw({ sourceRef: "a", rel: "related-to", targetRef: "b" }), () => null);
      assert.equal(r.ok, false);
      assert.equal(r.reason, "unknown-relation");
    });
    check("validate: domain/range enforced when both ends are typed", () => {
      // covered-by must be problem -> rule; decision -> rule violates the domain.
      const bad = validateProposal(raw({ sourceRef: "decision:2026-06-17-x", rel: "covered-by", targetRef: "rule:feedback_build_first" }), (x) => x);
      assert.equal(bad.ok, false);
      assert.equal(bad.reason, "domain-range");
      const ok = validateProposal(raw({ sourceRef: "problem:failure:dist-trap", rel: "covered-by", targetRef: "rule:feedback_build_first" }), (x) => x);
      assert.equal(ok.ok, true);
    });
    check("validate: missing evidence / bad confidence rejected", () => {
      assert.equal(validateProposal({ sourceRef: "a", rel: "causes", targetRef: "b", evidencePath: "", confidence: 0.5, verifier: "self", agreed: true }, (x) => x).reason, "no-evidence");
      assert.equal(validateProposal(raw({ sourceRef: "a", rel: "causes", targetRef: "b", confidence: 2 }), (x) => x).reason, "bad-confidence");
    });
    check("typeFromId reads the canonical prefix", () => {
      assert.equal(typeFromId("problem:failure:dist-trap"), "problem");
      assert.equal(typeFromId("rule:x"), "rule");
      assert.equal(typeFromId("a-raw-label"), null);
    });
    check("validate: malformed verdict rejected (string 'false', bogus verifier)", () => {
      assert.equal(validateProposal({ sourceRef: "decision:2026-06-17-x", rel: "causes", targetRef: "decision:2026-06-10-y", evidencePath: "/x.md", confidence: 0.5, verifier: "self", agreed: "false" }, (x) => x).reason, "bad-verdict");
      assert.equal(validateProposal({ sourceRef: "decision:2026-06-17-x", rel: "causes", targetRef: "decision:2026-06-10-y", evidencePath: "/x.md", confidence: 0.5, verifier: "bogus", agreed: true }, (x) => x).reason, "bad-verdict");
    });
    check("validate: symmetric 'contradicts' is order-independent (one relId)", () => {
      const ab = validateProposal(raw({ sourceRef: "decision:2026-06-17-x", rel: "contradicts", targetRef: "decision:2026-06-10-y" }), (x) => x);
      const ba = validateProposal(raw({ sourceRef: "decision:2026-06-10-y", rel: "contradicts", targetRef: "decision:2026-06-17-x" }), (x) => x);
      assert.equal(ab.ok, true);
      assert.equal(ba.ok, true);
      assert.equal(ab.value.relId, ba.value.relId); // direction collapsed
    });
    check("SAFETY: upsertRelation refuses an unconfirmed llm relation (graph guard)", () => {
      const rid = makeRelId("decision:2026-06-17-x", "causes", "decision:2026-06-10-y");
      assert.throws(() => es.upsertRelation({ relId: rid, rel: "causes", sourceId: "decision:2026-06-17-x", targetId: "decision:2026-06-10-y", provenance: "llm", confidence: 0.5, confirmed: null }));
      // a CONFIRMED llm relation is the promotion path and is allowed (harmless to
      // later asserts: it is a decision->decision edge, unrelated to their relIds).
      assert.doesNotThrow(() => es.upsertRelation({ relId: rid, rel: "causes", sourceId: "decision:2026-06-17-x", targetId: "decision:2026-06-10-y", provenance: "llm", confidence: 0.5, confirmed: "2026-06-19" }));
    });

    check("ingest: cross-model agreement -> MEDIUM; self -> LOW; deterministic dup -> HIGH", () => {
      // A deterministic supersedes edge already in the trusted graph.
      const detRel = makeRelId("decision:2026-06-17-x", "supersedes", "decision:2026-06-10-y");
      // 0.4.0 privacy 계층: 끝점 오브젝트의 privacy 가 전송 허용이어야 cross-model 등급이
      // 유지된다(오브젝트가 없으면 알 수 없음 → 차단). 실제 재구축이 새기는 값과 동일.
      es.upsertObject({ id: "decision:2026-06-17-x", type: "decision", label: "x", privacy: "internal" });
      es.upsertObject({ id: "decision:2026-06-10-y", type: "decision", label: "y", privacy: "internal" });
      es.upsertObject({ id: "component:vortex-os/base", type: "component", label: "base", privacy: "internal" });
      es.upsertObject({ id: "problem:failure:dist-trap", type: "problem", label: "dist trap", privacy: "internal" });
      es.upsertObject({ id: "rule:feedback_build_first", type: "rule", label: "build first", privacy: "internal" });
      es.upsertRelation({ relId: detRel, rel: "supersedes", sourceId: "decision:2026-06-17-x", targetId: "decision:2026-06-10-y", provenance: "deterministic", confidence: 1 });
      const report = ingestProposals(es, [
        raw({ sourceRef: "component:vortex-os/base", rel: "affects", targetRef: "component:vortex-os/base", verifier: "cross-model", agreed: true, sensitive: false, evidenceSpan: "base affects base" }),
        raw({ sourceRef: "problem:failure:dist-trap", rel: "covered-by", targetRef: "rule:feedback_build_first", verifier: "self", agreed: true }),
        raw({ sourceRef: "decision:2026-06-17-x", rel: "supersedes", targetRef: "decision:2026-06-10-y", verifier: "self", agreed: true }), // dup of deterministic
      ], { resolve: (x) => (es.resolveAlias(x) ?? x), sourceRecordHash: "h1", proposedAt: "2026-06-19", crossVendorEgress: true });
      assert.equal(report.accepted, 3);
      assert.equal(report.rejected.length, 0);
      assert.equal(es.getProposal(makeRelId("component:vortex-os/base", "affects", "component:vortex-os/base")).trust, "medium");
      assert.equal(es.getProposal(makeRelId("problem:failure:dist-trap", "covered-by", "rule:feedback_build_first")).trust, "low");
      assert.equal(es.getProposal(detRel).trust, "high");
      assert.equal(es.getProposal(detRel).verifiedBy, "deterministic");
    });

    check("ingest: verifier-disagreed is rejected EVEN when a deterministic triple matches", () => {
      // A FRESH deterministic edge with no prior proposal. A disagreed re-proposal of
      // it must be rejected (not promoted to HIGH just because the triple exists).
      es.upsertObject({ id: "decision:2026-06-01-z", type: "decision", label: "Z" });
      const detId = makeRelId("decision:2026-06-17-x", "supersedes", "decision:2026-06-01-z");
      es.upsertRelation({ relId: detId, rel: "supersedes", sourceId: "decision:2026-06-17-x", targetId: "decision:2026-06-01-z", provenance: "deterministic", confidence: 1 });
      const report = ingestProposals(es, [
        raw({ sourceRef: "decision:2026-06-17-x", rel: "supersedes", targetRef: "decision:2026-06-01-z", verifier: "self", agreed: false }),
      ], { resolve: (x) => (es.resolveAlias(x) ?? x) });
      assert.equal(report.accepted, 0);
      assert.equal(report.rejected[0].reason, "verifier-disagreed");
      assert.equal(es.getProposal(detId), null); // not stored as a proposal at all
    });
    check("ingest: verifier-disagreed is rejected, not stored", () => {
      const report = ingestProposals(es, [
        raw({ sourceRef: "component:vortex-os/base", rel: "depends-on", targetRef: "component:vortex-os/base", verifier: "cross-model", agreed: false }),
      ], { resolve: (x) => (es.resolveAlias(x) ?? x) });
      assert.equal(report.accepted, 0);
      assert.equal(report.rejected[0].reason, "verifier-disagreed");
      assert.equal(es.getProposal(makeRelId("component:vortex-os/base", "depends-on", "component:vortex-os/base")), null);
    });

    check("upsertProposal is monotonic: self LOW upgrades to cross-model MEDIUM, never down", () => {
      const id = makeRelId("problem:failure:dist-trap", "covered-by", "rule:feedback_build_first");
      assert.equal(es.getProposal(id).trust, "low");
      es.upsertProposal({ ...es.getProposal(id), trust: "medium", trustRank: 2, verifiedBy: "cross-model" });
      assert.equal(es.getProposal(id).trust, "medium");
      const back = es.upsertProposal({ ...es.getProposal(id), trust: "low", trustRank: 1, verifiedBy: "self" });
      assert.equal(back, "kept");
      assert.equal(es.getProposal(id).trust, "medium"); // not downgraded
    });

    check("SAFETY: proposals never touch the trusted graph or actions", () => {
      // The LOW/MEDIUM proposals above must NOT appear as relations, objects, or
      // affect recurrence/traverse. why()/guard read `relations` only.
      assert.equal(es.relationProvenance(makeRelId("component:vortex-os/base", "affects", "component:vortex-os/base")), null);
      assert.equal(es.neighbors("problem:failure:dist-trap", ["covered-by"]).length, 0);
      assert.equal(es.recurrenceCount("problem:failure:dist-trap"), 0);
    });

    check("change detection: same text -> not needed; changed text -> needed", () => {
      const rec = { path: "/data/worklog/x.md", category: "worklog", frontmatter: {}, body: "alpha beta" };
      assert.equal(needsEnrichment(es, rec), true);
      es.setExtractionState(rec.path, extractionHash(rec), "2026-06-19");
      assert.equal(needsEnrichment(es, rec), false);
      assert.equal(needsEnrichment(es, { ...rec, body: "alpha beta gamma" }), true);
    });

    check("deterministic clear() preserves proposals + enrichment_state", () => {
      const before = es.listProposals().length;
      assert.ok(before >= 2);
      es.transaction(() => es.clear()); // the deterministic rebuild path
      assert.equal(es.listProposals().length, before); // proposals survive
      assert.notEqual(es.getExtractionHash("/data/worklog/x.md"), null);
      es.clearProposals(); // the deliberate enrich --rebuild
      assert.equal(es.listProposals().length, 0);
    });

    check("buildEnrichmentRequest carries vocab, domain/range, and already-found gaps — and NO object catalog", () => {
      const rec = { path: "/data/decision-log/d.md", category: "decision", frontmatter: {}, body: "# Title\nwe chose X over Y because [[reason]]" };
      const req = buildEnrichmentRequest(rec, extractDeterministic(rec));
      assert.equal(req.vocabulary.relationTypes.length, RELATION_TYPES.length);
      assert.ok(req.vocabulary.domainRange["covered-by"].range.includes("rule"));
      assert.ok(req.alreadyFound.objectIds.includes("decision:d"));
      // extract-then-merge: the catalog must NOT ride along (it cost ~5,100 tokens/chunk)
      assert.equal("knownObjectIds" in req, false);
    });

    // Confirm / reject / hint-surface — the demand-driven, in-context promotion path
    // (NO batch review chore). Proposals are weak hints until a human confirms one.
    check("confirm promotes a proposal into the trusted graph; reject + confirmed hide it from hints", () => {
      const cs = new OntosStore(join(tmp, "confirm.sqlite"));
      try {
        cs.upsertObject({ id: "decision:p", type: "decision", label: "P" });
        cs.upsertObject({ id: "decision:q", type: "decision", label: "Q" });
        cs.upsertObject({ id: "problem:failure:k", type: "problem", subtype: "failure", label: "k" });
        cs.upsertObject({ id: "rule:r", type: "rule", label: "r" });
        const mkRaw = (o) => ({ evidencePath: "/e.md", confidence: 0.6, verifier: "self", agreed: true, ...o });
        ingestProposals(cs, [
          mkRaw({ sourceRef: "decision:p", rel: "supersedes", targetRef: "decision:q" }),     // -> LOW, both ends exist
          mkRaw({ sourceRef: "problem:failure:k", rel: "covered-by", targetRef: "rule:r" }),   // -> LOW, both ends exist
        ], { resolve: (x) => (cs.resolveAlias(x) ?? x) });

        const supId = makeRelId("decision:p", "supersedes", "decision:q");
        const covId = makeRelId("problem:failure:k", "covered-by", "rule:r");
        assert.equal(cs.proposalsFor("decision:p").length, 1); // surfaces as a hint while unconfirmed
        assert.equal(cs.relationProvenance(supId), null);      // not in the trusted graph yet

        // CONFIRM the supersedes -> it becomes a real edge; why() now sees it.
        assert.equal(cs.confirmProposal(supId, "2026-06-19"), true);
        assert.equal(cs.relationProvenance(supId), "llm");     // promoted (confirmed llm allowed)
        assert.equal(why(cs, "decision:p", 3).length >= 1, true);
        assert.equal(cs.proposalsFor("decision:p").length, 0); // confirmed -> no longer a pending hint

        // REJECT the covered-by -> suppressed from hints, never promoted.
        assert.equal(cs.rejectProposal(covId, "2026-06-19"), true);
        assert.equal(cs.proposalsFor("problem:failure:k").length, 0);
        assert.equal(cs.relationProvenance(covId), null);
        assert.equal(cs.confirmProposal(covId, "2026-06-19"), false); // a rejected proposal cannot be confirmed
      } finally {
        cs.close();
      }
    });
    check("confirm does NOT overwrite an existing deterministic edge (provenance preserved)", () => {
      const cs = new OntosStore(join(tmp, "confirm-det.sqlite"));
      try {
        cs.upsertObject({ id: "decision:p", type: "decision", label: "P" });
        cs.upsertObject({ id: "decision:q", type: "decision", label: "Q" });
        const rid = makeRelId("decision:p", "supersedes", "decision:q");
        cs.upsertRelation({ relId: rid, rel: "supersedes", sourceId: "decision:p", targetId: "decision:q", provenance: "deterministic", confidence: 1 });
        ingestProposals(cs, [
          { sourceRef: "decision:p", rel: "supersedes", targetRef: "decision:q", evidencePath: "/e.md", confidence: 0.6, verifier: "self", agreed: true },
        ], { resolve: (x) => (cs.resolveAlias(x) ?? x) });
        assert.equal(cs.getProposal(rid).trust, "high"); // corroborated by the deterministic edge
        assert.equal(cs.confirmProposal(rid, "2026-06-19"), true);
        assert.equal(cs.relationProvenance(rid), "deterministic"); // NOT converted to llm
        assert.equal(cs.getProposal(rid).confirmed, "2026-06-19"); // proposal still marked confirmed
      } finally {
        cs.close();
      }
    });
    check("migration adds rejected_at/asked_at to an old-schema proposals table", () => {
      const p = join(tmp, "old-schema.sqlite");
      const raw = new Database(p);
      raw.exec(`CREATE TABLE relation_proposals (
        rel_id TEXT PRIMARY KEY, rel TEXT NOT NULL, source_id TEXT NOT NULL, target_id TEXT NOT NULL,
        source_resolved INTEGER NOT NULL DEFAULT 0, target_resolved INTEGER NOT NULL DEFAULT 0,
        trust TEXT NOT NULL, trust_rank INTEGER NOT NULL, verified_by TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 0, evidence_path TEXT, evidence_span TEXT,
        source_record_hash TEXT, proposed_at TEXT, confirmed TEXT)`);
      raw.prepare(`INSERT INTO relation_proposals (rel_id,rel,source_id,target_id,trust,trust_rank,verified_by,confidence) VALUES ('r1','causes','a','b','low',1,'self',0.5)`).run();
      raw.close();
      const s = new OntosStore(p); // constructor migrates the old table
      try {
        // queries that reference the new columns must not crash
        assert.equal(s.proposalsFor("a").length, 1);
        assert.equal(s.rejectProposal("r1", "2026-06-19"), true);
        assert.equal(s.proposalsFor("a").length, 0); // now rejected -> suppressed
      } finally {
        s.close();
      }
    });
    check("confirm re-checks domain/range against STORED types (refuses a mismatched object)", () => {
      const cs = new OntosStore(join(tmp, "confirm-type.sqlite"));
      try {
        // id prefix says 'problem' (passes propose-time validation for covered-by),
        // but the STORED type is 'decision' — a corrupt/mismatched object.
        cs.upsertObject({ id: "problem:k", type: "decision", label: "k" });
        cs.upsertObject({ id: "rule:r", type: "rule", label: "r" });
        const report = ingestProposals(cs, [
          { sourceRef: "problem:k", rel: "covered-by", targetRef: "rule:r", evidencePath: "/e.md", confidence: 0.6, verifier: "self", agreed: true },
        ], { resolve: (x) => (cs.resolveAlias(x) ?? x) });
        const id = makeRelId("problem:k", "covered-by", "rule:r");
        assert.equal(report.accepted, 1);                       // passed propose-time (prefix) validation
        assert.equal(cs.confirmProposal(id, "2026-06-19"), false); // refused at confirm (stored type = decision)
        assert.equal(cs.relationProvenance(id), null);          // never reached the trusted graph
      } finally {
        cs.close();
      }
    });
    check("proposalHints surfaces unconfirmed hints; why() stays clean (no proposal leaks)", () => {
      const cs = new OntosStore(join(tmp, "hints.sqlite"));
      try {
        cs.upsertObject({ id: "decision:p", type: "decision", label: "P" });
        cs.upsertObject({ id: "decision:q", type: "decision", label: "Q" });
        ingestProposals(cs, [
          { sourceRef: "decision:p", rel: "supersedes", targetRef: "decision:q", evidencePath: "/e.md", confidence: 0.6, verifier: "self", agreed: true },
        ], { resolve: (x) => (cs.resolveAlias(x) ?? x) });
        const id = makeRelId("decision:p", "supersedes", "decision:q");
        // hint surfaces, shaped for the agent (trust + evidence + askedAt)
        const hints = proposalHints(cs, "decision:p");
        assert.equal(hints.length, 1);
        assert.equal(hints[0].trust, "low");
        assert.equal(hints[0].askedAt, null);
        // why() must NOT include the unconfirmed proposal — actions read trusted graph only
        assert.equal(why(cs, "decision:p", 3).length, 0);
        // after confirm, it leaves the hint surface and becomes a why() edge
        cs.confirmProposal(id, "2026-06-19");
        assert.equal(proposalHints(cs, "decision:p").length, 0);
        assert.equal(why(cs, "decision:p", 3).length >= 1, true);
      } finally {
        cs.close();
      }
    });
    check("confirm refuses a proposal whose endpoints are not known objects", () => {
      const cs = new OntosStore(join(tmp, "confirm2.sqlite"));
      try {
        // both ends are raw labels with no object rows -> unresolved -> cannot promote
        ingestProposals(cs, [
          { sourceRef: "decision:ghostA", rel: "supersedes", targetRef: "decision:ghostB", evidencePath: "/e.md", confidence: 0.5, verifier: "self", agreed: true },
        ], { resolve: () => null });
        const id = makeRelId("decision:ghostA", "supersedes", "decision:ghostB");
        assert.equal(cs.getProposal(id) !== null, true);      // stored as a proposal
        assert.equal(cs.confirmProposal(id, "2026-06-19"), false); // but not promotable (no objects)
        assert.equal(cs.relationProvenance(id), null);
      } finally {
        cs.close();
      }
    });

    check("GC store ops: drop pending orphans, KEEP confirmed/rejected; enrichment_state cleanup", () => {
      const cs = new OntosStore(join(tmp, "gc.sqlite"));
      try {
        for (const id of ["decision:a", "decision:b", "decision:c", "decision:d", "decision:e", "decision:f"]) {
          cs.upsertObject({ id, type: "decision", label: id });
        }
        const mk = (s, t, ev) => ({ sourceRef: s, rel: "supersedes", targetRef: t, evidencePath: ev, confidence: 0.6, verifier: "self", agreed: true });
        cs.upsertObject({ id: "rule:r", type: "rule", label: "r" });
        cs.upsertObject({ id: "problem:failure:k", type: "problem", subtype: "failure", label: "k" });
        ingestProposals(cs, [
          mk("decision:a", "decision:b", "/gone/pending.md"),                                   // pending, orphan
          mk("decision:c", "decision:d", "/gone/confirmed.md"),                                  // will confirm
          { sourceRef: "problem:failure:k", rel: "covered-by", targetRef: "rule:r", evidencePath: "/gone/rejected.md", confidence: 0.6, verifier: "self", agreed: true }, // will reject
        ], { resolve: (x) => (cs.resolveAlias(x) ?? x) });
        cs.confirmProposal(makeRelId("decision:c", "supersedes", "decision:d"), "2026-06-19");
        cs.rejectProposal(makeRelId("problem:failure:k", "covered-by", "rule:r"), "2026-06-19");

        // pending evidence list excludes confirmed + rejected
        const pend = cs.pendingProposalEvidencePaths();
        assert.equal(pend.length, 1);
        assert.equal(pend[0], "/gone/pending.md");
        // dropping confirmed/rejected evidence is a no-op (kept); pending drops
        assert.equal(cs.dropPendingProposalsByEvidence("/gone/confirmed.md"), 0);
        assert.equal(cs.dropPendingProposalsByEvidence("/gone/rejected.md"), 0);
        assert.equal(cs.dropPendingProposalsByEvidence("/gone/pending.md"), 1);
        assert.equal(cs.getProposal(makeRelId("decision:a", "supersedes", "decision:b")), null); // gone
        assert.equal(cs.getProposal(makeRelId("decision:c", "supersedes", "decision:d")).confirmed, "2026-06-19"); // kept

        // enrichment_state cleanup
        cs.setExtractionState("/live/x.md", "h1", "d");
        cs.setExtractionState("/gone/y.md", "h2", "d");
        assert.equal(cs.allEnrichmentPaths().length, 2);
        assert.equal(cs.deleteEnrichmentState("/gone/y.md"), true);
        assert.deepEqual(cs.allEnrichmentPaths(), ["/live/x.md"]);
      } finally {
        cs.close();
      }
    });
    check("enrich-ontos --gc: a deleted record's state + pending proposal are reconciled away", () => {
      const enrichScript = join(dirname(fileURLToPath(import.meta.url)), "enrich-ontos.mjs");
      const ddir = mkdtempSync(join(tmpdir(), "ontos-gc-cli-"));
      const ddb = join(ddir, "idx.sqlite");
      const node = process.execPath;
      try {
        mkdirSync(join(ddir, "data", "decision-log"), { recursive: true });
        const rec = join(ddir, "data", "decision-log", "d1.md");
        writeFileSync(rec, "# d1\nx\n");
        // seed a pending proposal whose evidence is this record + its enrichment_state
        const seed = new OntosStore(ddb);
        try {
          seed.upsertObject({ id: "decision:a", type: "decision", label: "a" });
          seed.upsertObject({ id: "decision:b", type: "decision", label: "b" });
          ingestProposals(seed, [{ sourceRef: "decision:a", rel: "supersedes", targetRef: "decision:b", evidencePath: rec, confidence: 0.6, verifier: "self", agreed: true }], { resolve: (x) => seed.resolveAlias(x) ?? x });
          seed.setExtractionState(rec, "h", "d");
        } finally { seed.close(); }
        // delete the record, then GC
        rmSync(rec, { force: true });
        execFileSync(node, [enrichScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--gc"], { stdio: "ignore" });
        const s = new OntosStore(ddb);
        try {
          assert.equal(s.listProposals().length, 0);       // orphan proposal reconciled away
          assert.equal(s.allEnrichmentPaths().length, 0);   // stale state removed
        } finally { s.close(); }
      } finally {
        rmSync(ddir, { recursive: true, force: true });
      }
    });

    // §5-bis writeback — persist a confirmed relation to the `ontos:` block,
    // preserving every other frontmatter key BYTE-FOR-BYTE.
    check("writebackRelation: adds an ontos block, preserves user keys + body, idempotent", () => {
      const e = { relId: "rid1", rel: "supersedes", source: "decision:a", target: "decision:b", provenance: "llm", confidence: 0.7, confirmed: "2026-06-19" };
      const src = "---\ntitle: My Doc\ntags:\n  - alpha\n  - beta\n---\n# Heading\n\nbody line\n";
      const r1 = writebackRelation(src, e);
      assert.equal(r1.status, "added");
      assert.ok(r1.text.includes("title: My Doc"));         // user key preserved
      assert.ok(r1.text.includes("  - alpha"));              // user list item preserved
      assert.ok(r1.text.includes("# Heading\n\nbody line"));  // body preserved
      assert.ok(/ontos:\s*\n\s*-\s*relId: rid1/.test(r1.text)); // our block present (relId leads the entry)
      assert.ok(r1.text.includes("rel: supersedes") && r1.text.includes("source: decision:a"));
      // idempotent — same relId again is a no-op
      const r2 = writebackRelation(r1.text, e);
      assert.equal(r2.status, "present");
      assert.equal(r2.text, r1.text);
      // a different relId appends, keeping the first
      const r3 = writebackRelation(r1.text, { ...e, relId: "rid2", target: "decision:c" });
      assert.equal(r3.status, "added");
      assert.ok(r3.text.includes("relId: rid1") && r3.text.includes("relId: rid2"));
    });
    check("ROUND-TRIP: a confirmed writeback survives a deterministic rebuild (any record category)", () => {
      const e = { relId: "rt1", rel: "supersedes", source: "decision:a", target: "decision:b", provenance: "llm", confidence: 0.8, confirmed: "2026-06-21" };
      const { text, status } = writebackRelation("---\ntitle: Doc A\n---\nbody\n", e);
      assert.equal(status, "added");
      // rebuild reads the SOURCE record's frontmatter and re-derives deterministically.
      // The record is a `decision` (not category "ontos") — the block must still be read.
      const { frontmatter } = parseFrontmatter(text);
      const res = extractDeterministic({ path: "data/decision-log/a.md", category: "decision", frontmatter, body: "body" });
      const got = res.relations.find((r) => r.relId === "rt1");
      assert.ok(got, "confirmed relation must survive rebuild via the ontos: block (regression: was silently lost)");
      assert.equal(got.sourceId, "decision:a");
      assert.equal(got.targetId, "decision:b");
      assert.equal(got.confirmed, "2026-06-21");
      // a record with no ontos: block contributes none of it
      const none = extractDeterministic({ path: "data/decision-log/x.md", category: "decision", frontmatter: { title: "x" }, body: "" });
      assert.ok(!none.relations.some((r) => r.relId === "rt1"));
    });
    check("REBUILD round-trip (FK-safe, two-pass): a cross-file confirmed writeback survives a full rebuild", () => {
      const t2 = mkdtempSync(join(tmpdir(), "vortex-ontos-rt-"));
      const s = new OntosStore(join(t2, "ontos.sqlite"));
      try {
        // A's record carries the `ontos:` block "A supersedes B"; B's OBJECT is in a SEPARATE file.
        const relId = makeRelId("decision:a", "supersedes", "decision:b");
        const aText = writebackRelation("---\ntitle: A\n---\n# A\n", {
          relId, rel: "supersedes", source: "decision:a", target: "decision:b", provenance: "llm", confidence: 0.9, confirmed: "2026-06-21",
        }).text;
        const files = [
          { path: "data/decision-log/a.md", category: "decision", text: aText },
          { path: "data/decision-log/b.md", category: "decision", text: "---\ntitle: B\n---\n# B\n" },
        ];
        const allO = [], allR = [];
        for (const f of files) {
          const { frontmatter, body } = parseFrontmatter(f.text);
          const res = extractDeterministic({ path: f.path, category: f.category, frontmatter, body });
          allO.push(...res.objects);
          allR.push(...res.relations);
        }
        // Two-pass (all objects, then relations) must NOT throw even though the relation's
        // target object comes from a different file (FK is ON) — this is the bug the isolated
        // extract test could not catch.
        assert.doesNotThrow(() => {
          s.transaction(() => {
            for (const o of allO) s.upsertObject(o);
            for (const r of allR) s.upsertRelation(r);
          });
        });
        assert.ok(why(s, "decision:a").some((n) => n.nodeId === "decision:b"), "A→B confirmed relation must survive the rebuild");
      } finally {
        s.close();
        rmSync(t2, { recursive: true, force: true });
      }
    });
    check("REBUILD (real script): a confirmed writeback inside a WORKLOG survives rebuild-ontos, worklogs add no objects", () => {
      const t3 = mkdtempSync(join(tmpdir(), "vortex-ontos-wl-"));
      try {
        const dd = join(t3, "data");
        mkdirSync(join(dd, "decision-log"), { recursive: true });
        mkdirSync(join(dd, "worklog", "2026", "10"), { recursive: true });
        writeFileSync(join(dd, "decision-log", "a.md"), "---\ntitle: A\n---\n# A\n");
        writeFileSync(join(dd, "decision-log", "b.md"), "---\ntitle: B\n---\n# B\n");
        const relId = makeRelId("decision:a", "supersedes", "decision:b");
        const wl = writebackRelation("---\ntype: worklog\n---\n# 2026-10-14 worklog\nA replaced B\n", {
          relId, rel: "supersedes", source: "decision:a", target: "decision:b", provenance: "llm", confidence: 0.8, confirmed: "2026-10-14",
        }).text;
        writeFileSync(join(dd, "worklog", "2026", "10", "2026-10-14_0100-x.md"), wl);
        const db = join(t3, "ontos.sqlite");
        execFileSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "rebuild-ontos.mjs"), "--data-dir", dd, "--db", db], { stdio: "pipe" });
        const s = new OntosStore(db);
        try {
          assert.ok(why(s, "decision:a").some((n) => n.nodeId === "decision:b"), "worklog-borne confirmed relation must survive rebuild");
          assert.equal(s.counts().objects, 2, "worklogs must not contribute objects of their own");
        } finally { s.close(); }
      } finally {
        rmSync(t3, { recursive: true, force: true });
      }
    });
    check("REBUILD: document folders are matched case-insensitively, using the name actually on disk", () => {
      // base lays documents out in lowercase (projects/, personal-records/ …); the rebuild used to
      // join "Projects" literally, which reads nothing on a case-sensitive filesystem (Linux).
      const t4 = mkdtempSync(join(tmpdir(), "vortex-ontos-case-"));
      try {
        const dd = join(t4, "data");
        for (const f of ["projects", "Reference", "personal-records"]) {
          mkdirSync(join(dd, f, "sub"), { recursive: true });
          // distinct names: doc ids carry no folder, so equal relative paths would merge (separate issue)
          writeFileSync(join(dd, f, "sub", f.toLowerCase() + ".md"), `---\ntitle: ${f}\n---\n# ${f}\n`);
        }
        const docDirs = rebuildSources(dd)
          .filter((x) => ["project", "reference", "report", "personal-record"].includes(x.category))
          .map((x) => x.category + "=" + x.dir.slice(dd.length + 1));
        assert.deepEqual(docDirs, ["project=projects", "reference=Reference", "report=reports", "personal-record=personal-records"]);
        // Both spellings side by side can only exist on a case-sensitive filesystem.
        let caseSensitive = false;
        try { mkdirSync(join(dd, "PROJECTS")); caseSensitive = true; } catch { /* same folder here */ }
        if (caseSensitive) {
          writeFileSync(join(dd, "PROJECTS", "other.md"), "---\ntitle: other\n---\n# other\n");
          const both = rebuildSources(dd).filter((x) => x.category === "project").map((x) => x.dir.slice(dd.length + 1));
          assert.deepEqual(both, ["PROJECTS", "projects"], "every spelling present is read");
        }
        const db = join(t4, "ontos.sqlite");
        execFileSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "rebuild-ontos.mjs"), "--data-dir", dd, "--db", db], { stdio: "pipe" });
        const st = new OntosStore(db);
        try {
          assert.equal(st.counts().objects, caseSensitive ? 4 : 3, "every document becomes an object");
        } finally { st.close(); }
        if (caseSensitive) {
          // Same relative path under both spellings: the sync reconcile must refuse like the
          // rebuild-ontos preflight does, not commit one merged object (PR #8 review, 2026-12-06).
          writeFileSync(join(dd, "projects", "sub", "same.md"), "---\ntitle: lower\n---\n# lower\n");
          mkdirSync(join(dd, "PROJECTS", "sub"), { recursive: true });
          writeFileSync(join(dd, "PROJECTS", "sub", "same.md"), "---\ntitle: upper\n---\n# upper\n");
          const st2 = new OntosStore(join(t4, "sync.sqlite"));
          try {
            const r = sync.reconcileSynced(st2, dd, { activeProfile: "verify" });
            assert.equal(r.committed, false, "a colliding pair must not commit");
            assert.ok(r.idCollisions?.some((c) => c.key === "project:sub/same"), "the collision is reported");
            assert.equal(st2.counts().objects, 0, "nothing was written");
          } finally { st2.close(); }
        }
      } finally {
        rmSync(t4, { recursive: true, force: true });
      }
    });
    check("writebackRelation: no frontmatter → creates a fence; body kept", () => {
      const r = writebackRelation("# just a body\ntext\n", { rel: "causes", target: "x", relId: "r", source: "llm", confidence: 1, confirmed: "2026-06-19" });
      assert.equal(r.status, "created-frontmatter");
      assert.ok(r.text.startsWith("---\nontos:\n"));
      assert.ok(r.text.includes("# just a body\ntext"));
    });
    check("confirmAndWriteback: confirms in the index AND persists to the source record", () => {
      const cs = new OntosStore(join(tmp, "wb.sqlite"));
      const recPath = join(tmp, "wb-record.md");
      try {
        writeFileSync(recPath, "---\ntitle: Decision P\n---\n# P\nwe chose p over q\n");
        cs.upsertObject({ id: "decision:p", type: "decision", label: "P" });
        cs.upsertObject({ id: "decision:q", type: "decision", label: "Q" });
        ingestProposals(cs, [{ sourceRef: "decision:p", rel: "supersedes", targetRef: "decision:q", evidencePath: recPath, confidence: 0.7, verifier: "self", agreed: true }], { resolve: (x) => cs.resolveAlias(x) ?? x });
        const relId = makeRelId("decision:p", "supersedes", "decision:q");
        const res = confirmAndWriteback(cs, relId, "2026-06-19");
        assert.equal(res.confirmed, true);
        assert.equal(res.writeback, "added");
        assert.equal(cs.relationProvenance(relId), "llm");   // promoted into the trusted graph
        const after = readFileSync(recPath, "utf8");
        assert.ok(after.includes("title: Decision P"));       // user key preserved
        assert.ok(after.includes("# P\nwe chose p over q"));   // body preserved
        assert.ok(after.includes("rel: supersedes") && after.includes("decision:q")); // written
      } finally {
        cs.close();
      }
    });
    check("writebackRelation SAFETY: collision/malformed/CRLF/column-0 list", () => {
      const e = { rel: "supersedes", target: "decision:b", relId: "rid1", source: "llm", confidence: 0.7, confirmed: "2026-06-19" };
      // collision: a user's own scalar `ontos:` key must NOT be clobbered
      const collide = "---\ntitle: T\nontos: my own note\n---\nbody\n";
      const rc = writebackRelation(collide, e);
      assert.equal(rc.status, "skipped-ontos-collision");
      assert.equal(rc.text, collide); // untouched
      // collision: a user `ontos:` list that isn't ours (no relId) — untouched
      const collide2 = "---\nontos:\n  - just a string\n---\nb\n";
      assert.equal(writebackRelation(collide2, e).status, "skipped-ontos-collision");
      // malformed frontmatter — left untouched
      const bad = "---\ntitle: [unclosed\n  : : :\n---\nbody\n";
      const rb = writebackRelation(bad, e);
      assert.equal(rb.status, "skipped-unparseable");
      assert.equal(rb.text, bad);
      // empty/ambiguous fence (opener present, no clean match) — NOT double-fenced
      const empty = "---\n---\nbody\n";
      const re = writebackRelation(empty, e);
      assert.equal(re.status, "skipped-unparseable");
      assert.equal(re.text, empty);
      assert.equal((re.text.match(/^---$/gm) || []).length, 2); // still exactly one fence pair
      // CRLF preserved
      const crlf = "---\r\ntitle: T\r\n---\r\n# h\r\nbody\r\n";
      const rcrlf = writebackRelation(crlf, e);
      assert.equal(rcrlf.status, "added");
      assert.ok(rcrlf.text.includes("title: T\r\n"));        // user CRLF kept
      assert.ok(!/[^\r]\n/.test(rcrlf.text.split("---")[1])); // frontmatter has no lone-LF
      // existing OUR block written as a COLUMN-0 list (the regex-killer) updates cleanly
      const col0 = "---\ntitle: T\nontos:\n- rel: causes\n  target: x\n  relId: old\n  source: llm\n  confidence: 1\n  confirmed: 2026-06-18\n---\nbody\n";
      const r0 = writebackRelation(col0, e);
      assert.equal(r0.status, "added");
      assert.ok(r0.text.includes("relId: old") && r0.text.includes("relId: rid1")); // both kept, no corruption
      assert.ok(r0.text.includes("title: T"));
      assert.equal((r0.text.match(/^ontos:/gm) || []).length, 1); // exactly one ontos block (no dup)
    });
    check("confirmAndWriteback: out-of-scope record is not written (dataRoot guard)", () => {
      const cs = new OntosStore(join(tmp, "wb3.sqlite"));
      const outside = join(tmp, "outside-record.md");
      try {
        writeFileSync(outside, "---\ntitle: X\n---\nbody\n");
        cs.upsertObject({ id: "decision:p", type: "decision", label: "P" });
        cs.upsertObject({ id: "decision:q", type: "decision", label: "Q" });
        ingestProposals(cs, [{ sourceRef: "decision:p", rel: "supersedes", targetRef: "decision:q", evidencePath: outside, confidence: 0.7, verifier: "self", agreed: true }], { resolve: (x) => cs.resolveAlias(x) ?? x });
        const res = confirmAndWriteback(cs, makeRelId("decision:p", "supersedes", "decision:q"), "2026-06-19", { dataRoot: join(tmp, "data-root") });
        assert.equal(res.confirmed, true);            // index confirm still happens
        assert.equal(res.writeback, "skipped-out-of-scope");
        assert.equal(readFileSync(outside, "utf8").includes("ontos:"), false); // file untouched
      } finally {
        cs.close();
      }
    });
    check("confirmAndWriteback: missing source record → confirmed in index, writeback skipped", () => {
      const cs = new OntosStore(join(tmp, "wb2.sqlite"));
      try {
        cs.upsertObject({ id: "decision:p", type: "decision", label: "P" });
        cs.upsertObject({ id: "decision:q", type: "decision", label: "Q" });
        ingestProposals(cs, [{ sourceRef: "decision:p", rel: "supersedes", targetRef: "decision:q", evidencePath: join(tmp, "gone-rec.md"), confidence: 0.7, verifier: "self", agreed: true }], { resolve: (x) => cs.resolveAlias(x) ?? x });
        const res = confirmAndWriteback(cs, makeRelId("decision:p", "supersedes", "decision:q"), "2026-06-19");
        assert.equal(res.confirmed, true);
        assert.equal(res.writeback, "skipped-no-record");
      } finally {
        cs.close();
      }
    });

    // Integration: the enrich-ontos.mjs script (the thin agent I/O wrapper), spawned
    // for real — emit (ontos -> agent) then ingest (agent -> ontos) round-trip.
    check("enrich-ontos script: emit walks records, ingest stores proposals + stamps state", () => {
      const enrichScript = join(dirname(fileURLToPath(import.meta.url)), "enrich-ontos.mjs");
      const ddir = mkdtempSync(join(tmpdir(), "ontos-enrich-cli-"));
      const ddb = join(ddir, "idx.sqlite");
      const node = process.execPath;
      try {
        mkdirSync(join(ddir, "data", "decision-log"), { recursive: true });
        mkdirSync(join(ddir, "data", "_memory"), { recursive: true });
        writeFileSync(join(ddir, "data", "decision-log", "d1.md"), "# Chose X\nX supersedes the old plan.\n");
        writeFileSync(join(ddir, "data", "_memory", "m1.md"), "---\nname: a rule\n---\nbody prose\n");

        const emitOut = join(ddir, "req.json");
        execFileSync(node, [enrichScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--emit", emitOut], { stdio: "ignore" });
        const reqs = JSON.parse(readFileSync(emitOut, "utf8"));
        assert.equal(reqs.length, 2); // both prose records need enrichment on a fresh index
        assert.ok(reqs.every((r) => r.vocabulary.relationTypes.length === RELATION_TYPES.length));

        // The agent's reply: one valid self-checked proposal for the decision record.
        const proposalsFile = join(ddir, "prop.json");
        writeFileSync(proposalsFile, JSON.stringify([
          {
            recordPath: join(ddir, "data", "decision-log", "d1.md"),
            proposals: [
              { sourceRef: "decision:d1", rel: "supersedes", targetRef: "decision:old-plan", evidencePath: "data/decision-log/d1.md", confidence: 0.7, verifier: "self", agreed: true },
              { sourceRef: "x", rel: "related-to", targetRef: "y", evidencePath: "p", confidence: 0.5, verifier: "self", agreed: true }, // invalid vocab -> rejected
            ],
          },
        ]));
        execFileSync(node, [enrichScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--ingest", proposalsFile], { stdio: "ignore" });

        const check_ = new OntosStore(ddb);
        try {
          const stored = check_.listProposals();
          assert.equal(stored.length, 1); // the valid one stored, the bad-vocab one rejected
          assert.equal(stored[0].rel, "supersedes");
          assert.equal(stored[0].trust, "low"); // self-verified
          assert.equal(stored[0].sourceRecordHash !== null, true);
          // evidence normalized to the record's ABSOLUTE path (was relative in the input)
          assert.equal(stored[0].evidencePath, join(ddir, "data", "decision-log", "d1.md"));
          // change detection now reports the record as enriched (state stamped)
          const rec = { path: join(ddir, "data", "decision-log", "d1.md"), category: "decision", frontmatter: {}, body: "# Chose X\nX supersedes the old plan.\n" };
          assert.equal(needsEnrichment(check_, rec), false);
        } finally {
          check_.close();
        }
      } finally {
        rmSync(ddir, { recursive: true, force: true });
      }
    });

    check("enrich-ontos script: recursive worklog walk + out-of-scope/malformed ingest skipped", () => {
      const enrichScript = join(dirname(fileURLToPath(import.meta.url)), "enrich-ontos.mjs");
      const ddir = mkdtempSync(join(tmpdir(), "ontos-enrich-cli2-"));
      const ddb = join(ddir, "idx.sqlite");
      const node = process.execPath;
      try {
        mkdirSync(join(ddir, "data", "worklog", "2026", "06"), { recursive: true });
        mkdirSync(join(ddir, "data", "decision-log"), { recursive: true });
        const wlog = join(ddir, "data", "worklog", "2026", "06", "w1.md");
        const dnone = join(ddir, "data", "decision-log", "d2.md");
        writeFileSync(wlog, "# day\nprose about a decision\n");
        writeFileSync(dnone, "# nothing\nno relations here\n");
        const emitOut = join(ddir, "req.json");
        execFileSync(node, [enrichScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--emit", emitOut], { stdio: "ignore" });
        const reqs = JSON.parse(readFileSync(emitOut, "utf8"));
        assert.equal(reqs.length, 2); // nested worklog + decision reached
        assert.ok(reqs.some((r) => r.path.replace(/\\/g, "/").includes("/worklog/2026/06/w1.md")));

        const propFile = join(ddir, "prop.json");
        const evidence = "data/worklog/2026/06/w1.md";
        const goodProp = { sourceRef: "decision:a", rel: "supersedes", targetRef: "decision:b", evidencePath: evidence, confidence: 0.6, verifier: "self", agreed: true };
        const badVocab = { sourceRef: "x", rel: "related-to", targetRef: "y", evidencePath: "p", confidence: 0.5, verifier: "self", agreed: true };
        writeFileSync(propFile, JSON.stringify([
          { recordPath: wlog, proposals: [goodProp] },                              // valid -> stored + stamped
          { recordPath: dnone, proposals: [badVocab] },                             // all rejected -> NOT stamped (re-emits)
          { recordPath: join(ddir, "evil.md"), proposals: [goodProp] },             // OUT OF SCOPE (outside data/) -> skipped
          { recordPath: join(ddir, "data", "decision-log", "missing.md") },         // malformed: no proposals[] -> skipped
        ]));
        execFileSync(node, [enrichScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--ingest", propFile], { stdio: "ignore" });

        const s = new OntosStore(ddb);
        try {
          assert.equal(s.listProposals().length, 1); // only the in-scope, well-formed, accepted item
          assert.equal(needsEnrichment(s, { path: wlog, category: "worklog", frontmatter: {}, body: "# day\nprose about a decision\n" }), false);
          // all-rejected reply must NOT stamp state -> the record still needs enrichment
          assert.equal(needsEnrichment(s, { path: dnone, category: "decision", frontmatter: {}, body: "# nothing\nno relations here\n" }), true);
        } finally {
          s.close();
        }
      } finally {
        rmSync(ddir, { recursive: true, force: true });
      }
    });

    // ── tiered-extraction status (2026-07-06): backlog counts + run marker ──
    check("tiered status: enrichmentStatus splits pending into recent/older per category", () => {
      const ddir = mkdtempSync(join(tmpdir(), "ontos-status-"));
      const ddb = join(ddir, "idx.sqlite");
      try {
        mkdirSync(join(ddir, "data", "worklog", "2026", "07"), { recursive: true });
        mkdirSync(join(ddir, "data", "decision-log"), { recursive: true });
        const recent = join(ddir, "data", "worklog", "2026", "07", "2026-07-05_recent.md");
        const old = join(ddir, "data", "worklog", "2026", "07", "2026-01-01_old.md");
        const dec = join(ddir, "data", "decision-log", "2026-07-01-d.md");
        writeFileSync(recent, "# recent day\nprose\n");
        writeFileSync(old, "# old day\nprose\n");
        writeFileSync(dec, "# decision\nprose\n");
        const s = new OntosStore(ddb);
        try {
          // stamp the DECISION as already enriched (hash of its current body)
          s.setExtractionState(dec, extractionHash({ body: "# decision\nprose\n" }), "2026-07-01");
          const es = enrichmentStatus(s, join(ddir, "data"), { today: "2026-07-06", recentDays: 10 });
          assert.equal(es.categories.worklog.total, 2);
          assert.equal(es.categories.worklog.pending, 2);
          assert.equal(es.categories.worklog.pendingRecent, 1); // 2026-07-05 within 10d of 2026-07-06
          assert.equal(es.categories.worklog.pendingOlder, 1); // 2026-01-01
          assert.equal(es.categories.decision.total, 1);
          assert.equal(es.categories.decision.enriched, 1);
          assert.equal(es.categories.decision.pending, 0);
          // category restriction: only worklog scanned
          const only = enrichmentStatus(s, join(ddir, "data"), { today: "2026-07-06", categories: ["worklog"] });
          assert.equal(only.categories.decision, undefined);
          // window boundary (Codex R1 #4): "last 10 days" = exactly 10 dates incl. today —
          // 2026-06-27 is IN (cutoff), 2026-06-26 is OUT.
          writeFileSync(join(ddir, "data", "worklog", "2026", "07", "2026-06-27_edge-in.md"), "# in\nprose\n");
          writeFileSync(join(ddir, "data", "worklog", "2026", "07", "2026-06-26_edge-out.md"), "# out\nprose\n");
          const edge = enrichmentStatus(s, join(ddir, "data"), { today: "2026-07-06", recentDays: 10, categories: ["worklog"] });
          assert.equal(edge.categories.worklog.pendingRecent, 2); // 07-05 + 06-27
          assert.equal(edge.categories.worklog.pendingOlder, 2); // 01-01 + 06-26
          // frontmatter date beats filename; filename beats mtime
          assert.equal(recordDate(recent, { created: "2026-07-05" }), "2026-07-05");
          assert.equal(recordDate(join("x", "2026-03-02_y.md"), {}), "2026-03-02");
          // basename precedence (Codex R1 #5): a dated PARENT dir must not win over the filename
          assert.equal(recordDate(join("C:", "tmp", "2026-01-01", "2026-07-05_recent.md"), {}), "2026-07-05");
          // sync-mode watermark (2026-10-16): a record stamped with the projection's
          // recordInputHash is done — the report used to count it pending (dashboard didn't).
          const oldParsed = parseFrontmatter(readFileSync(old, "utf8"));
          s.setExtractionState(old, sync.recordInputHashFor({ path: old, category: "worklog", frontmatter: oldParsed.frontmatter, body: oldParsed.body }), "2026-07-06");
          const synced = enrichmentStatus(s, join(ddir, "data"), { today: "2026-07-06", recentDays: 10, categories: ["worklog"], syncEnabled: true });
          assert.equal(synced.categories.worklog.enriched, 1);
          assert.equal(synced.categories.worklog.pendingOlder, 1); // only 06-26 left
          // sync OFF: the legacy emitter would re-pick it, so it counts as pending (no config file ⇒ off)
          const off = enrichmentStatus(s, join(ddir, "data"), { today: "2026-07-06", recentDays: 10, categories: ["worklog"] });
          assert.equal(off.categories.worklog.enriched, 0);
          // a stale stamp (neither hash) is still pending
          s.setExtractionState(old, "deadbeefdeadbeef", "2026-07-06");
          const stale = enrichmentStatus(s, join(ddir, "data"), { today: "2026-07-06", recentDays: 10, categories: ["worklog"], syncEnabled: true });
          assert.equal(stale.categories.worklog.enriched, 0);
        } finally {
          s.close();
        }
      } finally {
        rmSync(ddir, { recursive: true, force: true });
      }
    });

    check("tiered status: conversationBacklog counts stamps at id level (scan-only ≠ extracted)", () => {
      const ddir = mkdtempSync(join(tmpdir(), "ontos-convbl-"));
      const ddb = join(ddir, "idx.sqlite");
      try {
        const arch = join(ddir, "data", "_session-archive", "normalized", "2026", "07", "claude-code");
        mkdirSync(arch, { recursive: true });
        writeFileSync(join(arch, "aaa.jsonl"), "{}\n");
        writeFileSync(join(arch, "bbb.jsonl"), "{}\n");
        writeFileSync(join(arch, "ccc.jsonl"), "{}\n");
        const s = new OntosStore(ddb);
        try {
          s.markTranscriptExtracted({ transcriptId: "aaa", contentHash: "h1", proposalCount: 3, extractedAt: "2026-07-01" });
          s.markTranscriptExtracted({ transcriptId: "bbb", contentHash: "h2", proposalCount: 0, extractedAt: null }); // scan-only watermark
          const bl = conversationBacklog(s, join(ddir, "data"));
          assert.equal(bl.total, 3);
          assert.equal(bl.extracted, 1); // only the extracted_at-stamped one
          assert.equal(bl.pending, 2);
          assert.deepEqual(s.extractedTranscriptIds(), ["aaa"]);
        } finally {
          s.close();
        }
      } finally {
        rmSync(ddir, { recursive: true, force: true });
      }
    });

    check("tiered status: extraction-run marker — fresh reads back; stale/dead-pid/malformed read as null", () => {
      const ddir = mkdtempSync(join(tmpdir(), "ontos-runmk-"));
      const dd = join(ddir, "data");
      try {
        mkdirSync(join(dd, "_indexes"), { recursive: true });
        const now = Date.now();
        const iso = new Date(now).toISOString();
        // fresh + own (live) pid -> visible
        writeExtractionRun(dd, { kind: "worklog", pid: process.pid, total: 5, done: 2, startedAt: iso, updatedAt: iso });
        const r1 = readExtractionRun(dd, { now });
        assert.equal(r1?.kind, "worklog");
        assert.equal(r1?.done, 2);
        // stale heartbeat -> null (fail-open to "not running")
        assert.equal(readExtractionRun(dd, { now: now + 11 * 60 * 1000 }), null);
        // dead pid -> null even when fresh (a real exited child's pid)
        const child = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
        writeExtractionRun(dd, { kind: "conversation", pid: child.pid, updatedAt: iso });
        assert.equal(readExtractionRun(dd, { now }), null);
        // FUTURE-dated heartbeat -> null (a corrupt marker must not block forever — Codex R1 #2)
        writeExtractionRun(dd, { kind: "worklog", updatedAt: new Date(now + 3 * 60 * 1000).toISOString() });
        assert.equal(readExtractionRun(dd, { now }), null);
        // ...but small clock skew (< 2 min ahead) is tolerated as alive
        writeExtractionRun(dd, { kind: "worklog", updatedAt: new Date(now + 60 * 1000).toISOString() });
        assert.ok(readExtractionRun(dd, { now }));
        // malformed file -> null; unknown kind -> null; clear -> null
        writeFileSync(join(dd, "_indexes", "ontos-extract-run.json"), "not json");
        assert.equal(readExtractionRun(dd, { now }), null);
        writeExtractionRun(dd, { kind: "worklog", updatedAt: iso });
        assert.ok(readExtractionRun(dd, { now }));
        clearExtractionRun(dd);
        assert.equal(readExtractionRun(dd, { now }), null);
      } finally {
        rmSync(ddir, { recursive: true, force: true });
      }
    });

    check("enrich-ontos script: --category/--days/--limit scope the emit (newest first)", () => {
      const enrichScript = join(dirname(fileURLToPath(import.meta.url)), "enrich-ontos.mjs");
      const ddir = mkdtempSync(join(tmpdir(), "ontos-scope-cli-"));
      const ddb = join(ddir, "idx.sqlite");
      const node = process.execPath;
      try {
        mkdirSync(join(ddir, "data", "worklog", "2026"), { recursive: true });
        mkdirSync(join(ddir, "data", "decision-log"), { recursive: true });
        const today = new Date().toISOString().slice(0, 10);
        const oldDay = new Date(Date.now() - 100 * 86400000).toISOString().slice(0, 10);
        const wRecent = join(ddir, "data", "worklog", "2026", `${today}_recent.md`);
        const wOld = join(ddir, "data", "worklog", "2026", `${oldDay}_old.md`);
        writeFileSync(wRecent, "# recent\nprose\n");
        writeFileSync(wOld, "# old\nprose\n");
        writeFileSync(join(ddir, "data", "decision-log", `${today}-dec.md`), "# dec\nprose\n");
        const emitOut = join(ddir, "req.json");
        // category-only: decision excluded, both worklogs in, NEWEST first
        execFileSync(node, [enrichScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--emit", emitOut, "--category", "worklog"], { stdio: "ignore" });
        let reqs = JSON.parse(readFileSync(emitOut, "utf8"));
        assert.equal(reqs.length, 2);
        assert.ok(reqs[0].path.includes("recent"));
        // days window: only the recent worklog survives
        execFileSync(node, [enrichScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--emit", emitOut, "--category", "worklog", "--days", "7"], { stdio: "ignore" });
        reqs = JSON.parse(readFileSync(emitOut, "utf8"));
        assert.equal(reqs.length, 1);
        assert.ok(reqs[0].path.includes("recent"));
        // limit caps newest-first across categories
        execFileSync(node, [enrichScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--emit", emitOut, "--limit", "1"], { stdio: "ignore" });
        reqs = JSON.parse(readFileSync(emitOut, "utf8"));
        assert.equal(reqs.length, 1);
        // unknown category -> hard usage error (exit 2)
        let threw = false;
        try {
          execFileSync(node, [enrichScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--emit", emitOut, "--category", "runbook"], { stdio: "ignore" });
        } catch {
          threw = true;
        }
        assert.ok(threw);
        // --record pins ONE target (the dashboard per-item button)
        execFileSync(node, [enrichScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--emit", emitOut, "--record", wOld], { stdio: "ignore" });
        reqs = JSON.parse(readFileSync(emitOut, "utf8"));
        assert.equal(reqs.length, 1);
        assert.ok(reqs[0].path.includes("old"));
        // soft single-process gate (Codex R1 #1): live marker -> emit refuses (exit 3); --force bypasses
        writeExtractionRun(join(ddir, "data"), { kind: "worklog", pid: process.pid, updatedAt: new Date().toISOString() });
        let code = 0;
        try {
          execFileSync(node, [enrichScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--emit", emitOut], { stdio: "ignore" });
        } catch (e) {
          code = e.status;
        }
        assert.equal(code, 3);
        execFileSync(node, [enrichScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--emit", emitOut, "--force"], { stdio: "ignore" }); // no throw
        clearExtractionRun(join(ddir, "data"));
      } finally {
        rmSync(ddir, { recursive: true, force: true });
      }
    });

    // ── Phase-2 (conversation extraction) increment ① — data model + tier ceiling ──
    check("Phase-2 migration: new proposal columns + tables added to an old-schema db", () => {
      const p = join(tmp, "p2-migrate.sqlite");
      const raw = new Database(p);
      raw.exec(`CREATE TABLE relation_proposals (rel_id TEXT PRIMARY KEY, rel TEXT NOT NULL,
        source_id TEXT NOT NULL, target_id TEXT NOT NULL, source_resolved INTEGER NOT NULL DEFAULT 0,
        target_resolved INTEGER NOT NULL DEFAULT 0, trust TEXT NOT NULL, trust_rank INTEGER NOT NULL,
        verified_by TEXT NOT NULL, confidence REAL NOT NULL DEFAULT 0, evidence_path TEXT,
        evidence_span TEXT, source_record_hash TEXT, proposed_at TEXT, confirmed TEXT);`);
      raw.close();
      const s = new OntosStore(p); // constructor runs SCHEMA (new tables) + migrate() (new columns)
      s.close();
      const chk = new Database(p);
      try {
        const cols = new Set(chk.prepare("PRAGMA table_info(relation_proposals)").all().map((r) => r.name));
        assert.ok(cols.has("source_kind") && cols.has("source_family") && cols.has("extraction_run_id"));
        const tbls = new Set(chk.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
        assert.ok(tbls.has("proposal_evidence") && tbls.has("conversation_chunk_state"));
      } finally { chk.close(); }
    });
    check("Phase-2 tier: conversation source caps at MEDIUM on a deterministic match (record stays HIGH)", () => {
      const rid = makeRelId("decision:p2a", "supersedes", "decision:p2b");
      const mk = (path) => {
        const s = new OntosStore(join(tmp, path));
        s.upsertObject({ id: "decision:p2a", type: "decision", label: "A" });
        s.upsertObject({ id: "decision:p2b", type: "decision", label: "B" });
        // deterministic edge in the trusted graph -> a matching proposal would tier HIGH
        s.upsertRelation({ relId: rid, rel: "supersedes", sourceId: "decision:p2a", targetId: "decision:p2b", provenance: "deterministic", confidence: 1 });
        return s;
      };
      const prop = { sourceRef: "decision:p2a", rel: "supersedes", targetRef: "decision:p2b", evidencePath: "/e.md", confidence: 0.8, verifier: "self", agreed: true };
      const sr = mk("p2-tier-rec.sqlite");
      try {
        ingestProposals(sr, [prop], { resolve: (x) => sr.resolveAlias(x) ?? x }); // record (default)
        assert.equal(sr.getProposal(rid).trust, "high");
      } finally { sr.close(); }
      const sc = mk("p2-tier-conv.sqlite");
      try {
        ingestProposals(sc, [prop], { resolve: (x) => sc.resolveAlias(x) ?? x, sourceKind: "conversation" });
        const got = sc.getProposal(rid);
        assert.equal(got.trust, "medium");            // capped (circular-corroboration guard)
        assert.equal(got.verifiedBy, "deterministic"); // honest reason kept
        assert.equal(got.sourceKind, "conversation");
      } finally { sc.close(); }
    });
    check("Phase-2 evidence: append-only, idempotent, corroboration = COUNT(DISTINCT transcript)", () => {
      const s = new OntosStore(join(tmp, "p2-ev.sqlite"));
      try {
        const rid = "relX";
        const ev = (t, m, q) => ({ relId: rid, transcriptId: t, messageId: m, quoteHash: q, speaker: "user" });
        s.addProposalEvidence(ev("t1", "m1", "h1"));
        s.addProposalEvidence(ev("t1", "m1", "h1")); // exact duplicate -> ignored (PK idempotent)
        s.addProposalEvidence(ev("t1", "m2", "h2")); // same transcript, new message
        s.addProposalEvidence(ev("t2", "m1", "h3")); // different transcript
        assert.equal(s.listProposalEvidence(rid).length, 3); // dup collapsed, 3 distinct rows
        assert.equal(s.corroborationCount(rid), 2);          // 2 distinct transcripts (echo not double-counted)
      } finally { s.close(); }
    });
    check("Phase-2 chunk state: set/get/list, idempotent on (transcript, chunk)", () => {
      const s = new OntosStore(join(tmp, "p2-chunk.sqlite"));
      try {
        s.setChunkState({ transcriptId: "T", chunkId: "c0", status: "processed_no_candidates", processedAt: "2026-06-19" });
        s.setChunkState({ transcriptId: "T", chunkId: "c1", status: "processed_with_candidates", processedAt: "2026-06-19" });
        assert.equal(s.getChunkState("T", "c0").status, "processed_no_candidates");
        assert.equal(s.chunkStatesFor("T").length, 2);
        s.setChunkState({ transcriptId: "T", chunkId: "c0", status: "failed_retryable" }); // update, not insert
        assert.equal(s.getChunkState("T", "c0").status, "failed_retryable");
        assert.equal(s.chunkStatesFor("T").length, 2);
        s.deleteChunkStates("T");                              // content-changed path drops stale positional rows
        assert.equal(s.chunkStatesFor("T").length, 0);
      } finally { s.close(); }
    });
    check("Phase-2 transcript watermark: mark/get, idempotent upsert, hash overwrite on edit", () => {
      const s = new OntosStore(join(tmp, "p2-watermark.sqlite"));
      try {
        assert.equal(s.getTranscriptExtraction("T"), null);   // never extracted
        s.markTranscriptExtracted({ transcriptId: "T", contentHash: "h1", proposalCount: 2, extractedAt: "2026-06-20" });
        assert.equal(s.getTranscriptExtraction("T").contentHash, "h1");
        assert.equal(s.getTranscriptExtraction("T").proposalCount, 2);
        s.markTranscriptExtracted({ transcriptId: "T", contentHash: "h2", proposalCount: 0, extractedAt: "2026-06-21" }); // edited → overwrite
        assert.equal(s.getTranscriptExtraction("T").contentHash, "h2");
        assert.equal(s.getTranscriptExtraction("T").proposalCount, 0);
      } finally { s.close(); }
    });
    check("counts(): pending = relation + object proposals (an object-only pending state is not reported as 0)", () => {
      const s = new OntosStore(join(tmp, "p2-counts.sqlite"));
      try {
        assert.equal(s.counts().proposals, 0);
        s.upsertObjectProposal({
          objId: "component:x", type: "component", label: "X",
          trust: "low", trustRank: 1, verifiedBy: "self", confidence: 0.5,
          sourceKind: "conversation", sourceFamily: "T1",
        });
        assert.equal(s.counts().proposals, 1); // object-only pending now counted (was 0 before the fix)
      } finally { s.close(); }
    });
    check("deleteUnconfirmedConversationProposals: scoped to this transcript's unconfirmed conversation candidates only", () => {
      const s = new OntosStore(join(tmp, "p2-purge.sqlite"));
      try {
        const mkProp = (relId, over) =>
          s.upsertProposal({
            relId, rel: "relates-to", sourceId: "a:x", targetId: "b:y",
            sourceResolved: false, targetResolved: false,
            trust: "low", trustRank: 1, verifiedBy: "self", confidence: 0.5,
            sourceKind: "conversation", sourceFamily: "T1", ...over,
          });
        const ev = (relId, tid) => s.addProposalEvidence({ relId, transcriptId: tid, messageId: "m1", quoteHash: `h-${relId}-${tid}` });
        mkProp("r1", {}); ev("r1", "T1");                          // conv, unconfirmed, only T1 → purge
        mkProp("r2", {}); ev("r2", "T1"); ev("r2", "T2");          // conv, unconfirmed, T1+T2 → survive
        mkProp("r3", { confirmed: "2026-06-20" }); ev("r3", "T1"); // conv, CONFIRMED → survive + evidence kept
        mkProp("r4", { sourceKind: "record", sourceFamily: "rec/x.md" }); // record, unconfirmed, no evidence → never touched

        s.deleteUnconfirmedConversationProposals("T1");

        assert.equal(s.getProposal("r1"), null);                  // unanchored conversation candidate purged
        assert.ok(s.getProposal("r2"));                           // corroborated by T2 → survives
        assert.equal(s.listProposalEvidence("r2").length, 1);     // only the T2 evidence remains
        assert.ok(s.getProposal("r3"));                           // confirmed → survives
        assert.equal(s.listProposalEvidence("r3").length, 1);     // confirmed proposal's evidence NOT deleted
        assert.ok(s.getProposal("r4"));                           // record-sourced never swept (no proposal_evidence)
      } finally { s.close(); }
    });
    check("deleteUnconfirmedConversationProposals: a REJECTED verdict survives a transcript change; a contested (still pending) candidate is purged", () => {
      const s = new OntosStore(join(tmp, "p2-purge-verdicts.sqlite"));
      try {
        const mkProp = (relId) =>
          s.upsertProposal({
            relId, rel: "relates-to", sourceId: "a:x", targetId: `b:${relId}`,
            sourceResolved: false, targetResolved: false,
            trust: "low", trustRank: 1, verifiedBy: "self", confidence: 0.5,
            sourceKind: "conversation", sourceFamily: "T1",
          });
        const ev = (relId) => s.addProposalEvidence({ relId, transcriptId: "T1", messageId: "m1", quoteHash: `h-${relId}` });
        mkProp("rRej"); ev("rRej"); assert.ok(s.rejectProposal("rRej", "2026-10-14"));
        mkProp("rCon"); ev("rCon"); assert.ok(s.recordCorrection("rCon", "2026-10-14T00:00:00Z"));
        mkProp("rPend"); ev("rPend");
        const mkObj = (objId) =>
          s.upsertObjectProposal({
            objId, type: "component", label: objId,
            trust: "low", trustRank: 1, verifiedBy: "self", confidence: 0.5,
            sourceKind: "conversation", sourceFamily: "T1",
          });
        mkObj("component:rej"); assert.ok(s.rejectObjectProposal("component:rej", "2026-10-14"));
        mkObj("component:pend");

        s.deleteUnconfirmedConversationProposals("T1");

        assert.ok(s.getProposal("rRej"));                         // rejected verdict is sticky — not deleted
        assert.equal(s.listProposalEvidence("rRej").length, 1);   // and its evidence stays
        assert.equal(s.getProposal("rCon"), null);               // contested = still pending → purged with its stale anchors
        assert.equal(s.getProposal("rPend"), null);               // verdict-free pending candidate still purged
        assert.ok(s.getObjectProposal("component:rej"));          // rejected object survives
        assert.equal(s.getObjectProposal("component:pend"), null);
      } finally { s.close(); }
    });

    // ── Phase-2 increment ② — conversation extraction core (parse/chunk/anchor/ingest) ──
    check("Phase-2 parse: user/assistant only, speaker-tagged, tool/meta/corrupt skipped", () => {
      const lines = [
        JSON.stringify({ kind: "session_header", sessionId: "S1" }),
        JSON.stringify({ kind: "meta", payload: {} }),
        JSON.stringify({ kind: "user_message", turnId: "turn-0", at: "2026-06-19T00:00:00Z", text: "let's go with plan B", hostRaw: { uuid: "u1" } }),
        JSON.stringify({ kind: "tool_call", text: "ignored" }),
        JSON.stringify({ kind: "assistant_message", turnId: "turn-0", at: "2026-06-19T00:01:00Z", text: "ok, plan B it is" }),
        "{ broken json",
      ];
      const p = parseTranscript(lines, "fallback");
      assert.equal(p.transcriptId, "S1");          // from header
      assert.equal(p.messages.length, 2);          // tool/meta/corrupt skipped
      assert.equal(p.messages[0].speaker, "user");
      assert.equal(p.messages[0].id, "u1");        // host uuid as stable id
      assert.equal(p.messages[1].speaker, "agent");
    });
    check("Phase-2 chunk: turn-based with overlap, always progresses; oversized message splits into sub-chunks", () => {
      const msgs = Array.from({ length: 5 }, (_, i) => ({ id: `m${i}`, speaker: "user", at: null, text: "x".repeat(40) }));
      const chunks = chunkMessages(msgs, { maxChars: 100, overlap: 1 });
      assert.ok(chunks.length >= 2);
      const last0 = chunks[0].messages[chunks[0].messages.length - 1].id;
      assert.equal(chunks[1].messages[0].id, last0); // overlap carries last msg forward
      // 0.3.9 oversized-message split: a single over-long message becomes SUB-chunks
      // (cN_0, cN_1, ...), each under the cap, all keeping the SAME messageId so
      // anchor validation still matches the full message text at ingest. (This test
      // predated the split and was left asserting the old single-chunk behavior.)
      const big = chunkMessages([{ id: "b", speaker: "user", at: null, text: "y".repeat(500) }], { maxChars: 100 });
      assert.equal(big.length, 5);                  // 500 chars / 100 cap, no natural boundaries → 5 hard cuts
      assert.ok(big.every((c) => c.messages.length === 1 && c.messages[0].id === "b"));
      assert.ok(big.every((c) => c.messages[0].text.length <= 100));
      assert.deepEqual(big.map((c) => c.chunkId), ["c0_0", "c0_1", "c0_2", "c0_3", "c0_4"]);
    });
    check("Phase-2 anchor: real quote passes, forged/short fails; quoteHash normalizes whitespace", () => {
      const msg = "we decided to drop the cache layer because of staleness";
      assert.equal(anchorValid("drop the cache layer", msg), true);
      assert.equal(anchorValid("drop the   cache\nlayer", msg), true); // whitespace-robust
      assert.equal(anchorValid("add a cache layer", msg), false);       // forged (not present)
      assert.equal(anchorValid("cache", msg), false);                   // too short
      assert.equal(quoteHash("a  b\nc"), quoteHash("a b c"));           // normalized hash equal
    });
    check("Phase-2 conversation request: inert-data rule + vocab + messages + prior summary — and NO object catalog", () => {
      const req = buildConversationRequest("S1", { chunkId: "c0", messages: [{ id: "m1", speaker: "user", at: null, text: "hi" }] }, "prior");
      assert.equal(req.transcriptId, "S1");
      assert.equal(req.chunkId, "c0");
      assert.equal(req.vocabulary.relationTypes.length, RELATION_TYPES.length);
      assert.ok(req.rules.some((r) => /INERT DATA/.test(r))); // prompt-injection defense present
      assert.equal(req.priorSummary, "prior");
      // extract-then-merge: the per-chunk catalog is gone; merging happens at ingest
      assert.equal("knownObjectIds" in req, false);
      assert.ok(req.rules.some((r) => /merges duplicates/.test(r)));
      // date anchor: message timestamps ride the request (temporal context for the worker)
      assert.equal("at" in req.messages[0], true);
    });
    check("extract-then-merge: local resolver ladder (exact id / alias / typed slug / unique bare slug; ambiguity & fuzz stay unresolved)", () => {
      const s = new OntosStore(join(tmp, "resolve.sqlite"));
      try {
        s.upsertObject({ id: "component:glm-ocr-api", type: "component", label: "GLM-OCR API" });
        s.upsertObject({ id: "decision:glm-ocr-api", type: "decision", label: "GLM OCR API decision" });
        s.upsertObject({ id: "person:hong-gildong", type: "person", label: "홍길동" });
        s.addAlias("옹토스", "component:glm-ocr-api");
        const r = createLocalResolver(s);
        // 1. exact id, exact alias (pre-existing behavior)
        assert.equal(r.resolveRef("component:glm-ocr-api"), "component:glm-ocr-api");
        assert.equal(r.resolveRef("옹토스"), "component:glm-ocr-api");
        // 2. typed slug equality — label-ish typed ref normalizes onto the id
        assert.equal(r.resolveRef("component:GLM OCR api"), "component:glm-ocr-api");
        // typed miss stays null (never falls through across types)
        assert.equal(r.resolveRef("rule:glm-ocr-api"), null);
        // 3. bare label — unique slug across graph resolves; ambiguous does NOT
        assert.equal(r.resolveRef("홍길동"), "person:hong-gildong");
        assert.equal(r.resolveRef("glm ocr api"), null); // component: vs decision: — ambiguous
        // fuzz (typo) never auto-merges
        assert.equal(r.resolveRef("glm-ocr-apy"), null);
        // object-candidate probe: existing → merge target; new → null
        assert.equal(r.resolveObject("person", "홍길동"), "person:hong-gildong"); // label spelling merges
        assert.equal(r.resolveObject("person", "홍 길동"), null); // spacing variant → different slug — stays a proposal (narrow by design)
        assert.equal(r.resolveObject("person", "임꺽정"), null);
        // an id-only signal merges ONLY when the label is content-free — a
        // contentful label that doesn't corroborate blocks the merge (narrow)
        assert.equal(r.resolveObject("component", "whatever", "component:GLM OCR API"), null);
        assert.equal(r.resolveObject("component", "・・・", "component:GLM OCR API"), "component:glm-ocr-api");
      } finally { s.close(); }
    });
    check("extract-then-merge: adversarial resolver cases — same-type slug tie, truncation, empty slug, conflicting signals", () => {
      const s = new OntosStore(join(tmp, "resolve-adv.sqlite"));
      try {
        // 1. SAME-TYPE slug tie: two components whose display label slugs collide.
        //    First-wins would silently pick one — must be ambiguous → null.
        s.upsertObject({ id: "component:api-v1", type: "component", label: "The Gateway" });
        s.upsertObject({ id: "component:api-v2", type: "component", label: "the gateway" });
        // 2. long labels sharing their first 60 slug chars but differing after
        const stem = "very-long-decision-title-that-goes-on-and-on-and-on-padding"; // 60 chars
        s.upsertObject({ id: `decision:${stem}`, type: "decision", label: `${stem}-alpha`.replace(/-/g, " ") });
        // 3. punctuation-only alias must not become a match-anything slug
        s.addAlias("‼️", "component:api-v1");
        const r = createLocalResolver(s);
        // 1. ambiguity → no merge, either direction
        assert.equal(r.resolveRef("component:The Gateway"), null);
        assert.equal(r.resolveObject("component", "The Gateway"), null);
        // ...but each object still resolves by its own unambiguous id slug
        assert.equal(r.resolveRef("component:api-v1"), "component:api-v1");
        // 2. truncation: a candidate label sharing only the truncated 60-char stem
        //    does NOT merge (untruncated normalization on the candidate side)...
        assert.equal(r.resolveObject("decision", `${stem}-beta`.replace(/-/g, " ")), null);
        //    ...while the exact full label still does (indexed untruncated).
        assert.equal(r.resolveObject("decision", `${stem}-alpha`.replace(/-/g, " ")), `decision:${stem}`);
        // 3. content-free candidates resolve to nothing (no "x" placeholder leak)
        assert.equal(r.resolveRef("!!"), null);
        assert.equal(r.resolveObject("component", "🎉"), null);
        // 4. label and proposedId pointing at DIFFERENT objects → conflict → null
        s.upsertObject({ id: "component:solo", type: "component", label: "Solo Thing" });
        const r2 = createLocalResolver(s);
        assert.equal(r2.resolveObject("component", "Solo Thing", "component:api-v1"), null);
        // 5. truncation attack via proposedId: an exact (truncated) id with a
        //    DIVERGENT full label must not merge — label doesn't corroborate
        assert.equal(r2.resolveObject("decision", `${stem}-gamma`.replace(/-/g, " "), `decision:${stem}`), null);
        // 6. exact punctuation-only ALIAS still resolves (trusted verbatim, by design)
        assert.equal(r2.resolveRef("‼️"), "component:api-v1");
      } finally { s.close(); }
    });
    check("extract-then-merge: legacy 4-arg buildConversationRequest call keeps its prior summary", () => {
      const chunk = { chunkId: "c0", messages: [{ id: "m1", speaker: "user", at: null, text: "hi" }] };
      const req = buildConversationRequest("S1", chunk, ["decision:old-catalog"], "prior");
      assert.equal(req.priorSummary, "prior");           // old 4th arg recovered
      assert.equal("knownObjectIds" in req, false);      // catalog still gone
    });
    check("extract-then-merge: object candidate matching an existing object is MERGED (no proposal row)", () => {
      const s = new OntosStore(join(tmp, "merge-obj.sqlite"));
      try {
        s.upsertObject({ id: "component:recall-index", type: "component", label: "recall index" });
        const messages = [{ id: "m1", speaker: "user", at: null, text: "the Recall Index broke again after the update" }];
        const byId = new Map(messages.map((m) => [m.id, m]));
        const rep = ingestObjectProposals(
          s,
          { transcriptId: "S9", transcriptPath: "/t/s9.jsonl", messagesById: byId, objects: [
            { type: "component", label: "Recall  Index", confidence: 0.8, verifier: "self", agreed: true, messageId: "m1", quote: "the Recall Index broke again" },
            { type: "component", label: "Brand New Thing", confidence: 0.8, verifier: "self", agreed: true, messageId: "m1", quote: "the Recall Index broke again" },
          ] },
          { proposedAt: "2026-07-03" },
        );
        assert.equal(rep.merged, 1);   // Recall Index → existing component:recall-index
        assert.equal(rep.accepted, 1); // Brand New Thing → object_proposals as before
        assert.equal(s.listObjectProposals().length, 1);
      } finally { s.close(); }
    });
    check("Phase-2 conversation ingest: anchored→stored (conversation/MEDIUM cap), forged anchor dropped, cross-transcript corroboration", () => {
      const s = new OntosStore(join(tmp, "p2-conv.sqlite"));
      try {
        s.upsertObject({ id: "decision:cx", type: "decision", label: "X" });
        s.upsertObject({ id: "decision:cy", type: "decision", label: "Y" });
        const rid = makeRelId("decision:cx", "supersedes", "decision:cy");
        s.upsertRelation({ relId: rid, rel: "supersedes", sourceId: "decision:cx", targetId: "decision:cy", provenance: "deterministic", confidence: 1 });
        const messages = [{ id: "m1", speaker: "user", at: "2026-07-01T12:34:56Z", text: "X supersedes Y now, the old Y plan is dropped" }];
        const byId = new Map(messages.map((m) => [m.id, m]));
        const good = { sourceRef: "decision:cx", rel: "supersedes", targetRef: "decision:cy", evidencePath: "", confidence: 0.7, verifier: "self", agreed: true, messageId: "m1", quote: "X supersedes Y now", speaker: "user" };
        const forged = { sourceRef: "decision:cx", rel: "causes", targetRef: "decision:cy", evidencePath: "", confidence: 0.6, verifier: "self", agreed: true, messageId: "m1", quote: "this quote is not in the message at all", speaker: "user" };
        const rep = ingestConversationProposals(s, { transcriptId: "S1", transcriptPath: "/a/S1.jsonl", messagesById: byId, proposals: [good, forged] }, { resolve: (x) => s.resolveAlias(x) ?? x, extractionRunId: "run1" });
        assert.equal(rep.accepted, 1);
        assert.equal(rep.rejected.length, 1);
        assert.equal(rep.rejected[0].reason, "bad-anchor");      // forged quote dropped, never stored
        const got = s.getProposal(rid);
        assert.equal(got.trust, "medium");                       // conversation cap (deterministic match would be HIGH)
        assert.equal(got.sourceKind, "conversation");
        assert.equal(got.sourceFamily, "S1");
        assert.equal(s.corroborationCount(rid), 1);
        // date anchor: the evidence row carries WHEN the cited message was said,
        // taken from the parsed transcript (not the LLM output)
        assert.equal(s.listProposalEvidence(rid)[0].messageAt, "2026-07-01T12:34:56Z");
        // a SECOND transcript corroborating the same triple → distinct-transcript count 2
        ingestConversationProposals(s, { transcriptId: "S2", transcriptPath: "/a/S2.jsonl", messagesById: byId, proposals: [good] }, { resolve: (x) => s.resolveAlias(x) ?? x, extractionRunId: "run2" });
        assert.equal(s.corroborationCount(rid), 2);
        // no leak: the trusted edge stays deterministic — the conversation proposal never
        // overwrote relations (it lives only in relation_proposals until a human confirms).
        assert.equal(s.relationProvenance(rid), "deterministic");
      } finally { s.close(); }
    });
    check("enrich-conversation script: emit chunks → ingest anchored proposals + chunk state (forged dropped)", () => {
      const convScript = join(dirname(fileURLToPath(import.meta.url)), "enrich-conversation.mjs");
      const ddir = mkdtempSync(join(tmpdir(), "ontos-conv-cli-"));
      const ddb = join(ddir, "idx.sqlite");
      const node = process.execPath;
      try {
        // --emit/--scan are opt-in gated (0.3.10): seed the config or they emit [].
        // (This test predated the gate and was left running against the closed gate.)
        mkdirSync(join(ddir, ".agent"), { recursive: true });
        writeFileSync(join(ddir, ".agent", "vortex.json"), JSON.stringify({ ontos: { conversationExtraction: true } }));
        const archive = join(ddir, "data", "_session-archive", "normalized", "2026", "06");
        mkdirSync(archive, { recursive: true });
        const tfile = join(archive, "TS1.jsonl");
        writeFileSync(tfile, [
          JSON.stringify({ kind: "session_header", sessionId: "TS1" }),
          JSON.stringify({ kind: "user_message", turnId: "turn-0", at: "2026-06-19T00:00:00Z", text: "we are dropping plan Y in favor of plan X", hostRaw: { uuid: "um1" } }),
          JSON.stringify({ kind: "assistant_message", turnId: "turn-0", at: "2026-06-19T00:01:00Z", text: "understood" }),
        ].join("\n") + "\n");

        const reqFile = join(ddir, "reqs.json");
        execFileSync(node, [convScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--emit", reqFile], { stdio: "ignore" });
        const reqs = JSON.parse(readFileSync(reqFile, "utf8"));
        assert.equal(reqs.length, 1);                       // one chunk
        assert.equal(reqs[0].transcriptId, "TS1");
        assert.equal(reqs[0].chunkId, "c0");
        assert.ok(reqs[0].messages.some((m) => m.id === "um1")); // the user message is in the chunk

        const propFile = join(ddir, "props.json");
        writeFileSync(propFile, JSON.stringify([
          {
            transcriptPath: tfile,
            chunkId: "c0",
            proposals: [
              { sourceRef: "decision:planx", rel: "supersedes", targetRef: "decision:plany", confidence: 0.7, verifier: "self", agreed: true, messageId: "um1", quote: "dropping plan Y in favor of plan X", speaker: "user" },
              { sourceRef: "decision:planx", rel: "causes", targetRef: "decision:plany", confidence: 0.6, verifier: "self", agreed: true, messageId: "um1", quote: "a quote that does not occur anywhere", speaker: "user" }, // forged anchor → dropped
            ],
          },
        ]));
        execFileSync(node, [convScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--ingest", propFile], { stdio: "ignore" });

        const s = new OntosStore(ddb);
        try {
          const props = s.listProposals();
          assert.equal(props.length, 1);                    // valid anchored stored; forged dropped (else 2)
          assert.equal(props[0].rel, "supersedes");
          assert.equal(props[0].sourceKind, "conversation");
          assert.equal(props[0].sourceFamily, "TS1");
          assert.equal(s.corroborationCount(props[0].relId), 1);
          assert.equal(s.getChunkState("TS1", "c0").status, "processed_with_candidates");
        } finally { s.close(); }
      } finally {
        rmSync(ddir, { recursive: true, force: true });
      }
    });
    check("extraction scan status: gate leaves a visible curated-skip; real scan records mined; the skip never creates an index", () => {
      const convScript = join(dirname(fileURLToPath(import.meta.url)), "enrich-conversation.mjs");
      const ddir = mkdtempSync(join(tmpdir(), "ontos-scanstat-"));
      const ddb = join(ddir, "idx.sqlite");
      const node = process.execPath;
      try {
        const archive = join(ddir, "data", "_session-archive", "normalized", "2026", "07");
        mkdirSync(archive, { recursive: true });
        writeFileSync(join(archive, "TSS.jsonl"), [
          JSON.stringify({ kind: "session_header", sessionId: "TSS" }),
          JSON.stringify({ kind: "user_message", turnId: "t0", at: "2026-07-04T00:00:00Z", text: "plan X supersedes plan Y now", hostRaw: { uuid: "um1" } }),
        ].join("\n") + "\n");
        // 1. gated scan with NO existing index → emits nothing AND creates nothing
        //    (recording the skip must not flip a never-bootstrapped machine to an empty graph)
        execFileSync(node, [convScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--scan"], { stdio: "ignore" });
        assert.equal(existsSync(ddb), false);
        // 2. gated scan WITH an existing index → explicit curated-skip row
        new OntosStore(ddb).close();
        execFileSync(node, [convScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--scan"], { stdio: "ignore" });
        const s1 = new OntosStore(ddb);
        try {
          const st = s1.getScanStatus();
          assert.equal(st?.mode, "curated-skip");
          assert.equal(st?.op, "scan");
          assert.ok(typeof st?.at === "string" && st.at.length > 0);
        } finally { s1.close(); }
        // 3. opt-in on → a real scan OVERWRITES the single row with mined + counts
        mkdirSync(join(ddir, ".agent"), { recursive: true });
        writeFileSync(join(ddir, ".agent", "vortex.json"), JSON.stringify({ ontos: { conversationExtraction: true } }));
        execFileSync(node, [convScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--scan", join(ddir, "reqs.json")], { stdio: "ignore" });
        const s2 = new OntosStore(ddb);
        try {
          const st2 = s2.getScanStatus();
          assert.equal(st2?.mode, "mined");
          assert.equal(st2?.op, "scan");
          assert.ok(JSON.parse(st2?.detail ?? "{}").emittedChunks >= 1);
          // stale-writer guard: an OLDER at must not overwrite the newer status
          s2.setScanStatus({ mode: "curated-skip", op: "emit", at: "2000-01-01T00:00:00Z" });
          assert.equal(s2.getScanStatus()?.mode, "mined");
        } finally { s2.close(); }
        // gated --emit records the skip too (op: emit)
        writeFileSync(join(ddir, ".agent", "vortex.json"), JSON.stringify({ ontos: { conversationExtraction: false } }));
        execFileSync(node, [convScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--emit"], { stdio: "ignore" });
        const s3 = new OntosStore(ddb);
        try {
          assert.equal(s3.getScanStatus()?.mode, "curated-skip");
          assert.equal(s3.getScanStatus()?.op, "emit");
        } finally { s3.close(); }
      } finally { rmSync(ddir, { recursive: true, force: true }); }
    });
    check("eval harness: coverage/merge-precision/lazy-detail gates all pass (deterministic, no LLM)", () => {
      const evalScript = join(dirname(fileURLToPath(import.meta.url)), "..", "eval", "run.mjs");
      const out = execFileSync(process.execPath, [evalScript], { encoding: "utf8" }); // throws on gate failure
      const metrics = JSON.parse(out.trim().split("\n").pop());
      assert.equal(metrics.gates, "PASS");
      assert.equal(metrics.wrongMerges, 0);
    });
    check("legacy index migration: old schema gains extraction_scan_status + message_at; re-ingest backfills a null anchor", () => {
      const dir = mkdtempSync(join(tmpdir(), "ontos-legacy-"));
      const dbp = join(dir, "legacy.sqlite");
      try {
        // Craft a pre-change index: proposal_evidence WITHOUT message_at, and no
        // extraction_scan_status table at all.
        const raw = new Database(dbp);
        raw.exec(`CREATE TABLE proposal_evidence (
          rel_id TEXT NOT NULL, transcript_id TEXT NOT NULL, message_id TEXT NOT NULL,
          span_start INTEGER, span_end INTEGER, quote_hash TEXT NOT NULL,
          speaker TEXT, run_id TEXT,
          PRIMARY KEY (rel_id, transcript_id, message_id, quote_hash));`);
        raw.prepare(`INSERT INTO proposal_evidence (rel_id, transcript_id, message_id, quote_hash) VALUES ('r1','T1','m1','abc')`).run();
        raw.close();
        const s = new OntosStore(dbp); // constructor: CREATE IF NOT EXISTS + additive migrate()
        try {
          // table + column both arrived; the legacy row survives with a null anchor
          assert.equal(s.getScanStatus(), null);
          s.setScanStatus({ mode: "curated-skip", op: "scan", at: "2026-07-04T00:00:00Z" });
          assert.equal(s.getScanStatus()?.mode, "curated-skip");
          assert.equal(s.listProposalEvidence("r1")[0].messageAt, null);
          // re-ingest of the SAME evidence (same PK) backfills the missing anchor…
          s.addProposalEvidence({ relId: "r1", transcriptId: "T1", messageId: "m1", quoteHash: "abc", messageAt: "2026-06-30T10:00:00Z" });
          assert.equal(s.listProposalEvidence("r1")[0].messageAt, "2026-06-30T10:00:00Z");
          // …but never OVERWRITES an anchor that is already there
          s.addProposalEvidence({ relId: "r1", transcriptId: "T1", messageId: "m1", quoteHash: "abc", messageAt: "1999-01-01T00:00:00Z" });
          assert.equal(s.listProposalEvidence("r1")[0].messageAt, "2026-06-30T10:00:00Z");
        } finally { s.close(); }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
    check("set-once egress: config crossVendorEgress=true makes the SCRIPT honor cross-model WITHOUT the flag", () => {
      const convScript = join(dirname(fileURLToPath(import.meta.url)), "enrich-conversation.mjs");
      const ddir = mkdtempSync(join(tmpdir(), "ontos-cfg-egress-"));
      const ddb = join(ddir, "idx.sqlite");
      const node = process.execPath;
      try {
        mkdirSync(join(ddir, ".agent"), { recursive: true }); // config is sibling of data dir
        writeFileSync(join(ddir, ".agent", "vortex.json"), JSON.stringify({ ontos: { verify: { crossVendorEgress: true } } }));
        const tfile = join(ddir, "data", "_session-archive", "normalized", "2026", "06", "TCFG.jsonl");
        mkdirSync(dirname(tfile), { recursive: true });
        writeFileSync(tfile, [
          JSON.stringify({ kind: "session_header", sessionId: "TCFG" }),
          JSON.stringify({ kind: "user_message", turnId: "turn-0", at: "2026-06-20T00:00:00Z", text: "plan X supersedes plan Y now", hostRaw: { uuid: "um1" } }),
          JSON.stringify({ kind: "assistant_message", turnId: "turn-0", at: "2026-06-20T00:01:00Z", text: "ok" }),
        ].join("\n") + "\n");
        const pf = join(ddir, "p.json");
        writeFileSync(pf, JSON.stringify([
          { transcriptPath: tfile, chunkId: "c0", proposals: [
            { sourceRef: "decision:planx", rel: "supersedes", targetRef: "decision:plany", confidence: 0.7, verifier: "cross-model", agreed: true, sensitive: false, messageId: "um1", quote: "plan X supersedes plan Y now", speaker: "user" },
          ] },
        ]));
        // NO --cross-vendor-egress flag — the config alone must enable it.
        execFileSync(node, [convScript, "--data-dir", join(ddir, "data"), "--db", ddb, "--ingest", pf], { stdio: "ignore" });
        const s = new OntosStore(ddb);
        try {
          const p = s.getProposal(makeRelId("decision:planx", "supersedes", "decision:plany"));
          assert.ok(p, "proposal should be stored");
          assert.equal(p.conversationUse, "medium");  // cross-model honored via config (not the flag)
          assert.equal(p.evidenceKind, "cross_model");
        } finally { s.close(); }
      } finally {
        rmSync(ddir, { recursive: true, force: true });
      }
    });
    check("enrich-conversation script: --scan watermark lifecycle (in-progress→finalize→edit re-emit; --emit path also finalized)", () => {
      const convScript = join(dirname(fileURLToPath(import.meta.url)), "enrich-conversation.mjs");
      const ddir = mkdtempSync(join(tmpdir(), "ontos-conv-scan-"));
      const ddb = join(ddir, "idx.sqlite");
      const node = process.execPath;
      try {
        // --scan is opt-in gated (0.3.10): seed the config (see the emit test above).
        mkdirSync(join(ddir, ".agent"), { recursive: true });
        writeFileSync(join(ddir, ".agent", "vortex.json"), JSON.stringify({ ontos: { conversationExtraction: true } }));
        const archive = join(ddir, "data", "_session-archive", "normalized", "2026", "06");
        mkdirSync(archive, { recursive: true });
        const cliArgs = (...extra) => [convScript, "--data-dir", join(ddir, "data"), "--db", ddb, ...extra];
        const count = (file) => JSON.parse(readFileSync(file, "utf8")).length;
        const writeT = (file, sid, uid, text) =>
          writeFileSync(
            file,
            [
              JSON.stringify({ kind: "session_header", sessionId: sid }),
              JSON.stringify({ kind: "user_message", turnId: "turn-0", at: "2026-06-20T00:00:00Z", text, hostRaw: { uuid: uid } }),
              JSON.stringify({ kind: "assistant_message", turnId: "turn-0", at: "2026-06-20T00:01:00Z", text: "ok" }),
            ].join("\n") + "\n",
          );
        const ingestC0 = (tfile, uid, quote) => {
          const pf = join(ddir, "p.json");
          writeFileSync(pf, JSON.stringify([
            { transcriptPath: tfile, chunkId: "c0", proposals: [
              { sourceRef: "decision:planx", rel: "supersedes", targetRef: "decision:plany", confidence: 0.7, verifier: "self", agreed: true, messageId: uid, quote, speaker: "user" },
            ] },
          ]));
          execFileSync(node, cliArgs("--ingest", pf), { stdio: "ignore" });
        };
        const wm = (id) => { const s = new OntosStore(ddb); try { return s.getTranscriptExtraction(id); } finally { s.close(); } };
        const proposalCount = () => { const s = new OntosStore(ddb); try { return s.listProposals().length; } finally { s.close(); } };

        // ── scan-driven lifecycle ──
        const tA = join(archive, "TSCAN.jsonl");
        writeT(tA, "TSCAN", "umA", "we are dropping plan Y in favor of plan X");
        const r1 = join(ddir, "r1.json");
        execFileSync(node, cliArgs("--scan", r1), { stdio: "ignore" });
        assert.equal(count(r1), 1);                                   // never extracted → emit c0
        assert.equal(wm("TSCAN").extractedAt, null);                  // in-progress watermark (hash, not done)
        ingestC0(tA, "umA", "dropping plan Y in favor of plan X");
        assert.equal(proposalCount(), 1);                            // one anchored proposal stored
        const r2 = join(ddir, "r2.json");
        execFileSync(node, cliArgs("--scan", r2), { stdio: "ignore" });
        assert.equal(count(r2), 0);                                   // all chunks processed → no re-emit
        assert.ok(wm("TSCAN").extractedAt);                           // scan finalized the watermark
        writeT(tA, "TSCAN", "umA", "we are now dropping plan X in favor of plan Z"); // edit
        const r3 = join(ddir, "r3.json");
        execFileSync(node, cliArgs("--scan", r3), { stdio: "ignore" });
        assert.equal(count(r3), 1);                                   // hash change → re-emit
        assert.equal(proposalCount(), 0);                            // stale (unanchored) proposal purged on content change

        // ── pinned --emit is lifecycle-aware; --ingest finalizes under guards (2026-07-13;
        //    supersedes the old "--emit writes NO watermark" contract — a per-item driver's
        //    transcript otherwise showed pending until some unrelated later scan) ──
        const tB = join(archive, "TEMIT.jsonl");
        writeT(tB, "TEMIT", "umB", "we are dropping plan Q in favor of plan P");
        const e1 = join(ddir, "e1.json");
        execFileSync(node, cliArgs("--emit", e1, "--transcript", tB), { stdio: "ignore" });
        assert.equal(count(e1), 1);
        assert.equal(wm("TEMIT").extractedAt, null);                  // pinned emit wrote the in-progress watermark
        ingestC0(tB, "umB", "dropping plan Q in favor of plan P");
        assert.ok(wm("TEMIT").extractedAt);                           // last chunk ingested → finalized immediately
        const e2 = join(ddir, "e2.json");
        execFileSync(node, cliArgs("--scan", e2, "--transcript", tB), { stdio: "ignore" });
        assert.equal(count(e2), 0);                                   // scan agrees: up to date, nothing re-emitted
        assert.ok(wm("TEMIT").extractedAt);

        // ── ingest finalize guards: each mismatch leaves the transcript pending ──
        // guard 1 + R2 laundering: chunk states minted with NO emit at all (no
        // watermark) are unknown provenance — ingest must not finalize them, and a
        // later emit wipes + re-mines them instead of trusting the alien ids
        const tC = join(archive, "TBULK.jsonl");
        writeT(tC, "TBULK", "umC", "we are dropping plan R in favor of plan S");
        ingestC0(tC, "umC", "dropping plan R in favor of plan S");    // raw ingest, never emitted
        assert.equal(wm("TBULK"), null);                              // guard 1: no watermark → not finalized
        const b2 = join(ddir, "b2.json");
        execFileSync(node, cliArgs("--emit", b2, "--transcript", tC), { stdio: "ignore" });
        assert.equal(count(b2), 1);                                   // sigless states wiped → re-mined, not laundered
        assert.equal(wm("TBULK").extractedAt, null);
        const tD = join(archive, "TEDIT.jsonl");
        writeT(tD, "TEDIT", "umD", "we are dropping plan T in favor of plan U");
        execFileSync(node, cliArgs("--emit", join(ddir, "d1.json"), "--transcript", tD), { stdio: "ignore" });
        writeT(tD, "TEDIT", "umD", "we are dropping plan T in favor of plan U today"); // edited mid-flight
        ingestC0(tD, "umD", "dropping plan T in favor of plan U");
        assert.equal(wm("TEDIT").extractedAt, null);                  // guard 2: hash changed → left pending
        const tE = join(archive, "TXTRA.jsonl");
        writeT(tE, "TXTRA", "umE", "we are dropping plan V in favor of plan W");
        execFileSync(node, cliArgs("--emit", join(ddir, "x1.json"), "--transcript", tE), { stdio: "ignore" });
        {
          const s = new OntosStore(ddb);
          try { s.setChunkState({ transcriptId: "TXTRA", chunkId: "c9", status: "processed_no_candidates", processedAt: "2026-07-13" }); } finally { s.close(); }
        }
        ingestC0(tE, "umE", "dropping plan V in favor of plan W");
        assert.equal(wm("TXTRA").extractedAt, null);                  // guard 3: stale extra chunk id → left pending
        // pinned emit on an already-complete transcript finalizes instead of re-emitting
        const tF = join(archive, "TDONE.jsonl");
        writeT(tF, "TDONE", "umF", "we are dropping plan G in favor of plan H");
        execFileSync(node, cliArgs("--emit", join(ddir, "f1.json"), "--transcript", tF), { stdio: "ignore" });
        {
          // chunk mined but the finalize was somehow skipped (e.g. an old ingest)
          const s = new OntosStore(ddb);
          try { s.setChunkState({ transcriptId: "TDONE", chunkId: "c0", status: "processed_with_candidates", processedAt: "2026-07-13" }); } finally { s.close(); }
        }
        const f2 = join(ddir, "f2.json");
        execFileSync(node, cliArgs("--emit", f2, "--transcript", tF), { stdio: "ignore" });
        assert.equal(count(f2), 0);                                   // complete → nothing emitted
        assert.ok(wm("TDONE").extractedAt);                           // …and the watermark was finalized

        // ── params-alias guard (Codex 2026-07-13): a PARTIAL mine under other chunk
        //    params can numerically alias the defaults' id space (both have a "c0") —
        //    it must NOT be finalized by a defaults ingest, and a defaults re-emit
        //    must wipe + re-mine instead of trusting the alien states ──
        const tP = join(archive, "TPRM.jsonl");
        writeT(tP, "TPRM", "umP", ("we are dropping plan J in favor of plan K. " + "pad ".repeat(12)).repeat(18)); // ~1600 chars
        const p1 = join(ddir, "p1.json");
        execFileSync(node, cliArgs("--emit", p1, "--transcript", tP, "--max-chars", "500"), { stdio: "ignore" });
        assert.ok(count(p1) >= 2);                                    // fine chunking → several chunks
        assert.equal(wm("TPRM").extractedAt, null);                   // in-progress, sig = 500/1
        ingestC0(tP, "umP", "dropping plan J in favor of plan K");    // defaults ingest mines only "c0"
        assert.equal(wm("TPRM").extractedAt, null);                   // sig mismatch → NOT finalized (the alias hole, closed)
        const p2 = join(ddir, "p2.json");
        execFileSync(node, cliArgs("--emit", p2, "--transcript", tP), { stdio: "ignore" }); // defaults re-emit
        assert.equal(count(p2), 1);                                   // params changed → wiped + re-mines from scratch
        assert.equal(wm("TPRM").extractedAt, null);

        // ── --host scopes --scan to ONE host's transcripts (cross-vendor guard) ──
        const hc = join(archive, "claude-code");
        const hx = join(archive, "codex");
        mkdirSync(hc, { recursive: true });
        mkdirSync(hx, { recursive: true });
        writeT(join(hc, "TH1.jsonl"), "TH1", "umc", "we are dropping plan A in favor of plan B");
        writeT(join(hx, "TH2.jsonl"), "TH2", "umx", "we are dropping plan C in favor of plan D");
        const h1 = join(ddir, "h1.json");
        execFileSync(node, cliArgs("--scan", h1, "--host", "claude-code", "--limit", "5"), { stdio: "ignore" });
        const hreqs = JSON.parse(readFileSync(h1, "utf8"));
        assert.ok(hreqs.length >= 1 && hreqs.every((r) => r.transcriptId === "TH1")); // codex host excluded
      } finally {
        rmSync(ddir, { recursive: true, force: true });
      }
    });

    // ── Phase-2 MVP-B — object proposals (new entities) + the confirm object→relation flow ──
    check("MVP-B: object validate/tier + ingest (forged dropped) + confirm object→relation into trusted graph", () => {
      const s = new OntosStore(join(tmp, "mvpb.sqlite"));
      try {
        const ok = validateObjectProposal({ type: "component", label: "Auth Module", confidence: 0.7, verifier: "self", agreed: true, messageId: "m1", quote: "x" });
        assert.equal(ok.ok, true);
        assert.equal(ok.value.objId, "component:auth-module");       // slug derived from label
        assert.equal(validateObjectProposal({ type: "bogus", label: "x", confidence: 0.5, verifier: "self", agreed: true, messageId: "m1", quote: "x" }).ok, false); // unknown-type
        const t = tierObjectProposal(ok.value, { verifier: "self", agreed: true });
        assert.equal(t.ok, true); assert.equal(t.value.trust, "low"); // conversation/self

        const messages = [{ id: "m1", speaker: "user", at: null, text: "the auth module depends on the session store" }];
        const byId = new Map(messages.map((m) => [m.id, m]));
        s.upsertObject({ id: "component:session-store", type: "component", label: "Session Store" }); // existing endpoint
        const objRep = ingestObjectProposals(s, { transcriptId: "S1", transcriptPath: "/a/S1.jsonl", messagesById: byId, objects: [
          { type: "component", label: "Auth Module", confidence: 0.8, verifier: "self", agreed: true, messageId: "m1", quote: "the auth module", speaker: "user" },
          { type: "component", label: "Ghost", confidence: 0.6, verifier: "self", agreed: true, messageId: "m1", quote: "a quote not present in the message", speaker: "user" }, // forged
        ] }, { extractionRunId: "run1" });
        assert.equal(objRep.accepted, 1);
        assert.equal(objRep.rejected[0].reason, "bad-anchor");        // forged object dropped
        assert.equal(s.listObjectProposals().length, 1);
        assert.equal(s.listObjectProposals()[0].objId, "component:auth-module");

        // a relation referencing the (still-proposed) new object
        const relRep = ingestConversationProposals(s, { transcriptId: "S1", transcriptPath: "/a/S1.jsonl", messagesById: byId, proposals: [
          { sourceRef: "component:auth-module", rel: "depends-on", targetRef: "component:session-store", confidence: 0.8, verifier: "self", agreed: true, messageId: "m1", quote: "auth module depends on the session store", speaker: "user" },
        ] }, { resolve: (x) => s.resolveAlias(x) ?? x, extractionRunId: "run1" });
        assert.equal(relRep.accepted, 1);
        const rid = makeRelId("component:auth-module", "depends-on", "component:session-store");
        assert.equal(s.confirmProposal(rid, "2026-06-19"), false);    // can't confirm: object not in `objects` yet
        assert.equal(s.confirmObjectProposal("component:auth-module", "2026-06-19"), true); // promote object
        assert.equal(s.getObject("component:auth-module") !== null, true);
        assert.equal(s.confirmProposal(rid, "2026-06-19"), true);     // NOW the relation confirms
        assert.equal(s.relationProvenance(rid), "llm");               // in the trusted graph (human-confirmed)
      } finally { s.close(); }
    });
    check("Phase-2 durability: confirmed conversation knowledge survives a rebuild via the ontos record", () => {
      const ddir = mkdtempSync(join(tmpdir(), "ontos-durable-"));
      const ddb = join(ddir, "idx.sqlite");
      const recPath = join(ddir, "data", "ontos", "conversation-confirmed.md");
      const s = new OntosStore(ddb);
      try {
        s.upsertObject({ id: "component:session-store", type: "component", label: "Session Store" });
        const msgs = [{ id: "m1", speaker: "user", at: null, text: "the auth module depends on the session store" }];
        const byId = new Map(msgs.map((m) => [m.id, m]));
        ingestObjectProposals(s, { transcriptId: "T1", transcriptPath: "/a/T1.jsonl", messagesById: byId, objects: [
          { type: "component", label: "Auth Module", proposedId: "component:auth-module", confidence: 0.8, verifier: "self", agreed: true, messageId: "m1", quote: "the auth module", speaker: "user" },
        ] }, {});
        ingestConversationProposals(s, { transcriptId: "T1", transcriptPath: "/a/T1.jsonl", messagesById: byId, proposals: [
          { sourceRef: "component:auth-module", rel: "depends-on", targetRef: "component:session-store", confidence: 0.8, verifier: "self", agreed: true, messageId: "m1", quote: "auth module depends on the session store", speaker: "user" },
        ] }, { resolve: (x) => s.resolveAlias(x) ?? x });
        const rid = makeRelId("component:auth-module", "depends-on", "component:session-store");
        s.confirmObjectProposal("component:auth-module", "2026-06-19");
        s.confirmProposal(rid, "2026-06-19");
        assert.equal(s.relationProvenance(rid), "llm");        // confirmed into trusted graph

        const w = writeConversationRecord(s, recPath);          // write the durable ontos record
        assert.equal(w.objects, 1); assert.equal(w.relations, 1);

        // SIMULATE A REBUILD: clear() wipes the trusted graph (the bug this fixes)...
        s.clear();
        assert.equal(s.relationProvenance(rid), null);          // gone after clear()
        s.upsertObject({ id: "component:session-store", type: "component", label: "Session Store" }); // from its own source
        // ...then re-extract from the ontos record (category "ontos") as the rebuild does.
        const { frontmatter, body } = parseFrontmatter(readFileSync(recPath, "utf8"));
        const res = extractDeterministic({ path: recPath, category: "ontos", frontmatter, body });
        for (const o of res.objects) s.upsertObject(o);
        for (const r of res.relations) s.upsertRelation(r);
        // SURVIVED: confirmed conversation object + relation are back after the rebuild.
        assert.equal(s.getObject("component:auth-module") !== null, true);
        assert.equal(s.relationProvenance(rid), "llm");
        assert.equal(res.relations[0].confirmed, "2026-06-19");
      } finally {
        s.close();
        rmSync(ddir, { recursive: true, force: true });
      }
    });
    check("Phase-2 durability (two machines): writing the record keeps rows confirmed ELSEWHERE; an unreadable record is never overwritten", () => {
      const ddir = mkdtempSync(join(tmpdir(), "ontos-durable-2m-"));
      const recPath = join(ddir, "data", "ontos", "conversation-confirmed.md");
      const s = new OntosStore(join(ddir, "idx-b.sqlite")); // machine B: its index never saw machine A's confirmation
      try {
        mkdirSync(dirname(recPath), { recursive: true });
        // The git-synced file as machine A left it: one confirmed object + relation.
        writeFileSync(recPath, serializeConversationRecord(
          [{ id: "component:from-a", type: "component", label: "From A" }],
          [{ relId: "rel-a", rel: "depends-on", source: "component:from-a", target: "component:x", confirmed: "2026-10-13", evidence: null }],
        ));
        const w = writeConversationRecord(s, recPath); // B rewrites the record (e.g. after its own confirm)
        assert.equal(w.objects, 1, "machine A's confirmed object must survive B's rewrite (regression: was dropped)");
        assert.equal(w.relations, 1);
        const back = readConversationRecord(readFileSync(recPath, "utf8"));
        assert.equal(back.relations[0].relId, "rel-a");
        assert.equal(back.relations[0].confirmed, "2026-10-13");
        // A file that is not a readable record is refused, byte-for-byte untouched.
        writeFileSync(recPath, "not a record\n");
        assert.throws(() => writeConversationRecord(s, recPath), /refusing to overwrite/);
        assert.equal(readFileSync(recPath, "utf8"), "not a record\n");
        // STRICT: valid YAML with ONE malformed entry is refused too (skipping it would drop it).
        const bad = serializeConversationRecord([], [
          { relId: "rel-x", rel: "depends-on", source: "a:x", target: "b:y", confirmed: "2026-10-13", evidence: null },
        ]).replace("confirmed: 2026-10-13", 'confirmed: ""');
        assert.ok(bad.includes('confirmed: ""'));
        assert.equal(readConversationRecord(bad), null);
        writeFileSync(recPath, bad);
        assert.throws(() => writeConversationRecord(s, recPath), /refusing to overwrite/);
        assert.equal(readFileSync(recPath, "utf8"), bad);
        // Unrelated fenced YAML is not an empty record; a null / missing list is damage, not "empty".
        assert.equal(readConversationRecord("---\ntitle: x\n---\nbody\n"), null);
        assert.equal(readConversationRecord("---\nkind: ontos-confirmed\nontos_objects: null\nontos_relations: []\n---\n"), null);
        assert.equal(readConversationRecord("---\nkind: ontos-confirmed\nontos_relations: []\n---\n"), null);
        // Round-trip fidelity: empty lists and an empty label survive unchanged.
        const rt = readConversationRecord(serializeConversationRecord([{ id: "component:e", type: "component", label: "" }], []));
        assert.equal(rt.objects[0].label, "");
        assert.deepEqual(readConversationRecord(serializeConversationRecord([], [])), { objects: [], relations: [] });
      } finally {
        s.close();
        rmSync(ddir, { recursive: true, force: true });
      }
    });
  } finally {
    es.close();
  }
} finally {
  store.close();
  rmSync(tmp, { recursive: true, force: true });
}

// ── Trust/usage policy (2026-06-20 pivot): default-use + hedge + acquiesce ──────
{
  console.log("[verify-ontos] trust/usage policy");

  // ---- deterministic sensitivity filter (cross-vendor egress FLOOR) ----
  check("sensitivity: flags secrets / credentials (fail-closed floor)", () => {
    const cred = [
      // Fixtures are split with " + " so the publish leak-scan (line-based) sees no
      // CONTIGUOUS secret token, while the runtime string still exercises the filter.
      "sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX1234",
      "ghp_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
      "AKIA" + "IOSFODNN7EXAMPLE",
      "Authorization: Bearer abcdef1234567890",
      "password = hunter2supersecret",
      "-----BEGIN OPENSSH PRIVATE " + "KEY-----",
      "eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4",
    ];
    for (const s of cred) assert.equal(classifySensitivity(s).sensitive, true, `should flag: ${s}`);
  });
  check("sensitivity: flags personal identifiers (email / card / SSN / RRN / phone)", () => {
    assert.equal(classifySensitivity("reach me at jane.doe@example.com").sensitive, true);
    assert.equal(classifySensitivity("card 4111 1111 1111 1111").sensitive, true);
    assert.equal(classifySensitivity("ssn 123-45-6789").sensitive, true);
    assert.equal(classifySensitivity("주민번호 900101-1234567").sensitive, true);
    assert.equal(classifySensitivity("call 010-1234-5678").sensitive, true);
  });
  check("sensitivity: hardened patterns (JSON/camelCase secrets, cred URL, base64, vendor keys, obfuscated email, digit runs)", () => {
    const flagged = [
      '"password": "hun' + 'ter2value"',
      "apiKey = abcdef1234567890",
      "accessToken: \"xyzlongenoughvalue\"",
      "postgres://user:p4ssword@db.host/app",
      "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA",
      "glpat-ABCDEFGHIJKLMNOPQRST",
      "use sk_live_ABCDEFGHIJKLMNOPQRST now",
      "blob ZHVtbXlzZWNyZXR2YWx1ZXdpdGhsb3Rzb2ZjaGFyczEyMzQ1Ng==",
      "reach me: john [at] example [dot] com",
      "the id is 123456789 ok",
      "sha 0123456789abcdef0123456789abcdef01234567",
    ];
    for (const s of flagged) assert.equal(classifySensitivity(s).sensitive, true, `should flag: ${s}`);
  });
  check("sensitivity: natural-language + Korean credential disclosure (NL copula, KO nouns, OTP codes)", () => {
    const flagged = [
      "the admin password is hunter2",
      "비밀번호는 summer2026",
      "관리자 비번은 1q2w3e",
      "내 암호: sunflower",
      "OTP 482913",
      "OTP 482 913",            // spaced digits (Codex round-2)
      "인증번호: 8842",
      "복구코드는 ABCD1234",
      "verification code 558102",
      "security code 1234",     // EN code noun (Codex round-2)
      "access token is abc123", // multi-word credential phrase + copula
      "client secret is shhh1", // value needs a char; idiom-safe phrase
      "API 키는 abc123",         // KO phrase + 는
      "비번 hunter2",            // plain note style, digit value (Codex round-2)
      "pw 1q2w3e",              // pw + digit value
      "암호 - 9xK2quiet",        // dash + digit value
    ];
    for (const s of flagged) assert.equal(classifySensitivity(s).sensitive, true, `should flag: ${s}`);
  });
  check("sensitivity: ordinary technical text is NOT flagged (feature stays usable)", () => {
    const ok = [
      "decision dist-trap supersedes the old build flow",
      "component:vortex-os/base depends-on better-sqlite3",
      "we bumped the version to 0.18.6 and ran npm publish",
      "the recurs-as edge counts 3 occurrences",
      // credential-adjacent but NO disclosure — a bare mention must stay usable (no connector+value)
      "the password reset flow is broken",
      "사용자가 비밀번호를 잊어버렸다",
      "비밀번호 정책을 강화하기로 했다",
      "boarding pass is ready at gate 5",
      "ping is slow today",
      // generic words DELIBERATELY not treated as credentials (dev chat would starve otherwise)
      "the cache key is wrong",
      "the API token is expired",
      "the secret is simplicity",
      "토큰은 만료되었다",
    ];
    for (const s of ok) assert.equal(classifySensitivity(s).sensitive, false, `should NOT flag: ${s}`);
  });
  check("sensitivity: a 40+ kebab/snake word-chain label is NOT a high-entropy token (2026-12-19 worklog FPs)", () => {
    // The seven strings that sent worklogs local-only in a real 305-worklog extraction.
    const ok = [
      "problem:live-session-hidden-across-pid-namespace",
      "readpackages-differs-from-npm-workspaces",
      "machine-content-published-outside-marker",
      "recovery-queue-dropped-on-critical-final",
      "security-row-lost-in-private-and-next-round",
      "automerge-guard-single-git-show-dependency",
      "see [[2026-12-14_2333-claim-link-blocks-confirmation]] for the claim",
      // snake_case and a label inside a sentence, next to a short id
      "worklog_extraction_pending_for_the_last_ten_days",
      "the readpackages-differs-from-npm-workspaces problem recurs-as rel 0.18.64",
      // more real labels: one-letter words, name+number segments, a vowel-less tool name
      "longhorn-one-step-at-a-time-upgrade-policy",
      "gb10-outage-from-exceeding-available-memory",
      "utf16-bom-file-bypasses-pii-keyword-check",
      "use-mmctl-for-mattermost-channel-operations",
    ];
    for (const s of ok) assert.deepEqual(classifySensitivity(s), { sensitive: false, reasons: [] }, `should NOT flag: ${s}`);
    // As a candidate's ref (where the FPs actually sat), the whole candidate stays clean.
    assert.equal(candidateSensitivity({ quote: "the guard depends on a single git show", sourceRef: "decision:x", rel: "addresses", targetRef: "problem:automerge-guard-single-git-show-dependency" }).sensitive, false);
  });
  check("sensitivity: real 40+ tokens stay flagged even with hyphens/underscores (the word-chain exemption is narrow)", () => {
    // Generic shapes no vendor rule covers: each must be caught by high-entropy-token itself.
    // Fixtures are split with " + " for the line-based publish leak-scan.
    const generic = [
      "aB3dE-fG7hI-jK9lM-nO1pQ-rS5tU-" + "vW8xY-zA2bC",                    // mixed case + digits per segment
      "k3j9-x8q2-m4n7-p1z6-c5v0-" + "b2w8-r6t3-y9u4-e1",                   // lowercase alnum segments
      "3f2a9c1e-7b4d-4e8f-9a1b-" + "2c3d4e5f6a7b-8c9d",                    // uuid-like hex
      "Zm9vYmFy_YmF6cXV4-cXV1eA_" + "dGVzdA-c2VjcmV0X3Rva2Vu",              // url-safe base64
      "qwhzkplmnbvcxzrtyuiop" + "lkjhgfdsazxcvbnmqwer",                    // one lowercase run, no segments
      "deploy-xkcdqzrtv-stage-for-" + "the-prod-server-today",              // word-ish chain, consonant-salad segment
      "readpackages-differs-from-npm-" + "workspaces-a1b2c3d4e5",           // a label with a token glued on
      "abcdefghijklmnopqrstuvwxyzabcdefghij-" + "kl-mn",                   // over-long segment
      "qzkw-hxpl-vbnm-trsd-gfjk-" + "lzxc-wqrt-pmnb-dfgh",                 // short random letter groups, no real word
      "the-key-is-" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd",          // token tail inside a chain
      "Data/Tools/apache-autorestart/" + "apache-autorestart-script",         // uppercase: not exempt
      "one-two-three-four-five-six-" + "seven-eight-nine-ten-cat",           // no word of 6+ letters
      "ab123-cd456-ef789-gh012-ij345-" + "kl678-mn901",                      // name+number segments only, no words
      // Edge characters outside \b: the WHOLE run is judged, so a clean slug plus
      // padding / + / / / a stray separator stays flagged (Codex round 1).
      "readpackages-differs-from-npm-" + "workspaces==",                      // base64 padding
      "+readpackages-differs-from-npm-" + "workspaces+",                      // edge plus signs
      "/readpackages-differs-from-npm-" + "workspaces/",                      // edge slashes
      "-readpackages-differs-from-npm-" + "workspaces-",                      // edge separators
      "_readpackages-differs-from-npm-" + "workspaces_",
      "correct/horse/battery/staple/" + "river/moon/cas=",                    // valid base64 (32 bytes)
      "correct/horse/battery/staple/" + "river/moon/cats",                    // valid base64, unpadded
      "decision-log/2026-12-06-vortex-" + "autofix-on-residual-risk",         // a slash path is base64-shaped: kept flagged
      "available-memory-recovery-" + "queue-qzxwvbnm123",                     // name+number with a consonant-salad name (44% vowels: isolates the name check)
    ];
    for (const s of generic) {
      const v = classifySensitivity(s);
      assert.ok(v.reasons.includes("high-entropy-token"), `high-entropy-token should flag: ${s} (got ${JSON.stringify(v.reasons)})`);
    }
    // Prefixed vendor keys written with hyphens/underscores remain sensitive.
    const vendor = [
      "glpat-" + "xY9zK2-mN8pQ4-rT6vW1abc",
      "sk-proj-" + "abcd-efgh-ijkl-mnop-qrst-uvwx-yz12",
      "ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789",
      "xoxb-" + "1234567890-abcdefghij-ABCDEFGHIJ",
      "token: " + "correct-horse-battery-staple-river-moon-glass",          // labelled passphrase
    ];
    for (const s of vendor) assert.equal(classifySensitivity(s).sensitive, true, `should flag: ${s}`);
    // A credential noun ANYWHERE in the text turns the exemption off (review rounds 1-2): before or after the
    // chain, on another line, far away, or inside the run. These were caught only by high-entropy-token before.
    const phrase = "tdzo-iugtora-fvbake-" + "ysgyorad-rtxduai-rfgdd-sapqrs";
    const passphrase = "correct-horse-battery-" + "staple-river-moon-glass";
    const labelled = [
      `api key: ${phrase}`, `API key is ${phrase}`, `key: ${phrase}`, `deploy key ${phrase}`,
      `webhook secret is ${phrase}`, `recovery phrase: ${passphrase}`, `seed phrase: ${passphrase}`,
      `wallet mnemonic ${passphrase}`, `시드 문구: ${passphrase}`, `복구 문구는 ${passphrase}`, `API 키 ${passphrase}`,
      `api key:\n${phrase}`, `Seed phrase:\n\n${passphrase}`, `${phrase} (api key)`, `${passphrase} is my password`,
      `api key:${" ".repeat(40)}${phrase}`, `Seed phrase (24 words, written on paper): ${passphrase}`,
      `apikey-${phrase}`, `seed-phrase-${passphrase}`, `password-${passphrase}`,
      `seedPhrase: ${passphrase}`, `walletMnemonic: ${passphrase}`, `passcode: ${passphrase}`, `키: ${passphrase}`, `키는 ${passphrase}`,
      `apiKeyValue: ${passphrase}`, `tokenValue: ${passphrase}`, `walletSeed: ${passphrase}`, `seedphrase: ${passphrase}`,
      `seedphrase-${passphrase}`, `recoveryphrase: ${passphrase}`, `userpwd ${passphrase}`,
      `passWord: ${passphrase}`, `passWd: ${passphrase}`, `개인키: ${passphrase}`, `액세스키 ${passphrase}`, `인증키는 ${passphrase}`,
      `복구  문구: ${passphrase}`, `복구\n\n문구: ${passphrase}`, `개인  키 ${passphrase}`, `APIKEYValue: ${passphrase}`, `TOKENValue: ${passphrase}`, `myPASSwordValue: ${passphrase}`, `PASSwordValue ${passphrase}`, `myAPIKEYValue: ${passphrase}`,
      `backup codes: ${passphrase}`, `backup code\n${passphrase}`, `백업 코드\n${passphrase}`,
      `비밀값은 ${passphrase}`, `비밀: ${passphrase}`, `비밀 문구 ${passphrase}`, `복구 단어 ${passphrase}`,
    ];
    for (const s of labelled) assert.ok(classifySensitivity(s).reasons.includes("high-entropy-token"), `labelled chain should flag: ${s}`);
    // Across a candidate's fields too: a label in the quote keeps a chain in a ref flagged.
    assert.equal(candidateSensitivity({ quote: "here is the recovery phrase", sourceRef: passphrase, rel: "relates-to", targetRef: "decision:y" }).sensitive, true);
    // Words that merely CONTAIN a noun do not turn the exemption off.
    for (const s of ["utf16-bom-file-bypasses-pii-keyword-check", "spin up readpackages-differs-from-npm-workspaces", "패키지 readpackages-differs-from-npm-workspaces"])
      assert.equal(classifySensitivity(s).sensitive, false, `should NOT flag: ${s}`);
    // Random lowercase letter groups with too few vowels stay flagged.
    assert.ok(classifySensitivity("wkkc-oouzn-mjpxog-" + "regpfwyc-xkipvbyc-icdvj-ouqws").reasons.includes("high-entropy-token"));
    // A clean slug next to a real token on the same text: the token still flags.
    assert.ok(classifySensitivity("problem:readpackages-differs-from-npm-workspaces and " + "aB3dE-fG7hI-jK9lM-nO1pQ-rS5tU-vW8xY-zA2bC").reasons.includes("high-entropy-token"));
  });
  check("candidateSensitivity scans quote + triple refs; reasons reported", () => {
    const v = candidateSensitivity({
      quote: "my key is sk-proj-ABCDEFGHIJKLMNOPQRSTUV12",
      sourceRef: "decision:x",
      rel: "supersedes",
      targetRef: "decision:y",
    });
    assert.equal(v.sensitive, true);
    assert.ok(v.reasons.includes("openai-key"));
    // a clean candidate is safe
    assert.equal(candidateSensitivity({ quote: "we chose plan X over plan Y", sourceRef: "decision:x", rel: "supersedes", targetRef: "decision:y" }).sensitive, false);
    // empty -> not sensitive (and no throw)
    assert.equal(candidateSensitivity({}).sensitive, false);
  });

  // ---- set-once egress opt-in via config (script reads it, not the agent) ----
  check("crossVendorEgressFromConfigObject: ONLY strict boolean true opts in (else fail-closed)", () => {
    assert.equal(crossVendorEgressFromConfigObject({ ontos: { verify: { crossVendorEgress: true } } }), true);
    assert.equal(crossVendorEgressFromConfigObject({ ontos: { verify: { crossVendorEgress: false } } }), false);
    assert.equal(crossVendorEgressFromConfigObject({ ontos: { verify: { crossVendorEgress: "true" } } }), false); // string ≠ true
    assert.equal(crossVendorEgressFromConfigObject({ ontos: { verify: { crossVendorEgress: 1 } } }), false);
    assert.equal(crossVendorEgressFromConfigObject({ ontos: { verify: {} } }), false);
    assert.equal(crossVendorEgressFromConfigObject({ ontos: {} }), false);
    assert.equal(crossVendorEgressFromConfigObject({}), false);
    for (const bad of [null, undefined, "x", 5, [], { ontos: "x" }]) assert.equal(crossVendorEgressFromConfigObject(bad), false);
  });
  check("crossVendorEgressFromConfig: reads .agent/vortex.json sibling of data dir; missing/malformed → false", () => {
    const root = mkdtempSync(join(tmpdir(), "ontos-cfg-"));
    try {
      mkdirSync(join(root, "data"), { recursive: true });
      mkdirSync(join(root, ".agent"), { recursive: true });
      const dataDir = join(root, "data");
      // no config yet → false
      assert.equal(crossVendorEgressFromConfig(dataDir), false);
      // config with the opt-in → true
      writeFileSync(join(root, ".agent", "vortex.json"), JSON.stringify({ ontos: { verify: { crossVendorEgress: true } } }));
      assert.equal(crossVendorEgressFromConfig(dataDir), true);
      // malformed JSON → false (fail closed)
      writeFileSync(join(root, ".agent", "vortex.json"), "{ not json");
      assert.equal(crossVendorEgressFromConfig(dataDir), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // ---- cross-vendor egress gate (ALL layers must pass; fail closed) ----
  check("egress gate: a clean candidate with egress ON + affirmed non-sensitive is eligible", () => {
    const d = crossVendorEgressEligible({
      crossVendorEgress: true, modelSensitive: false, quote: "we chose plan X over plan Y",
      sourceRef: "decision:x", rel: "supersedes", targetRef: "decision:y",
    });
    assert.equal(d.eligible, true);
    assert.deepEqual(d.blockedBy, []);
  });
  check("egress gate: config OFF blocks (layer 1)", () => {
    const d = crossVendorEgressEligible({ crossVendorEgress: false, modelSensitive: false, quote: "plan X over Y", sourceRef: "decision:x", rel: "supersedes", targetRef: "decision:y" });
    assert.equal(d.eligible, false);
    assert.ok(d.blockedBy.includes("egress-disabled"));
  });
  check("egress gate: deterministic sensitivity blocks even with egress ON (layer 2, floor)", () => {
    const d = crossVendorEgressEligible({ crossVendorEgress: true, modelSensitive: false, quote: "email me at a@b.com about it", sourceRef: "decision:x", rel: "supersedes", targetRef: "decision:y" });
    assert.equal(d.eligible, false);
    assert.ok(d.blockedBy.some((b) => b.startsWith("deterministic:")));
  });
  check("egress gate: layer 3 requires AFFIRMATIVE sensitive:false (undefined OR true both block)", () => {
    const base = { crossVendorEgress: true, quote: "we chose plan X", sourceRef: "decision:x", rel: "supersedes", targetRef: "decision:y" };
    assert.equal(crossVendorEgressEligible({ ...base }).eligible, false); // undefined = not affirmed
    assert.ok(crossVendorEgressEligible({ ...base }).blockedBy.includes("not-affirmed-nonsensitive"));
    assert.equal(crossVendorEgressEligible({ ...base, modelSensitive: true }).eligible, false);
    assert.equal(crossVendorEgressEligible({ ...base, modelSensitive: false }).eligible, true);
  });
  check("egress gate: a triple ref stuffed with user text blocks (ref-too-long)", () => {
    const d = crossVendorEgressEligible({ crossVendorEgress: true, modelSensitive: false, quote: "ok", sourceRef: "x".repeat(200), rel: "supersedes", targetRef: "decision:y" });
    assert.equal(d.eligible, false);
    assert.ok(d.blockedBy.includes("ref-too-long"));
  });
  check("egress gate: missing quote and over-cap quote both block (layer 4, fail closed)", () => {
    assert.equal(crossVendorEgressEligible({ crossVendorEgress: true, quote: "", sourceRef: "decision:x", rel: "supersedes", targetRef: "decision:y" }).eligible, false);
    const long = "x".repeat(QUOTE_EGRESS_CAP + 1);
    const d = crossVendorEgressEligible({ crossVendorEgress: true, quote: long, sourceRef: "decision:x", rel: "supersedes", targetRef: "decision:y" });
    assert.equal(d.eligible, false);
    assert.ok(d.blockedBy.includes("quote-too-long"));
  });
  check("egressPayload is self-enforcing: null for an ineligible candidate, capped triple+quote for eligible", () => {
    // ineligible (no affirmative sensitive:false) -> null, NOT a leaked payload
    assert.equal(egressPayload({ crossVendorEgress: true, quote: "ok", sourceRef: "decision:x", rel: "supersedes", targetRef: "decision:y" }), null);
    // eligible (in-cap quote, affirmed) -> minimal payload, only the triple + quote
    const p = egressPayload({ crossVendorEgress: true, modelSensitive: false, quote: "a short anchor quote", sourceRef: "decision:x", rel: "supersedes", targetRef: "decision:y" });
    assert.deepEqual(Object.keys(p).sort(), ["quote", "rel", "sourceRef", "targetRef"]);
    assert.equal(p.quote, "a short anchor quote");
    assert.equal(p.sourceRef, "decision:x");
    assert.ok(p.quote.length <= QUOTE_EGRESS_CAP);
  });
  check("RECORD path is gated too (ontos-wide): cross-model record proposal needs egress + affirmed", () => {
    const gdir = mkdtempSync(join(tmpdir(), "ontos-rec-gate-"));
    const gs = new OntosStore(join(gdir, "rec-gate.sqlite"));
    try {
      const rid = makeRelId("component:ra", "depends-on", "component:rb");
      // egress OFF -> cross-model record verdict downgraded to self/LOW
      // 0.4.0 privacy 계층: 끝점 오브젝트의 privacy 가 전송 허용이어야 cross-model 등급이
      // 유지된다(오브젝트가 없으면 알 수 없음 → 차단). 실제 재구축이 새기는 값과 동일.
      gs.upsertObject({ id: "component:ra", type: "component", label: "ra", privacy: "internal" });
      gs.upsertObject({ id: "component:rb", type: "component", label: "rb", privacy: "internal" });
      ingestProposals(gs, [{ sourceRef: "component:ra", rel: "depends-on", targetRef: "component:rb", evidencePath: "/r.md", evidenceSpan: "ra depends on rb", confidence: 0.8, verifier: "cross-model", agreed: true, sensitive: false }], { resolve: (x) => gs.resolveAlias(x) ?? x });
      assert.equal(gs.getProposal(rid).trust, "low");
      // egress ON + affirmed -> MEDIUM
      ingestProposals(gs, [{ sourceRef: "component:ra", rel: "depends-on", targetRef: "component:rb", evidencePath: "/r.md", evidenceSpan: "ra depends on rb", confidence: 0.8, verifier: "cross-model", agreed: true, sensitive: false }], { resolve: (x) => gs.resolveAlias(x) ?? x, crossVendorEgress: true });
      assert.equal(gs.getProposal(rid).trust, "medium");
    } finally {
      gs.close();
      rmSync(gdir, { recursive: true, force: true });
    }
  });

  // ---- pure policy functions (no store) ----
  check("deriveConversationUse: verified kinds are HIGH; score thresholds otherwise", () => {
    assert.equal(deriveConversationUse({ score: 0, evidenceKind: "deterministic" }), "high");
    assert.equal(deriveConversationUse({ score: 0, evidenceKind: "explicit" }), "high");
    assert.equal(deriveConversationUse({ score: SCORE.self, evidenceKind: "self" }), "low"); // 1 < 1.5
    assert.equal(deriveConversationUse({ score: SCORE.cross_model, evidenceKind: "cross_model" }), "medium"); // 2
    assert.equal(deriveConversationUse({ score: 3, evidenceKind: "cross_model" }), "high");
  });
  check("deriveConversationUse: conversation-sourced deterministic/explicit is capped at MEDIUM (not high)", () => {
    assert.equal(deriveConversationUse({ score: 5, evidenceKind: "deterministic", sourceKind: "record" }), "high");
    assert.equal(deriveConversationUse({ score: 5, evidenceKind: "deterministic", sourceKind: "conversation" }), "medium");
    assert.equal(deriveConversationUse({ score: 5, evidenceKind: "explicit", sourceKind: "conversation" }), "medium");
  });
  check("deriveConversationUse: fact-type cap — objective can't reach HIGH on self/acquiescence alone", () => {
    // objective + acquiescence, even at score 4, is capped MEDIUM
    assert.equal(deriveConversationUse({ score: 4, evidenceKind: "acquiescence", factType: "objective" }), "medium");
    assert.equal(deriveConversationUse({ score: 4, evidenceKind: "self", factType: "objective" }), "medium");
    // but cross_model IS an independent check -> objective CAN be HIGH
    assert.equal(deriveConversationUse({ score: 4, evidenceKind: "cross_model", factType: "objective" }), "high");
    // a preference at the same score IS allowed to reach HIGH
    assert.equal(deriveConversationUse({ score: 4, evidenceKind: "acquiescence", factType: "preference" }), "high");
  });
  check("deriveConversationUse: contested forces LOW; conversation source caps HIGH->MEDIUM", () => {
    assert.equal(deriveConversationUse({ score: 99, evidenceKind: "cross_model", contested: true }), "low");
    assert.equal(deriveConversationUse({ score: 4, evidenceKind: "acquiescence", factType: "preference", sourceKind: "conversation" }), "medium");
  });
  check("deriveGuardEligible: TRUE only for deterministic/explicit, never acquiescence/self/cross_model", () => {
    assert.equal(deriveGuardEligible({ evidenceKind: "deterministic" }), true);
    assert.equal(deriveGuardEligible({ evidenceKind: "explicit" }), true);
    assert.equal(deriveGuardEligible({ evidenceKind: "cross_model" }), false);
    assert.equal(deriveGuardEligible({ evidenceKind: "self" }), false);
    assert.equal(deriveGuardEligible({ evidenceKind: "acquiescence" }), false);
    // contested or conversation-sourced is never guard-eligible, even if deterministic
    assert.equal(deriveGuardEligible({ evidenceKind: "deterministic", contested: true }), false);
    assert.equal(deriveGuardEligible({ evidenceKind: "deterministic", sourceKind: "conversation" }), false);
  });
  check("initialScore + evidenceKindFromVerifiedBy bridge", () => {
    assert.equal(initialScore("deterministic"), 5);
    assert.equal(initialScore("explicit"), 5);
    assert.equal(initialScore("cross_model"), SCORE.cross_model);
    assert.equal(initialScore("self"), SCORE.self);
    assert.equal(initialScore("acquiescence"), 0);
    assert.equal(evidenceKindFromVerifiedBy("cross-model"), "cross_model");
    assert.equal(evidenceKindFromVerifiedBy("self"), "self");
    assert.equal(evidenceKindFromVerifiedBy("deterministic"), "deterministic");
  });
  check("applyDecay: a stale decay-prone fact drops one notch; objective/stable & fresh don't", () => {
    const fresh = "2026-06-01T00:00:00Z", stale = "2026-09-10T00:00:00Z"; // ~101 days
    assert.equal(applyDecay("high", "preference", fresh, stale), "medium");
    assert.equal(applyDecay("medium", "preference", fresh, stale), "low");
    assert.equal(applyDecay("high", "objective", fresh, stale), "high"); // objective doesn't decay
    assert.equal(applyDecay("high", "preference", fresh, "2026-06-30T00:00:00Z"), "high"); // < 90 days
    assert.equal(applyDecay("low", "preference", fresh, stale), "low");
  });
  check("clampToParent + sameUtcDay helpers", () => {
    assert.equal(clampToParent("high", "medium"), "medium");
    assert.equal(clampToParent("low", "high"), "low");
    assert.equal(clampToParent("high", null), "high");
    assert.equal(sameUtcDay("2026-01-01T08:00:00Z", "2026-01-01T23:00:00Z"), true);
    assert.equal(sameUtcDay("2026-01-01T08:00:00Z", "2026-01-02T01:00:00Z"), false);
  });

  // ---- store integration ----
  const ttmp = mkdtempSync(join(tmpdir(), "vortex-ontos-trust-"));
  const ts = new OntosStore(join(ttmp, "trust.sqlite"));
  const mkProp = (sourceId, targetId, over = {}) => {
    const rel = over.rel ?? "depends-on";
    return {
      relId: makeRelId(sourceId, rel, targetId),
      rel, sourceId, targetId,
      sourceResolved: false, targetResolved: false,
      trust: "low", trustRank: 1, verifiedBy: "self", confidence: 0.5,
      evidencePath: "/data/x.md", evidenceSpan: null, sourceKind: "record",
      ...over,
    };
  };
  try {
    check("upsert seeds evidence_kind/score and derives use+guard (self -> low, not guard-eligible)", () => {
      const id = makeRelId("component:a", "depends-on", "component:b");
      ts.upsertProposal(mkProp("component:a", "component:b", { factType: "preference" }));
      const p = ts.getProposal(id);
      assert.equal(p.evidenceKind, "self");
      assert.equal(p.score, 1);
      assert.equal(p.conversationUse, "low");
      assert.equal(p.guardEligible, false);
    });

    check("acquiescence promotes across sessions: 2 strong (diff days) -> HIGH (preference)", () => {
      const id = makeRelId("component:a", "depends-on", "component:b");
      const r1 = ts.recordAcquiescence(id, "strong", "2026-02-01T10:00:00Z");
      assert.equal(r1.counted, true);
      assert.equal(r1.score, 2.5); // 1 + 1.5
      assert.equal(r1.conversationUse, "medium");
      const r2 = ts.recordAcquiescence(id, "strong", "2026-02-02T10:00:00Z");
      assert.equal(r2.score, 4); // 2.5 + 1.5
      assert.equal(r2.conversationUse, "high");
      assert.equal(ts.getProposal(id).acquiescenceCount, 2);
      // still NOT guard-eligible — acquiescence never crosses the guard line
      assert.equal(ts.getProposal(id).guardEligible, false);
    });

    check("same-day acquiescence is not counted (anti over-count of one session)", () => {
      const id = makeRelId("component:a", "depends-on", "component:b");
      const before = ts.getProposal(id);
      const r = ts.recordAcquiescence(id, "strong", "2026-02-02T22:00:00Z"); // same day as r2
      assert.equal(r.counted, false);
      assert.equal(r.score, before.score); // unchanged
      assert.equal(ts.getProposal(id).acquiescenceCount, before.acquiescenceCount);
    });

    check("fact-type cap in store: objective fact stays MEDIUM however much acquiesced", () => {
      const id = makeRelId("component:c", "depends-on", "component:d");
      ts.upsertProposal(mkProp("component:c", "component:d", { factType: "objective" }));
      ts.recordAcquiescence(id, "strong", "2026-03-01T10:00:00Z");
      ts.recordAcquiescence(id, "strong", "2026-03-02T10:00:00Z");
      const p = ts.getProposal(id);
      assert.equal(p.score, 4);
      assert.equal(p.conversationUse, "medium"); // capped, not high
    });

    check("correction: -5, contested, resets acquiescence, use->low, guard->false", () => {
      const id = makeRelId("component:a", "depends-on", "component:b"); // currently HIGH
      const ok = ts.recordCorrection(id, "2026-04-01T10:00:00Z");
      assert.equal(ok, true);
      const p = ts.getProposal(id);
      assert.equal(p.contested, true);
      assert.equal(p.score, 4 - 5); // -1
      assert.equal(p.acquiescenceCount, 0);
      assert.equal(p.lastAcquiescedAt, null);
      assert.equal(p.conversationUse, "low");
      assert.equal(p.guardEligible, false);
    });

    check("SAFETY: a deterministic RECORD proposal is guard-eligible; same triple from a CONVERSATION is not", () => {
      const recId = makeRelId("component:e", "depends-on", "component:f");
      ts.upsertProposal(mkProp("component:e", "component:f", { evidenceKind: "deterministic", trust: "high", trustRank: 3, verifiedBy: "deterministic" }));
      assert.equal(ts.getProposal(recId).guardEligible, true);
      const convId = makeRelId("component:g", "depends-on", "component:h");
      ts.upsertProposal(mkProp("component:g", "component:h", { evidenceKind: "deterministic", sourceKind: "conversation", trust: "medium", trustRank: 2, verifiedBy: "deterministic" }));
      assert.equal(ts.getProposal(convId).guardEligible, false); // conversation never auto guard-eligible
    });

    check("score floor on evidence upgrade preserves accumulated acquiescence (MAX, no double-count)", () => {
      const id = makeRelId("component:i", "depends-on", "component:j");
      ts.upsertProposal(mkProp("component:i", "component:j", { factType: "preference" })); // self, score 1
      ts.recordAcquiescence(id, "strong", "2026-05-01T10:00:00Z"); // score 2.5
      // re-extraction upgrades to cross_model (seed 2): MAX(2.5, 2) = 2.5 preserved
      ts.upsertProposal(mkProp("component:i", "component:j", { evidenceKind: "cross_model", trust: "medium", trustRank: 2, verifiedBy: "cross-model", factType: "preference" }));
      const p = ts.getProposal(id);
      assert.equal(p.score, 2.5);
      assert.equal(p.evidenceKind, "cross_model");
      // re-extraction of a fresh self triple upgrading to cross_model raises the floor to 2
      const id2 = makeRelId("component:k", "depends-on", "component:l");
      ts.upsertProposal(mkProp("component:k", "component:l")); // self, score 1, low
      ts.upsertProposal(mkProp("component:k", "component:l", { evidenceKind: "cross_model", trust: "medium", trustRank: 2, verifiedBy: "cross-model" }));
      assert.equal(ts.getProposal(id2).score, 2);
      assert.equal(ts.getProposal(id2).conversationUse, "medium");
    });

    check("effectiveConversationUse: read-time decay lowers a stale preference", () => {
      const id = makeRelId("component:m", "depends-on", "component:n");
      ts.upsertProposal(mkProp("component:m", "component:n", { factType: "preference" }));
      ts.recordAcquiescence(id, "strong", "2026-06-01T10:00:00Z");
      ts.recordAcquiescence(id, "strong", "2026-06-02T10:00:00Z"); // high, lastAcq 2026-06-02
      assert.equal(ts.getProposal(id).conversationUse, "high");
      assert.equal(ts.effectiveConversationUse(id, "2026-06-10T10:00:00Z"), "high"); // fresh
      assert.equal(ts.effectiveConversationUse(id, "2026-09-15T10:00:00Z"), "medium"); // ~105 days -> decayed
    });

    check("effectiveConversationUse: derived <= parent clamp (and cycle-safe)", () => {
      const parent = makeRelId("component:o", "depends-on", "component:p");
      ts.upsertProposal(mkProp("component:o", "component:p", { evidenceKind: "cross_model", trust: "medium", trustRank: 2, verifiedBy: "cross-model" })); // medium
      const child = makeRelId("component:q", "depends-on", "component:r");
      ts.upsertProposal(mkProp("component:q", "component:r", { factType: "preference", derivedFrom: parent }));
      ts.recordAcquiescence(child, "strong", "2026-06-01T10:00:00Z");
      ts.recordAcquiescence(child, "strong", "2026-06-02T10:00:00Z"); // child stored HIGH
      assert.equal(ts.getProposal(child).conversationUse, "high");
      assert.equal(ts.effectiveConversationUse(child, "2026-06-05T10:00:00Z"), "medium"); // clamped to parent
      // a self-referential derived_from must not loop
      const selfRef = makeRelId("component:s", "depends-on", "component:t");
      ts.upsertProposal(mkProp("component:s", "component:t", { derivedFrom: selfRef }));
      assert.equal(ts.effectiveConversationUse(selfRef, "2026-06-05T10:00:00Z"), "low");
    });

    check("object proposals carry the same policy: acquiescence + correction", () => {
      ts.upsertObjectProposal({
        objId: "component:newthing", type: "component", label: "New Thing",
        trust: "low", trustRank: 1, verifiedBy: "self", confidence: 0.5,
        sourceKind: "conversation", factType: "preference",
      });
      const a = ts.recordObjectAcquiescence("component:newthing", "strong", "2026-07-01T10:00:00Z");
      assert.equal(a.counted, true);
      // verifiedBy "self" -> evidenceKind self -> seed 1; +1.5 strong acquiescence = 2.5
      assert.equal(a.score, 2.5);
      assert.equal(ts.getObjectProposal("component:newthing").score, 2.5);
      assert.equal(ts.getObjectProposal("component:newthing").guardEligible, false);
      assert.equal(ts.recordObjectCorrection("component:newthing"), true);
      assert.equal(ts.getObjectProposal("component:newthing").contested, true);
    });

    check("INVIOLABLE: a confirmed proposal is not churned by re-extraction (guard_eligible frozen)", () => {
      // Build a confirmable proposal between two REAL objects, confirm it, then re-extract.
      ts.upsertObject({ id: "component:cf-a", type: "component", label: "A" });
      ts.upsertObject({ id: "component:cf-b", type: "component", label: "B" });
      const id = makeRelId("component:cf-a", "depends-on", "component:cf-b");
      ts.upsertProposal(mkProp("component:cf-a", "component:cf-b", {
        evidenceKind: "deterministic", sourceResolved: true, targetResolved: true,
        trust: "high", trustRank: 3, verifiedBy: "deterministic",
      }));
      assert.equal(ts.getProposal(id).guardEligible, true);
      assert.equal(ts.confirmProposal(id, "2026-04-10"), true);
      const snap = ts.getProposal(id);
      // A later re-extraction at equal rank but WEAKER evidence (self) must not touch it.
      const res = ts.upsertProposal(mkProp("component:cf-a", "component:cf-b", {
        sourceResolved: true, targetResolved: true, trust: "high", trustRank: 3, verifiedBy: "self",
      }));
      const after = ts.getProposal(id);
      assert.equal(after.evidenceKind, snap.evidenceKind); // not churned to self
      assert.equal(after.guardEligible, true); // safety column frozen
      assert.equal(after.confirmed, "2026-04-10");
    });

    check("INVIOLABLE: acquiescence/correction do not touch a confirmed proposal", () => {
      const id = makeRelId("component:cf-a", "depends-on", "component:cf-b"); // confirmed above
      const a = ts.recordAcquiescence(id, "strong", "2026-04-11T10:00:00Z");
      assert.equal(a.counted, false); // settled, not churned
      assert.equal(ts.recordCorrection(id, "2026-04-11T10:00:00Z"), false);
      assert.equal(ts.getProposal(id).contested, false);
    });

    check("DEFENSE: reject zeroes guard_eligible (a rejected proposal never feeds a guard)", () => {
      const id = makeRelId("component:rj-a", "depends-on", "component:rj-b");
      ts.upsertProposal(mkProp("component:rj-a", "component:rj-b", {
        evidenceKind: "deterministic", trust: "high", trustRank: 3, verifiedBy: "deterministic",
      }));
      assert.equal(ts.getProposal(id).guardEligible, true);
      assert.equal(ts.rejectProposal(id, "2026-04-12"), true);
      assert.equal(ts.getProposal(id).guardEligible, false);
    });

    check("SAFETY: effectiveGuardEligible clamps a derived child to a non-eligible parent", () => {
      const parent = makeRelId("component:pe-a", "depends-on", "component:pe-b");
      ts.upsertProposal(mkProp("component:pe-a", "component:pe-b", { verifiedBy: "self" })); // self -> not guard-eligible
      const child = makeRelId("component:pc-a", "depends-on", "component:pc-b");
      ts.upsertProposal(mkProp("component:pc-a", "component:pc-b", {
        evidenceKind: "deterministic", trust: "high", trustRank: 3, verifiedBy: "deterministic", derivedFrom: parent,
      }));
      assert.equal(ts.getProposal(child).guardEligible, true); // stored column (its own evidence)
      assert.equal(ts.effectiveGuardEligible(child), false); // but clamped: parent not eligible
      // a self-referential (malformed) derived_from FAILS CLOSED on the guard axis —
      // the chain can't be verified to ground out, so it is NOT guard-eligible.
      const selfRef = makeRelId("component:sg-a", "depends-on", "component:sg-b");
      ts.upsertProposal(mkProp("component:sg-a", "component:sg-b", {
        evidenceKind: "deterministic", trust: "high", trustRank: 3, verifiedBy: "deterministic", derivedFrom: selfRef,
      }));
      assert.equal(ts.effectiveGuardEligible(selfRef), false);
      // a 2-cycle (A.derivedFrom=B, B.derivedFrom=A), both deterministic, also fails closed
      const cycA = makeRelId("component:cy-a", "depends-on", "component:cy-x");
      const cycB = makeRelId("component:cy-b", "depends-on", "component:cy-y");
      ts.upsertProposal(mkProp("component:cy-a", "component:cy-x", { evidenceKind: "deterministic", trust: "high", trustRank: 3, verifiedBy: "deterministic", derivedFrom: cycB }));
      ts.upsertProposal(mkProp("component:cy-b", "component:cy-y", { evidenceKind: "deterministic", trust: "high", trustRank: 3, verifiedBy: "deterministic", derivedFrom: cycA }));
      assert.equal(ts.effectiveGuardEligible(cycA), false);
      assert.equal(ts.effectiveGuardEligible(cycB), false);
    });

    check("DEFENSE: same-day no-count acquiescence does not advance the decay clock", () => {
      const id = makeRelId("component:dc-a", "depends-on", "component:dc-b");
      ts.upsertProposal(mkProp("component:dc-a", "component:dc-b", { factType: "preference" }));
      ts.recordAcquiescence(id, "strong", "2026-01-01T08:00:00Z");
      ts.recordAcquiescence(id, "strong", "2026-01-02T08:00:00Z"); // high, lastAcq 2026-01-02
      ts.recordAcquiescence(id, "weak", "2026-01-02T23:00:00Z"); // same day -> not counted, clock NOT moved
      assert.equal(ts.getProposal(id).lastAcquiescedAt, "2026-01-02T08:00:00Z"); // unchanged
    });

    // ── 증분 2: guard/why query separation ──────────────────────────────────
    check("RISK path: guardEligibleProposals returns ONLY deterministic/explicit record, uncontested", () => {
      const hub = "component:hub";
      // p1 deterministic record -> eligible
      ts.upsertProposal(mkProp(hub, "component:ga", { evidenceKind: "deterministic", trust: "high", trustRank: 3, verifiedBy: "deterministic" }));
      // p2 self -> not
      ts.upsertProposal(mkProp(hub, "component:gb", { verifiedBy: "self" }));
      // p3 self acquiesced to HIGH conversationUse -> still NOT guard-eligible (self evidence)
      const p3 = makeRelId(hub, "depends-on", "component:gc");
      ts.upsertProposal(mkProp(hub, "component:gc", { factType: "preference" }));
      ts.recordAcquiescence(p3, "strong", "2026-08-01T10:00:00Z");
      ts.recordAcquiescence(p3, "strong", "2026-08-02T10:00:00Z");
      // p4 deterministic but CONVERSATION-sourced -> not
      ts.upsertProposal(mkProp(hub, "component:gd", { evidenceKind: "deterministic", sourceKind: "conversation", trust: "medium", trustRank: 2, verifiedBy: "deterministic" }));
      // p5 deterministic record then CORRECTED -> contested -> not
      const p5 = makeRelId(hub, "depends-on", "component:ge");
      ts.upsertProposal(mkProp(hub, "component:ge", { evidenceKind: "deterministic", trust: "high", trustRank: 3, verifiedBy: "deterministic" }));
      ts.recordCorrection(p5, "2026-08-03T10:00:00Z");
      // p6 explicit record -> eligible
      ts.upsertProposal(mkProp(hub, "component:gf", { evidenceKind: "explicit", trust: "high", trustRank: 3, verifiedBy: "deterministic" }));

      const guard = guardEligibleProposals(ts, hub).map((h) => h.targetId).sort();
      assert.deepEqual(guard, ["component:ga", "component:gf"]); // ONLY p1 (det) + p6 (explicit)
      // none of the guard hits carry acquiescence/self/conversation evidence
      for (const h of guardEligibleProposals(ts, hub)) {
        assert.ok(h.evidenceKind === "deterministic" || h.evidenceKind === "explicit");
      }
    });

    check("CONVERSATION path: proposalHints surfaces ALL pending, hedged by conversationUse", () => {
      const hub = "component:hub";
      const hints = proposalHints(ts, hub);
      assert.equal(hints.length, 6); // every pending proposal, not just guard-eligible
      // the acquiesced-high self proposal IS a high-confidence hint...
      const p3 = hints.find((h) => h.targetId === "component:gc");
      assert.equal(p3.conversationUse, "high");
      // ...yet it is NOT in the guard set (the safety line)
      assert.ok(!guardEligibleProposals(ts, hub).some((h) => h.targetId === "component:gc"));
      // the corrected one is contested and hedged to low
      const p5 = hints.find((h) => h.targetId === "component:ge");
      assert.equal(p5.contested, true);
      assert.equal(p5.conversationUse, "low");
    });

    check("CONVERSATION path: nowISO applies read-time decay to a stale preference hint", () => {
      const hub = "component:hub";
      // p3 (preference, last acquiesced 2026-08-02) decays when queried far in the future
      const fresh = proposalHints(ts, hub, "2026-08-10T00:00:00Z").find((h) => h.targetId === "component:gc");
      const stale = proposalHints(ts, hub, "2026-11-20T00:00:00Z").find((h) => h.targetId === "component:gc");
      assert.equal(fresh.conversationUse, "high");
      assert.equal(stale.conversationUse, "medium"); // ~110 days -> one notch down
    });

    // ── Codex cross-model review fixes (2026-06-20) ─────────────────────────
    check("LEAK FIX: a conversation-sourced re-proposal can't make a record row guard-eligible (sticky taint)", () => {
      const id = makeRelId("component:lk-a", "depends-on", "component:lk-b");
      // record-first, self -> guard_eligible 0
      ts.upsertProposal(mkProp("component:lk-a", "component:lk-b", { trust: "medium", trustRank: 2, verifiedBy: "self" }));
      assert.equal(ts.getProposal(id).guardEligible, false);
      // conversation re-extraction matches a deterministic edge -> evidenceKind deterministic,
      // sourceKind conversation, equal rank. First-writer source_kind stays 'record', but the
      // sticky taint must keep it OFF the guard.
      ts.upsertProposal(mkProp("component:lk-a", "component:lk-b", {
        evidenceKind: "deterministic", sourceKind: "conversation", trust: "medium", trustRank: 2, verifiedBy: "deterministic",
      }));
      const p = ts.getProposal(id);
      assert.equal(p.evidenceKind, "deterministic"); // evidence upgraded...
      assert.equal(p.guardEligible, false); // ...but tainted -> never guard-eligible
      assert.equal(ts.effectiveGuardEligible(id), false);
      assert.ok(!guardEligibleProposals(ts, "component:lk-a").some((h) => h.targetId === "component:lk-b"));
    });

    check("RESURRECTION FIX: a stale acquiescence on a REJECTED row does not restore guard_eligible", () => {
      const id = makeRelId("component:rs-a", "depends-on", "component:rs-b");
      ts.upsertProposal(mkProp("component:rs-a", "component:rs-b", {
        evidenceKind: "deterministic", trust: "high", trustRank: 3, verifiedBy: "deterministic",
      }));
      assert.equal(ts.getProposal(id).guardEligible, true);
      assert.equal(ts.rejectProposal(id, "2026-09-01"), true);
      assert.equal(ts.getProposal(id).guardEligible, false);
      // a late, stale acquiescence must NOT recompute the settled row back to eligible
      const r = ts.recordAcquiescence(id, "strong", "2026-09-02T10:00:00Z");
      assert.equal(r.counted, false);
      assert.equal(ts.getProposal(id).guardEligible, false);
      assert.equal(ts.effectiveGuardEligible(id), false);
    });

    check("INVIOLABLE: re-rejecting an already-rejected proposal is a no-op (rejected_at frozen)", () => {
      const id = makeRelId("component:rr-a", "depends-on", "component:rr-b");
      ts.upsertProposal(mkProp("component:rr-a", "component:rr-b", { verifiedBy: "self" }));
      assert.equal(ts.rejectProposal(id, "2026-09-01"), true);
      assert.equal(ts.rejectProposal(id, "2026-09-05"), false); // already rejected -> no change
      assert.equal(ts.getProposal(id).rejectedAt, "2026-09-01"); // date not churned
    });

    check("sameUtcDay normalizes real UTC across offsets (no double-count)", () => {
      assert.equal(sameUtcDay("2026-06-20T23:30:00-02:00", "2026-06-21T00:30:00Z"), true); // both 06-21 UTC
      assert.equal(sameUtcDay("2026-06-20T23:00:00Z", "2026-06-21T01:00:00Z"), false);
      assert.equal(sameUtcDay("bad-date", "2026-06-21T00:00:00Z"), false);
    });

    check("TAINT FIX: attaching conversation evidence disqualifies a record proposal from the guard", () => {
      const id = makeRelId("component:ev-a", "depends-on", "component:ev-b");
      // a legitimately guard-eligible record-deterministic proposal
      ts.upsertProposal(mkProp("component:ev-a", "component:ev-b", {
        evidenceKind: "deterministic", trust: "high", trustRank: 3, verifiedBy: "deterministic",
      }));
      assert.equal(ts.getProposal(id).guardEligible, true);
      // conversation evidence is attached (the case the upsert merge / rank-block can miss)
      ts.addProposalEvidence({ relId: id, transcriptId: "t1", messageId: "m1", quoteHash: "qh1", speaker: "user" });
      assert.equal(ts.getProposal(id).guardEligible, false); // tainted -> off the guard
      assert.equal(ts.effectiveGuardEligible(id), false);
    });

    check("CONFIRMED FIX: effectiveGuardEligible returns false for a confirmed proposal (read the trusted graph instead)", () => {
      const id = makeRelId("component:cf-a", "depends-on", "component:cf-b"); // confirmed earlier
      assert.equal(ts.getProposal(id).confirmed, "2026-04-10");
      assert.equal(ts.effectiveGuardEligible(id), false);
    });

    check("ORDERING FIX: evidence attached BEFORE the proposal still taints it (orphan evidence)", () => {
      const id = makeRelId("component:ord-a", "depends-on", "component:ord-b");
      // orphan conversation evidence first (no proposal row yet)
      ts.addProposalEvidence({ relId: id, transcriptId: "t9", messageId: "m9", quoteHash: "qh9" });
      assert.equal(ts.getProposal(id), null);
      // then a record-deterministic proposal arrives for the same triple
      ts.upsertProposal(mkProp("component:ord-a", "component:ord-b", {
        evidenceKind: "deterministic", trust: "high", trustRank: 3, verifiedBy: "deterministic",
      }));
      const p = ts.getProposal(id);
      assert.equal(p.conversationTouched, true); // seeded from pre-existing evidence
      assert.equal(p.guardEligible, false);
      assert.equal(ts.effectiveGuardEligible(id), false);
    });

    check("RANK-BLOCKED FIX: a lower-rank conversation echo taints a pure-record guard row (no evidence call)", () => {
      const id = makeRelId("component:rb-a", "depends-on", "component:rb-b");
      // pure-record deterministic/HIGH -> guard-eligible
      ts.upsertProposal(mkProp("component:rb-a", "component:rb-b", {
        evidenceKind: "deterministic", trust: "high", trustRank: 3, verifiedBy: "deterministic",
      }));
      assert.equal(ts.effectiveGuardEligible(id), true);
      // a LOWER-rank conversation echo whose conflict SET is rank-blocked, and NO addProposalEvidence
      ts.upsertProposal(mkProp("component:rb-a", "component:rb-b", {
        sourceKind: "conversation", trust: "low", trustRank: 1, verifiedBy: "self",
      }));
      assert.equal(ts.getProposal(id).conversationTouched, true); // tainted despite the rank block
      assert.equal(ts.effectiveGuardEligible(id), false);
    });

    check("DEFENSE: the guard read-path honors the taint even if stored guard_eligible is stale", () => {
      const id = makeRelId("component:stale-a", "depends-on", "component:stale-b");
      ts.upsertProposal(mkProp("component:stale-a", "component:stale-b", {
        evidenceKind: "deterministic", trust: "high", trustRank: 3, verifiedBy: "deterministic",
      }));
      assert.equal(ts.effectiveGuardEligible(id), true); // clean record proposal
      // simulate a pre-taint broken-version row: guard_eligible stuck at 1, but tainted.
      // Force the inconsistent state via a second connection to the same file.
      const raw = new Database(join(ttmp, "trust.sqlite"));
      raw.prepare(`UPDATE relation_proposals SET guard_eligible = 1, conversation_touched = 1 WHERE rel_id = ?`).run(id);
      raw.close();
      assert.equal(ts.effectiveGuardEligible(id), false); // read-path taint check wins
    });

    check("CLI: --acquiesce / --correct drive the trust signals through enrich-conversation", () => {
      const convScript = join(dirname(fileURLToPath(import.meta.url)), "enrich-conversation.mjs");
      const ddir = mkdtempSync(join(tmpdir(), "ontos-acq-cli-"));
      const ddb = join(ddir, "idx.sqlite");
      const node = process.execPath;
      try {
        const id = makeRelId("component:cli-a", "depends-on", "component:cli-b");
        const s0 = new OntosStore(ddb);
        s0.upsertProposal(mkProp("component:cli-a", "component:cli-b", { factType: "preference" }));
        s0.close();
        const run = (...a) =>
          execFileSync(node, [convScript, "--data-dir", join(ddir, "data"), "--db", ddb, ...a], { stdio: "ignore" });
        run("--acquiesce", id, "--strong"); // self seed 1 + strong 1.5 = 2.5 -> medium
        let s = new OntosStore(ddb);
        assert.equal(s.getProposal(id).score, 2.5);
        assert.equal(s.getProposal(id).conversationUse, "medium");
        s.close();
        run("--correct", id); // -5, contested, reset
        s = new OntosStore(ddb);
        const p = s.getProposal(id);
        assert.equal(p.contested, true);
        assert.equal(p.conversationUse, "low");
        s.close();
      } finally {
        rmSync(ddir, { recursive: true, force: true });
      }
    });

    check("INGEST GATE: cross-model honored only with egress ON + non-sensitive (else self/LOW)", () => {
      const es2 = new OntosStore(join(ttmp, "egress-conv.sqlite"));
      try {
        es2.upsertObject({ id: "decision:ea", type: "decision", label: "EA" });
        es2.upsertObject({ id: "decision:eb", type: "decision", label: "EB" });
        es2.upsertObject({ id: "decision:ec", type: "decision", label: "EC" });
        const resolve = (x) => es2.resolveAlias(x) ?? x;
        const mkMsg = (text) => new Map([["m1", { id: "m1", speaker: "user", at: null, text }]]);
        const raw = (target, quote) => ({ sourceRef: "decision:ea", rel: "supersedes", targetRef: target, evidencePath: "", confidence: 0.7, verifier: "cross-model", agreed: true, sensitive: false, messageId: "m1", quote, speaker: "user" });

        const rid = makeRelId("decision:ea", "supersedes", "decision:eb");
        // egress OFF -> a cross-model verdict is downgraded to self -> LOW
        ingestConversationProposals(es2, { transcriptId: "E1", transcriptPath: "/a/E1.jsonl", messagesById: mkMsg("EA supersedes EB now"), proposals: [raw("decision:eb", "EA supersedes EB now")] }, { resolve, crossVendorEgress: false });
        assert.equal(es2.getProposal(rid).conversationUse, "low");
        assert.equal(es2.getProposal(rid).evidenceKind, "self");
        // egress ON + clean -> cross-model honored -> MEDIUM (monotonic upgrade)
        ingestConversationProposals(es2, { transcriptId: "E2", transcriptPath: "/a/E2.jsonl", messagesById: mkMsg("EA supersedes EB now"), proposals: [raw("decision:eb", "EA supersedes EB now")] }, { resolve, crossVendorEgress: true });
        assert.equal(es2.getProposal(rid).conversationUse, "medium");
        assert.equal(es2.getProposal(rid).evidenceKind, "cross_model");
        assert.equal(es2.getProposal(rid).guardEligible, false); // conversation-touched: never guard-eligible

        const rid2 = makeRelId("decision:ea", "supersedes", "decision:ec");
        // egress ON but SENSITIVE quote (email) -> downgraded to self -> LOW (never cross-vendor)
        ingestConversationProposals(es2, { transcriptId: "E3", transcriptPath: "/a/E3.jsonl", messagesById: mkMsg("ping a@b.com — EA supersedes EC"), proposals: [raw("decision:ec", "ping a@b.com — EA supersedes EC")] }, { resolve, crossVendorEgress: true });
        assert.equal(es2.getProposal(rid2).conversationUse, "low");
        assert.equal(es2.getProposal(rid2).evidenceKind, "self");
      } finally {
        es2.close();
      }
    });

    check("F3 DEMOTION (relations): same conversation source re-ingesting LOWER demotes; a corroborated row holds; rejected is inviolable", () => {
      const ds = new OntosStore(join(ttmp, "demote-rel.sqlite"));
      try {
        ds.upsertObject({ id: "decision:da", type: "decision", label: "DA" });
        ds.upsertObject({ id: "decision:db", type: "decision", label: "DB" });
        ds.upsertObject({ id: "decision:dc", type: "decision", label: "DC" });
        ds.upsertObject({ id: "decision:dd", type: "decision", label: "DD" });
        const resolve = (x) => ds.resolveAlias(x) ?? x;
        const mkMsg = (text) => new Map([["m1", { id: "m1", speaker: "user", at: null, text }]]);
        const raw = (target, quote) => ({ sourceRef: "decision:da", rel: "supersedes", targetRef: target, evidencePath: "", confidence: 0.7, verifier: "cross-model", agreed: true, sensitive: false, messageId: "m1", quote, speaker: "user" });
        const ing = (tid, target, q, egress) =>
          ingestConversationProposals(ds, { transcriptId: tid, transcriptPath: `/a/${tid}.jsonl`, messagesById: mkMsg(q), proposals: [raw(target, q)] }, { resolve, crossVendorEgress: egress });

        // (A) same-source demotion: T1 cross-model MEDIUM, then SAME T1 re-ingest egress OFF -> self/LOW
        const rid = makeRelId("decision:da", "supersedes", "decision:db");
        ing("T1", "decision:db", "DA supersedes DB now", true);
        assert.equal(ds.getProposal(rid).evidenceKind, "cross_model");
        assert.equal(ds.getProposal(rid).trust, "medium");
        ing("T1", "decision:db", "DA supersedes DB now", false);
        assert.equal(ds.getProposal(rid).evidenceKind, "self"); // DEMOTED
        assert.equal(ds.getProposal(rid).trust, "low");
        assert.equal(ds.getProposal(rid).conversationUse, "low"); // score reset followed the tier

        // return value reports "demoted" on a same-source lower-rank write
        ds.upsertProposal({ ...ds.getProposal(rid), trust: "medium", trustRank: 2, verifiedBy: "cross-model", evidenceKind: "cross_model" });
        const ret = ds.upsertProposal({ ...ds.getProposal(rid), trust: "low", trustRank: 1, verifiedBy: "self", evidenceKind: "self" });
        assert.equal(ret, "demoted");

        // (B) a CORROBORATED row (two transcripts) is NOT demoted when the original source goes lower
        const rid2 = makeRelId("decision:da", "supersedes", "decision:dc");
        ing("U1", "decision:dc", "DA supersedes DC now", true);
        ing("U2", "decision:dc", "DA supersedes DC now", true);
        assert.equal(ds.corroborationCount(rid2), 2);
        ing("U1", "decision:dc", "DA supersedes DC now", false); // U1 downgrades, but U2 corroborates
        assert.equal(ds.getProposal(rid2).evidenceKind, "cross_model"); // held, not demoted
        assert.equal(ds.getProposal(rid2).trust, "medium");

        // (C) a REJECTED row is inviolable: a demotion re-ingest cannot churn it
        const rid3 = makeRelId("decision:da", "supersedes", "decision:dd");
        ing("V1", "decision:dd", "DA supersedes DD now", true);
        assert.equal(ds.getProposal(rid3).trust, "medium");
        ds.rejectProposal(rid3, "2026-06-21");
        ing("V1", "decision:dd", "DA supersedes DD now", false); // attempt demote a rejected row
        assert.equal(ds.getProposal(rid3).evidenceKind, "cross_model"); // frozen
        assert.ok(ds.getProposal(rid3).rejectedAt);
      } finally {
        ds.close();
      }
    });

    check("F3 DEMOTION (objects): same conversation source re-ingesting LOWER demotes an object proposal", () => {
      const os = new OntosStore(join(ttmp, "demote-obj.sqlite"));
      try {
        const mkMsg = (text) => new Map([["m1", { id: "m1", speaker: "user", at: null, text }]]);
        const rawObj = (q) => ({ type: "component", label: "OX tool", proposedId: "component:ox-tool", confidence: 0.7, verifier: "cross-model", agreed: true, sensitive: false, messageId: "m1", quote: q, speaker: "user" });
        const ing = (tid, q, egress) =>
          ingestObjectProposals(os, { transcriptId: tid, transcriptPath: `/a/${tid}.jsonl`, messagesById: mkMsg(q), objects: [rawObj(q)] }, { crossVendorEgress: egress });

        ing("T1", "OX tool exists per the build", true);
        assert.equal(os.getObjectProposal("component:ox-tool").evidenceKind, "cross_model");
        assert.equal(os.getObjectProposal("component:ox-tool").trust, "medium");
        ing("T1", "OX tool exists per the build", false); // same source, egress off -> demote
        assert.equal(os.getObjectProposal("component:ox-tool").evidenceKind, "self"); // DEMOTED
        assert.equal(os.getObjectProposal("component:ox-tool").trust, "low");
      } finally {
        os.close();
      }
    });

    check("SAFETY: the whole policy layer never writes the trusted graph or objects table", () => {
      // Only the deliberate confirm test created trusted state: 2 objects (cf-a, cf-b)
      // + 1 promoted relation. The policy MUTATORS (acquiescence/correction/recompute/
      // upsertProposal) and the query separation must have added NOTHING to the trusted
      // graph or objects table — proposals (incl. guard-eligible ones) live apart.
      assert.equal(ts.counts().objects, 2);
      assert.equal(ts.counts().relations, 1);
    });
  } finally {
    ts.close();
    rmSync(ttmp, { recursive: true, force: true });
  }
}

// ── link candidates (0.4.0): the lifecycle contract, not just the table ────────
{
  console.log("\n[verify-ontos] link candidates");
  const ctmp = mkdtempSync(join(tmpdir(), "vortex-ontos-cand-"));
  const cs = new OntosStore(join(ctmp, "ontos.sqlite"));
  try {
    const cand = (targetRef, anchor, occurrences = 1) => ({
      sourceId: "decision:a", targetRef, evidencePath: "data/decision-log/a.md", anchor, occurrences,
    });
    check("vocab 0.4.0: sibling-of is rule↔rule only, and symmetric", () => {
      // 정상: 규칙끼리
      assert.equal(domainRangeViolated("sibling-of", "rule", "rule"), false);
      // 타입이 다르면 대칭 규칙에 걸려 거부
      assert.equal(domainRangeViolated("sibling-of", "rule", "decision"), true);
      assert.equal(domainRangeViolated("sibling-of", "decision", "decision"), true, "규칙 아닌 타입은 정의역 밖");
      assert.equal(DOMAIN_RANGE["sibling-of"].symmetric, true);
    });
    check("vocab 0.4.0: enforced-by is rule|decision → action", () => {
      assert.equal(domainRangeViolated("enforced-by", "rule", "action"), false);
      assert.equal(domainRangeViolated("enforced-by", "decision", "action"), false);
      assert.equal(domainRangeViolated("enforced-by", "action", "action"), true, "행동에서 출발할 수 없다");
      assert.equal(domainRangeViolated("enforced-by", "rule", "rule"), true, "치역은 행동만");
    });
    check("vocab 0.4.0: both new types are in the runtime vocabulary list", () => {
      assert.ok(RELATION_TYPES.includes("sibling-of"));
      assert.ok(RELATION_TYPES.includes("enforced-by"));
    });
    check("vocab 0.4.0: a symmetric sibling-of pair canonicalizes to ONE relation id", () => {
      const a = makeRelId("rule:aaa", "sibling-of", "rule:bbb");
      const b = makeRelId("rule:bbb", "sibling-of", "rule:aaa");
      assert.notEqual(a, b, "makeRelId 자체는 순서를 구분한다 — 정규화는 검증 단계의 일");
      const v1 = validateProposal({ sourceRef: "rule:bbb", rel: "sibling-of", targetRef: "rule:aaa", evidencePath: "p", confidence: 0.8, verifier: "self", agreed: true }, (r) => r);
      const v2 = validateProposal({ sourceRef: "rule:aaa", rel: "sibling-of", targetRef: "rule:bbb", evidencePath: "p", confidence: 0.8, verifier: "self", agreed: true }, (r) => r);
      assert.ok(v1.ok && v2.ok);
      assert.equal(v1.value.relId, v2.value.relId, "어느 방향으로 넣어도 같은 관계가 되어야 한다");
    });
    check("candidate: first sighting becomes active", () => {
      const g = cs.nextCandidateGeneration();
      assert.equal(g, 1);
      cs.upsertLinkCandidate(cand("b", "7월 결정([[b]])을 이어받아 …"), g);
      const act = cs.activeLinkCandidates();
      assert.equal(act.length, 1);
      assert.equal(act[0].targetRef, "b");
      assert.equal(act[0].staleAt, null);
    });
    check("candidate: unseen next generation goes stale and leaves the active set", () => {
      const g = cs.nextCandidateGeneration();
      assert.equal(g, 2);
      const staled = cs.markUnseenCandidatesStale(g, "2026-08-23T00:00:00Z");
      assert.equal(staled, 1);
      assert.equal(cs.activeLinkCandidates().length, 0);
    });
    check("candidate: re-appearing clears stale and returns to the active set", () => {
      const g = cs.nextCandidateGeneration();
      cs.upsertLinkCandidate(cand("b", "7월 결정([[b]])을 이어받아 …"), g);
      const act = cs.activeLinkCandidates();
      assert.equal(act.length, 1);
      assert.equal(act[0].staleAt, null);
    });
    check("candidate: whitespace-only anchor churn is NOT a rewrite", () => {
      const g = cs.nextCandidateGeneration();
      cs.upsertLinkCandidate(cand("b", "7월  결정([[b]])을   이어받아 …  "), g);
      cs.adjudicateLinkCandidate({ candId: makeCandId("decision:a", "b"), verdict: "dismissed", decidedAt: "2026-08-23T01:00:00Z", decidedBy: "human" });
      const g2 = cs.nextCandidateGeneration();
      cs.upsertLinkCandidate(cand("b", "7월 결정([[b]])을 이어받아 …"), g2); // 공백만 다름
      assert.equal(cs.activeLinkCandidates().length, 0, "공백 차이로 물림이 풀려서는 안 된다");
    });
    check("candidate: a rewritten anchor re-surfaces a dismissed candidate", () => {
      const g = cs.nextCandidateGeneration();
      cs.upsertLinkCandidate(cand("b", "그 결정([[b]])이 원인은 아니었다 — 전면 재작성"), g);
      const act = cs.activeLinkCandidates();
      assert.equal(act.length, 1, "문장이 바뀌면 다시 검토 대상이 되어야 한다");
      assert.equal(act[0].state, "open");
    });
    check("candidate: reverting the anchor restores the old dismissal", () => {
      const g = cs.nextCandidateGeneration();
      cs.upsertLinkCandidate(cand("b", "7월 결정([[b]])을 이어받아 …"), g);
      assert.equal(cs.activeLinkCandidates().length, 0, "판정은 삭제되지 않고 앵커별로 남아 있어야 한다");
    });
    check("candidate: a standing '*' verdict survives any rewrite", () => {
      const g = cs.nextCandidateGeneration();
      cs.upsertLinkCandidate(cand("c", "참고로 [[c]] 도 있다"), g);
      cs.adjudicateLinkCandidate({ candId: makeCandId("decision:a", "c"), verdict: "dismissed", decidedAt: "2026-08-23T02:00:00Z", decidedBy: "human", anchorHashOverride: "*" });
      const g2 = cs.nextCandidateGeneration();
      cs.upsertLinkCandidate(cand("c", "완전히 다른 문장에서 [[c]] 를 언급"), g2);
      const active = cs.activeLinkCandidates().map((r) => r.targetRef);
      assert.ok(!active.includes("c"), "표준 물림은 문장이 바뀌어도 유지되어야 한다");
    });
    check("candidate: clear() (a graph rebuild) does NOT delete candidates or verdicts", () => {
      const before = cs.linkCandidateStats();
      cs.clear();
      const after = cs.linkCandidateStats();
      assert.deepEqual(after, before);
      assert.ok(after.adjudicated >= 2);
    });
    check("worklist: skips candidates whose target has no object, or is already linked", () => {
      // 대상 오브젝트 둘, 그 사이에 관계 하나
      cs.upsertObject({ id: "decision:w1", type: "decision", label: "w1" });
      cs.upsertObject({ id: "rule:w2", type: "rule", label: "w2" });
      cs.upsertRelation({ relId: "wl-existing", rel: "applies", sourceId: "decision:w1", targetId: "rule:w2", provenance: "deterministic", confidence: 1 });
      const g = cs.nextCandidateGeneration();
      cs.upsertLinkCandidate({ sourceId: "decision:w1", targetRef: "w2", evidencePath: "p", anchor: "이미 연결된 [[w2]] 언급" }, g);
      cs.upsertLinkCandidate({ sourceId: "decision:w1", targetRef: "없는문서", evidencePath: "p", anchor: "대상이 없는 [[없는문서]] 언급" }, g);
      assert.equal(cs.hasRelationBetween("decision:w1", "rule:w2"), true);
      assert.equal(cs.hasRelationBetween("rule:w2", "decision:w1"), true, "방향 무관하게 잡아야 한다");
      const pending = pendingLinkCandidates(cs, 100).filter((c) => c.sourceId === "decision:w1");
      assert.equal(pending.length, 0, "이미 연결된 것과 대상 없는 것은 작업 목록에서 빠져야 한다");
    });
    check("candidate: adjudicating an unknown id is a no-op, not a throw", () => {
      cs.adjudicateLinkCandidate({ candId: "deadbeefdeadbeef", verdict: "typed", rel: "builds-on", decidedAt: "2026-08-23T03:00:00Z" });
      assert.ok(true);
    });
  } finally {
    cs.close();
    rmSync(ctmp, { recursive: true, force: true });
  }
}

// ── privacy layer (0.4.0): the egress line, with its own tests ─────────────────
{
  console.log("\n[verify-ontos] privacy / egress");
  const ptmp = mkdtempSync(join(tmpdir(), "vortex-ontos-priv-"));
  const ps = new OntosStore(join(ptmp, "ontos.sqlite"));
  try {
    check("privacy: known values map, unrecognised value fails CLOSED, absent is null", () => {
      assert.equal(classifyPrivacyValue("public"), "public");
      assert.equal(classifyPrivacyValue("internal"), "internal");
      assert.equal(classifyPrivacyValue("work"), "internal");
      assert.equal(classifyPrivacyValue("personal"), "private");
      assert.equal(classifyPrivacyValue("home"), "private");
      assert.equal(classifyPrivacyValue("confidential"), "private", "모르는 값은 사적으로 취급");
      assert.equal(classifyPrivacyValue("private"), "private");
      assert.equal(classifyPrivacyValue(undefined), null);
      assert.equal(classifyPrivacyValue("   "), null);
    });
    check("privacy: an ABSENT field falls back to the source root's declared default", () => {
      // 실패장부 227건은 privacy 필드가 없다 — 여기서 차단하면 교차검증이 통째로 죽는다.
      assert.equal(privacyForRecord({}, "failure"), "internal");
      assert.equal(privacyForRecord({}, "worklog"), "private");
      assert.equal(privacyForRecord({}, "personal-record"), "private");
      assert.equal(privacyForRecord({}, "무슨카테고리"), "private", "모르는 카테고리도 닫는다");
      assert.equal(privacyForRecord({ privacy: "personal" }, "failure"), "private", "명시 값이 기본값을 이긴다");
    });
    check("egress: private endpoint, unknown endpoint, and empty id all block; internal passes", () => {
      ps.upsertObject({ id: "decision:pub", type: "decision", label: "pub", privacy: "public" });
      ps.upsertObject({ id: "decision:int", type: "decision", label: "int", privacy: "internal" });
      ps.upsertObject({ id: "decision:priv", type: "decision", label: "priv", privacy: "private" });
      ps.upsertObject({ id: "decision:nul", type: "decision", label: "nul" });
      assert.equal(ps.egressBlockedFor(["decision:pub", "decision:int"]), false);
      assert.equal(ps.egressBlockedFor(["decision:int", "decision:priv"]), true);
      assert.equal(ps.egressBlockedFor(["decision:int", "decision:missing"]), true, "없는 대상 = 알 수 없음 = 차단");
      assert.equal(ps.egressBlockedFor(["decision:int", ""]), true, "미해소 끝점 = 차단");
      assert.equal(ps.egressBlockedFor(["decision:nul"]), true, "privacy 미기재 = 차단(재구축이 채운다)");
    });
    check("egress: a private endpoint keeps a cross-model proposal at self/LOW even with egress ON", () => {
      const rep = ingestProposals(ps, [{
        sourceRef: "decision:priv", rel: "builds-on", targetRef: "decision:int",
        evidencePath: "/p.md", evidenceSpan: "개인 기록에서 나온 관계", confidence: 0.9,
        verifier: "cross-model", agreed: true, sensitive: false,
      }], { resolve: (x) => x, crossVendorEgress: true });
      assert.equal(rep.accepted, 1);
      const got = ps.getProposal(makeRelId("decision:priv", "builds-on", "decision:int"));
      assert.equal(got.trust, "low", "사적 끝점이면 교차모델 판정을 인정하지 않는다");
      assert.equal(got.verified_by ?? got.verifiedBy, "self");
    });
    check("egress: the same proposal between two internal objects DOES reach cross-model", () => {
      const rep = ingestProposals(ps, [{
        sourceRef: "decision:int", rel: "builds-on", targetRef: "decision:pub",
        evidencePath: "/p.md", evidenceSpan: "내부 문서 사이의 관계", confidence: 0.9,
        verifier: "cross-model", agreed: true, sensitive: false,
      }], { resolve: (x) => x, crossVendorEgress: true });
      assert.equal(rep.accepted, 1);
      const got = ps.getProposal(makeRelId("decision:int", "builds-on", "decision:pub"));
      assert.equal(got.trust, "medium", "전송 허용 끝점이면 기존 등급이 유지되어야 한다");
    });
    check("privacy: the extractor stamps the class on every object it emits", () => {
      const r = extractDeterministic({ path: "data/decision-log/x.md", category: "decision",
        frontmatter: { type: "decision-log", privacy: "personal" }, body: "# t\n" });
      assert.ok(r.objects.length > 0);
      assert.ok(r.objects.every((o) => o.privacy === "private"), "모든 오브젝트에 새겨져야 한다");
    });
  } finally {
    ps.close();
    rmSync(ptmp, { recursive: true, force: true });
  }
}

// ── Extraction sync across machines (docs/ontos-extraction-sync-design.md) ────────────
// Machines A and B = two temp data dirs (different roots) + two sqlite files, fed the SAME
// shared file set. Compared through sharedProjectionDump (paths as data-relative keys).
console.log("\n[extraction sync]");
{
  const sroot = mkdtempSync(join(tmpdir(), "vortex-ontos-sync-"));
  let seq = 0;
  const PROFILE = sync.extractionProfile({ extractorVersion: "x1", promptVersion: "p1", rules: ["r"], vocabulary: { v: 1 }, chunkSig: "6000/1" });
  const PROFILE2 = sync.extractionProfile({ extractorVersion: "x1", promptVersion: "p2", rules: ["r"], vocabulary: { v: 1 }, chunkSig: "6000/1" });
  const TKEY = "_session-archive/normalized/2026/10/sess-T.jsonl";
  const WKEY = "worklog/2026/10/2026-10-01_0900-w.md";
  const put = (d, key, text) => {
    const p = join(d, ...key.split("/"));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
    return p;
  };
  const transcript = (id, msgs) =>
    [JSON.stringify({ kind: "session_header", sessionId: id }),
      ...msgs.map((m, i) => JSON.stringify({ kind: m.who === "agent" ? "assistant_message" : "user_message", text: m.text, at: `2026-10-01T10:0${i}:00.000Z`, hostRaw: { uuid: m.id } }))].join("\n") + "\n";
  const T_MSGS = [
    { id: "m1", text: "The billing service depends on the auth gateway for tokens." },
    { id: "m2", who: "agent", text: "Noted: the e-svc component relates to the alpha decision." },
    { id: "m3", text: "We decided alpha builds on the beta decision, final." },
  ];
  const seed = (d, o = {}) => {
    put(d, "decision-log/d-alpha.md", "---\nrelations:\n  - builds-on: decision:d-beta\n---\n# Alpha\nWe chose alpha because the cache was flaky under load.\n");
    put(d, "decision-log/d-beta.md", (o.betaFm ?? "") + "# Beta\nBeta keeps the old queue for compatibility reasons.\n");
    put(d, WKEY, "---\nstarted: \"09:00\"\n---\n# W\nToday the billing service started depending on the auth gateway.\n");
    put(d, TKEY, transcript("sess-T", T_MSGS));
  };
  const machine = (name, seedOpts) => {
    const d = join(sroot, `${name}-${++seq}`, "data");
    mkdirSync(d, { recursive: true });
    seed(d, seedOpts);
    const db = join(sroot, `${name}-${seq}.sqlite`);
    return { d, db, store: new OntosStore(db) };
  };
  const R = (st, d, x = {}) => sync.reconcileSynced(st, d, { activeProfile: PROFILE, ...x });
  const fresh = (d, x = {}) => {
    const st = new OntosStore(join(sroot, `fresh-${++seq}.sqlite`));
    try {
      const r = R(st, d, x);
      return { dump: sync.sharedProjectionDump(st, d), r };
    } finally {
      st.close();
    }
  };
  const art = (d, o) => {
    const path = join(d, ...o.key.split("/"));
    const text = readFileSync(path, "utf8");
    let source;
    if (o.kind === "record") {
      const { frontmatter, body } = parseFrontmatter(text);
      const category = o.key.startsWith("decision-log/") ? "decision" : o.key.startsWith("_memory/") ? "memory" : "worklog";
      source = { kind: "record", category, key: o.key, bodyHash: sync.bodyHash(body), inputHash: sync.recordInputHashFor({ path, category, frontmatter, body }) };
    } else {
      source = { kind: "conversation", category: "conversation", key: o.key, bodyHash: sync.bodyHash(text), transcriptId: JSON.parse(text.split("\n")[0]).sessionId };
    }
    const cands = o.candidates ?? [];
    return sync.writeExtractionArtifact(d, {
      schema: "ontos-extraction/2", completedAt: o.at ?? "2026-10-01T12:00:00.000Z", machineId: o.machine ?? "A",
      source, chunk: o.kind === "record" ? null : { id: o.chunk ?? "c0" }, extractionProfile: o.profile ?? PROFILE,
      requestHash: "a".repeat(64), extractor: { extractorVersion: "x1", promptVersion: "p1", model: "m" },
      outcome: o.outcome ?? (cands.length ? "proposals" : "reviewed-empty"), withheld: o.withheld ?? 0, candidates: cands,
    }, { local: !!o.local });
  };
  const relC = (src, rel, tgt, o = {}) => {
    const raw = { sourceRef: src, rel, targetRef: tgt, confidence: o.conf ?? 0.8, verifier: o.verifier ?? "self", agreed: true, evidencePath: o.evidencePath ?? "placeholder" };
    if (o.messageId) Object.assign(raw, { messageId: o.messageId, quote: o.quote, speaker: "user" });
    if (o.span) raw.evidenceSpan = o.span;
    if (o.sensitive) raw.sensitive = true;
    return {
      kind: "relation", raw: { ...raw, ...(o.rawExtra ?? {}) },
      resolved: { relId: makeRelId(src, rel, tgt), sourceId: src, targetId: tgt, sourceResolved: true, targetResolved: true },
      gate: { verifier: o.verifier ?? "self", egressOptIn: o.verifier === "cross-model" }, tier: o.tier ?? { trust: "low" },
    };
  };
  const objC = (id, label, o) => ({
    kind: "object",
    raw: { type: id.split(":")[0], label, proposedId: id, confidence: 0.7, verifier: "self", agreed: true, messageId: o.messageId, quote: o.quote, speaker: "agent" },
    resolved: { objId: id }, gate: { verifier: "self", egressOptIn: false },
  });
  const vd = (d, kind, tkind, id, at, o = {}) => sync.writeVerdictEvent(d, {
    schema: "ontos-verdict/2", kind, target: { kind: tkind, id }, at, machineId: o.machine ?? "A",
    ...(kind === "acquiesce" ? { strong: !!o.strong } : {}), ...(o.snapshot ? { snapshot: o.snapshot } : {}),
  }, { local: !!o.local });
  const TRUST0 = { trust: "low", trustRank: 1, verifiedBy: "self", confidence: 0.5, evidenceKind: "self", score: 1, contested: false,
    conversationUse: "low", guardEligible: false, sourceKind: "conversation", conversationTouched: true, factType: null, derivedFrom: null,
    acquiescenceCount: 0, lastAcquiescedAt: null, proposedAt: null, sourceFamily: null, sourceRecordHash: null, evidenceKey: null,
    evidenceSpan: null, extractionRunId: null };
  const objSnap = (id, type, label) => ({ id, type, subtype: null, label, ...TRUST0 });
  const relSnap = (s, rel, t) => ({ relId: makeRelId(s, rel, t), rel, sourceId: s, targetId: t, sourceResolved: true, targetResolved: true, evidenceSummary: null, ...TRUST0 });
  /** Copy A's shared sync dir onto B (a git pull). */
  const pull = (from, to) => cpSync(join(from, "ontos", "sync"), join(to, "ontos", "sync"), { recursive: true });
  const relRow = (st, id) => st.syncProjectionRows().relationProposals.find((r) => r.rel_id === id);
  const objRow = (st, id) => st.syncProjectionRows().objectProposals.find((r) => r.obj_id === id);
  const R_BA = makeRelId("component:billing", "depends-on", "component:auth");

  try {
    check("sync: canonical JSON / strict UTC / path normaliser", () => {
      assert.equal(sync.canonicalJson({ b: 1, a: [{ d: 1, c: "x" }], u: undefined }), '{"a":[{"c":"x","d":1}],"b":1}');
      assert.ok(sync.isStrictUtc("2026-10-14T01:02:03Z") && sync.isStrictUtc("2026-10-14T01:02:03.123Z"));
      for (const bad of ["2026-10-14T01:02:03+00:00", "2026-10-14 01:02:03Z", "2026-02-31T00:00:00Z", "2026-10-14T01:02:03.12Z", "2026-10-14"]) {
        assert.equal(sync.isStrictUtc(bad), false, bad);
      }
      const d = join(sroot, "norm", "data");
      // §17: only PATH-TYPED members are normalised; free text stays byte-exact.
      const n = sync.normalizeSharedPaths({
        evidencePath: join(d, "worklog", "x.md"), sourceKey: "C:\\elsewhere\\y.md", transcriptPath: "/home/alice/My Documents/x.md",
        quote: "/home/alice/My Documents/x.md is where it lives", label: "C:\\notes", refsPath: ["/abs/z", "worklog/k.md"],
      }, d);
      assert.deepEqual(n, {
        evidencePath: "worklog/x.md", sourceKey: null, transcriptPath: null,
        quote: "/home/alice/My Documents/x.md is where it lives", label: "C:\\notes", refsPath: ["worklog/k.md"],
      });
      assert.equal(sync.findBadPathField({ raw: { quote: "/home/alice/My Documents/x.md" } }), null, "free text is never a path");
      assert.equal(sync.findBadPathField({ raw: { evidencePath: "/home/alice/My Documents/x.md" } }), "raw.evidencePath");
      assert.match(sync.validateArtifact({ schema: "ontos-extraction/2" }) ?? "", /artifactId/);
    });

    check("sync: exclusive create never replaces an existing file (§15.3)", () => {
      const p = join(sroot, "excl", "f.json");
      assert.equal(sync.writeExclusive(p, "a").created, true);
      assert.equal(sync.writeExclusive(p, "a").created, false, "identical content = same content-addressed file");
      assert.throws(() => sync.writeExclusive(p, "b"), /refusing to replace/);
      assert.equal(readFileSync(p, "utf8"), "a");
    });

    check("sync §13.4: same file set, two import orders, twice, and fresh → byte-identical shared dumps", () => {
      const A = machine("A"), B = machine("B");
      try {
        const files = [
          art(A.d, { kind: "record", key: WKEY, candidates: [relC("component:billing", "depends-on", "component:auth", { span: "billing service started depending on the auth gateway" })] }),
          art(A.d, { kind: "conversation", key: TKEY, candidates: [
            relC("component:billing", "depends-on", "component:auth", { messageId: "m1", quote: "billing service depends on the auth gateway" }),
            objC("component:billing", "billing", { messageId: "m1", quote: "The billing service depends" })] }),
          vd(A.d, "acquiesce", "relation", R_BA, "2026-10-02T10:00:00.000Z", { strong: true }),
        ];
        R(A.store, A.d);
        R(A.store, A.d);
        for (const f of [...files].reverse()) {
          const dest = join(B.d, ...relative(A.d, f.path).split(sep));
          mkdirSync(dirname(dest), { recursive: true });
          cpSync(f.path, dest);
        }
        R(B.store, B.d);
        const dA = sync.sharedProjectionDump(A.store, A.d);
        assert.ok(!dA.includes(A.d.replace(/\\/g, "\\\\")) && !dA.includes(A.d), "dump carries no machine root");
        assert.equal(sync.sharedProjectionDump(B.store, B.d), dA, "A (twice) vs B (reverse order)");
        assert.equal(fresh(A.d).dump, dA, "old index vs fresh index");
        const row = relRow(A.store, R_BA);
        assert.equal(row.conversation_touched, 1);
        assert.equal(row.acquiescence_count, 1);
        assert.equal(A.store.corroborationCount(R_BA), 1);
        assert.ok(objRow(A.store, "component:billing"));
      } finally { A.store.close(); B.store.close(); }
    });

    check("sync §13.4b: an extra local-only occurrence of a shared id leaves the shared dump identical", () => {
      const A = machine("A"), B = machine("B");
      try {
        art(A.d, { kind: "record", key: WKEY, candidates: [relC("component:billing", "depends-on", "component:auth", { span: "billing service started depending on the auth gateway", conf: 0.6 })] });
        pull(A.d, B.d);
        // A-only: a withheld local occurrence of the SAME id (higher confidence) + a local-only id.
        art(A.d, { kind: "conversation", key: TKEY, local: true, candidates: [
          relC("component:billing", "depends-on", "component:auth", { messageId: "m1", quote: "billing service depends on the auth gateway", conf: 0.95, sensitive: true }),
          relC("component:auth", "relates-to", "component:billing", { messageId: "m1", quote: "billing service depends on the auth gateway", sensitive: true })] });
        R(A.store, A.d);
        R(B.store, B.d);
        assert.equal(sync.sharedProjectionDump(A.store, A.d), sync.sharedProjectionDump(B.store, B.d));
        const row = relRow(A.store, R_BA);
        assert.equal(row.confidence, 0.6, "shared id aggregated from shared occurrences only");
        assert.equal(row.conversation_touched, 0, "local evidence never taints a shared row");
        const loc = relRow(A.store, makeRelId("component:auth", "relates-to", "component:billing"));
        assert.equal(loc.local_only, 1);
        assert.equal(loc.sensitive_local, 1);
        assert.equal(relRow(B.store, makeRelId("component:auth", "relates-to", "component:billing")), undefined);
      } finally { A.store.close(); B.store.close(); }
    });

    check("sync §13.4c + 5y: tampered / renamed sync files are rejected identically everywhere", () => {
      const A = machine("A"), B = machine("B");
      try {
        const good = art(A.d, { kind: "record", key: WKEY, candidates: [relC("component:billing", "depends-on", "component:auth", { span: "billing service started depending on the auth gateway" })] });
        const other = art(A.d, { kind: "record", key: "decision-log/d-beta.md", candidates: [relC("decision:d-beta", "relates-to", "decision:d-alpha", { span: "keeps the old queue" })] });
        R(A.store, A.d); // A has an OLD index that accepted both files
        assert.ok(relRow(A.store, R_BA));
        // Tamper 1 (5y): same name, mutated bytes (still canonical JSON).
        const mutated = JSON.parse(readFileSync(good.path, "utf8"));
        mutated.candidates[0].raw.confidence = 0.99;
        writeFileSync(good.path, sync.canonicalJson(mutated));
        // Tamper 2 (4c): a valid file copied under a name that is not its content hash.
        cpSync(other.path, join(dirname(other.path), "0000deadbeef-0000deadbeef-rec-00000000deadbeef.json"));
        pull(A.d, B.d);
        const rA = R(A.store, A.d), rB = R(B.store, B.d), rF = fresh(A.d);
        assert.deepEqual(rA.diagnostics, rB.diagnostics);
        assert.deepEqual(rA.diagnostics, rF.r.diagnostics);
        assert.equal(rA.diagnostics.length, 2);
        assert.ok(rA.diagnostics.some((x) => /payload hash/.test(x.reason)));
        assert.ok(rA.diagnostics.some((x) => /file name/.test(x.reason)));
        assert.equal(relRow(A.store, R_BA), undefined, "the mutated artifact contributes nothing, even on the old index");
        assert.equal(sync.sharedProjectionDump(A.store, A.d), rF.dump);
        assert.equal(sync.sharedProjectionDump(B.store, B.d), rF.dump);
      } finally { A.store.close(); B.store.close(); }
    });

    check("sync §13.4d: a forged 'explicit/high' conversation candidate is recomputed ≤ MEDIUM and never guard-eligible", () => {
      const A = machine("A");
      try {
        const forged = { trust: "high", trustRank: 3, evidenceKind: "explicit", guardEligible: true, verifiedBy: "deterministic" };
        art(A.d, { kind: "conversation", key: TKEY, candidates: [relC("decision:d-alpha", "builds-on", "decision:d-beta", {
          messageId: "m3", quote: "alpha builds on the beta decision", verifier: "cross-model", tier: forged, rawExtra: forged })] });
        R(A.store, A.d);
        const id = makeRelId("decision:d-alpha", "builds-on", "decision:d-beta");
        assert.equal(A.store.relationProvenance(id), "deterministic", "fixture: the triple IS deterministic (worst case)");
        const p = A.store.getProposal(id);
        assert.ok(p.trustRank <= 2, `trust ${p.trust}`);
        assert.notEqual(p.evidenceKind, "explicit");
        assert.equal(p.guardEligible, false);
        assert.equal(A.store.effectiveGuardEligible(id), false);
        assert.ok(["low", "medium"].includes(p.conversationUse));
      } finally { A.store.close(); }
    });

    check("sync §13.5: an earlier reject beats a later confirm on both machines (also over a legacy confirm file)", () => {
      const A = machine("A"), B = machine("B");
      const id = makeRelId("decision:d-beta", "relates-to", "decision:d-alpha");
      try {
        art(A.d, { kind: "record", key: "decision-log/d-beta.md", candidates: [relC("decision:d-beta", "relates-to", "decision:d-alpha", { span: "keeps the old queue" })] });
        pull(A.d, B.d);
        R(A.store, A.d);
        R(B.store, B.d);
        vd(A.d, "confirm", "relation", id, "2026-10-10T12:00:00.000Z", { snapshot: sync.buildSettlementSnapshot(A.store, "relation", id, A.d) });
        R(A.store, A.d);
        assert.equal(A.store.relationProvenance(id), "llm", "non-vacuous: A alone promotes it");
        const rej = vd(B.d, "reject", "relation", id, "2026-10-10T09:00:00.000Z", { machine: "B", snapshot: sync.buildSettlementSnapshot(B.store, "relation", id, B.d) });
        pull(A.d, B.d);
        pull(B.d, A.d);
        const rA = R(A.store, A.d), rB = R(B.store, B.d);
        for (const [st, r] of [[A.store, rA], [B.store, rB]]) {
          const p = st.getProposal(id);
          assert.equal(p.rejectedAt, "2026-10-10");
          assert.equal(p.confirmed, null);
          assert.equal(st.relationProvenance(id), null, "absent from the trusted graph");
          assert.equal(r.conflicts.length, 1);
          assert.equal(r.conflicts[0].winner, rej.value.eventId);
        }
        assert.equal(sync.sharedProjectionDump(A.store, A.d), sync.sharedProjectionDump(B.store, B.d));
        // Legacy confirmed-knowledge inputs (§8): conversation-confirmed.md + an ontos: block.
        // A rejected OBJECT that the legacy file still lists under ontos_objects (the legacy
        // reader would upsert it as a DETERMINISTIC object, which no reset removes).
        vd(A.d, "reject", "object", "component:legacy-obj", "2026-10-10T08:00:00.000Z", { snapshot: objSnap("component:legacy-obj", "component", "legacy") });
        pull(A.d, B.d);
        for (const d of [A.d, B.d]) {
          put(d, "ontos/conversation-confirmed.md", `---\nontos_objects:\n  - id: component:legacy-obj\n    type: component\n    label: legacy\nontos_relations:\n  - relId: ${id}\n    rel: relates-to\n    source: decision:d-beta\n    target: decision:d-alpha\n    confirmed: "2026-10-09"\n---\n`);
          put(d, "decision-log/d-beta.md", `---\nontos:\n  - relId: ${id}\n    rel: relates-to\n    source: decision:d-beta\n    target: decision:d-alpha\n    provenance: llm\n    confirmed: "2026-10-09"\n---\n# Beta\nBeta keeps the old queue for compatibility reasons.\n`);
        }
        R(A.store, A.d);
        assert.equal(A.store.relationProvenance(id), null, "a legacy confirm file cannot undo the winning reject");
        assert.equal(A.store.objectOrigin("component:legacy-obj"), null, "nor resurrect a rejected object");
        assert.equal(A.store.getProposal(id).rejectedAt, "2026-10-10");
        assert.equal(fresh(A.d).dump, sync.sharedProjectionDump(A.store, A.d));
      } finally { A.store.close(); B.store.close(); }
    });

    check("sync §13.5b: endpoint rejected earlier ⇒ relation settled-deferred; a later-arriving earlier confirm promotes it", () => {
      const A = machine("A"), B = machine("B");
      const E = "component:e-svc";
      const id = makeRelId(E, "relates-to", "decision:d-alpha");
      try {
        art(A.d, { kind: "conversation", key: TKEY, candidates: [
          objC(E, "e-svc", { messageId: "m2", quote: "the e-svc component relates to the alpha decision" }),
          relC(E, "relates-to", "decision:d-alpha", { messageId: "m2", quote: "the e-svc component relates to the alpha decision" })] });
        R(A.store, A.d);
        const sE = sync.buildSettlementSnapshot(A.store, "object", E, A.d);
        vd(A.d, "reject", "object", E, "2026-10-10T10:00:00.000Z", { snapshot: sE });
        vd(A.d, "confirm", "relation", id, "2026-10-10T11:00:00.000Z", { snapshot: sync.buildSettlementSnapshot(A.store, "relation", id, A.d) });
        pull(A.d, B.d);
        for (const m of [A, B]) {
          const r = R(m.store, m.d);
          assert.equal(m.store.getProposal(id).confirmed, "2026-10-10", "relation settled");
          assert.equal(m.store.relationProvenance(id), null, "no trusted edge yet");
          assert.equal(m.store.objectOrigin(E), null, "E absent");
          assert.ok(r.deferred.some((x) => x.relId === id));
        }
        vd(B.d, "confirm", "object", E, "2026-10-10T09:00:00.000Z", { machine: "B", snapshot: sE });
        pull(B.d, A.d);
        for (const m of [A, B]) {
          R(m.store, m.d);
          assert.equal(m.store.objectOrigin(E).origin, "projection");
          assert.equal(m.store.relationProvenance(id), "llm");
        }
        const f = fresh(A.d).dump;
        assert.equal(sync.sharedProjectionDump(A.store, A.d), f);
        assert.equal(sync.sharedProjectionDump(B.store, B.d), f);
      } finally { A.store.close(); B.store.close(); }
    });

    check("sync §13.5c: a confirm snapshot for an id a record also defines keeps the deterministic object", () => {
      const A = machine("A");
      try {
        vd(A.d, "confirm", "object", "decision:d-alpha", "2026-10-10T10:00:00.000Z", { snapshot: objSnap("decision:d-alpha", "decision", "WRONG LABEL") });
        R(A.store, A.d);
        assert.equal(A.store.getObject("decision:d-alpha").label, "Alpha");
        assert.equal(A.store.objectOrigin("decision:d-alpha").origin, "deterministic");
        assert.equal(A.store.getObjectProposal("decision:d-alpha").confirmed, "2026-10-10");
      } finally { A.store.close(); }
    });

    check("sync §13.5d: an earlier object confirm with a type that violates R's domain/range ⇒ R settled-deferred", () => {
      const A = machine("A");
      const id = makeRelId("decision:d-alpha", "applies", "rule:zz");
      try {
        vd(A.d, "confirm", "object", "rule:zz", "2026-10-10T09:00:00.000Z", { snapshot: objSnap("rule:zz", "problem", "zz") });
        vd(A.d, "confirm", "relation", id, "2026-10-10T10:00:00.000Z", { snapshot: relSnap("decision:d-alpha", "applies", "rule:zz") });
        const r = R(A.store, A.d);
        assert.equal(A.store.objectOrigin("rule:zz").type, "problem");
        assert.equal(A.store.relationProvenance(id), null);
        assert.ok(r.deferred.some((x) => x.relId === id && /domain\/range/.test(x.reason)), JSON.stringify(r.deferred));
      } finally { A.store.close(); }
    });

    check("sync §13.5g: a record taking over a promoted object id keeps it (deterministic) and its relations", () => {
      const A = machine("A");
      const E = "decision:d-gamma";
      const id = makeRelId(E, "relates-to", "decision:d-alpha");
      try {
        vd(A.d, "confirm", "object", E, "2026-10-10T09:00:00.000Z", { snapshot: objSnap(E, "decision", "gamma (confirmed)") });
        vd(A.d, "confirm", "relation", id, "2026-10-10T10:00:00.000Z", { snapshot: relSnap(E, "relates-to", "decision:d-alpha") });
        R(A.store, A.d);
        assert.equal(A.store.objectOrigin(E).origin, "projection");
        put(A.d, "decision-log/d-gamma.md", "# Gamma\nGamma is now a real record.\n");
        R(A.store, A.d);
        assert.equal(A.store.objectOrigin(E).origin, "deterministic");
        assert.equal(A.store.getObject(E).label, "Gamma");
        assert.equal(A.store.relationProvenance(id), "llm", "its confirmed relation survives");
        assert.equal(fresh(A.d).dump, sync.sharedProjectionDump(A.store, A.d));
        // Store-level ownership transfer, without a rebuild: upsertObject re-claims the id.
        A.store.insertProjectedObject({ id: "component:own", type: "component", label: "own" }, "projection");
        A.store.upsertObject({ id: "component:own", type: "component", label: "own" });
        A.store.resetSyncProjection();
        assert.ok(A.store.getObject("component:own"), "reset never deletes a deterministic-owned object");
      } finally { A.store.close(); }
    });

    check("sync §13.5h: a record relation whose target exists only via a confirm is present after a fresh rebuild + reconcile", () => {
      const A = machine("A", { betaFm: "---\nrelations:\n  - relates-to: component:only-confirmed\n---\n" });
      const id = makeRelId("decision:d-beta", "relates-to", "component:only-confirmed");
      try {
        vd(A.d, "confirm", "object", "component:only-confirmed", "2026-10-10T09:00:00.000Z", { snapshot: objSnap("component:only-confirmed", "component", "only") });
        const r = R(A.store, A.d);
        assert.equal(A.store.relationProvenance(id), "deterministic");
        assert.ok(r.orphans.some((o) => o.relId === id && o.status === "inserted"));
        // A LOCAL-only confirm must not satisfy a deterministic orphan (§10, R10 #2).
        const B = machine("B", { betaFm: "---\nrelations:\n  - relates-to: component:only-confirmed\n---\n" });
        try {
          vd(B.d, "confirm", "object", "component:only-confirmed", "2026-10-10T09:00:00.000Z", { local: true, snapshot: objSnap("component:only-confirmed", "component", "only") });
          const rb = R(B.store, B.d);
          assert.equal(B.store.objectOrigin("component:only-confirmed").origin, "local");
          assert.equal(B.store.relationProvenance(id), null);
          assert.ok(rb.orphans.some((o) => o.relId === id && o.status === "missing-endpoint"));
        } finally { B.store.close(); }
      } finally { A.store.close(); }
    });

    check("sync §13.5i: a local-only conversation occurrence never changes a shared record-sourced row", () => {
      const A = machine("A"), B = machine("B");
      const id = makeRelId("decision:d-alpha", "builds-on", "decision:d-beta");
      try {
        art(A.d, { kind: "record", key: "decision-log/d-alpha.md", candidates: [relC("decision:d-alpha", "builds-on", "decision:d-beta", { span: "We chose alpha because the cache" })] });
        pull(A.d, B.d);
        art(A.d, { kind: "conversation", key: TKEY, local: true, candidates: [relC("decision:d-alpha", "builds-on", "decision:d-beta", { messageId: "m3", quote: "alpha builds on the beta decision", sensitive: true })] });
        R(A.store, A.d);
        R(B.store, B.d);
        assert.equal(sync.sharedProjectionDump(A.store, A.d), sync.sharedProjectionDump(B.store, B.d));
        const row = relRow(A.store, id);
        assert.equal(row.local_only, 0);
        assert.equal(row.conversation_touched, 0);
        assert.equal(row.guard_eligible, 1, "record + deterministic corroboration stays guard-eligible");
        assert.equal(A.store.effectiveGuardEligible(id), true);
      } finally { A.store.close(); B.store.close(); }
    });

    check("sync §13.5k: a new artifact for W leaves T's unsettled proposal unchanged; equals a fresh index", () => {
      const A = machine("A");
      const idT = makeRelId("component:auth", "relates-to", "component:billing");
      try {
        art(A.d, { kind: "record", key: WKEY, candidates: [relC("component:billing", "depends-on", "component:auth", { span: "billing service started depending on the auth gateway" })] });
        art(A.d, { kind: "conversation", key: TKEY, candidates: [relC("component:auth", "relates-to", "component:billing", { messageId: "m1", quote: "billing service depends on the auth gateway" })] });
        vd(A.d, "acquiesce", "relation", idT, "2026-10-02T10:00:00.000Z", { strong: false });
        R(A.store, A.d);
        const before = relRow(A.store, idT);
        const wPath = join(A.d, ...WKEY.split("/"));
        writeFileSync(wPath, readFileSync(wPath, "utf8") + "Later the billing service relates to the alpha decision.\n");
        art(A.d, { kind: "record", key: WKEY, at: "2026-10-03T12:00:00.000Z", candidates: [relC("component:billing", "relates-to", "decision:d-alpha", { span: "billing service relates to the alpha decision" })] });
        R(A.store, A.d);
        assert.deepEqual(relRow(A.store, idT), before);
        assert.equal(relRow(A.store, R_BA), undefined, "W's old-revision proposal is gone");
        assert.ok(relRow(A.store, makeRelId("component:billing", "relates-to", "decision:d-alpha")));
        assert.equal(fresh(A.d).dump, sync.sharedProjectionDump(A.store, A.d));
      } finally { A.store.close(); }
    });

    check("sync §13.5n: dropping profile P from compatibleProfiles purges P-only proposals, as on a fresh index", () => {
      const A = machine("A");
      const idP = R_BA;
      const idQ = makeRelId("decision:d-beta", "relates-to", "decision:d-alpha");
      try {
        art(A.d, { kind: "record", key: WKEY, candidates: [relC("component:billing", "depends-on", "component:auth", { span: "billing service started depending on the auth gateway" })] });
        art(A.d, { kind: "record", key: "decision-log/d-beta.md", profile: PROFILE2, candidates: [relC("decision:d-beta", "relates-to", "decision:d-alpha", { span: "keeps the old queue" })] });
        const both = { activeProfile: PROFILE, compatibleProfiles: [PROFILE, PROFILE2] };
        let r = R(A.store, A.d, both);
        assert.ok(relRow(A.store, idP) && relRow(A.store, idQ));
        assert.ok(r.watermarks.records.some((w) => w.key === WKEY));
        art(A.d, { kind: "record", key: "decision-log/d-alpha.md", profile: PROFILE2, outcome: "reviewed-empty" });
        const onlyQ = { activeProfile: PROFILE2, compatibleProfiles: [PROFILE2] };
        r = R(A.store, A.d, onlyQ);
        assert.equal(relRow(A.store, idP), undefined, "P-only proposal gone");
        assert.ok(relRow(A.store, idQ));
        assert.ok(!r.watermarks.records.some((w) => w.key === WKEY), "W back in the backlog");
        assert.ok(r.watermarks.records.some((w) => w.key === "decision-log/d-alpha.md"), "reviewed-empty marks done");
        assert.equal(fresh(A.d, onlyQ).dump, sync.sharedProjectionDump(A.store, A.d));
      } finally { A.store.close(); }
    });

    check("sync §13.5z: editing transcript T in place drops its proposals, evidence and watermark, as on a fresh index", () => {
      const A = machine("A");
      try {
        art(A.d, { kind: "conversation", key: TKEY, candidates: [relC("component:billing", "depends-on", "component:auth", { messageId: "m1", quote: "billing service depends on the auth gateway" })] });
        let r = R(A.store, A.d);
        assert.ok(r.watermarks.transcripts.some((w) => w.transcriptId === "sess-T"));
        assert.equal(A.store.corroborationCount(R_BA), 1);
        put(A.d, TKEY, transcript("sess-T", [...T_MSGS, { id: "m4", text: "One more line changes the transcript." }]));
        art(A.d, { kind: "record", key: "decision-log/d-beta.md", outcome: "reviewed-empty" }); // unrelated write
        r = R(A.store, A.d);
        assert.equal(relRow(A.store, R_BA), undefined);
        assert.equal(A.store.corroborationCount(R_BA), 0);
        assert.ok(!r.watermarks.transcripts.some((w) => w.transcriptId === "sess-T"));
        assert.equal(fresh(A.d).dump, sync.sharedProjectionDump(A.store, A.d));
      } finally { A.store.close(); }
    });

    check("sync §15.1: a settlement snapshot recreates the row column-for-column on a machine with no occurrence", () => {
      const A = machine("A"), B = machine("B");
      try {
        art(A.d, { kind: "conversation", key: TKEY, candidates: [relC("component:billing", "depends-on", "component:auth", { messageId: "m1", quote: "billing service depends on the auth gateway", conf: 0.66 })] });
        vd(A.d, "acquiesce", "relation", R_BA, "2026-10-02T10:00:00.000Z", { strong: true });
        vd(A.d, "acquiesce", "relation", R_BA, "2026-10-02T18:00:00.000Z", { strong: true }); // same UTC day: not counted
        vd(A.d, "acquiesce", "relation", R_BA, "2026-10-03T10:00:00.000Z", { strong: false });
        R(A.store, A.d);
        const before = relRow(A.store, R_BA);
        assert.equal(before.acquiescence_count, 2, "sameUtcDay replay");
        assert.equal(before.score, 1 + 1.5 + 0.5);
        vd(A.d, "confirm", "relation", R_BA, "2026-10-05T00:00:00.000Z", { snapshot: sync.buildSettlementSnapshot(A.store, "relation", R_BA, A.d) });
        cpSync(join(A.d, "ontos", "sync", "verdict"), join(B.d, "ontos", "sync", "verdict"), { recursive: true }); // events only
        R(A.store, A.d);
        R(B.store, B.d);
        const norm = (row, d) => ({ ...row, evidence_path: sync.toDataKey(d, row.evidence_path) });
        const a = norm(relRow(A.store, R_BA), A.d), b = norm(relRow(B.store, R_BA), B.d);
        assert.deepEqual(b, a, "B (snapshot only) == A");
        assert.deepEqual({ ...a, confirmed: null }, norm(before, A.d), "settled row == the row the reader saw, plus the date");
        assert.equal(a.confirmed, "2026-10-05");
        const now = "2026-12-01T00:00:00.000Z";
        assert.equal(B.store.effectiveConversationUse(R_BA, now), A.store.effectiveConversationUse(R_BA, now));
      } finally { A.store.close(); B.store.close(); }
    });

    check("sync §15.4: inputs changing mid-run are retried, and never committed if they keep changing", () => {
      const A = machine("A");
      try {
        art(A.d, { kind: "record", key: WKEY, candidates: [relC("component:billing", "depends-on", "component:auth", { span: "billing service started depending on the auth gateway" })] });
        R(A.store, A.d);
        const wPath = join(A.d, ...WKEY.split("/"));
        const before = sync.sharedProjectionDump(A.store, A.d);
        const r1 = R(A.store, A.d, { beforeCommit: (n) => { if (n === 1) writeFileSync(wPath, readFileSync(wPath, "utf8") + "edit\n"); } });
        assert.equal(r1.committed, true);
        assert.equal(r1.attempts, 2);
        assert.equal(relRow(A.store, R_BA), undefined, "the retry saw the edited W");
        const mid = sync.sharedProjectionDump(A.store, A.d);
        const r2 = R(A.store, A.d, { beforeCommit: () => writeFileSync(wPath, readFileSync(wPath, "utf8") + "again\n") });
        assert.equal(r2.committed, false);
        assert.equal(r2.attempts, 3);
        assert.deepEqual(r2.changedInputs, [WKEY]);
        assert.equal(sync.sharedProjectionDump(A.store, A.d), mid, "nothing committed");
        assert.notEqual(before, mid);
      } finally { A.store.close(); }
    });
    // ── fix round (implementation review, design §17) ──────────────────────────
    const fname = (p) => p.split(/[\\/]/).pop();
    const listed = (dir) => sync.listJsonFiles(dir);

    check("sync fix#1: sensitive candidates are refused by the shared writer AND the shared reader (§17)", () => {
      const A = machine("A");
      try {
        assert.throws(() => art(A.d, { kind: "record", key: WKEY, candidates: [relC("component:billing", "depends-on", "component:auth", { span: "billing service started depending on the auth gateway", sensitive: true })] }), /sensitive/);
        assert.throws(() => art(A.d, { kind: "record", key: WKEY, candidates: [relC("component:billing", "depends-on", "component:auth", { span: "token sk-proj-abcdefghijklmnopqrstuvwx leaked" })] }), /sensitive/, "filter-flagged");
        const loc = art(A.d, { kind: "record", key: WKEY, local: true, candidates: [relC("component:billing", "depends-on", "component:auth", { span: "billing service started depending on the auth gateway", sensitive: true })] });
        // A hand-carried copy of that LOCAL file into sync/ (valid name/id/hash) is still refused.
        const into = join(A.d, "ontos", "sync", "extract", "2026", "10");
        mkdirSync(into, { recursive: true });
        cpSync(loc.path, join(into, fname(loc.path)));
        const r = R(A.store, A.d);
        assert.ok(r.diagnostics.some((x) => /sensitive/.test(x.reason)), JSON.stringify(r.diagnostics));
        assert.equal(relRow(A.store, R_BA).local_only, 1, "only the local copy feeds the projection");
      } finally { A.store.close(); }
    });

    check("sync fix#3: writers refuse a symlinked/junctioned dir; readers and source keys never follow one (§17)", () => {
      const A = machine("A");
      const elsewhere = join(sroot, `elsewhere-${++seq}`);
      try {
        mkdirSync(elsewhere, { recursive: true });
        mkdirSync(join(A.d, "ontos", "sync", "extract"), { recursive: true });
        symlinkSync(elsewhere, join(A.d, "ontos", "sync", "extract", "2026"), "junction");
        assert.throws(() => art(A.d, { kind: "record", key: WKEY, outcome: "reviewed-empty" }), /symlink/);
        assert.deepEqual(readdirSync(elsewhere), [], "nothing was written through the junction");
        // drop the junction (not its target): rmdir removes a Windows junction, but a POSIX directory symlink is a
        // plain link and rmdir refuses it (ENOTDIR) — unlink there.
        const link2026 = join(A.d, "ontos", "sync", "extract", "2026");
        if (process.platform === "win32") rmdirSync(link2026); else unlinkSync(link2026);
        // A verdict dir behind a junction is never read.
        const C = machine("C");
        try {
          vd(C.d, "confirm", "object", "component:via-link", "2026-10-10T09:00:00.000Z", { snapshot: objSnap("component:via-link", "component", "x") });
          mkdirSync(join(A.d, "ontos", "sync"), { recursive: true });
          symlinkSync(join(C.d, "ontos", "sync", "verdict"), join(A.d, "ontos", "sync", "verdict"), "junction");
        } finally { C.store.close(); }
        // A transcript reachable only through a junction INSIDE the data dir: key resolution
        // and the transcript walk must agree that it is absent.
        put(A.d, "real-t/sess-J.jsonl", transcript("sess-J", [{ id: "j1", text: "The billing service depends on the auth gateway for tokens." }]));
        symlinkSync(join(A.d, "real-t"), join(A.d, "_session-archive", "normalized", "2026", "11"), "junction");
        const JKEY = "_session-archive/normalized/2026/11/sess-J.jsonl";
        art(A.d, { kind: "conversation", key: JKEY, candidates: [relC("component:billing", "depends-on", "component:auth", { messageId: "j1", quote: "billing service depends on the auth gateway" })] });
        const r = R(A.store, A.d);
        assert.equal(A.store.objectOrigin("component:via-link"), null, "junctioned verdict dir ignored");
        assert.equal(relRow(A.store, R_BA), undefined, "a key through a junction is an absent source");
        assert.ok(!r.watermarks.transcripts.some((w) => w.transcriptId === "sess-J"));
        assert.ok(A.store.syncProjectionRows().occurrences.every((o) => o.active === 0));
        assert.equal(sync.resolveSourcePath(A.d, JKEY), null);
        assert.ok(sync.resolveSourcePath(A.d, "real-t/sess-J.jsonl"));
      } finally { A.store.close(); }
    });

    check("sync fix#4: legacy unsettled proposals replay as local-only occurrences under their legacy hash", () => {
      const A = machine("A"), B = machine("B");
      const id = makeRelId("decision:d-beta", "relates-to", "decision:d-alpha");
      const objId = "component:legacy-conv";
      try {
        const betaBody = parseFrontmatter(readFileSync(join(A.d, "decision-log", "d-beta.md"), "utf8")).body;
        put(A.d, "ontos/local/legacy.json", JSON.stringify({ legacyProfile: PROFILE, records: [], transcripts: [], occurrences: [
          { target: { kind: "relation", id }, sourceKind: "record", sourceKey: "decision-log/d-beta.md", legacyHash: sync.sha256Hex(betaBody).slice(0, 16), sensitive: false,
            row: { ...relSnap("decision:d-beta", "relates-to", "decision:d-alpha"), sourceKind: "record", conversationTouched: false, score: 3, acquiescenceCount: 2, lastAcquiescedAt: "2026-09-01T00:00:00.000Z", evidenceKey: "decision-log/d-beta.md" } },
          { target: { kind: "object", id: objId }, sourceKind: "conversation", sourceKey: TKEY, legacyHash: sync.sha256Hex(readFileSync(join(A.d, ...TKEY.split("/")))), row: objSnap(objId, "component", "legacy conv") },
          { target: { kind: "object", id: "component:bad" }, sourceKind: "record", sourceKey: "/abs/x.md", legacyHash: "x", row: {} },
        ] }));
        vd(A.d, "acquiesce", "relation", id, "2026-10-02T10:00:00.000Z", { strong: false });
        pull(A.d, B.d);
        const r = R(A.store, A.d);
        R(B.store, B.d);
        const row = relRow(A.store, id);
        assert.ok(row, "legacy proposal survives the first reconcile");
        assert.equal(row.local_only, 1);
        assert.equal(row.score, 3.5, "legacy_trust is the starting trust; new events replay on top");
        assert.equal(row.acquiescence_count, 3);
        assert.equal(row.evidence_path, join(A.d, "decision-log", "d-beta.md"));
        assert.equal(objRow(A.store, objId).sensitive_local, 1, "conversation-sourced legacy defaults to sensitive");
        assert.ok(r.diagnostics.some((x) => /occurrences\[2\]/.test(x.file)), "a malformed entry is reported");
        assert.equal(sync.sharedProjectionDump(A.store, A.d), sync.sharedProjectionDump(B.store, B.d));
        put(A.d, "decision-log/d-beta.md", "# Beta\nBeta changed its mind.\n");
        R(A.store, A.d);
        assert.equal(relRow(A.store, id), undefined, "obeys source edits (legacy hash no longer matches)");
        assert.ok(objRow(A.store, objId));
      } finally { A.store.close(); B.store.close(); }
    });

    check("sync fix#5: a PRESENT record anchor must occur in the body; an absent one is allowed as in today's ingest", () => {
      const A = machine("A");
      try {
        art(A.d, { kind: "record", key: WKEY, candidates: [
          relC("component:a1", "depends-on", "component:b1", {}),
          relC("component:a2", "depends-on", "component:b2", { span: "10-20" }),
          relC("component:a3", "depends-on", "component:b3", { span: "this sentence is not in the record" }),
          relC("component:a4", "depends-on", "component:b4", { rawExtra: { quote: "billing service started depending" } }),
        ] });
        const r = R(A.store, A.d);
        assert.deepEqual(r.skipped.map((x) => x.reason), ["bad-anchor"], "only the fabricated span is refused");
        assert.ok(relRow(A.store, makeRelId("component:a1", "depends-on", "component:b1")), "no anchor text: allowed, as today's ingest");
        assert.ok(relRow(A.store, makeRelId("component:a2", "depends-on", "component:b2")), "numeric span = no anchor text: allowed");
        assert.equal(relRow(A.store, makeRelId("component:a3", "depends-on", "component:b3")), undefined, "a span not in the body is refused");
        assert.ok(relRow(A.store, makeRelId("component:a4", "depends-on", "component:b4")), "raw.quote is an anchor");
      } finally { A.store.close(); }
    });

    check("sync fix#6: a copy in another YYYY/MM dir is rejected and a same-id copy is de-duplicated (no rollback loop)", () => {
      const A = machine("A");
      try {
        const f = art(A.d, { kind: "record", key: WKEY, candidates: [relC("component:billing", "depends-on", "component:auth", { span: "billing service started depending on the auth gateway" })] });
        mkdirSync(join(A.d, "ontos", "sync", "extract", "2026", "11"), { recursive: true });
        cpSync(f.path, join(A.d, "ontos", "sync", "extract", "2026", "11", fname(f.path)));
        mkdirSync(join(A.d, "ontos", "local", "extract", "2026", "10"), { recursive: true });
        cpSync(f.path, join(A.d, "ontos", "local", "extract", "2026", "10", fname(f.path)));
        const r = R(A.store, A.d);
        assert.equal(r.committed, true);
        assert.ok(r.diagnostics.some((x) => /directory does not match/.test(x.reason)));
        const occ = A.store.syncProjectionRows().occurrences.filter((o) => o.target_id === R_BA);
        assert.equal(occ.length, 1);
        assert.equal(relRow(A.store, R_BA).local_only, 0);
      } finally { A.store.close(); }
    });

    check("sync fix#7a (r4): checkReply re-derives the request from the CURRENT source; a stale request in hand is useless", () => {
      const A = machine("A");
      try {
        // The builder rebuilds the request from the CURRENT text and reports the current source hash.
        // Here the request carries only the first line, so a later edit leaves the REQUEST unchanged
        // while the SOURCE changed — the r5 case (a stale reply must not pass as a new revision).
        const req = (text, issued) => ({ path: issued.sourceKey, head: text.split("\n")[0], rules: ["r"] });
        const build = (text, issued) => ({ request: req(text, issued), bodyHash: sync.bodyHash(text) });
        const wPath = join(A.d, ...WKEY.split("/"));
        const text0 = readFileSync(wPath, "utf8");
        const Q = req(text0, { sourceKey: WKEY });
        sync.recordIssuedRequest(A.store, { requestId: "r1", requestHash: sync.requestHash(Q), sourceKey: WKEY, bodyHash: sync.bodyHash(text0), issuedAt: "2026-10-01T00:00:00.000Z" });
        assert.deepEqual(sync.checkReply(A.store, A.d, "r2", build), { ok: false, reason: "unknown-request" });
        assert.equal(sync.checkReply(A.store, A.d, "r1", build).ok, true);
        writeFileSync(wPath, text0 + "an edit after emit\n");
        assert.deepEqual(sync.checkReply(A.store, A.d, "r1", build), { ok: false, reason: "source-changed" }, "same request, newer source revision ⇒ refused");
        assert.deepEqual(
          sync.checkReply(A.store, A.d, "r1", (text, issued) => ({ request: { ...req(text, issued), head: "changed" }, bodyHash: issued.bodyHash })),
          { ok: false, reason: "request-changed" },
        );
        let sawText = null;
        sync.checkReply(A.store, A.d, "r1", (text) => { sawText = text; return { request: Q, bodyHash: "x" }; });
        assert.match(sawText, /an edit after emit/, "the builder is handed the CURRENT source text");
        rmSync(wPath);
        assert.deepEqual(sync.checkReply(A.store, A.d, "r1", build), { ok: false, reason: "source-missing" });
      } finally { A.store.close(); }
    });

    check("sync fix#7b: precheck + outbox — refused verdicts write nothing; accepted ones are applied; lock and scope hold", () => {
      const A = machine("A");
      const id = makeRelId("decision:d-beta", "relates-to", "decision:d-alpha");
      const verdictDir = join(A.d, "ontos", "sync", "verdict");
      const opts = { activeProfile: PROFILE };
      const req = (kind, tkind, tid, extra = {}) => ({ kind, target: { kind: tkind, id: tid }, at: "2026-10-10T10:00:00.000Z", machineId: "A", ...extra });
      try {
        art(A.d, { kind: "record", key: "decision-log/d-beta.md", candidates: [relC("decision:d-beta", "relates-to", "decision:d-alpha", { span: "keeps the old queue" })] });
        art(A.d, { kind: "record", key: WKEY, candidates: [relC("component:billing", "depends-on", "component:auth", { span: "billing service started depending on the auth gateway" })] });
        assert.deepEqual(sync.writeVerdictChecked(A.store, A.d, req("confirm", "relation", "nope"), opts), { written: false, reason: "target-missing" });
        assert.deepEqual(sync.writeVerdictChecked(A.store, A.d, req("confirm", "relation", R_BA), opts), { written: false, reason: "endpoint-missing" });
        assert.deepEqual(listed(verdictDir), [], "a refused precheck writes nothing");
        const ok = sync.writeVerdictChecked(A.store, A.d, req("confirm", "relation", id), opts);
        assert.equal(ok.written, true);
        assert.equal(ok.local, false);
        assert.equal(A.store.relationProvenance(id), "llm", "applied by the trailing reconcile");
        assert.deepEqual(sync.writeVerdictChecked(A.store, A.d, req("reject", "relation", id), opts), { written: false, reason: "target-settled" });
        assert.equal(sync.writeVerdictChecked(A.store, A.d, req("acquiesce", "relation", R_BA, { strong: true }), opts).written, true);
        // A sensitive local-only proposal: the verdict is LOCAL, never under sync/.
        art(A.d, { kind: "conversation", key: TKEY, local: true, candidates: [relC("component:auth", "relates-to", "component:billing", { messageId: "m1", quote: "billing service depends on the auth gateway", sensitive: true })] });
        const before = listed(verdictDir).length;
        const loc = sync.writeVerdictChecked(A.store, A.d, req("reject", "relation", makeRelId("component:auth", "relates-to", "component:billing")), opts);
        assert.equal(loc.written && loc.local, true);
        assert.ok(loc.path.startsWith(join(A.d, "ontos", "local")));
        assert.equal(listed(verdictDir).length, before);
      } finally { A.store.close(); }
    });

    check("sync fix#7c: the watermark done-set is persisted into enrichment_state / conversation_extraction_state", () => {
      const A = machine("A");
      try {
        const w = art(A.d, { kind: "record", key: WKEY, outcome: "reviewed-empty" });
        art(A.d, { kind: "conversation", key: TKEY, candidates: [relC("component:billing", "depends-on", "component:auth", { messageId: "m1", quote: "billing service depends on the auth gateway" })] });
        A.store.setExtractionState(join(A.d, "decision-log", "stale.md"), "deadbeef", null); // stale row
        R(A.store, A.d);
        assert.equal(A.store.getExtractionHash(join(A.d, ...WKEY.split("/"))), w.value.source.inputHash);
        assert.equal(A.store.getExtractionHash(join(A.d, "decision-log", "stale.md")), null, "rewritten from scratch");
        const t = A.store.getTranscriptExtraction("sess-T");
        assert.equal(t.contentHash, sync.bodyHash(readFileSync(join(A.d, ...TKEY.split("/")), "utf8")));
        assert.equal(t.chunkSig, "6000/1");
        assert.ok(A.store.extractedTranscriptIds().includes("sess-T"));
        put(A.d, TKEY, transcript("sess-T", [...T_MSGS, { id: "m9", text: "edit" }]));
        R(A.store, A.d);
        assert.equal(A.store.getTranscriptExtraction("sess-T"), null);
      } finally { A.store.close(); }
    });

    check("sync fix#8 (r3): no hard links ⇒ a clear refusal and NOTHING at the final name; different bytes never replace", () => {
      const A = machine("A");
      try {
        const dir = join(A.d, "ontos", "sync", "extract", "2026", "10");
        const target = join(dir, "x.json");
        const noLink = () => { throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" }); };
        assert.throws(() => sync.writeExclusive(target, "{\"a\":1}", { link: noLink }), /hard links/);
        assert.equal(existsSync(target), false, "no final file");
        assert.deepEqual(readdirSync(dir), [], "no temp left behind either");
        assert.equal(sync.writeExclusive(target, "{\"a\":1}").created, true);
        writeFileSync(join(dir, "partial.json"), "{\"a\"");
        assert.throws(() => sync.writeExclusive(join(dir, "partial.json"), "{\"a\":1}"), /refusing to replace/, "even a prefix is never replaced");
        assert.throws(() => sync.writeExclusive(target, "{\"a\":2}"), /refusing to replace/);
        assert.equal(readFileSync(target, "utf8"), "{\"a\":1}");
      } finally { A.store.close(); }
    });

    check("sync r5#1: short writes are completed, a zero-byte write publishes NOTHING (no corrupt write-once file)", () => {
      const A = machine("A");
      try {
        const dir = join(A.d, "ontos", "sync", "extract", "2026", "10");
        const payload = "{\"a\":\"한글 payload\"}";
        // 1 byte per call: the loop must still land the complete payload.
        const oneByte = (fd, buf, off) => writeSync(fd, buf, off, 1);
        assert.equal(sync.writeExclusive(join(dir, "slow.json"), payload, { write: oneByte }).created, true);
        assert.equal(readFileSync(join(dir, "slow.json"), "utf8"), payload);
        // A write that makes no progress must throw and leave no final file and no temp.
        const stuck = () => 0;
        assert.throws(() => sync.writeExclusive(join(dir, "stuck.json"), payload, { write: stuck }), /short write/);
        assert.equal(existsSync(join(dir, "stuck.json")), false, "no final file");
        assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), [], "no temp left behind");
        assert.equal(sync.writeExclusive(join(dir, "stuck.json"), payload).created, true, "a later full write still succeeds");
      } finally { A.store.close(); }
    });

    check("sync r5#2: a malformed legacy.json array entry (null) is skipped, the reconcile still commits", () => {
      const A = machine("A");
      try {
        put(A.d, "ontos/local/legacy.json", JSON.stringify({ legacyProfile: PROFILE, records: [null, 7], transcripts: [null], occurrences: [null] }));
        const r = R(A.store, A.d);
        assert.equal(r.committed, true);
      } finally { A.store.close(); }
    });

    check("sync r4#1: verdict sequences and reconciles from concurrent PROCESSES never overlap (SQLite write lock)", () => {
      const M = machine("M");
      const id = makeRelId("decision:d-beta", "relates-to", "decision:d-alpha");
      try {
        art(M.d, { kind: "record", key: "decision-log/d-beta.md", candidates: [relC("decision:d-beta", "relates-to", "decision:d-alpha", { span: "keeps the old queue" })] });
        R(M.store, M.d);
      } finally { M.store.close(); }
      const L = join(sroot, `lock-${++seq}`);
      mkdirSync(L, { recursive: true });
      const distUrl = (rel) => pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "dist", ...rel.split("/"))).href;
      const counter = join(L, "counter"), log = join(L, "log");
      writeFileSync(counter, "0");
      writeFileSync(log, "");
      const child = join(L, "child.mjs");
      writeFileSync(child, [
        `import { OntosStore } from ${JSON.stringify(distUrl("sqlite/index.js"))};`,
        `import * as sync from ${JSON.stringify(distUrl("sync/index.js"))};`,
        `import { readFileSync, writeFileSync, appendFileSync } from "node:fs";`,
        `const [mode, dataDir, db, counter, log, idx, iters, profile, relId] = process.argv.slice(2);`,
        `const cell = new Int32Array(new SharedArrayBuffer(4));`,
        `const now = () => performance.timeOrigin + performance.now();`,
        `const critical = (enter) => { const n = Number(readFileSync(counter, "utf8")); Atomics.wait(cell, 0, 0, 3); writeFileSync(counter, String(n + 1)); appendFileSync(log, enter + " " + now() + " " + mode + idx + "\\n"); };`,
        `const store = new OntosStore(db);`,
        `for (let i = 0; i < Number(iters); i++) {`,
        `  if (mode === "v") {`,
        `    let calls = 0, enter = 0;`,
        `    const at = new Date(Date.UTC(2026, 9, 1) + (Number(idx) * 100 + i) * 60000).toISOString();`,
        `    const r = sync.writeVerdictChecked(store, dataDir, { kind: "acquiesce", target: { kind: "relation", id: relId }, at, machineId: "M" + idx, strong: false },`,
        `      { activeProfile: profile, beforeCommit: () => { calls++; if (calls === 1) enter = now(); else critical(enter); } });`,
        `    if (!r.written) { console.error("not written", r); process.exit(2); }`,
        `  } else {`,
        `    sync.reconcileSynced(store, dataDir, { activeProfile: profile, beforeCommit: () => critical(now()) });`,
        `  }`,
        `}`,
        `store.close();`,
      ].join("\n"));
      const parent = join(L, "parent.mjs");
      writeFileSync(parent, [
        `import { spawn } from "node:child_process";`,
        `const [child, ...rest] = process.argv.slice(2);`,
        `const jobs = JSON.parse(rest.pop());`,
        `const codes = await Promise.all(jobs.map((j) => new Promise((res) => {`,
        `  spawn(process.execPath, [child, ...j], { stdio: "inherit" }).on("exit", (c) => res(c));`,
        `})));`,
        `process.exit(codes.every((c) => c === 0) ? 0 : 1);`,
      ].join("\n"));
      const ITERS = 4;
      const jobs = [];
      for (let k = 0; k < 3; k++) jobs.push(["v", M.d, M.db, counter, log, String(k), String(ITERS), PROFILE, id]);
      for (let k = 0; k < 3; k++) jobs.push(["r", M.d, M.db, counter, log, String(k), String(ITERS), PROFILE, id]);
      const res = spawnSync(process.execPath, [parent, child, JSON.stringify(jobs)], { encoding: "utf8", timeout: 180000 });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(Number(readFileSync(counter, "utf8")), jobs.length * ITERS, "no lost update ⇒ one holder at a time");
      const spans = readFileSync(log, "utf8").trim().split("\n").map((l) => l.split(" ")).map(([a, b, w]) => [Number(a), Number(b), w]).sort((x, y) => x[0] - y[0]);
      assert.equal(spans.length, jobs.length * ITERS);
      for (let i = 1; i < spans.length; i++) assert.ok(spans[i][0] >= spans[i - 1][1] - 0.5, `overlap: ${spans[i - 1]} / ${spans[i]}`);
      assert.equal(listed(join(M.d, "ontos", "sync", "verdict")).length, 3 * ITERS, "every verdict sequence wrote its event");
      const st = new OntosStore(M.db);
      try {
        R(st, M.d);
        assert.equal(sync.listJsonFiles(join(M.d, "ontos", "sync", "verdict")).length, 3 * ITERS);
      } finally { st.close(); }
    });

    check("sync r4#1b: a process SIGKILLed inside the write transaction leaves no lock; the next one proceeds", () => {
      const K = machine("K");
      K.store.close();
      const L = join(sroot, `kill-${++seq}`);
      mkdirSync(L, { recursive: true });
      const distUrl = (rel) => pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "dist", ...rel.split("/"))).href;
      const holding = join(L, "holding");
      const holder = join(L, "holder.mjs");
      writeFileSync(holder, [
        `import { OntosStore } from ${JSON.stringify(distUrl("sqlite/index.js"))};`,
        `import { writeFileSync } from "node:fs";`,
        `const [db, holding] = process.argv.slice(2);`,
        `const store = new OntosStore(db);`,
        `const cell = new Int32Array(new SharedArrayBuffer(4));`,
        `store.writeTransaction(() => { store.recordAsked("relation", "x", "2026-10-01"); writeFileSync(holding, "1"); for (;;) Atomics.wait(cell, 0, 0, 1000); });`,
      ].join("\n"));
      const proc = spawn(process.execPath, [holder, K.db, holding], { stdio: "ignore" });
      const cell = new Int32Array(new SharedArrayBuffer(4));
      const until = (pred, ms) => { const end = Date.now() + ms; while (!pred() && Date.now() < end) Atomics.wait(cell, 0, 0, 20); return pred(); };
      const tryWrite = () => {
        const db = new Database(K.db, { timeout: 0 });
        // SQLITE_IOERR* is transient on Windows while the killed process's file handles are
        // still being torn down (measured: never seen once the child's exit event has fired) —
        // treat it like BUSY ("not yet"), anything else is a real failure.
        try { db.prepare("BEGIN IMMEDIATE").run(); db.prepare("ROLLBACK").run(); return true; } catch (e) { if (e.code !== "SQLITE_BUSY" && !String(e.code).startsWith("SQLITE_IOERR")) throw e; return false; } finally { db.close(); }
      };
      try {
        assert.ok(until(() => existsSync(holding), 20000), "holder entered the transaction");
        assert.equal(tryWrite(), false, "the write lock is really held");
        proc.kill("SIGKILL");
        // POSIX: `until` blocks the event loop, so Node cannot reap the killed child — it stays a zombie whose pid
        // still answers kill(pid, 0). A zombie has exited and released its files and locks, so it counts as dead.
        const zombie = () => process.platform !== "win32" && /^Z/.test(String(spawnSync("/bin/ps", ["-o", "stat=", "-p", String(proc.pid)], { encoding: "utf8", timeout: 2000 }).stdout || "").trim());
        const dead = () => { try { process.kill(proc.pid, 0); return zombie(); } catch { return true; } };
        assert.ok(until(dead, 10000), "holder died");
        assert.ok(until(tryWrite, 5000), "the OS released the lock — no stale state");
        const st = new OntosStore(K.db);
        try {
          const t0 = Date.now();
          const r = R(st, K.d);
          assert.equal(r.committed, true);
          assert.ok(Date.now() - t0 < 30000, "proceeds within busy_timeout");
          assert.equal(st.syncProjectionRows().relationProposals.length, 0);
        } finally { st.close(); }
      } finally {
        try { proc.kill("SIGKILL"); } catch { /* gone */ }
      }
    });

    check("sync r4#2: a record or transcript that appears AFTER its listing makes the attempt retry (§15.4)", () => {
      const A = machine("A");
      try {
        let r = R(A.store, A.d, { beforeCommit: (n) => { if (n === 1) put(A.d, "decision-log/d-new.md", "# New\nA brand new decision.\n"); } });
        assert.equal(r.committed, true);
        assert.equal(r.attempts, 2, "a new record invalidates attempt 1");
        assert.ok(A.store.getObject("decision:d-new"), "the committed rebuild includes it");
        // runbooks/ is walked ONLY by the rebuild (not an enrichable root): its listing must count too.
        r = R(A.store, A.d, { beforeCommit: (n) => { if (n === 1) put(A.d, "runbooks/fix-it.md", "# Fix it\nSteps.\n"); } });
        assert.equal(r.attempts, 2, "a new rebuild-only record invalidates attempt 1");
        assert.ok(A.store.getObject("action:fix-it"));
        r = R(A.store, A.d, { beforeCommit: (n) => { if (n === 1) put(A.d, "_session-archive/normalized/2026/10/sess-U.jsonl", transcript("sess-U", [{ id: "u1", text: "hello there friend" }])); } });
        assert.equal(r.attempts, 2, "a new transcript invalidates attempt 1");
        r = R(A.store, A.d, { beforeCommit: (n) => { if (n === 1) put(A.d, "worklog/2026/10/2026-10-02_0900-x.md", "# X\nnew worklog\n"); } });
        assert.equal(r.attempts, 2, "a new enrichable worklog invalidates attempt 1");
      } finally { A.store.close(); }
    });

    check("sync r3#2: a profile change retires legacy WATERMARKS only — legacy unsettled proposals stay (P → Q → P)", () => {
      const A = machine("A");
      const id = makeRelId("decision:d-beta", "relates-to", "decision:d-alpha");
      try {
        const betaBody = parseFrontmatter(readFileSync(join(A.d, "decision-log", "d-beta.md"), "utf8")).body;
        const h16 = sync.sha256Hex(betaBody).slice(0, 16);
        put(A.d, "ontos/local/legacy.json", JSON.stringify({ legacyProfile: PROFILE, records: [{ key: "decision-log/d-beta.md", extractionHash: h16 }], transcripts: [], occurrences: [
          { target: { kind: "relation", id }, sourceKind: "record", sourceKey: "decision-log/d-beta.md", legacyHash: h16, sensitive: false,
            row: { ...relSnap("decision:d-beta", "relates-to", "decision:d-alpha"), sourceKind: "record", conversationTouched: false } },
        ] }));
        let r = R(A.store, A.d);
        assert.ok(relRow(A.store, id));
        assert.ok(r.watermarks.records.some((w) => w.via === "legacy"));
        r = R(A.store, A.d, { activeProfile: PROFILE2 });
        assert.equal(r.legacyRetired, true);
        assert.ok(!r.watermarks.records.some((w) => w.via === "legacy"), "watermarks retired");
        assert.ok(relRow(A.store, id), "the legacy proposal is still there after P → Q");
        r = R(A.store, A.d);
        assert.ok(relRow(A.store, id), "and after Q → P");
        assert.ok(!r.watermarks.records.some((w) => w.via === "legacy"), "retirement is permanent");
      } finally { A.store.close(); }
    });

    check("sync r3#3: an empty quote is ABSENT and EVERY present anchor (quote and span) must occur in the body", () => {
      const A = machine("A");
      try {
        const good = "billing service started depending";
        const fake = "this sentence is not in the record";
        art(A.d, { kind: "record", key: WKEY, candidates: [
          relC("component:e1", "depends-on", "component:f1", { span: good, rawExtra: { quote: "" } }),
          relC("component:e2", "depends-on", "component:f2", { span: fake, rawExtra: { quote: "" } }),
          relC("component:e3", "depends-on", "component:f3", { span: fake, rawExtra: { quote: good } }),
          relC("component:e4", "depends-on", "component:f4", { span: good, rawExtra: { quote: fake } }),
          relC("component:e5", "depends-on", "component:f5", { span: "   ", rawExtra: { quote: "" } }),
        ] });
        const r = R(A.store, A.d);
        assert.deepEqual(r.skipped.map((x) => x.index), [1, 2, 3]);
        assert.ok(relRow(A.store, makeRelId("component:e1", "depends-on", "component:f1")), "empty quote + good span");
        assert.ok(relRow(A.store, makeRelId("component:e5", "depends-on", "component:f5")), "blank quote + blank span = absent = allowed");
      } finally { A.store.close(); }
    });

    check("sync r3#5: a sync file that appears AFTER the listing makes the attempt retry (§15.4)", () => {
      const A = machine("A");
      try {
        const spec = { kind: "record", key: WKEY, candidates: [relC("component:billing", "depends-on", "component:auth", { span: "billing service started depending on the auth gateway" })] };
        const r = R(A.store, A.d, { beforeCommit: (n) => { if (n === 1) art(A.d, spec); } });
        assert.equal(r.committed, true);
        assert.equal(r.attempts, 2, "the new name invalidated attempt 1");
        assert.ok(relRow(A.store, R_BA), "the committed projection includes the late file");
      } finally { A.store.close(); }
    });

    check("sync r3#6: data keys reject segments ending in '.' or ' ' (Windows aliasing)", () => {
      for (const bad of ["a./b", "a /b", "worklog/x.md.", "worklog/x.md ", "con .md", "x/..", "./x"]) {
        assert.equal(sync.isDataKey(bad), false, JSON.stringify(bad));
      }
      assert.equal(sync.isDataKey("a.b/c d.md"), true);
    });

    check("sync fix#9: a cooldown stamped on the row (legacy markAsked) survives the reset", () => {
      const A = machine("A");
      try {
        art(A.d, { kind: "record", key: WKEY, candidates: [relC("component:billing", "depends-on", "component:auth", { span: "billing service started depending on the auth gateway" })] });
        R(A.store, A.d);
        A.store.markAsked(R_BA, "2026-10-04");
        R(A.store, A.d);
        R(A.store, A.d);
        assert.equal(relRow(A.store, R_BA).asked_at, "2026-10-04");
      } finally { A.store.close(); }
    });

    check("sync fix#10: legacy-retired is written BEFORE commit and retirement is permanent", () => {
      const A = machine("A");
      const marker = join(A.d, "ontos", "local", "legacy-retired");
      try {
        const wBody = parseFrontmatter(readFileSync(join(A.d, ...WKEY.split("/")), "utf8")).body;
        put(A.d, "ontos/local/legacy.json", JSON.stringify({ legacyProfile: PROFILE, records: [{ key: WKEY, extractionHash: sync.sha256Hex(wBody).slice(0, 16) }], transcripts: [], occurrences: [] }));
        let r = R(A.store, A.d);
        assert.ok(r.watermarks.records.some((w) => w.key === WKEY && w.via === "legacy"));
        let sawMarker = false;
        r = R(A.store, A.d, { activeProfile: PROFILE2, beforeCommit: () => { sawMarker = existsSync(marker); } });
        assert.equal(sawMarker, true, "marker present before the commit");
        assert.equal(r.legacyRetired, true);
        r = R(A.store, A.d); // profile switched back
        assert.ok(!r.watermarks.records.some((w) => w.via === "legacy"), "never counts again");
      } finally { A.store.close(); }
    });

    check("sync fix#11/#12: data-key rules (§17) and a clean error for an outside key", () => {
      for (const bad of ["a:b", "x.md:evil", "worklog/CON", "worklog/con.md", "CONIN$/x", "LPT1", ".git/x", "a/.GIT/b", "a/\u0000b", "a/\tb", "a".repeat(1025), "a\\b", "/abs", "C:x", "a//b", "../x"]) {
        assert.equal(sync.isDataKey(bad), false, JSON.stringify(bad));
      }
      assert.equal(sync.isDataKey("worklog/2026/10/x.md"), true);
      assert.equal(sync.isDataKey("a".repeat(1024)), true);
      const A = machine("A");
      try {
        const err = (() => {
          try {
            sync.writeExtractionArtifact(A.d, { schema: "ontos-extraction/2", completedAt: "2026-10-01T12:00:00.000Z", machineId: "A",
              source: { kind: "record", category: "worklog", key: join(sroot, "outside.md"), bodyHash: "a".repeat(64), inputHash: "a".repeat(64) },
              chunk: null, extractionProfile: PROFILE, requestHash: "a".repeat(64), extractor: { extractorVersion: "x", promptVersion: "p", model: "m" },
              outcome: "reviewed-empty", withheld: 0, candidates: [] });
          } catch (e) { return e; }
          return null;
        })();
        assert.ok(err && !(err instanceof TypeError), String(err));
        assert.match(err.message, /invalid extraction artifact/);
      } finally { A.store.close(); }
    });
  } finally {
    rmSync(sroot, { recursive: true, force: true });
  }
}

// ── Extraction sync — END-TO-END through the real CLIs (spawned), two machines ──────────
// Each "machine" = an instance root (.agent/vortex.json + data/) and its own ontos.sqlite.
// "git sync" = copying data/ontos/sync (and edited sources) between the roots, except §13.12,
// which uses real git. The agent's extraction step is simulated by writing the reply file.
console.log("\n[extraction sync — CLI end-to-end]");
{
  const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
  const eroot = mkdtempSync(join(tmpdir(), "vortex-ontos-e2e-"));
  let n = 0;
  const WK = "worklog/2026/10/2026-10-01_0900-w.md";
  const TK = "_session-archive/normalized/2026/10/claude-code/sess-T.jsonl";
  const tline = (id, text, who = "user", i = 0) =>
    JSON.stringify({ kind: who === "agent" ? "assistant_message" : "user_message", text, at: `2026-10-01T10:0${i}:00.000Z`, hostRaw: { uuid: id } });
  const T_TEXT = [
    JSON.stringify({ kind: "session_header", sessionId: "sess-T" }),
    tline("m1", "The billing service depends on the auth gateway for tokens.", "user", 0),
    tline("m2", "Noted: the e-svc component relates to the alpha decision.", "agent", 1),
  ].join("\n") + "\n";
  const putIn = (d, key, text) => {
    const p = join(d, ...key.split("/"));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
    return p;
  };
  const inst = (name, cfg = { sync: true }) => {
    const root = join(eroot, `${name}-${++n}`);
    const d = join(root, "data");
    mkdirSync(join(root, ".agent"), { recursive: true });
    const ontos = { conversationExtraction: true };
    if (cfg.sync !== undefined) ontos.sync = { enabled: cfg.sync };
    writeFileSync(join(root, ".agent", "vortex.json"), JSON.stringify({ ontos }));
    putIn(d, "decision-log/d-alpha.md", "# Alpha\nWe chose alpha because the cache was flaky under load.\n");
    putIn(d, "decision-log/d-beta.md", "# Beta\nBeta keeps the old queue for compatibility reasons.\n");
    putIn(d, WK, "# W\nToday the billing service started depending on the auth gateway.\nBeta relates to alpha in the plan.\n");
    putIn(d, TK, T_TEXT);
    return { root, d, db: join(d, "_indexes", "ontos.sqlite") };
  };
  const setSync = (m, on) => writeFileSync(join(m.root, ".agent", "vortex.json"), JSON.stringify({ ontos: { conversationExtraction: true, sync: { enabled: on } } }));
  const cli = (script, m, ...args) => {
    const r = spawnSync(process.execPath, [join(SCRIPTS_DIR, script), "--data-dir", m.d, ...args], { encoding: "utf8", timeout: 120000 });
    if (r.error) throw r.error;
    return r;
  };
  const okCli = (script, m, ...args) => {
    const r = cli(script, m, ...args);
    assert.equal(r.status, 0, `${script} ${args.join(" ")} failed:\n${r.stderr}`);
    return r;
  };
  const tmpFile = (m, name) => join(m.root, `${name}-${++n}.json`);
  const emitRecords = (m, ...extra) => {
    const f = tmpFile(m, "req");
    okCli("enrich-ontos.mjs", m, "--emit", f, ...extra);
    return JSON.parse(readFileSync(f, "utf8"));
  };
  const ingestRecords = (m, items) => {
    const f = tmpFile(m, "ing");
    writeFileSync(f, JSON.stringify(items));
    return okCli("enrich-ontos.mjs", m, "--ingest", f);
  };
  const scanChunks = (m, ...extra) => {
    const f = tmpFile(m, "creq");
    okCli("enrich-conversation.mjs", m, "--scan", f, ...extra);
    return JSON.parse(readFileSync(f, "utf8"));
  };
  const ingestChunks = (m, items) => {
    const f = tmpFile(m, "cing");
    writeFileSync(f, JSON.stringify(items));
    return okCli("enrich-conversation.mjs", m, "--ingest", f);
  };
  const recRel = (src, rel, tgt, span, extra = {}) => ({ sourceRef: src, rel, targetRef: tgt, evidencePath: "x", evidenceSpan: span, confidence: 0.8, verifier: "self", agreed: true, ...extra });
  const convRel = (src, rel, tgt, messageId, quote, extra = {}) => ({ sourceRef: src, rel, targetRef: tgt, messageId, quote, confidence: 0.8, verifier: "self", agreed: true, ...extra });
  const reqFor = (reqs, suffix) => reqs.find((q) => q.path.replace(/\\/g, "/").endsWith(suffix));
  const pullSync = (from, to) => {
    const src = join(from.d, "ontos", "sync");
    if (existsSync(src)) cpSync(src, join(to.d, "ontos", "sync"), { recursive: true });
  };
  const copySrc = (from, to, key) => cpSync(join(from.d, ...key.split("/")), join(to.d, ...key.split("/")));
  const dumpOf = (m) => {
    const st = new OntosStore(m.db);
    try {
      return sync.sharedProjectionDump(st, m.d);
    } finally {
      st.close();
    }
  };
  const withStore = (m, fn) => {
    const st = new OntosStore(m.db);
    try {
      return fn(st);
    } finally {
      st.close();
    }
  };
  const listAll = (dir) => (existsSync(dir) ? sync.listJsonFiles(dir) : []);
  const R_BA = makeRelId("component:billing", "depends-on", "component:auth");
  const R_BETA = makeRelId("decision:d-beta", "relates-to", "decision:d-alpha");
  const extractW = (m) => {
    const q = reqFor(emitRecords(m, "--record", join(m.d, ...WK.split("/"))), "2026-10-01_0900-w.md");
    ingestRecords(m, [{ recordPath: q.path, request_id: q.request_id, proposals: [
      recRel("component:billing", "depends-on", "component:auth", "billing service started depending on the auth gateway"),
      recRel("decision:d-beta", "relates-to", "decision:d-alpha", "Beta relates to alpha in the plan"),
    ] }]);
  };

  try {
    check("sync e2e §13.1: extract W on A, sync, B: W done on B, same proposals, no second LLM request", () => {
      const A = inst("A"), B = inst("B");
      extractW(A);
      pullSync(A, B);
      const reqsB = emitRecords(B);
      assert.ok(!reqsB.some((q) => q.path.replace(/\\/g, "/").endsWith("2026-10-01_0900-w.md")), "W must not be re-requested on B");
      assert.ok(reqsB.every((q) => typeof q.request_id === "string"), "every emitted request carries its request_id");
      okCli("rebuild-ontos.mjs", A);
      assert.equal(dumpOf(A), dumpOf(B));
      withStore(B, (st) => assert.ok(st.getProposal(R_BA), "W's proposal present on B"));
    });

    check("sync e2e §13.2: edit W, sync WITHOUT extracting: W pending on both, W-only unsettled gone, settled stays", () => {
      const A = inst("A"), B = inst("B");
      extractW(A);
      okCli("enrich-conversation.mjs", A, "--confirm", R_BETA);
      pullSync(A, B);
      putIn(A.d, WK, readFileSync(join(A.d, ...WK.split("/")), "utf8") + "An edit on machine A.\n");
      copySrc(A, B, WK);
      for (const m of [A, B]) {
        const reqs = emitRecords(m);
        assert.ok(reqs.some((q) => q.path.replace(/\\/g, "/").endsWith("2026-10-01_0900-w.md")), "W is pending again");
        withStore(m, (st) => {
          assert.equal(st.getProposal(R_BA), null, "W-only unsettled proposal purged");
          assert.ok(st.getProposal(R_BETA)?.confirmed, "settled stays");
          assert.equal(st.relationProvenance(R_BETA), "llm");
        });
      }
      assert.equal(dumpOf(A), dumpOf(B));
    });

    check("sync e2e §13.6: a refused precheck writes no file; an event written before a crash is applied by the next reconcile", () => {
      const A = inst("A");
      extractW(A);
      const vdir = join(A.d, "ontos", "sync", "verdict");
      const refused = okCli("enrich-conversation.mjs", A, "--confirm", R_BA); // endpoints are not objects
      assert.match(refused.stderr, /no-op \(endpoint-missing\)/);
      assert.deepEqual(listAll(vdir), [], "refused ⇒ no file");
      assert.equal(cli("enrich-conversation.mjs", A, "--confirm", "nope").status, 2, "unknown id ⇒ exit 2");
      // "crash" between the event write and its reconcile: write the event only.
      withStore(A, (st) => {
        sync.writeVerdictEvent(A.d, { schema: "ontos-verdict/2", kind: "confirm", target: { kind: "relation", id: R_BETA }, at: "2026-10-05T00:00:00.000Z",
          machineId: "A", snapshot: sync.buildSettlementSnapshot(st, "relation", R_BETA, A.d) });
        assert.equal(st.getProposal(R_BETA).confirmed, null, "not yet applied");
      });
      okCli("rebuild-ontos.mjs", A);
      withStore(A, (st) => {
        assert.equal(st.getProposal(R_BETA).confirmed, "2026-10-05");
        assert.equal(st.relationProvenance(R_BETA), "llm");
      });
    });

    check("sync e2e §13.7: fresh index ⇒ every settled confirm is back, incl. a confirmed object whose transcript is gone", () => {
      const A = inst("A");
      extractW(A);
      const q = scanChunks(A)[0];
      ingestChunks(A, [{ transcriptPath: q.transcriptPath, chunkId: q.chunkId, request_id: q.request_id, objects: [
        { type: "component", label: "e-svc", proposedId: "component:e-svc", confidence: 0.7, verifier: "self", agreed: true, messageId: "m2", quote: "the e-svc component relates to the alpha decision" },
      ], proposals: [] }]);
      okCli("enrich-conversation.mjs", A, "--confirm", "component:e-svc");
      okCli("enrich-conversation.mjs", A, "--confirm", R_BETA);
      rmSync(join(A.d, ...TK.split("/")));
      for (const f of ["ontos.sqlite", "ontos.sqlite-wal", "ontos.sqlite-shm"]) rmSync(join(A.d, "_indexes", f), { force: true });
      okCli("rebuild-ontos.mjs", A);
      withStore(A, (st) => {
        assert.equal(st.objectOrigin("component:e-svc")?.origin, "projection");
        assert.equal(st.relationProvenance(R_BETA), "llm");
      });
    });

    check("sync e2e §13.8: a reply after the source changed (or for an unknown request) writes nothing", () => {
      const A = inst("A");
      const q = reqFor(emitRecords(A, "--record", join(A.d, ...WK.split("/"))), "2026-10-01_0900-w.md");
      putIn(A.d, WK, readFileSync(join(A.d, ...WK.split("/")), "utf8") + "Edited after emit.\n");
      const before = listAll(join(A.d, "ontos"));
      const r = ingestRecords(A, [
        { recordPath: q.path, request_id: q.request_id, proposals: [recRel("component:billing", "depends-on", "component:auth", "billing service started depending on the auth gateway")] },
        { recordPath: q.path, request_id: "deadbeef0000-000000000000", proposals: [] },
        { recordPath: q.path, proposals: [] },
      ]);
      assert.match(r.stderr, /source-changed/, "a stale reply is refused (the source revision moved on)");
      assert.match(r.stderr, /unknown-request/);
      assert.match(r.stderr, /missing request_id/);
      assert.deepEqual(listAll(join(A.d, "ontos")), before, "no artifact written");
      withStore(A, (st) => assert.equal(st.getProposal(R_BA), null));
    });

    check("sync e2e §13.9: a sensitive candidate is local-only on A, in no shared file, and vanishes when its source changes", () => {
      const A = inst("A"), B = inst("B");
      const q = scanChunks(A)[0];
      ingestChunks(A, [{ transcriptPath: q.transcriptPath, chunkId: q.chunkId, request_id: q.request_id, objects: [], proposals: [
        convRel("component:billing", "depends-on", "component:auth", "m1", "billing service depends on the auth gateway", { sensitive: true }),
      ] }]);
      const shared = listAll(join(A.d, "ontos", "sync"));
      assert.ok(shared.length >= 1, "a shared withheld-only artifact marks the chunk done");
      for (const f of shared) assert.ok(!readFileSync(f, "utf8").includes("billing service depends"), "quote never in a shared file");
      assert.ok(shared.some((f) => /"outcome":"withheld-only"/.test(readFileSync(f, "utf8"))));
      assert.equal(listAll(join(A.d, "ontos", "local", "extract")).length, 1);
      withStore(A, (st) => {
        const row = st.syncProjectionRows().relationProposals.find((x) => x.rel_id === R_BA);
        assert.equal(row.local_only, 1);
        assert.equal(row.sensitive_local, 1);
      });
      pullSync(A, B);
      okCli("rebuild-ontos.mjs", B);
      withStore(B, (st) => assert.equal(st.getProposal(R_BA), null, "never on B"));
      assert.deepEqual(scanChunks(B), [], "done on B too (withheld-only), no second LLM call");
      putIn(A.d, TK, T_TEXT + tline("m9", "a later line", "user", 9) + "\n");
      okCli("rebuild-ontos.mjs", A);
      withStore(A, (st) => assert.equal(st.getProposal(R_BA), null, "gone with its source revision"));
    });

    check("sync e2e §13.10: 2 of 3 chunks, then completion across a restart: three chunk artifacts; done on both", () => {
      const A = inst("A"), B = inst("B");
      const LK = "_session-archive/normalized/2026/10/claude-code/sess-L.jsonl";
      const msg = (k) => tline(`L${k}`, `Fact ${k}: the service-${k} depends on gateway-${k}. ` + "x".repeat(4900), "user", k);
      const L = [JSON.stringify({ kind: "session_header", sessionId: "sess-L" }), msg(1), msg(2), msg(3)].join("\n") + "\n";
      for (const m of [A, B]) putIn(m.d, LK, L);
      const reqs = scanChunks(A, "--transcript", join(A.d, ...LK.split("/")));
      assert.deepEqual(reqs.map((q) => q.chunkId), ["c0", "c1", "c2"]);
      const reply = (q) => {
        const k = Number(q.chunkId.slice(1)) + 1;
        return { transcriptPath: q.transcriptPath, chunkId: q.chunkId, request_id: q.request_id, objects: [], proposals: [
          convRel(`component:s${k}`, "depends-on", `component:g${k}`, `L${k}`, `the service-${k} depends on gateway-${k}`),
        ] };
      };
      ingestChunks(A, reqs.slice(0, 2).map(reply)); // the run stops after 2 chunks
      const again = scanChunks(A, "--transcript", join(A.d, ...LK.split("/"))); // a NEW process (restart)
      assert.deepEqual(again.map((q) => q.chunkId), ["c2"], "only the missing chunk is requested");
      ingestChunks(A, again.map(reply));
      const arts = listAll(join(A.d, "ontos", "sync", "extract")).filter((f) => readFileSync(f, "utf8").includes("sess-L"));
      assert.equal(arts.length, 3);
      pullSync(A, B);
      for (const m of [A, B]) {
        assert.deepEqual(scanChunks(m, "--transcript", join(m.d, ...LK.split("/"))), [], "done");
        withStore(m, (st) => assert.ok(st.getTranscriptExtraction("sess-L")?.extractedAt, "watermarked done"));
      }
    });

    check("sync e2e §13.11: migration on both machines — identical settlements, legacy unsettled stay local, watermarks honoured, idempotent", () => {
      const A = inst("A", {}), B = inst("B", {}); // sync key ABSENT: legacy behaviour
      // legacy state on A: record proposals (one confirmed → writeback into W's frontmatter), one unsettled
      okCli("rebuild-ontos.mjs", A); // the legacy index (endpoint objects for the confirm)
      const lreq = JSON.parse(spawnSync(process.execPath, [join(SCRIPTS_DIR, "enrich-ontos.mjs"), "--data-dir", A.d, "--emit"], { encoding: "utf8" }).stdout);
      const wq = reqFor(lreq, "2026-10-01_0900-w.md");
      const lf = tmpFile(A, "ling");
      writeFileSync(lf, JSON.stringify([{ recordPath: wq.path, proposals: [
        recRel("component:billing", "depends-on", "component:auth", "billing service started depending on the auth gateway"),
        recRel("decision:d-beta", "relates-to", "decision:d-alpha", "Beta relates to alpha in the plan"),
      ] }]));
      okCli("enrich-ontos.mjs", A, "--ingest", lf);
      const cr = okCli("enrich-conversation.mjs", A, "--confirm", R_BETA); // legacy: writes the ontos: block into W (its evidence record)
      assert.match(readFileSync(join(A.d, ...WK.split("/")), "utf8"), /ontos:/, "fixture: legacy writeback happened: " + cr.stderr);
      copySrc(A, B, WK); // B gets the record (with its ontos: block) via git, nothing else
      const status = okCli("enrich-ontos.mjs", A, "--sync-status");
      assert.match(status.stdout, /sync: disabled/);
      assert.match(status.stdout, /re-extraction estimate for another machine: 1 source/);
      okCli("enrich-ontos.mjs", A, "--sync-export-local");
      const filesAfter1 = listAll(join(A.d, "ontos"));
      const legacy1 = readFileSync(join(A.d, "ontos", "local", "legacy.json"), "utf8");
      const second = okCli("enrich-ontos.mjs", A, "--sync-export-local");
      assert.match(second.stderr, /0 shared \+ 0 local verdict event\(s\) written \(\d+ already present\)/);
      assert.match(second.stderr, /\(unchanged\)/);
      assert.deepEqual(listAll(join(A.d, "ontos")), filesAfter1, "idempotent: no new files");
      assert.equal(readFileSync(join(A.d, "ontos", "local", "legacy.json"), "utf8"), legacy1);
      okCli("enrich-ontos.mjs", B, "--sync-export-local"); // B: only the legacy file entry
      pullSync(A, B);
      pullSync(B, A);
      setSync(A, true);
      setSync(B, true);
      okCli("rebuild-ontos.mjs", A);
      okCli("rebuild-ontos.mjs", B);
      assert.equal(dumpOf(A), dumpOf(B), "identical shared projection / settlements");
      for (const m of [A, B]) withStore(m, (st) => assert.equal(st.relationProvenance(R_BETA), "llm"));
      withStore(A, (st) => {
        const row = st.syncProjectionRows().relationProposals.find((x) => x.rel_id === R_BA);
        assert.equal(row?.local_only, 1, "legacy unsettled stays local on A");
      });
      withStore(B, (st) => assert.equal(st.getProposal(R_BA), null, "and never reaches B"));
      // legacy watermark honoured on A (W not re-emitted), B must extract W once
      assert.ok(!emitRecords(A).some((q) => q.path.replace(/\\/g, "/").endsWith("2026-10-01_0900-w.md")));
      assert.ok(emitRecords(B).some((q) => q.path.replace(/\\/g, "/").endsWith("2026-10-01_0900-w.md")));
      // legacy unsettled obeys source edits
      putIn(A.d, WK, readFileSync(join(A.d, ...WK.split("/")), "utf8") + "edit\n");
      okCli("rebuild-ontos.mjs", A);
      withStore(A, (st) => assert.equal(st.getProposal(R_BA), null));
      assert.match(okCli("enrich-ontos.mjs", A, "--sync-export-local").stderr, /already a sync projection/, "re-run after enabling changes nothing");
    });

    check("sync e2e §13.12: concurrent confirms on A and B + real git sync: no conflict", () => {
      const git = (cwd, ...a) => {
        const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.autocrlf=false", ...a], { cwd, encoding: "utf8" });
        assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`);
        return r.stdout;
      };
      const bare = join(eroot, `bare-${++n}.git`);
      git(eroot, "init", "--bare", "-b", "main", bare);
      const A = inst("A");
      extractW(A);
      writeFileSync(join(A.root, ".gitignore"), "data/_indexes/\n");
      git(A.root, "init", "-b", "main");
      git(A.root, "add", "-A");
      git(A.root, "commit", "-m", "seed");
      git(A.root, "remote", "add", "origin", bare);
      git(A.root, "push", "-u", "origin", "main");
      const broot = join(eroot, `B-${++n}`);
      git(eroot, "clone", bare, broot);
      const B = { root: broot, d: join(broot, "data"), db: join(broot, "data", "_indexes", "ontos.sqlite") };
      okCli("rebuild-ontos.mjs", B);
      okCli("enrich-conversation.mjs", A, "--confirm", R_BETA);
      okCli("enrich-conversation.mjs", B, "--acquiesce", R_BA, "--strong");
      okCli("enrich-conversation.mjs", B, "--reject", R_BETA);
      git(A.root, "add", "-A");
      git(A.root, "commit", "-m", "A verdicts");
      git(A.root, "push");
      git(B.root, "add", "-A");
      git(B.root, "commit", "-m", "B verdicts");
      git(B.root, "pull", "--no-rebase", "--no-edit");
      assert.equal(git(B.root, "status", "--porcelain").trim(), "", "merged cleanly");
      for (const root of [A.root, B.root]) {
        assert.ok(!git(root, "ls-files").split(/\r?\n/).some((f) => f.startsWith("data/ontos/local/")), "machine-local files are never tracked (self-ignoring dir)");
      }
      assert.equal(readFileSync(join(A.d, "ontos", "local", ".gitignore"), "utf8").trim().split(/\r?\n/).pop(), "*");
      git(B.root, "push");
      git(A.root, "pull", "--no-rebase", "--no-edit");
      okCli("rebuild-ontos.mjs", A);
      const rB = okCli("rebuild-ontos.mjs", B);
      assert.equal(dumpOf(A), dumpOf(B));
      assert.match(rB.stdout, /conflicts=1/, "the opposite verdict is surfaced as a conflict, not a git conflict");
    });

    check("sync e2e: header-less transcripts stay LOCAL; conversation candidates need an anchor; --write-record / --gc disabled", () => {
      const A = inst("A");
      const HK = "_session-archive/normalized/2026/10/claude-code/no-header.jsonl";
      putIn(A.d, HK, tline("h1", "The ledger service depends on the queue worker.", "user", 0) + "\n");
      const reqs = scanChunks(A);
      const h = reqs.find((q) => q.transcriptId.startsWith("local:"));
      assert.ok(h, "header-less transcript emitted with a machine-local id");
      const t = reqs.find((q) => q.transcriptId === "sess-T");
      ingestChunks(A, [
        { transcriptPath: h.transcriptPath, chunkId: h.chunkId, request_id: h.request_id, objects: [], proposals: [convRel("component:ledger", "depends-on", "component:queue", "h1", "ledger service depends on the queue worker")] },
        { transcriptPath: t.transcriptPath, chunkId: t.chunkId, request_id: t.request_id, objects: [], proposals: [convRel("component:billing", "depends-on", "component:auth", "m1", "this quote is not in the message")] },
      ]);
      for (const f of listAll(join(A.d, "ontos", "sync"))) assert.ok(!readFileSync(f, "utf8").includes("ledger"), "header-less never shared");
      withStore(A, (st) => {
        assert.equal(st.syncProjectionRows().relationProposals.find((x) => x.rel_id === makeRelId("component:ledger", "depends-on", "component:queue"))?.local_only, 1);
        assert.equal(st.getProposal(R_BA), null, "a candidate without a valid anchor is rejected");
      });
      assert.ok(!scanChunks(A).some((q) => q.transcriptId.startsWith("local:")), "the header-less transcript is done locally");
      assert.match(okCli("enrich-conversation.mjs", A, "--write-record").stderr, /disabled in sync mode/);
      assert.match(okCli("enrich-ontos.mjs", A, "--gc").stderr, /disabled in sync mode/);
      assert.ok(!existsSync(join(A.d, "ontos", "conversation-confirmed.md")));
    });

    check("sync e2e: the extraction runner echoes request_id into ingest items (sync) and adds nothing in legacy mode", () => {
      const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "1"], { encoding: "utf8" });
      if (pwsh.status !== 0) return; // pwsh unavailable — the runner is Windows/pwsh-only
      const runner = join(SCRIPTS_DIR, "ontos-extract-runner.ps1").replace(/'/g, "''");
      const ps = [
        "$ast = [System.Management.Automation.Language.Parser]::ParseFile('" + runner + "', [ref]$null, [ref]$null)",
        "foreach ($n in 'Build-ChunkResult','Resolve-MsgId','_AnchorQuote') { $f = $ast.Find({ param($x) $x -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -eq $n }, $true); if ($f) { . ([scriptblock]::Create($f.Extent.Text)) } }",
        "$item = [pscustomobject]@{ transcriptPath='t'; chunkId='c0'; request_id='RID-1'; messages=@([pscustomobject]@{ id='m1'; text='The billing service depends on the auth gateway.' }) }",
        "$legacy = [pscustomobject]@{ transcriptPath='t'; chunkId='c0'; messages=@([pscustomobject]@{ id='m1'; text='x' }) }",
        "$a = Build-ChunkResult 'NONE' $item; $b = Build-ChunkResult 'NONE' $legacy",
        "\"$($a.request_id)|$([bool]$b.PSObject.Properties['request_id'])\"",
      ].join("; ");
      const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8" });
      assert.equal(r.stdout.trim(), "RID-1|False", r.stderr);
    });

    check("sync e2e: dashboard /api/extraction/items shows the projection time and projection-based status in sync mode", () => {
      const server = join(SCRIPTS_DIR, "..", "..", "..", "dashboard", "server.mjs");
      if (!existsSync(server)) return; // packaged ontos without the monorepo dashboard
      const A = inst("A");
      extractW(A);
      mkdirSync(join(A.root, "node_modules", "@vortex-os"), { recursive: true });
      symlinkSync(join(SCRIPTS_DIR, ".."), join(A.root, "node_modules", "@vortex-os", "ontos"), "junction");
      const port = String(20000 + (process.pid % 20000));
      const proc = spawn(process.execPath, [server, "--data-dir", A.d, "--port", port], { stdio: "ignore" });
      const cell = new Int32Array(new SharedArrayBuffer(4));
      const get = () => {
        const r = spawnSync(process.execPath, ["-e", `fetch("http://127.0.0.1:${port}/api/extraction/items").then(r=>r.text()).then(t=>process.stdout.write(t)).catch(()=>process.exit(1))`], { encoding: "utf8" });
        return r.status === 0 ? JSON.parse(r.stdout) : null;
      };
      try {
        let j = null;
        for (let i = 0; i < 100 && !j; i++) {
          j = get();
          if (!j) Atomics.wait(cell, 0, 0, 100);
        }
        assert.ok(j, "dashboard answered");
        assert.equal(j.sync?.enabled, true);
        assert.ok(sync.isStrictUtc(j.sync.projectedAt), "the projection time is shown");
        assert.equal(j.sync.reconcileTriggered, true, "first poll triggers a background reconcile");
        const w = j.worklog.find((x) => x.rel.endsWith("2026-10-01_0900-w.md"));
        assert.equal(w?.extracted, true, "status read from the sync projection (recordInputHash watermark)");
        assert.equal(get().sync.reconcileTriggered, false, "at most once per minute");
      } finally {
        proc.kill();
      }
    });

    check("sync e2e §13.13: flag absent/false ⇒ every touched CLI is byte-identical to the pre-sync scripts (output + sqlite)", () => {
      const oldDir = join(SCRIPTS_DIR, "..", `.flagoff-${process.pid}`);
      mkdirSync(oldDir, { recursive: true });
      try {
        for (const s of ["enrich-ontos.mjs", "enrich-conversation.mjs", "rebuild-ontos.mjs", "instance-root.mjs"]) {
          // Frozen copy of the pre-sync scripts (commit 3c022d2, absent from the public history) — see the README there.
          writeFileSync(join(oldDir, s), readFileSync(join(SCRIPTS_DIR, "fixtures", "pre-sync-3c022d2", s)));
        }
        const scenario = (scriptsDir, m) => {
          const out = [];
          const run = (script, ...args) => {
            const r = spawnSync(process.execPath, [join(scriptsDir, script), "--data-dir", m.d, ...args], { encoding: "utf8" });
            out.push(`$ ${script} ${args.join(" ")} → ${r.status}\n${r.stdout}${r.stderr}`);
            return r;
          };
          run("rebuild-ontos.mjs");
          const reqFile = join(m.root, "req.json");
          run("enrich-ontos.mjs", "--emit", reqFile);
          const wq = reqFor(JSON.parse(readFileSync(reqFile, "utf8")), "2026-10-01_0900-w.md");
          writeFileSync(join(m.root, "ing.json"), JSON.stringify([{ recordPath: wq.path, proposals: [
            recRel("component:billing", "depends-on", "component:auth", "billing service started depending on the auth gateway"),
            recRel("decision:d-beta", "relates-to", "decision:d-alpha", "Beta relates to alpha in the plan"),
          ] }]));
          run("enrich-ontos.mjs", "--ingest", join(m.root, "ing.json"));
          run("enrich-ontos.mjs", "--gc");
          run("enrich-conversation.mjs", "--scan", join(m.root, "creq.json"));
          const cq = JSON.parse(readFileSync(join(m.root, "creq.json"), "utf8"))[0];
          writeFileSync(join(m.root, "cing.json"), JSON.stringify([{ transcriptPath: cq.transcriptPath, chunkId: cq.chunkId, objects: [], proposals: [
            convRel("component:billing", "depends-on", "component:auth", "m1", "billing service depends on the auth gateway"),
          ] }]));
          run("enrich-conversation.mjs", "--ingest", join(m.root, "cing.json"));
          run("enrich-conversation.mjs", "--review");
          run("enrich-conversation.mjs", "--acquiesce", R_BA, "--strong");
          run("enrich-conversation.mjs", "--correct", R_BA);
          run("enrich-conversation.mjs", "--confirm", R_BETA);
          run("enrich-conversation.mjs", "--reject", "nope");
          run("enrich-conversation.mjs", "--write-record");
          run("rebuild-ontos.mjs");
          const db = new Database(m.db, { readonly: true });
          try {
            for (const t of ["objects", "relations", "relation_proposals", "object_proposals", "proposal_evidence", "enrichment_state",
              "conversation_extraction_state", "conversation_chunk_state", "link_candidates"]) {
              const cols = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name)
                .filter((c) => !["origin", "local_only", "sensitive_local"].includes(c)); // columns only the new schema has
              out.push(`# ${t}\n` + JSON.stringify(db.prepare(`SELECT ${cols.join(", ")} FROM ${t} ORDER BY 1, 2`).all()));
            }
          } finally {
            db.close();
          }
          const files = [];
          const walk = (dir) => {
            for (const e of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
              const p = join(dir, e.name);
              if (e.isDirectory()) walk(p);
              else if (!p.includes("_indexes")) files.push(`${relative(m.d, p)}\n${readFileSync(p, "utf8")}`);
            }
          };
          walk(m.d);
          out.push(files.sort().join("\n---\n"));
          return out.join("\n")
            .split(m.root).join("<ROOT>")
            .split(m.root.replace(/\\/g, "\\\\")).join("<ROOT>")
            .replace(/conv-\d{4}-\d{2}-\d{2}T[\d-]+Z/g, "<RUN>")
            .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<TS>");
        };
        for (const cfg of [{}, { sync: false }]) {
          const NEW = inst("new", cfg), OLD = inst("old", cfg);
          const a = scenario(SCRIPTS_DIR, NEW);
          const b = scenario(oldDir, OLD);
          assert.ok(a.includes("enrich-conversation.mjs --confirm") && a.includes("durable record current"), "scenario exercised the legacy paths");
          assert.equal(a, b, `flag ${JSON.stringify(cfg)}: outputs/dumps differ`);
        }
      } finally {
        rmSync(oldDir, { recursive: true, force: true });
      }
    });

    // ── D/E fix round: first-sync migration, read-only status, stale/incomplete replies ──
    const MID = "m-aaaaaaaaaaaa";
    const R_NOHASH = makeRelId("decision:d-alpha", "relates-to", "component:x");
    /** A LEGACY instance (sync key absent): records proposals, a legacy confirm, a no-hash row. */
    const legacyInst = (name) => {
      const L = inst(name, {});
      putIn(L.d, "ontos/local/machine-id", `${MID}\n`);
      okCli("rebuild-ontos.mjs", L);
      const lreq = JSON.parse(spawnSync(process.execPath, [join(SCRIPTS_DIR, "enrich-ontos.mjs"), "--data-dir", L.d, "--emit"], { encoding: "utf8" }).stdout);
      const wq = reqFor(lreq, "2026-10-01_0900-w.md");
      const lf = tmpFile(L, "ling");
      writeFileSync(lf, JSON.stringify([{ recordPath: wq.path, proposals: [
        recRel("component:billing", "depends-on", "component:auth", "billing service started depending on the auth gateway"),
        recRel("decision:d-beta", "relates-to", "decision:d-alpha", "Beta relates to alpha in the plan"),
      ] }]));
      okCli("enrich-ontos.mjs", L, "--ingest", lf);
      okCli("enrich-conversation.mjs", L, "--confirm", R_BETA);
      withStore(L, (st) => st.upsertProposal({
        relId: R_NOHASH, rel: "relates-to", sourceId: "decision:d-alpha", targetId: "component:x", sourceResolved: true, targetResolved: false,
        trust: "low", trustRank: 1, verifiedBy: "self", confidence: 0.5, evidencePath: join(L.d, ...WK.split("/")), evidenceSpan: null,
        sourceRecordHash: null, proposedAt: "2026-06-01", sourceKind: "record",
      }));
      return L;
    };
    const cloneInst = (L, name) => {
      const root = join(eroot, `${name}-${++n}`);
      cpSync(L.root, root, { recursive: true });
      return { root, d: join(root, "data"), db: join(root, "data", "_indexes", "ontos.sqlite") };
    };
    const tableCounts = (m) => {
      if (!existsSync(m.db)) return null;
      const db = new Database(m.db, { readonly: true });
      try {
        return ["relation_proposals", "object_proposals", "enrichment_state", "conversation_extraction_state", "relations", "objects"]
          .map((t) => `${t}=${db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n}`).join(" ");
      } finally {
        db.close();
      }
    };
    const fileState = (m) => {
      const out = [];
      const walk = (dir) => {
        for (const e of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
          const p = join(dir, e.name);
          if (e.isDirectory()) walk(p);
          else out.push(`${relative(m.root, p)}:${statSync(p).size}`);
        }
      };
      walk(m.root);
      return out.sort().join("\n");
    };
    /** sync/ files + legacy.json, by content (what an export produces). */
    const exported = (m) => {
      const out = {};
      for (const f of listAll(join(m.d, "ontos", "sync"))) out[relative(m.d, f)] = readFileSync(f, "utf8");
      const lj = join(m.d, "ontos", "local", "legacy.json");
      out.legacy = existsSync(lj) ? readFileSync(lj, "utf8") : null;
      for (const f of listAll(join(m.d, "ontos", "local", "verdict"))) out[relative(m.d, f)] = readFileSync(f, "utf8");
      return out;
    };

    check("sync D/E fix: the FIRST sync reconcile exports legacy state first (= explicit export); --sync-status is read-only", () => {
      const L = legacyInst("L");
      // Reference: an EXPLICIT export (flag off) on this same root, then restore the pre-export state.
      const snap = join(L.root, "pre-export");
      cpSync(L.d, snap, { recursive: true });
      okCli("enrich-ontos.mjs", L, "--sync-export-local");
      const explicit = exported(L);
      rmSync(L.d, { recursive: true, force: true });
      cpSync(snap, L.d, { recursive: true });
      rmSync(snap, { recursive: true, force: true });
      assert.equal(existsSync(join(L.d, "ontos", "sync")), false, "fixture restored to the pre-export state");
      setSync(L, true);
      // --sync-status is STRICTLY read-only, flag on or off
      const counts0 = tableCounts(L);
      const files0 = fileState(L);
      okCli("enrich-ontos.mjs", L, "--sync-status");
      assert.equal(tableCounts(L), counts0, "no table touched");
      assert.equal(fileState(L), files0, "no file created/changed (no reconcile, no machine id)");
      const E = inst("E");
      okCli("enrich-ontos.mjs", E, "--sync-status");
      assert.equal(existsSync(E.db), false, "status never creates an index");
      assert.equal(existsSync(join(E.d, "ontos", "local", "machine-id")), false, "nor a machine id");
      // explicit export (flag off) vs the automatic one inside the first sync reconcile
      const auto = okCli("rebuild-ontos.mjs", L);
      assert.match(auto.stderr, /first sync reconcile: exported this machine's legacy state first/);
      assert.ok(Object.keys(explicit).length >= 2 && explicit.legacy, "the reference export is non-trivial (a verdict event + legacy.json)");
      assert.deepEqual(exported(L), explicit, "same verdicts / occurrences / watermarks as an explicit export");
      withStore(L, (st) => {
        assert.equal(st.relationProvenance(R_BETA), "llm", "the legacy confirm survives the first reset");
        assert.equal(st.syncProjectionRows().relationProposals.find((x) => x.rel_id === R_BA)?.local_only, 1, "legacy unsettled kept (local)");
        assert.ok(st.getExtractionHash(join(L.d, ...WK.split("/"))), "legacy watermark kept");
      });
    });

    check("sync D/E fix: a failing first-sync export ABORTS the reconcile without resetting; commands write nothing", () => {
      const L = legacyInst("F");
      mkdirSync(join(L.d, "ontos", "local", "legacy.json"), { recursive: true }); // the export cannot write legacy.json
      setSync(L, true);
      const counts0 = tableCounts(L);
      const r = cli("rebuild-ontos.mjs", L);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /reconcile ABORTED, nothing was reset/);
      assert.equal(tableCounts(L), counts0, "legacy rows intact");
      assert.equal(sync.readLastReconcile(L.d)?.committed, false, "outcome recorded for the session-start warning");
      const f = tmpFile(L, "req");
      const e = cli("enrich-ontos.mjs", L, "--emit", f);
      assert.equal(e.status, 1);
      assert.match(e.stderr, /ERROR: the first sync reconcile could not export/);
      assert.equal(existsSync(f), false, "no request payload written");
      assert.equal(tableCounts(L), counts0);
    });

    check("sync D/E fix: a legacy record row with NO stored hash is kept, keyed to the record's CURRENT extractionHash", () => {
      const L = legacyInst("N");
      okCli("enrich-ontos.mjs", L, "--sync-export-local");
      const lj = JSON.parse(readFileSync(join(L.d, "ontos", "local", "legacy.json"), "utf8"));
      const occ = lj.occurrences.find((o) => o.target.id === R_NOHASH);
      assert.ok(occ, "not dropped");
      const body = parseFrontmatter(readFileSync(join(L.d, ...WK.split("/")), "utf8")).body;
      assert.equal(occ.legacyHash, sync.sha256Hex(body).slice(0, 16));
      assert.equal(occ.sourceKey, WK);
    });

    check("sync D/E fix: a settled legacy row whose source kind is NULL/unknown becomes a LOCAL verdict", () => {
      const L = inst("K", {});
      const tmpl = new OntosStore(join(L.root, "tmpl.sqlite"));
      tmpl.close();
      const t = new Database(join(L.root, "tmpl.sqlite"), { readonly: true });
      const ddl = t.prepare(`SELECT sql FROM sqlite_master WHERE name = 'relation_proposals'`).get().sql;
      t.close();
      mkdirSync(dirname(L.db), { recursive: true });
      const raw = new Database(L.db);
      raw.exec(ddl.replace("source_kind TEXT NOT NULL DEFAULT 'record'", "source_kind TEXT"));
      raw.prepare(`INSERT INTO relation_proposals (rel_id, rel, source_id, target_id, trust, trust_rank, verified_by, confidence, confirmed, source_kind)
                   VALUES (?, 'relates-to', 'decision:d-beta', 'decision:d-alpha', 'low', 1, 'self', 0.5, '2026-06-01', NULL)`).run(R_BETA);
      raw.close();
      withStore(L, (st) => {
        const r = sync.exportLocalForSync(st, L.d, sync.loadSyncPolicy(), MID);
        assert.equal(r.sharedEvents, 0, "never shared on an unknown source kind");
        assert.equal(r.localEvents, 1);
      });
    });

    check("sync D/E fix: a stale chunk reply (same request, newer transcript) and an incomplete reply write nothing", () => {
      const A = inst("A");
      const LK = "_session-archive/normalized/2026/10/claude-code/sess-L.jsonl";
      const msg = (k) => tline(`L${k}`, `Fact ${k}: the service-${k} depends on gateway-${k}. ` + "x".repeat(4900), "user", k);
      const head = [JSON.stringify({ kind: "session_header", sessionId: "sess-L" }), msg(1), msg(2), msg(3)].join("\n") + "\n";
      putIn(A.d, LK, head);
      const reqs = scanChunks(A, "--transcript", join(A.d, ...LK.split("/")));
      const reply = (q) => ({ transcriptPath: q.transcriptPath, chunkId: q.chunkId, request_id: q.request_id, objects: [], proposals: [
        convRel("component:s1", "depends-on", "component:g1", "L1", "the service-1 depends on gateway-1"),
      ] });
      const before = listAll(join(A.d, "ontos"));
      // incomplete: proposals only, no objects array
      const inc = ingestChunks(A, [{ ...reply(reqs[0]), objects: undefined }]);
      assert.match(inc.stderr, /incomplete reply/);
      assert.deepEqual(listAll(join(A.d, "ontos")), before);
      // stale: a message appended AFTER emit leaves chunk c0's request identical but the transcript moved on
      putIn(A.d, LK, head + msg(4) + "\n");
      const st = ingestChunks(A, [reply(reqs[0])]);
      assert.match(st.stderr, /source-changed/);
      assert.deepEqual(listAll(join(A.d, "ontos")), before, "nothing stamped as the newer revision");
    });

    check("sync D/E fix: policy file absent/unreadable/malformed fails loudly; path via fileURLToPath", () => {
      const P = join(eroot, `pol-${++n}.json`);
      writeFileSync(P, "{ not json");
      assert.throws(() => sync.loadSyncPolicy(P), /unreadable/);
      writeFileSync(P, JSON.stringify({ sync: { chunk: { maxChars: 10, overlap: 1 } } }));
      assert.throws(() => sync.loadSyncPolicy(P), /malformed/);
      writeFileSync(P, JSON.stringify({ sync: { compatibleProfiles: [], chunk: { maxChars: 6000, overlap: 1 }, chunkSig: "5000/1" } }));
      assert.throws(() => sync.loadSyncPolicy(P), /chunkSig/);
      assert.throws(() => sync.loadSyncPolicy(join(eroot, "absent.json")), /missing/, "absent is an error too (the package always ships it)");
      writeFileSync(P, JSON.stringify({ version: 1 }));
      assert.throws(() => sync.loadSyncPolicy(P), /no sync block/);
      writeFileSync(P, JSON.stringify({ sync: { chunk: { maxChars: 6000, overlap: 1 }, chunkSig: "6000/1" } }));
      assert.throws(() => sync.loadSyncPolicy(P), /compatibleProfiles missing/);
      assert.ok(existsSync(sync.defaultModelPolicyPath()), "default policy path resolves on disk");
    });

    check("sync D/E fix: machine id accepts only m-<12 hex>; anything else (incl. 'legacy') is regenerated", () => {
      const M = inst("M");
      for (const bad of ["legacy", "somehost-7adb30", "M-AAAAAAAAAAAA"]) {
        putIn(M.d, "ontos/local/machine-id", `${bad}\n`);
        const id = sync.machineIdFor(M.d);
        assert.match(id, /^m-[0-9a-f]{12}$/, bad);
        assert.equal(readFileSync(join(M.d, "ontos", "local", "machine-id"), "utf8").trim(), id);
      }
      putIn(M.d, "ontos/local/machine-id", "m-0123456789ab\n");
      assert.equal(sync.machineIdFor(M.d), "m-0123456789ab");
    });

    check("sync D/E fix: the re-extraction estimate counts a source as covered only for its CURRENT revision", () => {
      const M = inst("S");
      const wPath = join(M.d, ...WK.split("/"));
      const parsedW = parseFrontmatter(readFileSync(wPath, "utf8"));
      putIn(M.d, "ontos/local/legacy.json", JSON.stringify({ legacyProfile: "x", records: [{ key: WK, extractionHash: "0".repeat(16) }], transcripts: [], occurrences: [] }));
      const rec = { path: wPath, category: "worklog", frontmatter: parsedW.frontmatter, body: parsedW.body };
      sync.writeExtractionArtifact(M.d, { schema: "ontos-extraction/2", completedAt: "2026-10-01T00:00:00.000Z", machineId: MID,
        source: { kind: "record", category: "worklog", key: WK, bodyHash: sync.bodyHash(parsedW.body), inputHash: sync.recordInputHashFor(rec) },
        chunk: null, extractionProfile: sync.loadSyncPolicy().recordProfile, requestHash: "a".repeat(64),
        extractor: { extractorVersion: "x", promptVersion: "p", model: "" }, outcome: "reviewed-empty", withheld: 0, candidates: [] });
      assert.equal(sync.syncStatusOf(null, M.d).reextractEstimate, 0, "covered at the current revision");
      putIn(M.d, WK, readFileSync(wPath, "utf8") + "edit\n");
      assert.equal(sync.syncStatusOf(null, M.d).reextractEstimate, 1, "an artifact for an OLD revision does not cover it");
    });

    // ── D/E fix round 3 ───────────────────────────────────────────────────────
    const projectedAtOf = (m) => withStoreRO(m, (st) => st.getSyncProjectedAt());
    function withStoreRO(m, fn) {
      const st = OntosStore.openReadonly(m.db);
      try {
        return fn(st);
      } finally {
        st.close();
      }
    }

    check("sync D/E r3: a WRITE failure during the first-sync export aborts — nothing reset, index never projected", () => {
      const L = legacyInst("WF");
      putIn(L.d, "ontos/sync", "not a directory"); // every verdict write must fail
      setSync(L, true);
      const counts0 = tableCounts(L);
      const r = cli("rebuild-ontos.mjs", L);
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, /reconcile ABORTED, nothing was reset/);
      assert.match(r.stderr, /content-addressed and harmless on retry/);
      assert.equal(tableCounts(L), counts0, "legacy rows intact");
      assert.equal(projectedAtOf(L), null, "never stamped as projected ⇒ the next run exports again");
      rmSync(join(L.d, "ontos", "sync"));
      okCli("rebuild-ontos.mjs", L);
      withStore(L, (st) => assert.equal(st.relationProvenance(R_BETA), "llm", "after the fix the legacy confirm survives"));
    });

    check("sync D/E r3: the first sync reset is preceded by a full index backup; a failed backup aborts", () => {
      const L = legacyInst("BK");
      setSync(L, true);
      const counts0 = tableCounts(L);
      const r = okCli("rebuild-ontos.mjs", L);
      const m = /legacy index backed up to (.+\.sqlite)/.exec(r.stderr);
      assert.ok(m && existsSync(m[1]), "backup path printed and present");
      assert.equal(tableCounts({ db: m[1] }), counts0, "the backup holds the pre-sync rows");
      const L2 = legacyInst("BK2");
      writeFileSync(join(L2.root, "blocker"), "x");
      const before = tableCounts(L2);
      withStore(L2, (st) => {
        const res = sync.reconcileSynced(st, L2.d, { ...sync.reconcileOptionsFor(sync.loadSyncPolicy()), backupDir: join(L2.root, "blocker", "sub") });
        assert.equal(res.committed, false);
        assert.match(res.migrationError, /pre-sync backup failed/);
      });
      assert.equal(tableCounts(L2), before, "nothing reset");
      assert.equal(existsSync(join(L2.d, "ontos", "sync")), false, "nothing exported either");
    });

    check("sync D/E r3: a fact in a shared legacy file is shared ONLY as its canonical file snapshot (no DB field leaks; identical on both machines)", () => {
      const RX = makeRelId("decision:d-alpha", "relates-to", "decision:d-beta");
      const legacyFile = `---\nontos_relations:\n  - relId: ${RX}\n    rel: relates-to\n    source: decision:d-alpha\n    target: decision:d-beta\n    confirmed: "2026-05-01"\n---\n`;
      const A = inst("SA", {}), B = inst("SB", {});
      for (const m of [A, B]) {
        putIn(m.d, "ontos/conversation-confirmed.md", legacyFile);
        okCli("rebuild-ontos.mjs", m);
      }
      withStore(A, (st) => {
        st.upsertProposal({ relId: RX, rel: "relates-to", sourceId: "decision:d-alpha", targetId: "decision:d-beta", sourceResolved: true, targetResolved: true,
          trust: "medium", trustRank: 2, verifiedBy: "cross-model", confidence: 0.9, evidencePath: join(A.d, ...TK.split("/")),
          evidenceSpan: "my private note about alpha", sourceKind: "conversation", sourceFamily: "sess-T", proposedAt: "2026-04-30" });
        st.confirmProposal(RX, "2026-05-02");
      });
      for (const m of [A, B]) okCli("enrich-ontos.mjs", m, "--sync-export-local");
      const evs = (m) => listAll(join(m.d, "ontos", "sync", "verdict")).filter((f) => readFileSync(f, "utf8").includes(RX));
      const a = evs(A), b = evs(B);
      assert.equal(a.length, 1, "exactly one shared event for the file-listed fact on A");
      assert.deepEqual(a.map((f) => relative(A.d, f)), b.map((f) => relative(B.d, f)), "same id on both machines");
      assert.equal(readFileSync(a[0], "utf8"), readFileSync(b[0], "utf8"), "byte-identical");
      assert.ok(!readFileSync(a[0], "utf8").includes("my private note"), "no DB-only field in the shared event");
      assert.match(readFileSync(a[0], "utf8"), /"machineId":"legacy"/);
    });

    check("sync D/E r3: an UNSETTLED row with a NULL source kind is treated as conversation (never a record occurrence)", () => {
      const L = inst("UN", {});
      const tmpl = new OntosStore(join(L.root, "tmpl.sqlite"));
      tmpl.close();
      const t = new Database(join(L.root, "tmpl.sqlite"), { readonly: true });
      const ddl = t.prepare(`SELECT sql FROM sqlite_master WHERE name = 'relation_proposals'`).get().sql;
      t.close();
      mkdirSync(dirname(L.db), { recursive: true });
      const raw = new Database(L.db);
      raw.exec(ddl.replace("source_kind TEXT NOT NULL DEFAULT 'record'", "source_kind TEXT"));
      const body = parseFrontmatter(readFileSync(join(L.d, "decision-log", "d-beta.md"), "utf8")).body;
      raw.prepare(`INSERT INTO relation_proposals (rel_id, rel, source_id, target_id, trust, trust_rank, verified_by, confidence, evidence_path, source_record_hash, source_kind)
                   VALUES (?, 'relates-to', 'decision:d-beta', 'decision:d-alpha', 'low', 1, 'self', 0.5, ?, ?, NULL)`)
        .run(R_BETA, join(L.d, "decision-log", "d-beta.md"), sync.sha256Hex(body).slice(0, 16));
      raw.close();
      withStore(L, (st) => {
        const r = sync.exportLocalForSync(st, L.d, sync.loadSyncPolicy(), MID);
        assert.equal(r.legacyOccurrences, 0, "no record occurrence from an unknown source kind");
        assert.equal(r.skippedByReason["transcript not found / no session id"], 1);
      });
    });

    check("sync D/E r3: a written verdict whose trailing reconcile did not commit is reported 'NOT yet applied'", () => {
      const A = inst("VN");
      extractW(A);
      let calls = 0;
      withStore(A, (st) => {
        const opts = {
          ...sync.reconcileOptionsFor(sync.loadSyncPolicy()),
          beforeCommit: () => {
            calls++; // the outbox's FIRST reconcile commits; every later attempt sees an input change
            if (calls > 1) putIn(A.d, "decision-log/d-alpha.md", readFileSync(join(A.d, "decision-log", "d-alpha.md"), "utf8") + "x\n");
          },
        };
        const res = sync.writeVerdictChecked(st, A.d, { kind: "confirm", target: { kind: "relation", id: R_BETA }, at: "2026-10-05T00:00:00.000Z", machineId: MID }, opts);
        assert.equal(res.written, true, "the event IS durable");
        assert.equal(res.reconcile.committed, false);
        const msg = verdictWrittenMessage("confirm", "relation", R_BETA, res);
        assert.match(msg, /recorded \(durable\); NOT yet applied — will apply on the next reconcile/);
        assert.ok(!/recorded and applied/.test(msg));
        assert.match(verdictWrittenMessage("confirm", "relation", R_BETA, { ...res, reconcile: { committed: true } }), /recorded and applied/);
      });
    });

    check("sync D/E r3: transcript coverage in the re-extraction estimate is chunk-COMPLETE", () => {
      const M = inst("CC");
      const LK = "_session-archive/normalized/2026/10/claude-code/sess-L.jsonl";
      const msg = (k) => tline(`L${k}`, `Fact ${k}: ` + "x".repeat(4900), "user", k);
      const text = [JSON.stringify({ kind: "session_header", sessionId: "sess-L" }), msg(1), msg(2), msg(3)].join("\n") + "\n";
      putIn(M.d, LK, text);
      putIn(M.d, "ontos/local/legacy.json", JSON.stringify({ legacyProfile: "x", records: [], transcripts: [{ key: LK, contentHash: "y" }], occurrences: [] }));
      const pol = sync.loadSyncPolicy();
      const chunkArt = (id) => sync.writeExtractionArtifact(M.d, { schema: "ontos-extraction/2", completedAt: "2026-10-01T00:00:00.000Z", machineId: MID,
        source: { kind: "conversation", category: "conversation", key: LK, bodyHash: sync.bodyHash(text), transcriptId: "sess-L" }, chunk: { id },
        extractionProfile: pol.conversationProfile, requestHash: "a".repeat(64), extractor: { extractorVersion: "x", promptVersion: "p", model: "" },
        outcome: "reviewed-empty", withheld: 0, candidates: [] });
      chunkArt("c0");
      chunkArt("c1");
      assert.equal(sync.syncStatusOf(null, M.d, pol.chunk).reextractEstimate, 1, "2 of 3 chunks ⇒ not covered");
      chunkArt("c2");
      assert.equal(sync.syncStatusOf(null, M.d, pol.chunk).reextractEstimate, 0, "all chunks ⇒ covered");
    });

    /** A legacy instance with typed-wikilink proposals shaped like the REAL ones. */
    const wikiInst = (name) => {
      const L = inst(name, {});
      putIn(L.d, "decision-log/d-gamma.md", "# Gamma\nGamma notes.\n");
      putIn(L.d, "_memory/r-a.md", "---\nname: r-a\n---\nRule a.\n");
      putIn(L.d, "_memory/r-b.md", "---\nname: r-b\n---\nRule b.\n");
      okCli("rebuild-ontos.mjs", L);
      const real = (relId, rel, sourceId, targetId) => ({
        // copied from the real instance's typed-wikilink rows (column pattern, read-only inspection)
        relId, rel, sourceId, targetId, sourceResolved: true, targetResolved: true,
        trust: "high", trustRank: 3, verifiedBy: "deterministic", confidence: 0.9, evidencePath: "data/(위키링크 앵커)",
        evidenceSpan: "'첫 적용: [[규칙]]' — 결정이 그 규칙을 적용", sourceRecordHash: null, proposedAt: null, sourceKind: "record",
        sourceFamily: null, extractionRunId: null, evidenceKind: "deterministic",
      });
      withStore(L, (st) => {
        const gen = st.nextCandidateGeneration();
        const link = (sourceId, targetRef, key, rel) => {
          st.upsertLinkCandidate({ sourceId, targetRef, evidencePath: join(L.d, ...key.split("/")), anchor: `see [[${targetRef}]]` }, gen);
          st.adjudicateLinkCandidate({ candId: makeCandId(sourceId, targetRef), verdict: "typed", rel, decidedAt: "2026-08-23", decidedBy: "agent" });
        };
        // (a) the link sits in the WORKLOG, not in the record that defines decision:d-alpha
        link("decision:d-alpha", "decision:d-beta", WK, "builds-on");
        st.upsertProposal(real(makeRelId("decision:d-alpha", "builds-on", "decision:d-beta"), "builds-on", "decision:d-alpha", "decision:d-beta"));
        // (b) symmetric sibling-of, stored with SORTED endpoints (rule:r-a < rule:r-b), link held by r-b
        link("rule:r-b", "rule:r-a", "_memory/r-b.md", "sibling-of");
        st.upsertProposal(real(makeRelId("rule:r-a", "sibling-of", "rule:r-b"), "sibling-of", "rule:r-a", "rule:r-b"));
        // (c) ambiguous: the same typed link written in TWO records
        link("decision:d-gamma", "decision:d-alpha", "decision-log/d-gamma.md", "relates-to");
        st.upsertLinkCandidate({ sourceId: "decision:d-gamma", targetRef: "decision:d-alpha", evidencePath: join(L.d, "decision-log", "d-beta.md"), anchor: "x" }, gen); // re-sighting moves it
        st.upsertProposal(real(makeRelId("decision:d-gamma", "relates-to", "decision:d-alpha"), "relates-to", "decision:d-gamma", "decision:d-alpha"));
        // (d) no typed link at all
        st.upsertProposal(real(makeRelId("decision:d-beta", "relates-to", "decision:d-gamma"), "relates-to", "decision:d-beta", "decision:d-gamma"));
      });
      // the links really are in their containers (a migration accepts only links still present)
      const addLine = (key, line) => putIn(L.d, key, readFileSync(join(L.d, ...key.split("/")), "utf8") + line + "\n");
      addLine(WK, "Builds on [[decision:d-beta]].");
      addLine("_memory/r-b.md", "Sibling of [[rule:r-a|rule a]].");
      addLine("decision-log/d-beta.md", "Relates to [[decision:d-alpha]].");
      return L;
    };

    check("sync D/E r5: the EXPLICIT export takes the migration lock and re-checks — a migration finished meanwhile ⇒ 'already migrated', nothing written", () => {
      const L = legacyInst("EX");
      const pol = sync.loadSyncPolicy();
      withStore(L, (st) => {
        const r = sync.exportLocalForSyncLocked(st, L.d, pol, MID, {
          onMigrationLock: () => {
            // another process completed the migration AND the first projection while we waited
            const other = new OntosStore(L.db);
            try {
              other.setSyncProjectedAt(new Date().toISOString());
            } finally {
              other.close();
            }
          },
        });
        assert.match(r.refused ?? "", /already a sync projection/);
      });
      assert.equal(existsSync(join(L.d, "ontos", "local", "legacy.json")), false, "nothing written");
      assert.equal(existsSync(join(L.d, "ontos", "sync")), false);
    });

    check("sync D/E r5: the explicit-export CLI WAITS for the migration lock (writes nothing while another process holds it)", () => {
      const L = legacyInst("LK");
      const holding = join(L.root, "holding");
      const holder = join(L.root, "holder.mjs");
      const regUrl = pathToFileURL(join(SCRIPTS_DIR, "..", "dist", "sync", "reconcile.js")).href;
      writeFileSync(holder, [
        `import { acquireMigrationLock } from ${JSON.stringify(regUrl)};`,
        `import { writeFileSync } from "node:fs";`,
        `const [dataDir, holding] = process.argv.slice(2);`,
        `acquireMigrationLock(dataDir);`,
        `writeFileSync(holding, "1");`,
        `const cell = new Int32Array(new SharedArrayBuffer(4));`,
        `for (;;) Atomics.wait(cell, 0, 0, 1000);`,
      ].join("\n"));
      const h = spawn(process.execPath, [holder, L.d, holding], { stdio: "ignore" });
      const cell = new Int32Array(new SharedArrayBuffer(4));
      const until = (pred, ms) => { const end = Date.now() + ms; while (!pred() && Date.now() < end) Atomics.wait(cell, 0, 0, 50); return pred(); };
      let exp = null;
      try {
        assert.ok(until(() => existsSync(holding), 20000), "holder took the lock");
        exp = spawn(process.execPath, [join(SCRIPTS_DIR, "enrich-ontos.mjs"), "--data-dir", L.d, "--sync-export-local"], { stdio: "ignore" });
        Atomics.wait(cell, 0, 0, 2500);
        assert.equal(existsSync(join(L.d, "ontos", "local", "legacy.json")), false, "no export while the lock is held");
        assert.equal(existsSync(join(L.d, "ontos", "sync")), false);
        h.kill("SIGKILL"); // the OS releases the lock
        assert.ok(until(() => existsSync(join(L.d, "ontos", "local", "legacy.json")), 30000), "the export proceeds once the lock is free");
      } finally {
        try { h.kill("SIGKILL"); } catch { /* gone */ }
        if (exp) Atomics.wait(cell, 0, 0, 500);
      }
    });

    check("sync D/E r5: an explicit export and a first reconcile started together (two processes) = the single-process result", () => {
      const L = legacyInst("EXR");
      const snap = join(L.root, "pre");
      cpSync(L.d, snap, { recursive: true });
      setSync(L, true);
      okCli("rebuild-ontos.mjs", L);
      const single = exported(L);
      rmSync(L.d, { recursive: true, force: true });
      cpSync(snap, L.d, { recursive: true });
      rmSync(snap, { recursive: true, force: true });
      const parent = join(L.root, "parent2.mjs");
      writeFileSync(parent, [
        `import { spawn } from "node:child_process";`,
        `const [dir, dataDir] = process.argv.slice(2);`,
        `const run = (script, ...a) => new Promise((res) => spawn(process.execPath, [dir + "/" + script, "--data-dir", dataDir, ...a], { stdio: "ignore" }).on("exit", res));`,
        `const codes = await Promise.all([run("enrich-ontos.mjs", "--sync-export-local"), run("rebuild-ontos.mjs")]);`,
        `process.exit(codes.every((c) => c === 0) ? 0 : 1);`,
      ].join("\n"));
      const res = spawnSync(process.execPath, [parent, SCRIPTS_DIR, L.d], { encoding: "utf8", timeout: 180000 });
      assert.equal(res.status, 0, res.stderr);
      assert.deepEqual(exported(L), single, "no projected row exported as legacy; same files as one process");
      assert.equal(readdirSync(join(L.d, "_indexes")).filter((f) => /^ontos\.pre-sync-/.test(f)).length, 1);
    });

    check("sync D/E r5: a typed link REMOVED (or stale) since the legacy index was built is never resurrected", () => {
      const L = wikiInst("RM");
      putIn(L.d, WK, readFileSync(join(L.d, ...WK.split("/")), "utf8").replace("Builds on [[decision:d-beta]].", "No link any more."));
      // ONLY the symmetric pair's candidate went stale at the last rebuild (its link line still exists)
      const raw = new Database(L.db);
      raw.prepare(`UPDATE link_candidates SET stale_at = '2026-09-01T00:00:00.000Z' WHERE source_id = 'rule:r-b'`).run();
      raw.close();
      okCli("enrich-ontos.mjs", L, "--sync-export-local");
      const lj = JSON.parse(readFileSync(join(L.d, "ontos", "local", "legacy.json"), "utf8"));
      assert.equal(lj.occurrences.find((o) => o.target.id === makeRelId("decision:d-alpha", "builds-on", "decision:d-beta")), undefined, "removed link ⇒ not exported");
      assert.equal(lj.occurrences.find((o) => o.target.id === makeRelId("rule:r-a", "sibling-of", "rule:r-b")), undefined, "stale candidate ⇒ not exported");
      const skipped = JSON.parse(readFileSync(join(L.d, "ontos", "local", "migration-skipped.json"), "utf8"));
      assert.ok(skipped.byReason["wikilink no longer present"] >= 2, JSON.stringify(skipped.byReason));
    });

    check("sync D/E r4: typed-wikilink rows are anchored to the record CONTAINING the link (not the source object's record) — also on a moved instance", () => {
      const L = wikiInst("WL");
      const moved = cloneInst(L, "WL-moved");
      for (const m of [L, moved]) {
        okCli("enrich-ontos.mjs", m, "--sync-export-local");
        const lj = JSON.parse(readFileSync(join(m.d, "ontos", "local", "legacy.json"), "utf8"));
        const occ = (id) => lj.occurrences.find((o) => o.target.id === id);
        const a = occ(makeRelId("decision:d-alpha", "builds-on", "decision:d-beta"));
        assert.equal(a?.sourceKey, WK, "the worklog that holds the link, not decision-log/d-alpha.md");
        const wBody = parseFrontmatter(readFileSync(join(m.d, ...WK.split("/")), "utf8")).body;
        assert.equal(a.legacyHash, sync.sha256Hex(wBody).slice(0, 16), "at the container's CURRENT revision");
        assert.equal(a.row.evidenceKey, null, "the pseudo-path never becomes a key");
        assert.equal(occ(makeRelId("rule:r-a", "sibling-of", "rule:r-b"))?.sourceKey, "_memory/r-b.md", "symmetric rows match either direction");
        const skipped = JSON.parse(readFileSync(join(m.d, "ontos", "local", "migration-skipped.json"), "utf8"));
        assert.equal(skipped.byReason["wikilink container unknown"], 1, "no typed link ⇒ skipped, never guessed");
      }
    });

    check("sync D/E r4: a typed link held by more than one record is ambiguous ⇒ skipped", () => {
      const L = inst("AMB", {});
      okCli("rebuild-ontos.mjs", L);
      const id = makeRelId("decision:d-alpha", "relates-to", "decision:d-beta");
      withStore(L, (st) => {
        const gen = st.nextCandidateGeneration();
        // two DIFFERENT candidates (distinct target refs that resolve to the same object)
        for (const [ref, key] of [["decision:d-beta", "decision-log/d-alpha.md"], ["d-beta", WK]]) {
          putIn(L.d, key, readFileSync(join(L.d, ...key.split("/")), "utf8") + `See [[${ref}]].\n`);
          st.upsertLinkCandidate({ sourceId: "decision:d-alpha", targetRef: ref, evidencePath: join(L.d, ...key.split("/")), anchor: "x" }, gen);
          st.adjudicateLinkCandidate({ candId: makeCandId("decision:d-alpha", ref), verdict: "typed", rel: "relates-to", decidedAt: "2026-08-23", decidedBy: "agent" });
        }
        st.upsertProposal({ relId: id, rel: "relates-to", sourceId: "decision:d-alpha", targetId: "decision:d-beta", sourceResolved: true, targetResolved: true,
          trust: "high", trustRank: 3, verifiedBy: "deterministic", confidence: 0.9, evidencePath: "data/(위키링크 앵커)", evidenceSpan: null,
          sourceRecordHash: null, proposedAt: null, sourceKind: "record" });
        const r = sync.exportLocalForSync(st, L.d, sync.loadSyncPolicy(), MID);
        assert.equal(r.legacyOccurrences, 0);
        assert.equal(r.skippedByReason["wikilink container unknown"], 1);
      });
    });

    check("sync D/E r4: legacyPathToKey — an ambiguous foreign path is rejected; a relative path only as exactly data/<key>", () => {
      const M = inst("LP");
      putIn(M.d, "x/data/note.md", "# n\n");
      putIn(M.d, "note.md", "# n\n");
      assert.deepEqual(sync.legacyPathResolution(M.d, "C:\\old\\data\\x\\data\\note.md"), { key: null, ambiguous: true }, "both data/ suffixes exist here");
      assert.equal(sync.legacyPathToKey(M.d, "C:\\old\\data\\decision-log\\d-alpha.md"), "decision-log/d-alpha.md", "one suffix ⇒ re-rooted");
      assert.equal(sync.legacyPathToKey(M.d, "data/decision-log/d-alpha.md"), "decision-log/d-alpha.md");
      assert.equal(sync.legacyPathToKey(M.d, "docs/data/note.md"), null, "a relative path not starting with data/ is never re-rooted");
      assert.equal(sync.legacyPathToKey(M.d, "data/(위키링크 앵커)"), null);
    });

    check("sync D/E r4: two processes starting the FIRST sync reconcile together migrate exactly once (= a single-process run)", () => {
      const L = legacyInst("CM");
      // reference: a single-process first reconcile on the same pre-state
      const snap = join(L.root, "pre");
      cpSync(L.d, snap, { recursive: true });
      setSync(L, true);
      okCli("rebuild-ontos.mjs", L);
      const single = exported(L);
      rmSync(L.d, { recursive: true, force: true });
      cpSync(snap, L.d, { recursive: true });
      rmSync(snap, { recursive: true, force: true });
      const parent = join(L.root, "parent.mjs");
      writeFileSync(parent, [
        `import { spawn } from "node:child_process";`,
        `const [script, dataDir] = process.argv.slice(2);`,
        `const run = () => new Promise((res) => spawn(process.execPath, [script, "--data-dir", dataDir], { stdio: "ignore" }).on("exit", res));`,
        `const codes = await Promise.all([run(), run()]);`,
        `process.exit(codes.every((c) => c === 0) ? 0 : 1);`,
      ].join("\n"));
      const res = spawnSync(process.execPath, [parent, join(SCRIPTS_DIR, "rebuild-ontos.mjs"), L.d], { encoding: "utf8", timeout: 180000 });
      assert.equal(res.status, 0, res.stderr);
      const backups = readdirSync(join(L.d, "_indexes")).filter((f) => /^ontos\.pre-sync-.*\.sqlite$/.test(f));
      assert.equal(backups.length, 1, "exactly one backup (one migration)");
      assert.deepEqual(exported(L), single, "legacy.json / events equal a single-process run (no projected rows exported as legacy)");
    });

    check("sync D/E r4: the migration lock re-checks state after acquiring — a migration finished meanwhile is not redone", () => {
      const L = legacyInst("RC");
      const L2 = { ...L };
      const pol = sync.loadSyncPolicy();
      withStore(L, (st) => {
        let ran = false;
        const res = sync.reconcileSynced(st, L.d, {
          ...sync.reconcileOptionsFor(pol),
          onMigrationLock: () => {
            if (ran) return;
            ran = true;
            // another process finishes the whole migration + first projection while we wait
            const other = new OntosStore(L2.db);
            try {
              sync.exportLocalForSync(other, L.d, pol, MID);
              other.setSyncProjectedAt(new Date().toISOString());
            } finally {
              other.close();
            }
          },
        });
        assert.equal(res.migration, null, "no second export");
        assert.equal(res.backupPath, null, "no second backup");
      });
    });

    check("sync D/E r4: the re-extraction estimate ignores artifacts of an INCOMPATIBLE profile", () => {
      const M = inst("PF");
      const wPath = join(M.d, ...WK.split("/"));
      const parsedW = parseFrontmatter(readFileSync(wPath, "utf8"));
      putIn(M.d, "ontos/local/legacy.json", JSON.stringify({ legacyProfile: "x", records: [{ key: WK, extractionHash: "0".repeat(16) }], transcripts: [], occurrences: [] }));
      const rec = { path: wPath, category: "worklog", frontmatter: parsedW.frontmatter, body: parsedW.body };
      sync.writeExtractionArtifact(M.d, { schema: "ontos-extraction/2", completedAt: "2026-10-01T00:00:00.000Z", machineId: MID,
        source: { kind: "record", category: "worklog", key: WK, bodyHash: sync.bodyHash(parsedW.body), inputHash: sync.recordInputHashFor(rec) },
        chunk: null, extractionProfile: "f".repeat(64), requestHash: "a".repeat(64),
        extractor: { extractorVersion: "x", promptVersion: "p", model: "" }, outcome: "reviewed-empty", withheld: 0, candidates: [] });
      const pol = sync.loadSyncPolicy();
      assert.equal(sync.syncStatusOf(null, M.d, pol.chunk, pol.compatibleProfiles).reextractEstimate, 1, "an inactive (incompatible) artifact covers nothing");
    });

    check("sync: model-policy.json lists the CURRENT profiles as compatible (bump it when rules/vocabulary/chunking change)", () => {
      const p = sync.loadSyncPolicy(join(SCRIPTS_DIR, "..", "model-policy.json"));
      const pol = JSON.parse(readFileSync(join(SCRIPTS_DIR, "..", "model-policy.json"), "utf8"));
      assert.ok(pol.sync.compatibleProfiles.includes(p.recordProfile));
      assert.ok(pol.sync.compatibleProfiles.includes(p.conversationProfile));
      assert.equal(pol.sync.chunkSig, p.chunkSig);
    });

    // ── round 6 (§17): source-hash cache, lazy transcript parsing, backup cap ──
    const FULL_MARK = "(full source verify)";
    const rebuildRun = (m, ...a) => okCli("rebuild-ontos.mjs", m, ...a).stdout;
    const rawDb = (m, fn) => {
      const raw = new Database(m.db);
      try {
        return fn(raw);
      } finally {
        raw.close();
      }
    };
    const setLastFull = (m, iso) => rawDb(m, (raw) => raw.prepare("UPDATE sync_state SET last_full_verify_at = ?").run(iso));
    /** A synced instance with a record AND a transcript artifact; first reconcile done (full), cache warm. */
    const cacheInst = (name) => {
      const A = inst(name);
      extractW(A);
      const q = scanChunks(A)[0];
      ingestChunks(A, [{ transcriptPath: q.transcriptPath, chunkId: q.chunkId, request_id: q.request_id, objects: [
        { type: "component", label: "e-svc", proposedId: "component:e-svc", confidence: 0.7, verifier: "self", agreed: true, messageId: "m2", quote: "the e-svc component relates to the alpha decision" },
      ], proposals: [] }]);
      setLastFull(A, null); // the next reconcile is a FIRST one: full
      assert.ok(rebuildRun(A).includes(FULL_MARK), "the first sync reconcile is a full verification");
      return A;
    };
    // a same-size edit that removes R_BA's evidence span ("started" → "stopped")
    const sameSizeEdit = (m, from = "billing service started depending", to = "billing service stopped depending") => {
      const p = join(m.d, ...WK.split("/"));
      const before = readFileSync(p, "utf8");
      const after = before.replace(from, to);
      assert.notEqual(after, before);
      assert.equal(Buffer.byteLength(after), Buffer.byteLength(before));
      const st0 = statSync(p);
      writeFileSync(p, after);
      return { p, st0 };
    };

    check("sync r6 (a): a cache-hit reconcile projects exactly what a full verification does (dump compare)", () => {
      const A = cacheInst("C6A");
      const n = rawDb(A, (raw) => raw.prepare("SELECT COUNT(*) AS n FROM source_hash_cache").get().n);
      assert.ok(n >= 2, "record + transcript hashes are cached");
      const warm = rebuildRun(A);
      assert.ok(!warm.includes(FULL_MARK), "within 24 h the cache is used");
      const dWarm = dumpOf(A);
      assert.ok(rebuildRun(A, "--full").includes(FULL_MARK));
      assert.equal(dumpOf(A), dWarm, "cache-hit projection === full-verify projection");
      withStore(A, (st) => {
        assert.ok(st.getProposal(R_BA), "record proposal present");
        assert.ok(st.syncProjectionRows().objectProposals.some((o) => o.obj_id === "component:e-svc"), "transcript artifact applied (lazy parse)");
      });
    });

    check("sync r6 (b): a same-size edit with a new mtime is detected without a full verification", () => {
      const A = cacheInst("C6B");
      const { p, st0 } = sameSizeEdit(A);
      utimesSync(p, st0.atime, new Date(st0.mtimeMs + 5000));
      assert.ok(!rebuildRun(A).includes(FULL_MARK));
      withStore(A, (st) => assert.equal(st.getProposal(R_BA), null, "the edit was seen: R_BA's evidence is gone"));
      const d = dumpOf(A);
      rebuildRun(A, "--full");
      assert.equal(dumpOf(A), d);
      // mtime forcibly RESTORED: ctime still moves (utimes is a metadata change), so it is still seen
      const B = cacheInst("C6B2");
      const e = sameSizeEdit(B);
      utimesSync(e.p, e.st0.atime, e.st0.mtime);
      assert.ok(!rebuildRun(B).includes(FULL_MARK));
      withStore(B, (st) => assert.equal(st.getProposal(R_BA), null, "mtime restored, ctime moved ⇒ detected"));
    });

    check("sync r6 (c): an edit hidden from stat (size+mtime+ctime unchanged) is missed until the 24 h full verification", () => {
      const A = cacheInst("C6C");
      // the edit touches the TITLE only (R_BA's evidence stays): only the hash can reveal it
      const { p, st0 } = sameSizeEdit(A, "# W\n", "# X\n");
      utimesSync(p, st0.atime, st0.mtime);
      // a ctime that cannot be restored from userland: make the cached stat match the new one (a stat collision)
      const now = statSync(p, { bigint: true });
      rawDb(A, (raw) => raw.prepare("UPDATE source_hash_cache SET size = ?, mtime_ns = ?, ctime_ns = ? WHERE kind = 'record' AND source_key = ?")
        .run(String(now.size), String(now.mtimeNs), String(now.ctimeNs), WK));
      assert.ok(!rebuildRun(A).includes(FULL_MARK));
      withStore(A, (st) => assert.ok(st.getProposal(R_BA), "stat unchanged ⇒ the cached hash is trusted (not detected yet)"));
      setLastFull(A, new Date(Date.now() - 25 * 3600 * 1000).toISOString());
      assert.ok(rebuildRun(A).includes(FULL_MARK), "older than 24 h ⇒ the next reconcile is a full verification");
      withStore(A, (st) => assert.equal(st.getProposal(R_BA), null, "the full verification detects the edit (W's artifact no longer matches)"));
      assert.ok(!rebuildRun(A).includes(FULL_MARK), "and the stamp is renewed");
    });

    check("sync r6 (d): at most the 3 newest pre-sync backups are kept — older ones deleted only after a new backup succeeded", () => {
      const L = legacyInst("C6D");
      setSync(L, true);
      const idx = join(L.d, "_indexes");
      const olds = ["20200101T000000000Z", "20210101T000000000Z", "20220101T000000000Z", "20230101T000000000Z"].map((t) => `ontos.pre-sync-${t}.sqlite`);
      for (const f of olds) writeFileSync(join(idx, f), "old");
      const listB = () => readdirSync(idx).filter((f) => /^ontos\.pre-sync-.*\.sqlite$/.test(f)).sort();
      // a FAILED backup deletes nothing
      withStore(L, (st) => {
        st.backupTo = () => { throw new Error("disk full"); };
        const res = sync.reconcileSynced(st, L.d, sync.reconcileOptionsFor(sync.loadSyncPolicy()));
        assert.match(res.migrationError ?? "", /pre-sync backup failed/);
      });
      assert.deepEqual(listB(), olds, "nothing pruned after a failed backup");
      rebuildRun(L);
      const after = listB();
      assert.equal(after.length, 3);
      assert.deepEqual(after.slice(0, 2), olds.slice(2), "the 2 newest old backups + the new one");
      assert.ok(!olds.includes(after[2]), "the new backup is kept");
    });

    // ── round 7: ledger keeps the FIRST observation; absent sources tracked; future stamp; backup order ──
    const reconcileWith = (m, hooks) => withStore(m, (st) => sync.reconcileSynced(st, m.d, { ...sync.reconcileOptionsFor(sync.loadSyncPolicy()), ...hooks }));
    const hasESvc = (m) => withStore(m, (st) => st.syncProjectionRows().objectProposals.some((o) => o.obj_id === "component:e-svc"));

    check("sync r7 BLOCKER: an edit between the cache decision and the lazy transcript read forces a retry (no mixed projection)", () => {
      const A = cacheInst("C7A");
      assert.ok(hasESvc(A));
      const tp = join(A.d, ...TK.split("/"));
      const res = reconcileWith(A, {
        onSourceState: (kind, key, phase, attempt) => {
          if (kind !== "conversation" || key !== TK || phase !== "after" || attempt !== 1) return;
          // revision B: the anchor quote stays, the transcript changes (new message, new mtime)
          writeFileSync(tp, T_TEXT + tline("m3", "A later message.", "user", 2) + "\n");
          utimesSync(tp, new Date(), new Date(Date.now() + 5000));
        },
      });
      assert.equal(res.committed, true);
      assert.equal(res.attempts, 2, "attempt 1 (activity decided on the cached revision A) must not commit");
      assert.equal(hasESvc(A), false, "the final projection reflects revision B (T's artifact no longer matches)");
      // a record edited at the same point: also retried
      const B = cacheInst("C7A2");
      const wp = join(B.d, ...WK.split("/"));
      const resB = reconcileWith(B, {
        onSourceState: (kind, key, phase, attempt) => {
          if (kind !== "record" || key !== WK || phase !== "after" || attempt !== 1) return;
          writeFileSync(wp, readFileSync(wp, "utf8") + "A later line.\n");
          utimesSync(wp, new Date(), new Date(Date.now() + 5000));
        },
      });
      assert.equal(resB.attempts, 2);
      withStore(B, (st) => assert.equal(st.getProposal(R_BA), null, "W revision B ⇒ W's artifact inactive"));
    });

    check("sync r7: a known source absent at resolve time and recreated before commit forces a retry", () => {
      const A = cacheInst("C7B");
      const tp = join(A.d, ...TK.split("/"));
      const away = tp + ".away";
      const res = reconcileWith(A, {
        onSourceState: (kind, key, phase, attempt) => {
          if (kind === "conversation" && key === TK && phase === "before" && attempt === 1) renameSync(tp, away);
        },
        beforeCommit: (attempt) => {
          if (attempt === 1) renameSync(away, tp);
        },
      });
      assert.equal(res.committed, true);
      assert.equal(res.attempts, 2, "the reappeared transcript invalidates attempt 1");
      assert.ok(hasESvc(A), "final projection: T present ⇒ its artifact applies");
    });

    check("sync r7: a lastFullVerifyAt in the FUTURE (> now + 5 min, clock corrected) makes the full verification due", () => {
      const A = cacheInst("C7C");
      setLastFull(A, new Date(Date.now() + 60 * 1000).toISOString());
      assert.ok(!rebuildRun(A).includes(FULL_MARK), "within the 5 min skew: not due");
      setLastFull(A, new Date(Date.now() + 3600 * 1000).toISOString());
      assert.ok(rebuildRun(A).includes(FULL_MARK), "an hour in the future: due");
      assert.ok(!rebuildRun(A).includes(FULL_MARK), "re-stamped with the real time");
    });

    check("sync r7: backups are pruned by FILE mtime, not the name's timestamp (a future-dated name is not kept forever)", () => {
      const L = legacyInst("C7D");
      setSync(L, true);
      const idx = join(L.d, "_indexes");
      const mk = (stamp, year) => {
        const f = `ontos.pre-sync-${stamp}.sqlite`;
        writeFileSync(join(idx, f), "old");
        const t = new Date(`${year}-01-01T00:00:00Z`);
        utimesSync(join(idx, f), t, t);
        return f;
      };
      const future = mk("29990101T000000000Z", 2019); // name says 2999, file is the OLDEST
      const o20 = mk("20200101T000000000Z", 2020), o21 = mk("20210101T000000000Z", 2021), o22 = mk("20220101T000000000Z", 2022);
      rebuildRun(L);
      const left = readdirSync(idx).filter((f) => /^ontos\.pre-sync-.*\.sqlite$/.test(f));
      assert.equal(left.length, 3);
      assert.ok(!left.includes(future), "the future-dated name (oldest file) is pruned");
      assert.ok(!left.includes(o20));
      assert.ok(left.includes(o21) && left.includes(o22));
    });
  } finally {
    rmSync(eroot, { recursive: true, force: true });
  }
}

console.log(`\n[verify-ontos] ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
