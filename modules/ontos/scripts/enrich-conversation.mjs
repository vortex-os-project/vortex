#!/usr/bin/env node
// Phase-2 conversation extraction — the thin I/O wrapper over the pure conversation
// core (src/enrich/conversation.ts). ontos has no LLM of its own: this EMITs
// per-chunk extraction requests for the running agent to fulfil, then INGESTs the
// JSON it returns (anchor-validated → validated → tiered MEDIUM-capped → stored as
// PROPOSALS, never the trusted graph). Design: ...Phase2-대화추출-설계 (v2).
//
// Two-step, agent in the middle:
//   1. enrich-conversation --emit reqs.json [--transcript <one.jsonl>] [--limit N]
//   2. (the agent reads reqs.json, extracts per the speech-act rules, writes
//       props.json: [{ transcriptPath, chunkId, proposals: [RawConversationProposal...] }])
//   3. enrich-conversation --ingest props.json
//
// SCOPE/PRIVACY: only scans data/_session-archive/normalized (CLOSED sessions; the
// live session is not normalized yet — Codex #17). The script only writes a local
// requests file + the sqlite index; it never sends a transcript anywhere. The
// privacy boundary is at AGENT FULFILMENT — process only non-sensitive transcripts
// for the MVP pilot (use --transcript to pick one). Redaction/local-model are §15.
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { OntosStore } from "../dist/sqlite/index.js";
import {
  parseTranscript,
  chunkMessages,
  buildConversationRequest,
  ingestConversationProposals,
  ingestObjectProposals,
} from "../dist/enrich/index.js";
import { writeConversationRecord } from "../dist/conversation-record.js";

// Versions stamped on chunk state — a bump triggers reprocessing (Codex #16).
const EXTRACTOR_VERSION = "p2-0.1";
const PROMPT_VERSION = "conv-rules-0.1";
const SCHEMA_VERSION = "1";

const args = process.argv.slice(2);
let dataDir = resolve(process.cwd(), "data");
let dbPath = null;
let archiveDir = null;
let oneTranscript = null;
let limit = Infinity;
let maxChars = 6000;
let overlap = 1;
let mode = null;
let ioFile = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--data-dir" && args[i + 1]) dataDir = resolve(args[++i]);
  else if (a === "--db" && args[i + 1]) dbPath = resolve(args[++i]);
  else if (a === "--archive-dir" && args[i + 1]) archiveDir = resolve(args[++i]);
  else if (a === "--transcript" && args[i + 1]) oneTranscript = resolve(args[++i]);
  else if (a === "--limit" && args[i + 1]) limit = Math.max(1, parseInt(args[++i], 10) || 1);
  else if (a === "--max-chars" && args[i + 1]) maxChars = Math.max(500, parseInt(args[++i], 10) || 6000);
  else if (a === "--overlap" && args[i + 1]) overlap = Math.max(0, parseInt(args[++i], 10) || 0);
  else if (a === "--emit") {
    mode = "emit";
    if (args[i + 1] && !args[i + 1].startsWith("--")) ioFile = resolve(args[++i]);
  } else if (a === "--ingest" && args[i + 1]) {
    mode = "ingest";
    ioFile = resolve(args[++i]);
  } else if (a === "--write-record") {
    mode = "write-record";
    if (args[i + 1] && !args[i + 1].startsWith("--")) ioFile = resolve(args[++i]);
  } else if (a === "--review") {
    mode = "review";
  } else if (a === "--confirm" && args[i + 1]) {
    mode = "confirm";
    ioFile = args[++i]; // an id (obj or rel), not a path
  } else if (a === "--reject" && args[i + 1]) {
    mode = "reject";
    ioFile = args[++i];
  }
}
if (!dbPath) dbPath = join(dataDir, "_indexes", "ontos.sqlite");
if (!archiveDir) archiveDir = join(dataDir, "_session-archive", "normalized");
if (!mode) {
  console.error(
    "usage: enrich-conversation [--data-dir <dir>] [--db <path>] [--archive-dir <dir>]\n" +
      "       (--emit [file] [--transcript <one.jsonl>] [--limit N] | --ingest <file> | --write-record [file])",
  );
  process.exit(2);
}

function listJsonl(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (e.isDirectory()) out.push(...listJsonl(join(dir, e.name)));
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(join(dir, e.name));
  }
  return out;
}

function parseFile(path) {
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  return parseTranscript(lines, path);
}

const store = new OntosStore(dbPath);
try {
  if (mode === "emit") {
    const known = store.allObjectIds();
    const files = oneTranscript ? [oneTranscript] : listJsonl(archiveDir);
    const requests = [];
    let transcripts = 0;
    let emittedChunks = 0;
    outer: for (const path of files) {
      const { transcriptId, messages } = parseFile(path);
      if (messages.length === 0) continue;
      transcripts++;
      for (const chunk of chunkMessages(messages, { maxChars, overlap })) {
        const st = store.getChunkState(transcriptId, chunk.chunkId);
        if (st && st.status && st.status.startsWith("processed")) continue; // done — skip
        requests.push({
          ...buildConversationRequest(transcriptId, chunk, known, ""),
          transcriptPath: path,
        });
        emittedChunks++;
        if (emittedChunks >= limit) break outer; // budget cap (#19)
      }
    }
    const payload = JSON.stringify(requests, null, 2);
    if (ioFile) writeFileSync(ioFile, payload);
    else process.stdout.write(payload + "\n");
    console.error(
      `[enrich-conversation] emit: ${emittedChunks} chunk request(s) from ${transcripts} transcript(s)` +
        `${limit !== Infinity ? ` (limit ${limit})` : ""}${ioFile ? ` -> ${ioFile}` : ""}`,
    );
  } else if (mode === "write-record") {
    // Regenerate the durable ontos-owned record of CONFIRMED conversation knowledge,
    // so it survives a deterministic rebuild (which reads it back) + syncs via git.
    const recPath = ioFile || join(dataDir, "ontos", "conversation-confirmed.md");
    const w = writeConversationRecord(store, recPath);
    console.error(
      `[enrich-conversation] write-record: ${w.objects} object(s) + ${w.relations} relation(s) -> ${recPath}`,
    );
  } else if (mode === "review") {
    // The demand-driven confirm UX is agent-mediated (the agent surfaces a hint in
    // context and you say yes). This is the power/test path: see what is pending.
    const objs = store.listObjectProposals();
    const rels = store.listProposals().filter((p) => !p.confirmed && !p.rejectedAt);
    console.error(`[enrich-conversation] review: ${objs.length} object + ${rels.length} relation proposal(s) pending`);
    for (const o of objs) console.log(`OBJ  [${o.trust}] ${o.objId}  "${o.label}"`);
    for (const r of rels) console.log(`REL  [${r.trust}] ${r.relId}  ${r.sourceId} ${r.rel} ${r.targetId}`);
  } else if (mode === "confirm" || mode === "reject") {
    const id = ioFile;
    const date = new Date().toISOString().slice(0, 10);
    const recPath = join(dataDir, "ontos", "conversation-confirmed.md");
    let did = false;
    let kind = "";
    if (store.getObjectProposal(id)) {
      kind = "object";
      did = mode === "confirm" ? store.confirmObjectProposal(id, date) : store.rejectObjectProposal(id, date);
    } else if (store.getProposal(id)) {
      kind = "relation";
      did = mode === "confirm" ? store.confirmProposal(id, date) : store.rejectProposal(id, date);
    } else {
      console.error(`[enrich-conversation] ${mode}: id not found: ${id}`);
      process.exit(2);
    }
    // Keep the durable ontos record current after any conversation confirm/reject.
    if (did) writeConversationRecord(store, recPath);
    console.error(`[enrich-conversation] ${mode} ${kind} ${id}: ${did ? "ok (durable record updated)" : "no-op (already decided / guard refused)"}`);
  } else {
    // ingest: [{ transcriptPath, chunkId, proposals: [RawConversationProposal...], objects: [...] }]
    const parsed = JSON.parse(readFileSync(ioFile, "utf8"));
    if (!Array.isArray(parsed)) {
      console.error("[enrich-conversation] ingest: expected a top-level JSON array of { transcriptPath, chunkId, proposals }");
      process.exit(2);
    }
    const at = new Date().toISOString().slice(0, 10);
    const runId = `conv-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    const archiveRoot = resolve(archiveDir);
    let accepted = 0;
    let rejected = 0;
    let chunks = 0;
    let skipped = 0;
    for (const item of parsed) {
      const transcriptPath = item?.transcriptPath;
      const chunkId = item?.chunkId;
      const proposals = Array.isArray(item?.proposals) ? item.proposals : [];
      const objects = Array.isArray(item?.objects) ? item.objects : [];
      if (typeof transcriptPath !== "string" || typeof chunkId !== "string" || (proposals.length === 0 && objects.length === 0 && item?.proposals === undefined && item?.objects === undefined)) {
        skipped++;
        continue;
      }
      // Bound to the archive dir — the agent only echoes a path we emitted; anything
      // outside is malformed/hostile (path-traversal defense, like enrich-ontos).
      const abs = resolve(transcriptPath);
      if (abs !== archiveRoot && !abs.startsWith(archiveRoot + sep)) {
        skipped++;
        continue;
      }
      let parsedT;
      try {
        parsedT = parseFile(abs);
      } catch {
        skipped++;
        continue;
      }
      chunks++;
      const messagesById = new Map(parsedT.messages.map((m) => [m.id, m]));
      // Objects first (new entities → object_proposals), then relations. Both land in
      // proposal tables, never the trusted graph; a human confirms objects → relations.
      const objReport = ingestObjectProposals(
        store,
        { transcriptId: parsedT.transcriptId, transcriptPath: abs, messagesById, objects },
        { proposedAt: at, extractionRunId: runId },
      );
      const report = ingestConversationProposals(
        store,
        { transcriptId: parsedT.transcriptId, transcriptPath: abs, messagesById, proposals },
        { resolve: (x) => store.resolveAlias(x) ?? x, proposedAt: at, extractionRunId: runId },
      );
      const acc = objReport.accepted + report.accepted;
      accepted += acc;
      rejected += objReport.rejected.length + report.rejected.length;
      // Chunk-level stamp — even a 0-candidate chunk is marked done so it does NOT
      // re-emit forever; a partial transcript only marks the chunks it processed (#9).
      store.setChunkState({
        transcriptId: parsedT.transcriptId,
        chunkId,
        status: acc > 0 ? "processed_with_candidates" : "processed_no_candidates",
        extractorVersion: EXTRACTOR_VERSION,
        promptVersion: PROMPT_VERSION,
        schemaVersion: SCHEMA_VERSION,
        processedAt: at,
      });
    }
    console.error(
      `[enrich-conversation] ingest: ${accepted} accepted, ${rejected} rejected, ${skipped} skipped, across ${chunks} chunk(s); run ${runId}`,
    );
  }
  console.error(`[enrich-conversation] db: ${store.dbPath}`);
} finally {
  store.close();
}
