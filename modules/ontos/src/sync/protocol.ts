/**
 * Extraction sync — write protocols (design §3 request identity, §5 verdict outbox, §7
 * serialisation, §15.3). Core APIs only; the CLI wiring is a later step.
 *
 * Serialisation uses the ontos SQLite database's own WRITE lock (`BEGIN IMMEDIATE` + busy
 * timeout, see `OntosStore.writeTransaction`) — not a lock file. The OS releases it when a
 * holder dies, so there is no stale-lock reclaim (whose check-then-unlink races could not be
 * closed for a file lock).
 */

import type { IssuedRequestRow, OntosStore } from "../sqlite/store.js";
import type { ObjectType, RelationType } from "../types.js";
import { domainRangeViolated } from "../enrich/domain-range.js";
import { requestHash } from "./hashes.js";
import { resolveSourcePath, writeVerdictEvent } from "./io.js";
import { readFileSync } from "node:fs";
import { reconcileSynced, type ReconcileOptions, type ReconcileResult } from "./reconcile.js";
import { buildSettlementSnapshot } from "./snapshot.js";
import type { TargetKind, VerdictEvent, VerdictKind } from "./types.js";

// ── request identity (§3) ────────────────────────────────────────────────────

/** Persist an emitted request (call at emit time). */
export function recordIssuedRequest(store: OntosStore, row: IssuedRequestRow): void {
  store.recordIssuedRequest(row);
}

/**
 * Is a worker reply for `requestId` still ingestible? The CORE re-derives the request: it
 * reads the CURRENT source named by the issued request (`source_key`, resolved with the §17
 * symlink/containment rules), hands its text to the caller's `buildRequest` (which must
 * rebuild the whole request exactly as emit did — record body + deterministic output, or the
 * (the builder ALSO returns the current source hash in the issued definition)
 * transcript chunk under the policy — with paths as data keys), hashes the result and
 * compares it with the hash recorded at emit. A caller therefore cannot pass a stale request
 * or hash by mistake. On failure the caller writes NOTHING (index lost ⇒ unknown id ⇒ safe
 * re-extract; source changed or gone ⇒ stale reply).
 */
export function checkReply(
  store: OntosStore,
  dataDir: string,
  requestId: string,
  buildRequest: (currentSourceText: string, issued: IssuedRequestRow) => { readonly request: unknown; readonly bodyHash: string },
):
  | { ok: true; request: IssuedRequestRow }
  | { ok: false; reason: "unknown-request" | "source-missing" | "source-changed" | "request-changed" } {
  const issued = store.getIssuedRequest(requestId);
  if (!issued) return { ok: false, reason: "unknown-request" };
  const path = resolveSourcePath(dataDir, issued.sourceKey);
  let text: string;
  try {
    if (path === null) throw new Error("absent");
    text = readFileSync(path, "utf8");
  } catch {
    return { ok: false, reason: "source-missing" };
  }
  const built = buildRequest(text, issued);
  // The SOURCE revision must still be the one the request was issued for (records: the
  // recordInputHash; transcripts: the LF bodyHash) — a stale reply must never be stamped as a
  // newer revision's result (Codex D/E review #1).
  if (built.bodyHash !== issued.bodyHash) return { ok: false, reason: "source-changed" };
  if (requestHash(built.request) !== issued.requestHash) return { ok: false, reason: "request-changed" };
  return { ok: true, request: issued };
}

// ── verdict precheck + outbox (§5) ───────────────────────────────────────────

export interface VerdictRequest {
  readonly kind: VerdictKind;
  readonly target: { readonly kind: TargetKind; readonly id: string };
  readonly at: string;
  readonly machineId: string;
  readonly strong?: boolean;
  readonly sessionId?: string | null;
}

/**
 * §10: a verdict is LOCAL only for a sensitive local-only proposal; everything else
 * (including a non-sensitive local-only one) is a normal shared event.
 */
export function verdictIsLocal(store: OntosStore, target: { kind: TargetKind; id: string }): boolean {
  const f = store.proposalSyncFlags(target.kind, target.id);
  return !!f && f.localOnly && f.sensitiveLocal;
}

/**
 * §5 step 1 — read-only precheck against the CURRENT projection with the rules the guarded
 * store APIs use: the target exists and is unsettled; for a relation confirm both endpoints
 * exist (for a SHARED verdict: in the shared projection — deterministic or projection-owned)
 * and domain/range holds against their STORED types. A refusal means: write nothing.
 */
export function precheckVerdict(
  store: OntosStore,
  req: Pick<VerdictRequest, "kind" | "target">,
  opts: { readonly local?: boolean } = {},
): { ok: true } | { ok: false; reason: string } {
  const row = req.target.kind === "relation" ? store.getProposal(req.target.id) : store.getObjectProposal(req.target.id);
  if (!row) return { ok: false, reason: "target-missing" };
  if (row.confirmed || row.rejectedAt) return { ok: false, reason: "target-settled" };
  if (req.kind === "confirm" && req.target.kind === "relation") {
    const p = store.getProposal(req.target.id)!;
    const src = store.objectOrigin(p.sourceId);
    const tgt = store.objectOrigin(p.targetId);
    if (!src || !tgt) return { ok: false, reason: "endpoint-missing" };
    const shared = new Set(["deterministic", "projection"]);
    if (!opts.local && (!shared.has(src.origin) || !shared.has(tgt.origin))) {
      return { ok: false, reason: "endpoint-not-in-shared-projection" };
    }
    if (domainRangeViolated(p.rel as RelationType, src.type as ObjectType, tgt.type as ObjectType)) {
      return { ok: false, reason: "domain-range" };
    }
  }
  return { ok: true };
}

export type CheckedVerdictResult =
  | { readonly written: false; readonly reason: string }
  | {
      readonly written: true;
      readonly event: VerdictEvent;
      readonly path: string;
      readonly local: boolean;
      readonly reconcile: ReconcileResult;
    };

/**
 * The verdict outbox (§5, §15.3): ONE `BEGIN IMMEDIATE` transaction (the database write
 * lock — a second process waits up to the busy timeout) runs reconcile → precheck →
 * exclusive event write (the file IS the commit) → reconcile; both reconciles are nested
 * savepoints. A refused precheck writes no file. If the transaction rolls back after the
 * file was written, the file stays — by design: the next reconcile applies it (§5).
 */
export function writeVerdictChecked(
  store: OntosStore,
  dataDir: string,
  req: VerdictRequest,
  reconcileOpts: ReconcileOptions,
): CheckedVerdictResult {
  return store.writeTransaction((): CheckedVerdictResult => {
    const before = reconcileSynced(store, dataDir, reconcileOpts);
    if (!before.committed) return { written: false, reason: "reconcile-not-committed" };
    const local = verdictIsLocal(store, req.target);
    const pre = precheckVerdict(store, req, { local });
    if (!pre.ok) return { written: false, reason: pre.reason };
    const snapshot =
      req.kind === "confirm" || req.kind === "reject"
        ? buildSettlementSnapshot(store, req.target.kind, req.target.id, dataDir)
        : undefined;
    if ((req.kind === "confirm" || req.kind === "reject") && !snapshot) return { written: false, reason: "target-missing" };
    const w = writeVerdictEvent(
      dataDir,
      {
        schema: "ontos-verdict/2",
        kind: req.kind,
        target: { kind: req.target.kind, id: req.target.id },
        at: req.at,
        machineId: req.machineId,
        ...(req.kind === "acquiesce" ? { strong: !!req.strong } : {}),
        ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
        ...(snapshot ? { snapshot } : {}),
      },
      { local },
    );
    const after = reconcileSynced(store, dataDir, reconcileOpts);
    return { written: true, event: w.value, path: w.path, local, reconcile: after };
  });
}
