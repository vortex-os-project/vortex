#!/usr/bin/env node
// Deterministic evaluation harness (dev-only, no LLM) — 2026-06-29 review
// condition. Three metrics over the fixtures in ./fixtures.mjs:
//
//  1. COVERAGE, curated vs mining: the same saga told as curated records and as
//     a transcript + canned miner output; ground truth says which pipeline
//     should surface each fact. Measures what the curated-first default covers
//     and what full mining would add — and regresses if the extractor,
//     validator, resolver, or ingest stop surfacing a fact they used to.
//  2. MERGE PRECISION: labeled resolver cases; gate = zero wrong merges AND
//     zero missed merges on the labeled set.
//  3. LAZY-DETAIL HIT RATE: every stored fact's source pointer must
//     dereference — curated facts to a fixture record path, mined facts to a
//     verifiable anchor (cited message exists, quote hash matches, message_at
//     carried). Gate = 1.0.
//
// Run: `npm run eval` (after `npm run build`). Exits non-zero on any gate
// failure and prints a one-line JSON metrics summary either way.

import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OntosStore } from "../dist/sqlite/index.js";
import { extractDeterministic } from "../dist/extract/index.js";
import {
  parseTranscript,
  chunkMessages,
  ingestObjectProposals,
  ingestConversationProposals,
  createLocalResolver,
  quoteHash,
  anchorValid,
} from "../dist/enrich/index.js";
import { TRANSCRIPT_PATH, transcriptLines, records, minerOutput, groundTruth, mergeFixture } from "./fixtures.mjs";

const tmp = mkdtempSync(join(tmpdir(), "ontos-eval-"));
const failures = [];
const gate = (ok, label) => {
  if (!ok) failures.push(label);
};
const stores = [];
const openStore = (name) => {
  const s = new OntosStore(join(tmp, name));
  stores.push(s);
  return s;
};

let metrics;
let misses = [];
try {
  // ── 1. coverage: curated records vs transcript mining ───────────────────────
  // EXACT endpoint matching against the fixture's accepted-value sets (a vague
  // substring could false-pass on the wrong row — Codex condition).
  const tripleMatches = (rows, gt) =>
    rows.some((r) => r.rel === gt.rel && gt.src.includes(r.sourceId) && gt.tgt.includes(r.targetId));
  const rowExpected = (row, side) =>
    groundTruth.some(
      (gt) => gt.expect.includes(side) && gt.rel === row.rel && gt.src.includes(row.sourceId) && gt.tgt.includes(row.targetId),
    );

  // curated store: deterministic extraction only (what rebuild-ontos does)
  const curated = openStore("curated.sqlite");
  for (const rec of records) {
    const ex = extractDeterministic(rec);
    for (const o of ex.objects) curated.upsertObject(o);
    for (const r of ex.relations) curated.upsertRelation(r);
  }
  const curatedRows = [];
  for (const o of curated.allObjectsLite()) for (const r of curated.neighbors(o.id)) curatedRows.push(r);

  // mining store: seeded with the curated graph (real usage), then the canned
  // miner output ingested through the REAL pipeline (anchors validated, endpoints
  // resolved by the extract-then-merge ladder, evidence + date anchors stored)
  const mining = openStore("mining.sqlite");
  for (const o of curated.allObjectsLite()) mining.upsertObject({ id: o.id, type: o.type, label: o.label });
  const parsed = parseTranscript(transcriptLines, "EVALS1");
  const chunk = chunkMessages(parsed.messages)[0];
  const byId = new Map(chunk.messages.map((m) => [m.id, m]));
  const objReport = ingestObjectProposals(
    mining,
    { transcriptId: parsed.transcriptId, transcriptPath: TRANSCRIPT_PATH, messagesById: byId, objects: minerOutput.objects },
    { proposedAt: "2026-06-11" },
  );
  const relReport = ingestConversationProposals(
    mining,
    { transcriptId: parsed.transcriptId, transcriptPath: TRANSCRIPT_PATH, messagesById: byId, proposals: minerOutput.proposals },
    { proposedAt: "2026-06-11", extractionRunId: "eval-run" },
  );
  gate(objReport.rejected.length === 0 && relReport.rejected.length === 0, "mining fixture ingests cleanly (no rejects)");
  const miningRows = mining.listProposals();

  const coverage = { curated: { hit: 0, total: 0 }, mining: { hit: 0, total: 0 } };
  for (const gt of groundTruth) {
    if (gt.expect.includes("curated")) {
      coverage.curated.total++;
      if (tripleMatches(curatedRows, gt)) coverage.curated.hit++;
      else misses.push(`curated missed: ${gt.rel} ${gt.src[0]}→${gt.tgt[0]}`);
    }
    if (gt.expect.includes("mining")) {
      coverage.mining.total++;
      if (tripleMatches(miningRows, gt)) coverage.mining.hit++;
      else misses.push(`mining missed: ${gt.rel} ${gt.src[0]}→${gt.tgt[0]}`);
    }
  }
  gate(coverage.curated.hit === coverage.curated.total, `curated coverage ${coverage.curated.hit}/${coverage.curated.total}`);
  gate(coverage.mining.hit === coverage.mining.total, `mining coverage ${coverage.mining.hit}/${coverage.mining.total}`);
  // no UNEXPECTED rows either (Codex condition: presence-only checks could hide a
  // regression that starts accepting spurious facts) — the fixture is closed-world
  const unexpectedCurated = curatedRows.filter((r) => !rowExpected(r, "curated"));
  const unexpectedMining = miningRows.filter((r) => !rowExpected(r, "mining"));
  gate(unexpectedCurated.length === 0, `curated store holds ${unexpectedCurated.length} unexpected relation(s)`);
  gate(unexpectedMining.length === 0, `mining store holds ${unexpectedMining.length} unexpected proposal(s)`);
  // the honest headline: what mining adds that curated-first forgoes (dialogue-tier
  // proposals to fetch on demand — never the trusted graph)
  const conversationOnly = groundTruth.filter((g) => g.expect.includes("mining") && !g.expect.includes("curated")).length;

  // ── 2. merge precision over the labeled resolver cases ──────────────────────
  const mstore = openStore("merge.sqlite");
  for (const o of mergeFixture.seedObjects) mstore.upsertObject(o);
  for (const [alias, canonical] of mergeFixture.seedAliases) mstore.addAlias(alias, canonical);
  const resolver = createLocalResolver(mstore);
  let wrongMerges = 0;
  let missedMerges = 0;
  for (const [ref, expect] of mergeFixture.refCases) {
    const got = resolver.resolveRef(ref);
    if (expect === null && got !== null) wrongMerges++;
    else if (expect !== null && got !== expect) missedMerges++;
  }
  for (const [[type, label, proposedId], expect] of mergeFixture.objectCases) {
    const got = resolver.resolveObject(type, label, proposedId);
    if (expect === null && got !== null) wrongMerges++;
    else if (expect !== null && got !== expect) missedMerges++;
  }
  gate(wrongMerges === 0, `merge precision: ${wrongMerges} wrong merge(s)`);
  gate(missedMerges === 0, `merge recall: ${missedMerges} missed merge(s)`);

  // ── 3. lazy-detail hit rate: every fact's pointer dereferences ──────────────
  // (curated: evidence must equal a FIXTURE record path — the records are
  // in-memory shapes, so this is path-identity, not filesystem existence)
  let derefHits = 0;
  let derefTotal = 0;
  const recordPaths = new Set(records.map((r) => r.path));
  for (const r of curatedRows) {
    derefTotal++;
    if (r.evidence && recordPaths.has(r.evidence)) derefHits++;
  }
  for (const p of miningRows.filter((p) => p.sourceKind === "conversation")) {
    derefTotal++;
    const evs = mining.listProposalEvidence(p.relId);
    const ok =
      p.evidencePath === TRANSCRIPT_PATH &&
      evs.length > 0 &&
      evs.every((ev) => {
        const msg = byId.get(ev.messageId);
        return (
          msg &&
          typeof p.evidenceSpan === "string" &&
          anchorValid(p.evidenceSpan, msg.text) &&
          ev.quoteHash === quoteHash(p.evidenceSpan) &&
          ev.messageAt === msg.at // the date anchor survived to the evidence row
        );
      });
    if (ok) derefHits++;
  }
  gate(derefTotal > 0 && derefHits === derefTotal, `lazy-detail hit rate ${derefHits}/${derefTotal}`);

  metrics = {
    curatedCoverage: `${coverage.curated.hit}/${coverage.curated.total}`,
    miningCoverage: `${coverage.mining.hit}/${coverage.mining.total}`,
    conversationOnlyFacts: conversationOnly,
    unexpectedRows: unexpectedCurated.length + unexpectedMining.length,
    wrongMerges,
    missedMerges,
    lazyDetailHitRate: `${derefHits}/${derefTotal}`,
    gates: failures.length === 0 ? "PASS" : failures,
  };
} finally {
  // Unexpected throws must not leak stores or the temp dir (Codex condition).
  for (const s of stores) {
    try {
      s.close();
    } catch {
      /* already closed */
    }
  }
  rmSync(tmp, { recursive: true, force: true });
}

// ── report ────────────────────────────────────────────────────────────────────
console.log(JSON.stringify(metrics));
if (misses.length) for (const m of misses) console.error(`[eval] ${m}`);
assert.equal(failures.length, 0, `eval gates failed: ${failures.join(" · ")}`);
