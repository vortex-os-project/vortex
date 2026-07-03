// Evaluation fixtures (dev-only, NOT shipped) — one synthetic engineering saga
// told twice: as CURATED RECORDS (what AI-RULES says a worklog/decision/failure
// should capture) and as a RAW TRANSCRIPT plus the extraction a miner would
// plausibly return from it. A ground-truth table says which pipeline should
// surface each fact, so `eval/run.mjs` can measure — deterministically, no LLM —
// what the curated-first default covers and what full mining would add.
// (2026-06-29 review condition: mining-vs-curated comparison fixtures.)
//
// AUTHORING INVARIANTS (the runner depends on these):
//  - every miner quote occurs VERBATIM in the cited transcript message
//    (whitespace-normalized) — anchor validation is part of what we measure;
//  - record shapes follow the deterministic extractor's category rules
//    (failure: recurrence_key/rule; decision: H1 + relations: frontmatter).

export const TRANSCRIPT_PATH = "/eval/EVALS1.jsonl"; // virtual path label only

export const transcriptLines = [
  JSON.stringify({ kind: "session_header", sessionId: "EVALS1" }),
  JSON.stringify({
    kind: "user_message",
    turnId: "t0",
    at: "2026-06-10T09:00:00Z",
    text: "the deploy rolled back again because the stale cache served old assets, we purge the cache with the purge-cache runbook every time",
    hostRaw: { uuid: "m1" },
  }),
  JSON.stringify({
    kind: "user_message",
    turnId: "t1",
    at: "2026-06-10T09:02:00Z",
    text: "let's adopt blue-green deploys instead of the single node deploys we decided on in May",
    hostRaw: { uuid: "m2" },
  }),
  JSON.stringify({
    kind: "assistant_message",
    turnId: "t1",
    at: "2026-06-10T09:03:00Z",
    text: "noted — also the cache layer depends on the CDN edge nodes, so both need the invalidation hook",
    hostRaw: { uuid: "m3" },
  }),
];

/** Curated records — RecordInput shapes for extractDeterministic. */
export const records = [
  {
    path: "/eval/data/_failures/2026-06-10-stale-cache-deploy-rollback.md",
    category: "failure",
    frontmatter: { recurrence_key: "stale-cache-deploy-rollback", rule: "always-invalidate-cache-on-deploy" },
    body: "# Deploy rolled back — stale cache served old assets\n\nRecurred on the 2026-06-10 deploy.",
  },
  {
    path: "/eval/data/decision-log/2026-05-01-single-node-deploys.md",
    category: "decision",
    frontmatter: {},
    body: "# Deploy on the single node\n\nSimplest thing that works for now.",
  },
  {
    path: "/eval/data/decision-log/2026-06-01-blue-green-deploys.md",
    category: "decision",
    frontmatter: {
      relations: [
        { supersedes: "decision:2026-05-01-single-node-deploys" },
        { applies: "always-invalidate-cache-on-deploy" },
      ],
    },
    body: "# Adopt blue-green deploys\n\nStale-cache rollbacks made single-node deploys untenable.",
  },
];

/** What a mining pass would plausibly return for the transcript's one chunk. */
export const minerOutput = {
  objects: [
    {
      type: "action",
      label: "purge-cache runbook",
      confidence: 0.7,
      verifier: "self",
      agreed: true,
      messageId: "m1",
      quote: "we purge the cache with the purge-cache runbook",
    },
    {
      type: "component",
      label: "cache layer",
      confidence: 0.7,
      verifier: "self",
      agreed: true,
      messageId: "m3",
      quote: "the cache layer depends on the CDN edge nodes",
    },
    {
      type: "component",
      label: "CDN edge nodes",
      confidence: 0.7,
      verifier: "self",
      agreed: true,
      messageId: "m3",
      quote: "the cache layer depends on the CDN edge nodes",
    },
  ],
  proposals: [
    {
      sourceRef: "stale cache deploy rollback",
      rel: "resolved-by",
      targetRef: "purge-cache runbook",
      confidence: 0.7,
      verifier: "self",
      agreed: true,
      messageId: "m1",
      quote: "we purge the cache with the purge-cache runbook",
      speaker: "user",
    },
    {
      sourceRef: "blue-green deploys",
      rel: "supersedes",
      targetRef: "single node deploys",
      confidence: 0.8,
      verifier: "self",
      agreed: true,
      messageId: "m2",
      quote: "adopt blue-green deploys instead of the single node deploys",
      speaker: "user",
    },
    {
      sourceRef: "cache layer",
      rel: "depends-on",
      targetRef: "CDN edge nodes",
      confidence: 0.6,
      verifier: "self",
      agreed: true,
      messageId: "m3",
      quote: "the cache layer depends on the CDN edge nodes",
      speaker: "agent",
    },
  ],
};

/**
 * Ground truth — every fact in the saga, with WHICH pipeline should surface it.
 * Endpoints are EXACT accepted-value sets (Codex condition: substring matching
 * could false-pass on the wrong row): the canonical id the curated extractor
 * derives, and/or the raw ref the miner emits (mined endpoints stay raw labels
 * when the narrow ladder doesn't merge them — that is expected behavior).
 */
export const groundTruth = [
  {
    rel: "recurs-as",
    src: ["problem:failure:stale-cache-deploy-rollback@2026-06-10-stale-cache-deploy-rollback"],
    tgt: ["problem:failure:stale-cache-deploy-rollback"],
    expect: ["curated"],
  },
  {
    rel: "covered-by",
    src: ["problem:failure:stale-cache-deploy-rollback"],
    tgt: ["rule:always-invalidate-cache-on-deploy"],
    expect: ["curated"],
  },
  {
    rel: "supersedes",
    src: ["decision:2026-06-01-blue-green-deploys", "blue-green deploys"],
    tgt: ["decision:2026-05-01-single-node-deploys", "single node deploys"],
    expect: ["curated", "mining"],
  },
  {
    rel: "applies",
    src: ["decision:2026-06-01-blue-green-deploys"],
    tgt: ["rule:always-invalidate-cache-on-deploy"],
    expect: ["curated"],
  },
  {
    rel: "resolved-by",
    src: ["stale cache deploy rollback"],
    tgt: ["purge-cache runbook"],
    expect: ["mining"],
  },
  {
    rel: "depends-on",
    src: ["cache layer"],
    tgt: ["CDN edge nodes"],
    expect: ["mining"],
  },
];

/**
 * Labeled merge cases for the local resolver (extract-then-merge precision).
 * Gate: ZERO wrong merges (a wrong merge poisons the graph) and zero missed
 * merges on this labeled set.
 */
export const mergeFixture = {
  seedObjects: [
    { id: "component:glm-ocr-api", type: "component", label: "GLM-OCR API" },
    { id: "decision:glm-ocr-api", type: "decision", label: "GLM OCR API decision" },
    { id: "person:hong-gildong", type: "person", label: "홍길동" },
    { id: "component:api-v1", type: "component", label: "The Gateway" },
    { id: "component:api-v2", type: "component", label: "the gateway" },
  ],
  seedAliases: [["옹토스", "component:glm-ocr-api"]],
  /** [ref, expected canonical id | null] */
  refCases: [
    ["component:glm-ocr-api", "component:glm-ocr-api"],
    ["옹토스", "component:glm-ocr-api"],
    ["component:GLM OCR api", "component:glm-ocr-api"],
    ["rule:glm-ocr-api", null],
    ["홍길동", "person:hong-gildong"],
    ["glm ocr api", null], // ambiguous across types
    ["glm-ocr-apy", null], // typo — fuzz never merges
    ["component:The Gateway", null], // same-type label tie — ambiguous
  ],
  /** [[type, label, proposedId|null], expected canonical id | null] */
  objectCases: [
    [["person", "홍길동", null], "person:hong-gildong"],
    [["person", "홍 길동", null], null], // spacing variant — different slug, narrow by design
    [["component", "whatever", "component:GLM OCR API"], null], // label doesn't corroborate the id
    [["component", "・・・", "component:GLM OCR API"], "component:glm-ocr-api"], // content-free label → id may carry
    [["component", "The Gateway", null], null], // label tie — ambiguous
  ],
};
