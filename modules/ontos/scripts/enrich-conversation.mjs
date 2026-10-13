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
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve, sep } from "node:path";
import { OntosStore } from "../dist/sqlite/index.js";
import { crossVendorEgressFromConfig, conversationExtractionFromConfig } from "../dist/index.js";
import {
  parseTranscript,
  chunkMessages,
  buildConversationRequest,
  ingestConversationProposals,
  ingestObjectProposals,
} from "../dist/enrich/index.js";
import { writeConversationRecord } from "../dist/conversation-record.js";
import { resolveInstanceDataDir } from "./instance-root.mjs";
import { confirmAndWriteback } from "../dist/writeback.js";
import { syncEnabledFromConfig } from "../dist/config.js";

// Versions stamped on chunk state — a bump triggers reprocessing (Codex #16).
const EXTRACTOR_VERSION = "p2-0.1";
const PROMPT_VERSION = "conv-rules-0.1";
const SCHEMA_VERSION = "1";

const args = process.argv.slice(2);
// Default: the enclosing instance, not the cwd (see instance-root.mjs).
// An explicit --data-dir below still overrides it.
let dataDir = resolveInstanceDataDir(resolve(process.cwd(), "data"));
let dbPath = null;
let archiveDir = null;
let oneTranscript = null;
let hostFilter = null;
let limit = Infinity;
let maxChars = 6000;
let overlap = 1;
let mode = null;
let ioFile = null;
let strong = false; // --strong: a STRONG acquiescence (user built on it), else weak
let crossVendorEgress = false; // --cross-vendor-egress: honor cross-model verdicts (privacy opt-in)
let forceExtract = false; // --force: run conversation extraction even when the opt-in is off (one-off deep mine)
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--data-dir" && args[i + 1]) dataDir = resolve(args[++i]);
  else if (a === "--db" && args[i + 1]) dbPath = resolve(args[++i]);
  else if (a === "--archive-dir" && args[i + 1]) archiveDir = resolve(args[++i]);
  else if (a === "--transcript" && args[i + 1]) oneTranscript = resolve(args[++i]);
  else if (a === "--host" && args[i + 1]) hostFilter = args[++i];
  else if (a === "--limit" && args[i + 1]) limit = Math.max(1, parseInt(args[++i], 10) || 1);
  else if (a === "--max-chars" && args[i + 1]) maxChars = Math.max(500, parseInt(args[++i], 10) || 6000);
  else if (a === "--overlap" && args[i + 1]) overlap = Math.max(0, parseInt(args[++i], 10) || 0);
  else if (a === "--emit") {
    mode = "emit";
    if (args[i + 1] && !args[i + 1].startsWith("--")) ioFile = resolve(args[++i]);
  } else if (a === "--scan") {
    mode = "scan";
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
  } else if (a === "--acquiesce" && args[i + 1]) {
    mode = "acquiesce";
    ioFile = args[++i];
  } else if (a === "--correct" && args[i + 1]) {
    mode = "correct";
    ioFile = args[++i];
  } else if (a === "--strong") {
    strong = true;
  } else if (a === "--cross-vendor-egress") {
    crossVendorEgress = true;
  } else if (a === "--force") {
    forceExtract = true;
  }
}
// Set-once opt-in: honor `.agent/vortex.json → ontos.verify.crossVendorEgress` directly,
// so it works without the agent remembering the flag (fail-closed). The flag still forces it.
crossVendorEgress = crossVendorEgress || crossVendorEgressFromConfig(dataDir);
if (!dbPath) dbPath = join(dataDir, "_indexes", "ontos.sqlite");
if (!archiveDir) archiveDir = join(dataDir, "_session-archive", "normalized");
if (!mode) {
  console.error(
    "usage: enrich-conversation [--data-dir <dir>] [--db <path>] [--archive-dir <dir>]\n" +
      "       (--scan [file] [--host <name>] [--limit N]   emit requests ONLY for not-yet-extracted transcripts (auto pass;\n" +
      "          --host scopes to ONE host's transcripts e.g. claude-code/codex; --limit caps transcripts)\n" +
      "        | --emit [file] [--transcript <one.jsonl>] [--limit N]   emit per-chunk requests (--limit caps chunks)\n" +
      "        | --ingest <file> | --write-record [file] | --review | --confirm <id> | --reject <id>\n" +
      "        | --acquiesce <id> [--strong] | --correct <id>   record use-trust signals (hedge model))",
  );
  process.exit(2);
}

// CONVERSATION-EXTRACTION OPT-IN GATE (2026-06-29): mining whole transcripts (one LLM call per
// ~6000-char chunk, ALSO carrying the full known-object list) is the token-explosive path. It is OFF
// by default — the knowledge graph's core (decisions, repeated failures, rules) comes for FREE from
// the deterministic RECORDS extractor (`rebuild-ontos`). Only --scan/--emit (the request-EMITTING
// modes the session agent auto-runs each session) are gated; --ingest and the review/trust ops are
// not. Turn it on persistently via `.agent/vortex.json → ontos.conversationExtraction: true`, or pass
// --force for a one-off "deep mine". Emits an empty request set so a chained --ingest is a clean no-op.
if ((mode === "scan" || mode === "emit") && !forceExtract && !conversationExtractionFromConfig(dataDir)) {
  if (ioFile) writeFileSync(ioFile, "[]");
  else process.stdout.write("[]\n");
  // Leave a VISIBLE trace of the skip (2026-06-29 review condition): without it,
  // "mining is off" and "the scan never ran / broke" were indistinguishable in the
  // index. Only when the index already exists — the skip must never BOOTSTRAP an
  // index on a machine that never built one (that would flip the session-start
  // 🧠 line from "not built yet" to an empty graph). existsSync-then-open is a
  // narrow TOCTOU window in theory; nothing deletes the index concurrently in
  // practice, and the worst case is an empty index the next rebuild fills.
  let skipRecorded = false;
  try {
    if (existsSync(dbPath)) {
      const s = new OntosStore(dbPath);
      try {
        s.setScanStatus({ mode: "curated-skip", op: mode, at: new Date().toISOString() });
        skipRecorded = true;
      } finally {
        s.close();
      }
    }
  } catch {
    /* the skip notice below still prints — never fail the gate on bookkeeping */
  }
  console.error(
    `[enrich-conversation] conversation extraction is OPT-IN and currently OFF — emitting nothing` +
      `${skipRecorded ? " (recorded: curated-mode skip)" : ""}.\n` +
      "[enrich-conversation] The knowledge graph is built from records by default (npx rebuild-ontos).\n" +
      "[enrich-conversation] Enable: .agent/vortex.json → ontos.conversationExtraction: true  (or --force for a one-off).",
  );
  process.exit(0);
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

// The agent-mediated extraction spawns a headless model call (claude -p / codex exec) PER
// chunk, and those calls self-archive as new host sessions — so the extractor's own worker
// sessions land back in the archive and become extraction targets: a self-feeding loop that
// never drains and floods the archive (observed 2026-06-25: 260 junk worker transcripts). A
// worker session is unmistakable — its FIRST user input IS the extraction prompt. Skip those
// here so the extractor never re-processes its own scratch sessions. Host-agnostic by design
// (works regardless of how/whether each host archives), so it covers claude-code AND codex.
// Primary signal: a STABLE sentinel the worker prompt embeds (see the extraction-worker
// prompt). Checked anywhere in the FIRST FEW messages' text, regardless of speaker — so it
// catches a worker session whether the host records the prompt as a user / system / instruction
// message (host-agnostic), and survives any wording change to the prompt prose (drift-proof).
// WORKER_PROMPT_MARK is a legacy fallback for pre-sentinel worker sessions only.
const WORKER_SENTINEL = "VORTEX_ONTOS_WORKER_SESSION";
const WORKER_LEGACY_OPENING = "You are the ontos extraction worker"; // exact pre-sentinel prompt opening
function isWorkerTranscript(messages) {
  const head = messages.slice(0, 4).map((m) => m.text || "").join("\n");
  if (head.includes(WORKER_SENTINEL)) return true; // primary, host-agnostic, zero false-positive
  // legacy fallback for pre-sentinel worker sessions: the first user message STARTS WITH the
  // exact prompt opening. startsWith (not includes) so a real conversation that merely DISCUSSES
  // the extractor (e.g. "ontos extraction worker가 뭐야?") is not wrongly skipped.
  const firstUser = messages.find((m) => m.speaker === "user");
  return !!(firstUser && firstUser.text && firstUser.text.trimStart().startsWith(WORKER_LEGACY_OPENING));
}

// The transcripts to process: a single --transcript, else everything under the archive
// dir, optionally restricted to ONE host. The normalized archive is laid out as
// `normalized/<year>/<month>/<host>/<uuid>.jsonl` and mixes hosts (claude-code, codex,
// gemini…); a --host filter scopes extraction to the agent's OWN host so an agent never
// processes another vendor's transcript (no cross-vendor exposure). The host is the
// file's IMMEDIATE PARENT dir — match on that exactly (not any path segment, which would
// over-match if the archive root path happened to contain the host name). A legacy
// host-less transcript (`…/<month>/<uuid>.jsonl`) has no host parent, so it is excluded
// under --host — the conservative choice (unknown vendor → don't auto-feed it to a model).
function listTranscripts(dir) {
  if (oneTranscript) return [oneTranscript];
  let files = listJsonl(dir);
  if (hostFilter) files = files.filter((p) => basename(dirname(p)) === hostFilter);
  return files;
}

// Content hash of a normalized transcript — the transcript-level extraction
// watermark key. Survives re-chunking (positional chunk ids do not) and detects an
// edited transcript (hash differs -> re-extract).
function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// Chunk-params signature. Positional chunk ids (c0, c1…) are only comparable when
// they were cut with the SAME params — a transcript partially mined under one
// --max-chars can numerically alias a different param set's id space (Codex
// 2026-07-13), so the in-progress watermark records this sig and any finalizer
// outside --scan must match it before deciding completion.
const chunkSig = `${maxChars}/${overlap}`;

// One transcript's watermark lifecycle — SHARED by --emit (pinned or bulk) and
// --scan so every emitting invocation maintains it identically (2026-07-13,
// Codex rounds 1–2). Rules, in order:
//   · finalized + unchanged hash → up-to-date (grandfathered even if sigless);
//   · WIPE chunk states + unconfirmed candidates when the states cannot be
//     trusted: content hash changed (stale ids, unanchored candidates), watermark
//     sig differs from this invocation's (ids from another param set), the states
//     have NO sig-carrying watermark at all (unknown provenance — a raw ingest or
//     a pre-sig mine; trusting them would launder alien ids into the current sig),
//     or alien EXTRA ids alongside an all-processed derived set (would wedge);
//   · exact-set complete → finalize; anything else → in-progress watermark, resume.
// Accepted residuals (Codex R3 2026-07-13, rejected as disproportionate):
//   · finalized sigless watermarks stay GRANDFATHERED — validating them would
//     re-mine whole archives whose chunking predates the 0.3.9 oversized-split
//     change (mass token cost) to close a hole reachable only via manual
//     custom-params misuse that no shipped flow performs;
//   · chunk states carry no per-chunk hash/sig provenance, so a stale in-flight
//     worker result landing right after a wipe can re-stamp one chunk — bounded
//     by the advisory single-run marker and by ingest's anchor validation
//     (stale-content proposals fail to anchor); a future concurrency pass may
//     bind run ids to chunk states.
// Returns { status: "up-to-date"|"finalized"|"pending", done(chunkId) }.
function transcriptLifecycle(store, transcriptId, path, chunks, today) {
  const hash = sha256File(path);
  const wm = store.getTranscriptExtraction(transcriptId);
  if (wm && wm.contentHash === hash && wm.extractedAt) return { status: "up-to-date", done: () => true };
  let states = new Map(store.chunkStatesFor(transcriptId).map((s) => [s.chunkId, s.status || ""]));
  const done = (id) => (states.get(id) || "").startsWith("processed");
  const untrusted =
    (wm != null && wm.contentHash !== hash) ||
    (wm != null && wm.chunkSig != null && wm.chunkSig !== chunkSig) ||
    (states.size > 0 && (wm == null || wm.chunkSig == null)) ||
    (chunks.length > 0 && states.size !== chunks.length && chunks.every((c) => done(c.chunkId)));
  if (untrusted) {
    store.deleteChunkStates(transcriptId);
    store.deleteUnconfirmedConversationProposals(transcriptId);
    states = new Map();
  }
  const complete = chunks.length > 0 && states.size === chunks.length && chunks.every((c) => done(c.chunkId));
  store.markTranscriptExtracted({
    transcriptId,
    contentHash: hash,
    proposalCount: complete ? chunks.filter((c) => states.get(c.chunkId) === "processed_with_candidates").length : 0,
    extractorVersion: EXTRACTOR_VERSION,
    extractedAt: complete ? today : null,
    chunkSig,
  });
  return { status: complete ? "finalized" : "pending", done };
}

// EXTRACTION SYNC (opt-in: ontos.sync.enabled === true) — every mode goes through the sync command
// layer (artifacts + verdict events, never the legacy writeback). Sync off ⇒ skipped entirely.
if (syncEnabledFromConfig(dataDir)) {
  const { runEnrichConversationSync } = await import("./sync-mode.mjs");
  process.exit(
    runEnrichConversationSync({
      mode, dataDir, dbPath, ioFile, id: ioFile, strong, crossVendorEgress, maxChars, overlap, limit,
      files: mode === "emit" || mode === "scan" ? listTranscripts(archiveDir) : [],
      isWorker: isWorkerTranscript,
    }),
  );
}

const store = new OntosStore(dbPath);
try {
  if (mode === "emit") {
    const files = listTranscripts(archiveDir);
    const today = new Date().toISOString().slice(0, 10);
    const requests = [];
    let transcripts = 0;
    let emittedChunks = 0;
    outer: for (const path of files) {
      const { transcriptId, messages } = parseFile(path);
      if (messages.length === 0) continue;
      if (isWorkerTranscript(messages)) continue; // skip the extractor's own worker sessions (self-feed guard)
      transcripts++;
      const chunks = chunkMessages(messages, { maxChars, overlap });
      // Every emit — pinned OR bulk — maintains the same transcript watermark --scan
      // does (2026-07-13, Codex R1+R2): a per-item driver (emit → mine → ingest)
      // completes without waiting for a later scan, untrusted chunk states are wiped
      // instead of silently skipped, and an already-complete transcript is finalized
      // instead of left looking forever pending (the dashboard 미추출 bug).
      const lc = transcriptLifecycle(store, transcriptId, path, chunks, today);
      if (lc.status !== "pending") continue; // up-to-date or just finalized — nothing to emit
      for (const chunk of chunks) {
        if (lc.done(chunk.chunkId)) continue; // resume: skip already-processed chunks
        requests.push({
          ...buildConversationRequest(transcriptId, chunk, ""),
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
    if (emittedChunks > 0)
      console.error(
        `[enrich-conversation] cost: fulfilling these costs ≈ ${emittedChunks} LLM call(s) (1 per ~${maxChars}-char chunk) — conversation mining is the token-heavy path`,
      );
    store.setScanStatus({
      mode: "mined",
      op: "emit",
      at: new Date().toISOString(),
      detail: JSON.stringify({ emittedChunks, transcripts }),
    });
  } else if (mode === "scan") {
    // Auto pass: emit requests ONLY for transcripts not yet fully extracted. This mode
    // OWNS the transcript-level watermark lifecycle (ingest only stamps chunk state),
    // so completion is always decided with ONE set of chunk params — scan's own — and
    // never races ingest's. --limit caps the number of TRANSCRIPTS emitted per run (the
    // per-session cost cap), unlike --emit where it caps chunks. Output shape matches
    // --emit so the SAME --ingest consumes it. An empty/corrupt transcript is NOT
    // watermarked (a transiently-corrupt file must not be sealed as "done").
    const files = listTranscripts(archiveDir);
    const today = new Date().toISOString().slice(0, 10);
    const requests = [];
    let pending = 0; // transcripts needing extraction work
    let included = 0; // transcripts actually emitted (<= limit)
    let completed = 0; // transcripts found fully processed and watermarked done this run
    let upToDate = 0; // transcripts already watermarked done + unchanged
    let emittedChunks = 0;
    for (const path of files) {
      let pt, lc, chunks;
      try {
        pt = parseFile(path);
        if (pt.messages.length === 0) continue; // empty/unparseable: nothing to extract, do NOT seal
        if (isWorkerTranscript(pt.messages)) continue; // skip the extractor's own worker sessions (self-feed guard)
        chunks = chunkMessages(pt.messages, { maxChars, overlap });
        // Shared lifecycle (see transcriptLifecycle): up-to-date skip, untrusted-state
        // wipe (content/params/provenance), exact-set finalize, else in-progress
        // watermark — identical to what --emit now maintains.
        lc = transcriptLifecycle(store, pt.transcriptId, path, chunks, today);
      } catch {
        continue; // unreadable path — skip this scan, retry next (no watermark written)
      }
      if (lc.status === "up-to-date") {
        upToDate++;
        continue; // fully extracted and unchanged
      }
      if (lc.status === "finalized") {
        // Every chunk already processed (a resume that just completed, or a per-item
        // mine whose ingest predates the ingest-finalize) → watermark finalized; do
        // NOT re-emit or spend the --limit on it.
        completed++;
        continue;
      }
      // Not complete: an IN-PROGRESS watermark (hash + chunk sig) was recorded so a
      // later content/params change is detectable. Emit unprocessed chunks (resume),
      // subject to the per-run transcript cap.
      pending++;
      if (included >= limit) continue; // over the per-run cap — defer to a later run
      included++;
      for (const chunk of chunks) {
        if (lc.done(chunk.chunkId)) continue; // resume: skip already-processed chunks
        requests.push({
          ...buildConversationRequest(pt.transcriptId, chunk, ""),
          transcriptPath: path,
        });
        emittedChunks++;
      }
    }
    const payload = JSON.stringify(requests, null, 2);
    if (ioFile) writeFileSync(ioFile, payload);
    else process.stdout.write(payload + "\n");
    const deferred = pending - included;
    console.error(
      `[enrich-conversation] scan: ${emittedChunks} chunk request(s) from ${included} transcript(s)` +
        `${deferred > 0 ? `, ${deferred} deferred (limit ${limit})` : ""}; ${completed} completed, ${upToDate} up to date` +
        `${ioFile ? ` -> ${ioFile}` : ""}`,
    );
    if (emittedChunks > 0)
      console.error(
        `[enrich-conversation] cost: fulfilling these costs ≈ ${emittedChunks} LLM call(s) (1 per ~${maxChars}-char chunk) — conversation mining is the token-heavy path`,
      );
    store.setScanStatus({
      mode: "mined",
      op: "scan",
      at: new Date().toISOString(),
      detail: JSON.stringify({ emittedChunks, included, deferred, completed }),
    });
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
      if (mode === "confirm") {
        // C4 (writeback ON): also mirror the confirmed relation into its SOURCE
        // record's `ontos:` frontmatter — but ONLY when that source is a markdown
        // record (.md). Conversation-sourced relations point at a transcript
        // (.jsonl, no frontmatter) — writing a fence there would corrupt it, so
        // they confirm without source writeback (they persist in
        // conversation-confirmed.md below). dataRoot=dataDir bounds writes to data/
        // → covers operational AND hand-authored docs (the chosen scope).
        const p = store.getProposal(id);
        if (p && typeof p.evidencePath === "string" && p.evidencePath.endsWith(".md")) {
          const wb = confirmAndWriteback(store, id, date, { dataRoot: dataDir });
          did = wb.confirmed;
          if (wb.confirmed)
            console.error(`[enrich-conversation] writeback → ${wb.recordPath ?? "-"}: ${wb.writeback}`);
        } else {
          did = store.confirmProposal(id, date);
        }
      } else {
        did = store.rejectProposal(id, date);
      }
    } else {
      console.error(`[enrich-conversation] ${mode}: id not found: ${id}`);
      process.exit(2);
    }
    // Keep the durable ontos record current after any conversation confirm/reject — and ALSO on
    // a no-op. The index commit (above) and the record write are two steps: if the write failed
    // last time, the row is already confirmed, so a retry is a no-op that would otherwise never
    // reach the record. The write is an idempotent union, so repeating it is harmless.
    let recordErr = null;
    try {
      writeConversationRecord(store, recPath);
    } catch (e) {
      recordErr = e instanceof Error ? e.message : String(e);
    }
    console.error(`[enrich-conversation] ${mode} ${kind} ${id}: ${did ? "ok" : "no-op (already decided / guard refused)"}${recordErr ? "" : " · durable record current"}`);
    if (recordErr) {
      console.error(`[enrich-conversation] durable record NOT written: ${recordErr} — the index has the verdict; fix the file, then re-run this command (or --write-record)`);
      process.exit(3);
    }
  } else if (mode === "acquiesce" || mode === "correct") {
    // Trust/usage policy (2026-06): the user acquiesced to a derived fact (it earns
    // confidence over sessions) or corrected it (strong negative + contested). These
    // touch ONLY the proposal's trust state — never the trusted graph or a guard.
    const id = ioFile;
    const atISO = new Date().toISOString();
    const isObject = !!store.getObjectProposal(id);
    if (!isObject && !store.getProposal(id)) {
      console.error(`[enrich-conversation] ${mode}: id not found: ${id}`);
      process.exit(2);
    }
    const kind = isObject ? "object" : "relation";
    if (mode === "acquiesce") {
      const strength = strong ? "strong" : "weak";
      const r = isObject
        ? store.recordObjectAcquiescence(id, strength, atISO)
        : store.recordAcquiescence(id, strength, atISO);
      console.error(
        `[enrich-conversation] acquiesce ${kind} ${id} (${strength}): ${
          r ? `counted=${r.counted}, score=${r.score}, conversationUse=${r.conversationUse}` : "no-op (not found)"
        }`,
      );
    } else {
      const did = isObject ? store.recordObjectCorrection(id, atISO) : store.recordCorrection(id, atISO);
      console.error(
        `[enrich-conversation] correct ${kind} ${id}: ${did ? "ok (contested, score -5, acquiescence reset)" : "no-op (settled / not found)"}`,
      );
    }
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
    const touched = new Map(); // transcriptId → { parsedT, abs } for the finalize pass below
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
        { proposedAt: at, extractionRunId: runId, crossVendorEgress },
      );
      // No resolve override: the library default is the local extract-then-merge
      // ladder. (The old `resolveAlias(x) ?? x` override also mis-marked unknown
      // labels as RESOLVED — `?? x` returns non-null — which blocked later
      // re-resolution; dropped together with the catalog.)
      const report = ingestConversationProposals(
        store,
        { transcriptId: parsedT.transcriptId, transcriptPath: abs, messagesById, proposals },
        { proposedAt: at, extractionRunId: runId, crossVendorEgress },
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
      touched.set(parsedT.transcriptId, { parsedT, abs });
    }
    // Transcript-level completion (2026-07-13). Historically ONLY --scan stamped
    // extracted_at (blind stamping here could race a scan that chunked with other
    // params) — but that left a per-item driver's transcript (emit → mine → ingest)
    // showing "pending" until some unrelated later scan. Ingest may now finalize,
    // under guards that make the params race impossible:
    //   1. an IN-PROGRESS watermark exists whose chunk-params signature equals THIS
    //      invocation's (a lifecycle-aware emitter — scan or the pinned emit —
    //      recorded the hash + params it cut chunks from; positional chunk ids are
    //      only comparable under the same params — Codex 2026-07-13),
    //   2. its content hash equals the file's CURRENT hash (nothing changed mid-flight),
    //   3. re-chunking with THIS invocation's params reproduces EXACTLY the stored
    //      chunk-state ids, and every one is processed (no missing, no extras).
    // Any mismatch → left pending; the next --scan (lifecycle owner) decides.
    let finalized = 0;
    for (const { parsedT, abs } of touched.values()) {
      const wm = store.getTranscriptExtraction(parsedT.transcriptId);
      if (!wm || wm.extractedAt) continue; // no watermark / already done
      if (wm.chunkSig == null || wm.chunkSig !== chunkSig) continue; // params sig mismatch (guard 1)
      let hash;
      try {
        hash = sha256File(abs);
      } catch {
        continue;
      }
      if (wm.contentHash !== hash) continue; // changed mid-flight (guard 2)
      const ids = chunkMessages(parsedT.messages, { maxChars, overlap }).map((c) => c.chunkId);
      const states = new Map(store.chunkStatesFor(parsedT.transcriptId).map((s) => [s.chunkId, s.status || ""]));
      if (ids.length === 0 || states.size !== ids.length) continue; // extra/missing stored ids (guard 3)
      if (!ids.every((id) => (states.get(id) || "").startsWith("processed"))) continue; // incomplete
      store.markTranscriptExtracted({
        transcriptId: parsedT.transcriptId,
        contentHash: hash,
        proposalCount: ids.filter((id) => states.get(id) === "processed_with_candidates").length,
        extractorVersion: EXTRACTOR_VERSION,
        extractedAt: at,
        chunkSig,
      });
      finalized++;
    }
    console.error(
      `[enrich-conversation] ingest: ${accepted} accepted, ${rejected} rejected, ${skipped} skipped, across ${chunks} chunk(s)` +
        `${finalized > 0 ? `; ${finalized} transcript(s) completed` : ""}; run ${runId}`,
    );
  }
  console.error(`[enrich-conversation] db: ${store.dbPath}`);
} finally {
  store.close();
}
