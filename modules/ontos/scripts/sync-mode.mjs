// Extraction-sync mode for the ontos CLIs (design docs/ontos-extraction-sync-design.md).
// The CLIs call into this module ONLY when `.agent/vortex.json → ontos.sync.enabled === true`
// (or for the migration/status modes, which work either way). With sync off, nothing here runs
// and every CLI keeps its legacy behaviour byte-for-byte.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { OntosStore } from "../dist/sqlite/index.js";
import {
  conflictLines,
  exportLocalForSyncLocked,
  loadSyncPolicy,
  machineIdFor,
  reconcileOptionsFor,
  reconcileSynced,
  SyncNotCommittedError,
  syncEmitChunks,
  syncEmitRecords,
  syncIngestChunks,
  syncIngestRecords,
  syncReconcile,
  syncReconcileRaw,
  syncStatusOf,
  syncVerdict,
  takeNewConflicts,
  writeLastReconcile,
} from "../dist/sync/index.js";

function context(dataDir, dbPath, crossVendorEgress) {
  const policy = loadSyncPolicy(); // fails loudly on an unreadable/malformed policy file
  const store = new OntosStore(dbPath);
  return { store, dataDir, policy, machineId: machineIdFor(dataDir), crossVendorEgress: !!crossVendorEgress };
}

/** Run a sync command; a projection that did not commit aborts it with a clear error (exit 1). */
function guarded(tag, fn) {
  try {
    return fn();
  } catch (e) {
    if (e instanceof SyncNotCommittedError) {
      console.error(`[${tag}] ERROR: ${e.message}`);
      return 1;
    }
    throw e;
  }
}

function printConflicts(tag, r) {
  for (const l of conflictLines(r)) console.error(`[${tag}] ⚠ ${l}`);
}

function printSkips(tag, m) {
  for (const [reason, count] of Object.entries(m.skippedByReason ?? {}).sort((a, b) => b[1] - a[1])) {
    console.error(`[${tag}]   skipped ${count}: ${reason}`);
  }
  if (m.skipped.length > 0) console.error(`[${tag}]   full list: data/ontos/local/migration-skipped.json`);
}

function printMigration(tag, r) {
  if (r?.backupPath) console.error(`[${tag}] first sync reconcile: legacy index backed up to ${r.backupPath}`);
  if (r?.migration) {
    const m = r.migration;
    console.error(
      `[${tag}] first sync reconcile: exported this machine's legacy state first — ${m.sharedEvents} shared + ${m.localEvents} local verdict event(s), ` +
        `legacy.json ${m.legacyOccurrences} occurrence(s) / ${m.legacyRecordWatermarks + m.legacyTranscriptWatermarks} watermark(s); ${m.skipped.length} skipped in total`,
    );
    printSkips(tag, m);
  }
}

/** Returns the exit code: 1 when the trailing reconcile did not commit (artifacts are on disk). */
function printIngest(tag, unit, sum) {
  console.error(
    `[${tag}] ingest (sync): ${sum.accepted} accepted (${sum.withheld} withheld → local only), ${sum.rejected} rejected, ` +
      `${sum.skipped} skipped, ${sum.refused.length} refused; ${sum.completed} ${unit}(s) completed → ${sum.artifacts.length} artifact file(s)`,
  );
  for (const r of sum.refused) console.error(`[${tag}]   refused ${r.requestId ?? "(no request_id)"}: ${r.reason} — nothing written`);
  printConflicts(tag, sum.reconcile);
  if (sum.reconcile && !sum.reconcile.committed) {
    console.error(`[${tag}] ERROR: the reconcile after ingest did not commit — the artifact files are written and the next reconcile applies them.`);
    return 1;
  }
  return 0;
}

function readItems(tag, ioFile, shape) {
  const parsed = JSON.parse(readFileSync(ioFile, "utf8"));
  if (!Array.isArray(parsed)) {
    console.error(`[${tag}] ingest: expected a top-level JSON array of ${shape}`);
    process.exit(2);
  }
  return parsed;
}

function writePayload(ioFile, requests) {
  const payload = JSON.stringify(requests, null, 2);
  if (ioFile) writeFileSync(ioFile, payload);
  else process.stdout.write(payload + "\n");
}

function printStatus(tag, enabled, s) {
  const lines = [
    `sync: ${enabled ? "ENABLED" : "disabled"} (.agent/vortex.json → ontos.sync.enabled)`,
    `shared files: ${s.sharedArtifacts} artifact(s), ${s.sharedVerdicts} verdict event(s)${s.rejectedFiles ? ` · ${s.rejectedFiles} rejected file(s)` : ""}`,
    `local files:  ${s.localArtifacts} artifact(s), ${s.localVerdicts} verdict event(s) (${s.legacyLocalVerdicts} migrated legacy local verdict(s))`,
    `projection:   ${s.projectedAt ? `${s.sharedProposals} shared / ${s.localProposals} local-only pending proposal(s), as of ${s.projectedAt}` : "none yet (sync reconcile never ran on this index)"}`,
    `one-time re-extraction estimate for another machine: ${s.reextractEstimate} source(s) done here only by a legacy watermark`,
    `pending conflicts (last projection): ${s.conflicts.length}`,
  ];
  for (const l of lines) console.log(`[${tag}] ${l}`);
  for (const c of s.conflicts) console.log(`[${tag}]   ${c.targetKind} ${c.targetId}: ${c.winner} stands over ${c.losers.join(", ")}`);
}

/**
 * `--sync-status`: STRICTLY READ-ONLY in every mode — no reconcile, no index creation (an absent
 * index is reported as such), no machine id, no writes. Reads the last projection.
 */
function runSyncStatus(o) {
  let store = null;
  if (existsSync(o.dbPath)) {
    try {
      store = OntosStore.openReadonly(o.dbPath);
    } catch {
      store = null; // unreadable/locked — files-only status
    }
  }
  try {
    let pol = null;
    try {
      pol = loadSyncPolicy();
    } catch {
      pol = null; // status stays read-only and informative even with a broken policy
    }
    printStatus("enrich-ontos", o.enabled, syncStatusOf(store, o.dataDir, pol?.chunk, pol?.compatibleProfiles));
    return 0;
  } finally {
    store?.close();
  }
}

/**
 * The line for a WRITTEN verdict event. "applied" only when the trailing reconcile committed;
 * otherwise the event is durable but not yet in the projection (Codex D/E r2 #4).
 */
export function verdictWrittenMessage(mode, targetKind, id, res) {
  const applied = res.reconcile?.committed === true;
  return (
    `${mode} ${targetKind} ${id}: ${res.local ? "LOCAL" : "shared"} verdict event ${res.event.eventId} — ` +
    (applied ? "recorded and applied" : "recorded (durable); NOT yet applied — will apply on the next reconcile")
  );
}

/** enrich-ontos in sync mode (and the two migration/status modes, which ignore the flag). */
export function runEnrichOntosSync(o) {
  const tag = "enrich-ontos";
  if (o.mode === "sync-status") return runSyncStatus(o);
  const ctx = context(o.dataDir, o.dbPath, o.crossVendorEgress);
  try {
    return guarded(tag, () => {
      if (o.mode === "sync-export-local") {
        let r;
        try {
          r = exportLocalForSyncLocked(ctx.store, o.dataDir, ctx.policy, ctx.machineId);
        } catch (e) {
          console.error(`[${tag}] ERROR: sync-export-local failed: ${e?.message ?? e}`);
          console.error(`[${tag}] note: verdict events written before the failure stay on disk — they are content-addressed and harmless on retry.`);
          return 1;
        }
        if (r.refused) {
          console.error(`[${tag}] sync-export-local: already migrated — ${r.refused}; nothing written`);
          return 0;
        }
        console.error(
          `[${tag}] sync-export-local: ${r.sharedEvents} shared + ${r.localEvents} local verdict event(s) written (${r.alreadyPresent} already present); ` +
            `legacy.json: ${r.legacyOccurrences} unsettled occurrence(s), ${r.legacyRecordWatermarks} record + ${r.legacyTranscriptWatermarks} transcript watermark(s)` +
            `${r.legacyFileWritten ? " (updated)" : " (unchanged)"}; ${r.skipped.length} skipped in total`,
        );
        printSkips(tag, r);
        if (o.enabled) printConflicts(tag, syncReconcile(ctx));
        return 0;
      }
      if (o.mode === "gc") {
        console.error(`[${tag}] --gc is disabled in sync mode — every reconcile already purges proposals whose source changed or vanished (design §7).`);
        return 0;
      }
      if (o.mode === "emit") {
        const r = syncEmitRecords(ctx, { categories: o.categories, days: o.days, limit: o.limit, targetRecords: o.targetRecords });
        writePayload(o.ioFile, r.requests);
        console.error(
          `[${tag}] emit (sync): ${r.requests.length} record(s) need enrichment (${r.pending} pending in the projection, of ${r.scanned} scanned)` +
            `${o.ioFile ? ` -> ${o.ioFile}` : ""}`,
        );
        return 0;
      }
      // ingest
      const items = readItems(tag, o.ioFile, "{ request_id, recordPath, proposals }");
      return printIngest(tag, "record", syncIngestRecords(ctx, items));
    });
  } finally {
    ctx.store.close();
  }
}

/** enrich-conversation in sync mode. */
export function runEnrichConversationSync(o) {
  const tag = "enrich-conversation";
  if (o.mode === "write-record") {
    console.error(`[${tag}] --write-record is disabled in sync mode — confirmed knowledge is durable as verdict events under data/ontos/sync/ (design §8).`);
    return 0;
  }
  const ctx = context(o.dataDir, o.dbPath, o.crossVendorEgress);
  try {
    return guarded(tag, () => {
      if (o.mode === "emit" || o.mode === "scan") {
        if (o.maxChars !== ctx.policy.chunk.maxChars || o.overlap !== ctx.policy.chunk.overlap) {
          console.error(`[${tag}] sync mode chunks with the POLICY (${ctx.policy.chunkSig}), not --max-chars/--overlap (design §3).`);
        }
        const r = syncEmitChunks(ctx, { mode: o.mode, files: o.files, limit: o.limit, isWorker: o.isWorker });
        writePayload(o.ioFile, r.requests);
        console.error(
          `[${tag}] ${o.mode} (sync): ${r.emittedChunks} chunk request(s) from ${o.mode === "scan" ? r.included : r.transcripts} transcript(s)` +
            `${r.deferred > 0 ? `, ${r.deferred} deferred (limit ${o.limit})` : ""}; ${r.upToDate} up to date` +
            `${r.outside ? `; ${r.outside} outside the data dir (not syncable, skipped)` : ""}${o.ioFile ? ` -> ${o.ioFile}` : ""}`,
        );
        ctx.store.setScanStatus({ mode: "mined", op: o.mode, at: new Date().toISOString(), detail: JSON.stringify({ emittedChunks: r.emittedChunks, sync: true }) });
        return 0;
      }
      if (o.mode === "review") {
        printConflicts(tag, syncReconcile(ctx));
        const objs = ctx.store.listObjectProposals();
        const rels = ctx.store.listProposals().filter((p) => !p.confirmed && !p.rejectedAt);
        console.error(`[${tag}] review: ${objs.length} object + ${rels.length} relation proposal(s) pending`);
        for (const x of objs) console.log(`OBJ  [${x.trust}] ${x.objId}  "${x.label}"`);
        for (const x of rels) console.log(`REL  [${x.trust}] ${x.relId}  ${x.sourceId} ${x.rel} ${x.targetId}`);
        return 0;
      }
      if (o.mode === "confirm" || o.mode === "reject" || o.mode === "acquiesce" || o.mode === "correct") {
        const v = syncVerdict(ctx, o.mode, o.id, { strong: o.strong });
        if (!v.found) {
          console.error(`[${tag}] ${o.mode}: id not found: ${o.id}`);
          return 2;
        }
        const res = v.result;
        if (res.written) {
          console.error(`[${tag}] ${verdictWrittenMessage(o.mode, v.targetKind, o.id, res)}`);
          printConflicts(tag, res.reconcile);
        } else {
          console.error(`[${tag}] ${o.mode} ${v.targetKind} ${o.id}: no-op (${res.reason}) — nothing written`);
          if (res.reason === "reconcile-not-committed") return 1;
        }
        return 0;
      }
      const items = readItems(tag, o.ioFile, "{ request_id, transcriptPath, chunkId, proposals, objects }");
      return printIngest(tag, "chunk", syncIngestChunks(ctx, items));
    });
  } finally {
    ctx.store.close();
  }
}

/**
 * rebuild-ontos in sync mode: the FULL reconcile (deterministic rebuild + reset + replay, §7).
 * The FIRST one on a legacy index exports the legacy state before any reset (or aborts without
 * resetting). Its outcome is recorded under data/ontos/local/ for the session-start warnings.
 */
export function runRebuildSync(o) {
  const policy = loadSyncPolicy();
  const store = new OntosStore(o.dbPath);
  try {
    const r = reconcileSynced(store, o.dataDir, reconcileOptionsFor(policy, { machineId: machineIdFor(o.dataDir), fullVerify: o.fullVerify === true }));
    writeLastReconcile(o.dataDir, r);
    printMigration("rebuild-ontos", r);
    if (r.idCollisions?.length) {
      console.error(`[rebuild-ontos] ABORTED — ${r.idCollisions.length} id collision(s); nothing was written.`);
      for (const c of r.idCollisions.slice(0, 10)) console.error(`  ${c.key}\n    ${c.first}\n    ${c.second}`);
      return 1;
    }
    if (r.migrationError) {
      console.error(`[rebuild-ontos] ERROR: legacy export failed (${r.migrationError}) — reconcile ABORTED, nothing was reset.`);
      console.error("[rebuild-ontos] note: verdict events written before the failure stay on disk — they are content-addressed and harmless on retry.");
      return 1;
    }
    const c = store.counts();
    console.log(
      `[rebuild-ontos] sync reconcile${r.fullVerify ? " (full source verify)" : ""}: ${r.committed ? "committed" : "NOT committed (inputs kept changing)"} — objects=${c.objects} relations=${c.relations} ` +
        `pending-proposals=${c.proposals} rejected-files=${r.diagnostics.length} skipped-candidates=${r.skipped.length} deferred=${r.deferred.length} ` +
        `conflicts=${r.conflicts.length}`,
    );
    for (const d of r.diagnostics.slice(0, 20)) console.warn(`  [sync file rejected] ${d.file}: ${d.reason}`);
    for (const l of conflictLines(r)) console.warn(`  [${l}]`);
    console.log(`[rebuild-ontos] db: ${store.dbPath}`);
    return r.committed ? 0 : 1;
  } finally {
    store.close();
  }
}

export { takeNewConflicts, syncReconcileRaw };
