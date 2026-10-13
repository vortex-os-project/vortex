/**
 * Extraction sync — settlement snapshots (§5 + §15.1) and the shared-projection dump
 * (acceptance §13 item 4).
 */

import { join } from "node:path";
import type { OntosStore, ProjectedObjectProposalRow, ProjectedProposalRow } from "../sqlite/store.js";
import type { RelationType } from "../types.js";
import { canonicalJson, toDataKey, toStrictUtcOrNull, utcDate } from "./canonical.js";
import { legacyPathToKey } from "./io.js";
import type { ObjectSnapshot, RelationSnapshot, SnapshotTrustFields, TargetKind, VerdictEvent } from "./types.js";

/** Map a data-relative key back to this machine's absolute path (`/` keys → OS separators). */
export function keyToPath(dataDir: string, key: string): string {
  return join(dataDir, ...key.split("/"));
}

/**
 * Build the settlement snapshot of a proposal row as the reader sees it NOW (writer side of
 * a confirm/reject event). Every column a reader consults is captured (§15.1); the evidence
 * path becomes a data-relative key (or null when it lies outside `dataDir`). Returns null
 * when the proposal does not exist.
 */
export function buildSettlementSnapshot(
  store: OntosStore,
  kind: TargetKind,
  id: string,
  dataDir: string,
): RelationSnapshot | ObjectSnapshot | null {
  if (kind === "relation") {
    const p = store.getProposal(id);
    if (!p) return null;
    return {
      relId: p.relId,
      rel: p.rel,
      sourceId: p.sourceId,
      targetId: p.targetId,
      sourceResolved: p.sourceResolved,
      targetResolved: p.targetResolved,
      evidenceSummary: null,
      ...trustFields(p, dataDir),
    };
  }
  const o = store.getObjectProposal(id);
  if (!o) return null;
  return {
    id: o.objId,
    type: o.type,
    subtype: null,
    label: o.label,
    ...trustFields({ ...o, sourceRecordHash: null }, dataDir),
  };
}

/** Data key of a row's evidence path (legacy-tolerant; pseudo-paths stay null). */
function evidenceKeyOf(dataDir: string, p: string | null | undefined): string | null {
  return legacyPathToKey(dataDir, p);
}

function trustFields(
  p: {
    trust: SnapshotTrustFields["trust"];
    trustRank: number;
    verifiedBy: SnapshotTrustFields["verifiedBy"];
    confidence: number;
    evidenceKind?: SnapshotTrustFields["evidenceKind"];
    score?: number;
    contested?: boolean;
    conversationUse?: SnapshotTrustFields["conversationUse"];
    guardEligible?: boolean;
    sourceKind?: SnapshotTrustFields["sourceKind"];
    conversationTouched?: boolean;
    factType?: SnapshotTrustFields["factType"];
    derivedFrom?: string | null;
    acquiescenceCount?: number;
    lastAcquiescedAt?: string | null;
    proposedAt?: string | null;
    sourceFamily?: string | null;
    sourceRecordHash?: string | null;
    evidencePath?: string | null;
    evidenceSpan?: string | null;
    extractionRunId?: string | null;
  },
  dataDir: string,
): SnapshotTrustFields {
  return {
    trust: p.trust,
    trustRank: p.trustRank,
    verifiedBy: p.verifiedBy,
    confidence: p.confidence,
    evidenceKind: p.evidenceKind ?? "self",
    score: p.score ?? 0,
    contested: p.contested ?? false,
    conversationUse: p.conversationUse ?? "low",
    guardEligible: p.guardEligible ?? false,
    sourceKind: p.sourceKind ?? "record",
    conversationTouched: p.conversationTouched ?? false,
    factType: p.factType ?? null,
    derivedFrom: p.derivedFrom ?? null,
    acquiescenceCount: p.acquiescenceCount ?? 0,
    lastAcquiescedAt: toStrictUtcOrNull(p.lastAcquiescedAt),
    proposedAt: toStrictUtcOrNull(p.proposedAt),
    sourceFamily: p.sourceFamily ?? null,
    sourceRecordHash: p.sourceRecordHash ?? null,
    evidenceKey: evidenceKeyOf(dataDir, p.evidencePath),
    evidenceSpan: p.evidenceSpan ?? null,
    extractionRunId: p.extractionRunId ?? null,
  };
}

/** §6 settled row = the winning event's snapshot, verbatim (+ the settlement date). */
export function snapshotToRelationRow(
  ev: VerdictEvent,
  dataDir: string,
  flags: { localOnly: boolean; sensitiveLocal: boolean },
): ProjectedProposalRow {
  return relationRowFromSnapshot(ev.snapshot as RelationSnapshot, dataDir, ev, flags);
}

/**
 * A snapshot-shaped row as a projected relation proposal. `settlement` null = an UNSETTLED
 * row (a legacy local occurrence whose frozen trust is the starting point, §11.2).
 */
export function relationRowFromSnapshot(
  s: RelationSnapshot,
  dataDir: string,
  ev: Pick<VerdictEvent, "kind" | "at"> | null,
  flags: { localOnly: boolean; sensitiveLocal: boolean },
): ProjectedProposalRow {
  const date = ev ? utcDate(ev.at) : null;
  return {
    relId: s.relId,
    rel: s.rel as RelationType,
    sourceId: s.sourceId,
    targetId: s.targetId,
    sourceResolved: s.sourceResolved,
    targetResolved: s.targetResolved,
    confidence: s.confidence,
    evidencePath: s.evidenceKey ? keyToPath(dataDir, s.evidenceKey) : "",
    evidenceSpan: s.evidenceSpan,
    trust: s.trust,
    trustRank: s.trustRank,
    verifiedBy: s.verifiedBy,
    sourceRecordHash: s.sourceRecordHash,
    proposedAt: s.proposedAt,
    confirmed: ev?.kind === "confirm" ? date : null,
    rejectedAt: ev?.kind === "reject" ? date : null,
    sourceKind: s.sourceKind,
    sourceFamily: s.sourceFamily,
    extractionRunId: s.extractionRunId,
    evidenceKind: s.evidenceKind,
    conversationUse: s.conversationUse,
    guardEligible: ev?.kind === "reject" ? false : s.guardEligible,
    conversationTouched: s.conversationTouched,
    contested: s.contested,
    score: s.score,
    acquiescenceCount: s.acquiescenceCount,
    lastAcquiescedAt: s.lastAcquiescedAt,
    factType: s.factType,
    derivedFrom: s.derivedFrom,
    localOnly: flags.localOnly,
    sensitiveLocal: flags.sensitiveLocal,
  };
}

export function snapshotToObjectRow(
  ev: VerdictEvent,
  dataDir: string,
  flags: { localOnly: boolean; sensitiveLocal: boolean },
): ProjectedObjectProposalRow {
  return objectRowFromSnapshot(ev.snapshot as ObjectSnapshot, dataDir, ev, flags);
}

/** Object equivalent of {@link relationRowFromSnapshot}. */
export function objectRowFromSnapshot(
  s: ObjectSnapshot,
  dataDir: string,
  ev: Pick<VerdictEvent, "kind" | "at"> | null,
  flags: { localOnly: boolean; sensitiveLocal: boolean },
): ProjectedObjectProposalRow {
  const date = ev ? utcDate(ev.at) : null;
  return {
    objId: s.id,
    type: s.type as ProjectedObjectProposalRow["type"],
    label: s.label,
    trust: s.trust,
    trustRank: s.trustRank,
    verifiedBy: s.verifiedBy,
    confidence: s.confidence,
    sourceKind: s.sourceKind,
    sourceFamily: s.sourceFamily,
    evidencePath: s.evidenceKey ? keyToPath(dataDir, s.evidenceKey) : null,
    evidenceSpan: s.evidenceSpan,
    extractionRunId: s.extractionRunId,
    proposedAt: s.proposedAt,
    confirmed: ev?.kind === "confirm" ? date : null,
    rejectedAt: ev?.kind === "reject" ? date : null,
    evidenceKind: s.evidenceKind,
    conversationUse: s.conversationUse,
    guardEligible: ev?.kind === "reject" ? false : s.guardEligible,
    conversationTouched: s.conversationTouched,
    contested: s.contested,
    score: s.score,
    acquiescenceCount: s.acquiescenceCount,
    lastAcquiescedAt: s.lastAcquiescedAt,
    factType: s.factType,
    derivedFrom: s.derivedFrom,
    localOnly: flags.localOnly,
    sensitiveLocal: flags.sensitiveLocal,
  };
}

/**
 * The SHARED projection as canonical JSON (acceptance §13.4): objects except `origin =
 * 'local'`, relations except `llm-local`, proposal rows with `local_only = 0` (minus the
 * machine-local `asked_at` cooldown), their evidence, and shared occurrences — with every
 * path converted to its data-relative key so machines with different data roots compare
 * byte-for-byte.
 */
export function sharedProjectionDump(store: OntosStore, dataDir: string): string {
  const rows = store.syncProjectionRows();
  const rel = (v: unknown): unknown => (typeof v === "string" ? (toDataKey(dataDir, v) ?? v) : v);
  const sharedRel = rows.relationProposals.filter((r) => r.local_only === 0);
  const sharedRelIds = new Set(sharedRel.map((r) => r.rel_id as string));
  const strip = (r: Record<string, unknown>): Record<string, unknown> => {
    const { asked_at: _a, ...rest } = r;
    void _a;
    return { ...rest, evidence_path: rel(rest.evidence_path) };
  };
  return canonicalJson({
    objects: rows.objects.filter((o) => o.origin !== "local").map((o) => ({ ...o, source: rel(o.source) })),
    relations: rows.relations
      .filter((r) => r.provenance !== "llm-local")
      .map((r) => ({ ...r, evidence: rel(r.evidence) })),
    relationProposals: sharedRel.map(strip),
    objectProposals: rows.objectProposals.filter((r) => r.local_only === 0).map(strip),
    evidence: rows.evidence.filter((e) => sharedRelIds.has(e.rel_id as string)),
    occurrences: rows.occurrences.filter((o) => o.local_only === 0),
  });
}
