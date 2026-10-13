/**
 * Extraction sync — shared file shapes (§4 extraction artifact, §5 verdict event).
 * Every field here is machine-independent: no absolute paths, strict UTC timestamps.
 */

import type { ConversationUse, EvidenceKind, FactType } from "../enrich/trust-policy.js";
import type { SourceKind, Trust, VerifiedBy } from "../enrich/types.js";

export const ARTIFACT_SCHEMA = "ontos-extraction/2" as const;
export const VERDICT_SCHEMA = "ontos-verdict/2" as const;

export type ArtifactOutcome = "proposals" | "reviewed-empty" | "withheld-only";

export interface ArtifactSource {
  readonly kind: SourceKind;
  /** Record category (worklog/decision/memory) or "conversation". */
  readonly category: string;
  /** Data-relative `/` key of the source file. */
  readonly key: string;
  /** sha256 of the LF-normalised body (records: post-frontmatter body; transcripts: the file). */
  readonly bodyHash: string;
  /**
   * Records only (§15.2): sha256 over (LF body + canonical deterministic-extraction output
   * that the request carries). THIS is a record artifact's activity/watermark key.
   */
  readonly inputHash?: string;
  /** Conversations only: the transcript's session-header id. */
  readonly transcriptId?: string;
}

export interface ArtifactCandidate {
  readonly kind: "relation" | "object";
  /** The worker's candidate as ingest received it (paths replaced by the source key). */
  readonly raw: Record<string, unknown>;
  /** The producing run's resolution (a fact about the run, §4). */
  readonly resolved: {
    readonly relId?: string;
    readonly objId?: string;
    readonly sourceId?: string;
    readonly targetId?: string;
    readonly sourceResolved?: boolean;
    readonly targetResolved?: boolean;
  };
  /** Per-candidate gate result (§4, R3 #12) — never re-gated by an importer. */
  readonly gate: { readonly verifier: "cross-model" | "self"; readonly egressOptIn: boolean };
  /** Diagnostics only — importers RECOMPUTE the tier (§0). */
  readonly tier?: Record<string, unknown>;
  readonly evidence?: Record<string, unknown>;
}

export interface ExtractionArtifact {
  readonly schema: typeof ARTIFACT_SCHEMA;
  readonly artifactId: string;
  readonly completedAt: string;
  readonly machineId: string;
  readonly source: ArtifactSource;
  readonly chunk: { readonly id: string } | null;
  readonly extractionProfile: string;
  readonly requestHash: string;
  readonly extractor: { readonly extractorVersion: string; readonly promptVersion: string; readonly model: string };
  readonly outcome: ArtifactOutcome;
  readonly withheld: number;
  readonly candidates: readonly ArtifactCandidate[];
}

/** Trust fields carried by every settlement snapshot (§5 + §15.1). */
export interface SnapshotTrustFields {
  readonly trust: Trust;
  readonly trustRank: number;
  readonly verifiedBy: VerifiedBy;
  readonly confidence: number;
  readonly evidenceKind: EvidenceKind;
  readonly score: number;
  readonly contested: boolean;
  readonly conversationUse: ConversationUse;
  readonly guardEligible: boolean;
  readonly sourceKind: SourceKind;
  readonly conversationTouched: boolean;
  readonly factType: FactType | null;
  readonly derivedFrom: string | null;
  readonly acquiescenceCount: number;
  readonly lastAcquiescedAt: string | null;
  // §15.1 completion
  readonly proposedAt: string | null;
  readonly sourceFamily: string | null;
  readonly sourceRecordHash: string | null;
  readonly evidenceKey: string | null;
  readonly evidenceSpan: string | null;
  readonly extractionRunId: string | null;
}

export interface RelationSnapshot extends SnapshotTrustFields {
  readonly relId: string;
  readonly rel: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly sourceResolved: boolean;
  readonly targetResolved: boolean;
  readonly evidenceSummary: string | null;
}

export interface ObjectSnapshot extends SnapshotTrustFields {
  readonly id: string;
  readonly type: string;
  readonly subtype: string | null;
  readonly label: string;
}

export type VerdictKind = "confirm" | "reject" | "acquiesce" | "correct";
export type TargetKind = "relation" | "object";

export interface VerdictEvent {
  readonly schema: typeof VERDICT_SCHEMA;
  readonly eventId: string;
  readonly kind: VerdictKind;
  readonly target: { readonly kind: TargetKind; readonly id: string };
  /** acquiesce only. */
  readonly strong?: boolean;
  readonly at: string;
  readonly machineId: string;
  readonly sessionId?: string | null;
  readonly migrated?: boolean;
  /** confirm / reject only. */
  readonly snapshot?: RelationSnapshot | ObjectSnapshot;
}

/** A file the reader refused, with the reason (identical on every machine, §7 step 1). */
export interface SyncDiagnostic {
  /** Data-relative path of the rejected file. */
  readonly file: string;
  readonly reason: string;
}
