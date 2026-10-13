#!/usr/bin/env node
// Agent-mediated LLM enrichment (Phase 1 §4 step 3) — the thin I/O wrapper over
// the pure enrich layer. ontos has no LLM of its own: this EMITs extraction
// requests for the running agent to fulfil, then INGESTs the JSON the agent
// returns (validated → tiered → stored as PROPOSALS, never into the trusted graph).
//
// Two-step, agent in the middle:
//   1. enrich-ontos --emit requests.json     # ontos -> agent : what to extract
//   2. (the agent reads requests.json, does the extraction + self/cross-check,
//       writes proposals.json: [{ recordPath, proposals: [RawProposal...] }])
//   3. enrich-ontos --ingest proposals.json  # agent -> ontos : store proposals
//
// Read-only on your markdown in BOTH steps; writes only the sqlite index (ingest).
// Usage: enrich-ontos [--data-dir <dir>] [--db <path>]
//                     (--emit [file] [--category <c>[,c…]] [--days N] [--limit N] [--record <path>] [--force]
//                      | --ingest <file> | --gc)
//   --category  restrict sources: worklog | decision | memory (repeatable or comma-separated)
//   --days N    only records dated within the last N calendar days incl. today (frontmatter date → filename → mtime)
//   --limit N   cap emitted requests, NEWEST first (the "mine the recent week" proposal shape)
//   --record    restrict to specific record path(s) (repeatable) — the dashboard's per-item button
//   --force     bypass the live-extraction-run soft gate on --emit
//   --sync-export-local  migrate this machine's legacy state to sync files (design §11; idempotent)
//   --sync-status        sync counts, migration preview, pending conflicts
// With `.agent/vortex.json → ontos.sync.enabled: true` every mode runs through scripts/sync-mode.mjs.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { OntosStore } from "../dist/sqlite/index.js";
import { crossVendorEgressFromConfig } from "../dist/index.js";
import { extractDeterministic } from "../dist/extract/index.js";
import {
  buildEnrichmentRequest,
  needsEnrichment,
  extractionHash,
  ingestProposals,
  listEnrichableRecords,
  recordDate,
  localToday,
  readExtractionRun,
} from "../dist/enrich/index.js";
import { parseFrontmatter } from "../dist/internal/frontmatter.js";
import { resolveInstanceDataDir } from "./instance-root.mjs";
import { syncEnabledFromConfig } from "../dist/config.js";

const VALID_CATEGORIES = new Set(["worklog", "decision", "memory"]);
const args = process.argv.slice(2);
// Default: the enclosing instance, not the cwd (see instance-root.mjs).
// An explicit --data-dir below still overrides it.
let dataDir = resolveInstanceDataDir(resolve(process.cwd(), "data"));
let dbPath = null;
let mode = null; // "emit" | "ingest"
let ioFile = null;
let crossVendorEgress = false; // --cross-vendor-egress: honor cross-model verdicts (privacy opt-in)
let categories = []; // empty = all
let days = null; // recency window (emit)
let limit = null; // request cap (emit)
let targetRecords = []; // explicit record targets (emit) — per-item extraction
let force = false; // bypass the live-run soft gate (emit)
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--data-dir" && args[i + 1]) dataDir = resolve(args[++i]);
  else if (a === "--db" && args[i + 1]) dbPath = resolve(args[++i]);
  else if (a === "--cross-vendor-egress") crossVendorEgress = true;
  else if (a === "--record" && args[i + 1]) targetRecords.push(resolve(args[++i]));
  else if (a === "--force") force = true;
  else if (a === "--category" && args[i + 1]) {
    for (const c of args[++i].split(",").map((s) => s.trim()).filter(Boolean)) {
      if (!VALID_CATEGORIES.has(c)) {
        console.error(`[enrich-ontos] unknown --category "${c}" (known: worklog, decision, memory)`);
        process.exit(2);
      }
      categories.push(c);
    }
  } else if (a === "--days" && args[i + 1]) {
    days = Number(args[++i]);
    if (!Number.isFinite(days) || days <= 0) {
      console.error(`[enrich-ontos] --days expects a positive number`);
      process.exit(2);
    }
  } else if (a === "--limit" && args[i + 1]) {
    limit = Number(args[++i]);
    if (!Number.isInteger(limit) || limit <= 0) {
      console.error(`[enrich-ontos] --limit expects a positive integer`);
      process.exit(2);
    }
  } else if (a === "--emit") {
    mode = "emit";
    if (args[i + 1] && !args[i + 1].startsWith("--")) ioFile = resolve(args[++i]);
  } else if (a === "--ingest" && args[i + 1]) {
    mode = "ingest";
    ioFile = resolve(args[++i]);
  } else if (a === "--gc") {
    mode = "gc";
  } else if (a === "--sync-export-local") {
    mode = "sync-export-local";
  } else if (a === "--sync-status") {
    mode = "sync-status";
  }
}
// Set-once opt-in via config (fail-closed); the flag still forces it. See enrich-conversation.
crossVendorEgress = crossVendorEgress || crossVendorEgressFromConfig(dataDir);
if (!dbPath) dbPath = join(dataDir, "_indexes", "ontos.sqlite");
if (!mode) {
  console.error(
    "usage: enrich-ontos [--data-dir <dir>] [--db <path>] [--cross-vendor-egress] " +
      "(--emit [file] [--category <c>[,c…]] [--days N] [--limit N] [--record <path>]… [--force] | --ingest <file> | --gc)",
  );
  process.exit(2);
}

categories = [...new Set(categories)]; // dedupe repeated --category values (diagnostics stay clean)

// Soft single-process gate (Codex R1 #1, moved BEFORE the store opens per R2 #3): a live
// extraction batch (fresh run marker + live pid) means another driver is mid-flight —
// refuse to emit a second batch unless --force. Advisory by design: a stale/dead marker
// reads as "not running", so this can never wedge permanently.
if (mode === "emit" && !force) {
  const live = readExtractionRun(dataDir);
  if (live) {
    console.error(
      `[enrich-ontos] an extraction run is already live (${live.kind}${live.pid ? ` pid=${live.pid}` : ""}, ` +
        `heartbeat ${live.updatedAt}) — not emitting a second batch. Re-run with --force to override.`,
    );
    process.exit(3);
  }
}

// EXTRACTION SYNC (opt-in: ontos.sync.enabled === true) — delegate every mode to the sync command
// layer; the migration/status modes run either way. With sync off this block is skipped entirely
// and the legacy path below runs unchanged.
const syncEnabled = syncEnabledFromConfig(dataDir);
if (syncEnabled || mode === "sync-export-local" || mode === "sync-status") {
  const { runEnrichOntosSync } = await import("./sync-mode.mjs");
  process.exit(
    runEnrichOntosSync({ mode, dataDir, dbPath, ioFile, crossVendorEgress, categories, days, limit, targetRecords, enabled: syncEnabled }),
  );
}

// Sources: the canonical enrichable-record walk lives in dist/enrich (status.ts) so the
// session report, the dashboard, and this CLI count the SAME set of files.
function* records() {
  for (const { path, category } of listEnrichableRecords(dataDir, categories)) {
    const { frontmatter, body } = parseFrontmatter(readFileSync(path, "utf8"));
    yield { path, category, frontmatter, body };
  }
}

const store = new OntosStore(dbPath);
try {
  if (mode === "emit") {
    // Collect pending records first (with their best-effort date), THEN scope:
    // --record pins exact targets (dashboard per-item button), --days keeps only
    // the recent window, --limit caps NEWEST-first — the shape of the session-
    // report proposal ("mine the recent week's worklogs").
    const wantPaths = targetRecords.length > 0 ? new Set(targetRecords) : null;
    const pending = [];
    let scanned = 0;
    for (const rec of records()) {
      scanned++;
      if (wantPaths && !wantPaths.has(resolve(rec.path))) continue;
      if (!needsEnrichment(store, rec)) continue; // unchanged since last enrichment
      pending.push({ rec, date: recordDate(rec.path, rec.frontmatter) });
    }
    let scoped = pending;
    if (days != null) {
      // last N CALENDAR days including today (N dates, not N+1 — Codex R1 #4),
      // in LOCAL time — record dates are local calendar dates (Codex R2 #1)
      const cutoff = localToday(new Date(Date.now() - (days - 1) * 86400000));
      scoped = scoped.filter((p) => p.date != null && p.date >= cutoff);
    }
    // Deterministic order: newest date first, ties by path (undated sorts last).
    scoped.sort((a, b) => {
      if (a.date !== b.date) return a.date == null ? 1 : b.date == null ? -1 : a.date < b.date ? 1 : -1;
      return a.rec.path < b.rec.path ? -1 : a.rec.path > b.rec.path ? 1 : 0;
    });
    const capped = limit != null ? scoped.slice(0, limit) : scoped;
    const requests = capped.map(({ rec }) => buildEnrichmentRequest(rec, extractDeterministic(rec)));
    const payload = JSON.stringify(requests, null, 2);
    if (ioFile) writeFileSync(ioFile, payload);
    else process.stdout.write(payload + "\n");
    const scopeNote =
      (categories.length ? ` [category: ${categories.join(",")}]` : "") +
      (days != null ? ` [days: ${days}]` : "") +
      (limit != null ? ` [limit: ${limit}]` : "");
    console.error(
      `[enrich-ontos] emit: ${requests.length} record(s) need enrichment` +
        `${scoped.length !== pending.length || capped.length !== scoped.length ? ` (${pending.length} pending total)` : ""}` +
        ` (of ${scanned} scanned)${scopeNote}${ioFile ? ` -> ${ioFile}` : ""}`,
    );
  } else if (mode === "gc") {
    // Reconcile: drop enrichment_state + UNCONFIRMED proposals whose source record
    // vanished (rename/delete). Liveness is an fs check here (the store is pure
    // sqlite); confirmed/rejected proposals are human decisions and are kept.
    const dead = (p) => !existsSync(resolve(p));
    let states = 0;
    for (const rp of store.allEnrichmentPaths()) {
      if (dead(rp) && store.deleteEnrichmentState(rp)) states++;
    }
    let props = 0;
    for (const ev of store.pendingProposalEvidencePaths()) {
      if (dead(ev)) props += store.dropPendingProposalsByEvidence(ev);
    }
    console.error(`[enrich-ontos] gc: dropped ${states} stale enrichment_state, ${props} orphaned proposal(s)`);
  } else {
    // ingest: [{ recordPath, proposals: [RawProposal...] }]
    const parsed = JSON.parse(readFileSync(ioFile, "utf8"));
    if (!Array.isArray(parsed)) {
      console.error("[enrich-ontos] ingest: expected a top-level JSON array of { recordPath, proposals }");
      process.exit(2);
    }
    const at = new Date().toISOString().slice(0, 10);
    const dataRoot = resolve(dataDir);
    let accepted = 0;
    let rejected = 0;
    let records_ = 0;
    let skipped = 0;
    for (const item of parsed) {
      const recordPath = item?.recordPath;
      // Malformed shape (no path, or proposals not an array) -> skip; do NOT stamp
      // state, or a bad agent reply would suppress future --emit for that record.
      if (typeof recordPath !== "string" || !Array.isArray(item?.proposals)) {
        skipped++;
        continue;
      }
      // Bound the path to the data dir: the agent only ever echoes back a path ontos
      // emitted, so anything outside scope is malformed/hostile — refuse to read it
      // (defense against path traversal, even though we only hash the content).
      const abs = resolve(recordPath);
      if (abs !== dataRoot && !abs.startsWith(dataRoot + sep)) {
        skipped++;
        continue;
      }
      // Re-read the record to compute its current extraction hash (the change-detection
      // stamp), so a later text edit re-emits it. Read-only. Unreadable -> skip (do not
      // ingest proposals for a record we cannot verify, and do not stamp).
      let hash;
      try {
        const { body } = parseFrontmatter(readFileSync(abs, "utf8"));
        hash = extractionHash({ body });
      } catch {
        skipped++;
        continue;
      }
      records_++;
      // Anchor each proposal's evidence to the record's ABSOLUTE path (all proposals
      // in this item come from this record). A raw/relative evidencePath would make
      // GC's existsSync(resolve(...)) cwd-dependent and mis-classify orphans; the
      // specific quote is preserved in evidenceSpan (Codex review).
      const proposals = item.proposals.map((p) => ({ ...p, evidencePath: abs }));
      const report = ingestProposals(store, proposals, { sourceRecordHash: hash, proposedAt: at, crossVendorEgress });
      accepted += report.accepted;
      rejected += report.rejected.length;
      // Stamp the change-detection state when something was captured, OR when the
      // CALLER affirms the worker reviewed the record and cleanly found nothing
      // (`reviewedEmpty: true` with zero proposals — the runner sets it only for a
      // well-formed NONE reply). This closes the "record with genuinely no
      // extractable facts re-emits every run, forever pending" gap (2026-07-08;
      // same principle as conversation_extraction_state's reviewed-but-empty row).
      // An empty/all-rejected reply WITHOUT that affirmation still does NOT stamp —
      // a failed/garbage agent run must not suppress future --emit (Codex round 2).
      const reviewedEmpty = item.reviewedEmpty === true && proposals.length === 0;
      if (report.accepted > 0 || reviewedEmpty) store.setExtractionState(abs, hash, at);
    }
    console.error(
      `[enrich-ontos] ingest: ${accepted} accepted, ${rejected} rejected, ${skipped} skipped, across ${records_} record(s)`,
    );
  }
  console.error(`[enrich-ontos] db: ${store.dbPath}`);
} finally {
  store.close();
}
