// Type-only — import the curator types directly from their own workspace
// rather than through the `@vortex-os/base` aggregate. The aggregate import
// resolved (at typecheck time) to a stale installed copy of base, and the
// runtime/circular reference it implied dragged that stale base into
// downstream bundles. The proactive-curator package ships inside base at
// publish time, but for type resolution the direct workspace is correct.
import type {
  AcceptResult,
  Proposal,
  ProposalAction,
} from "@vortex-os/proactive-curator";

/**
 * Memory candidate extracted from past sessions. Mirrors the `_memory/*.md`
 * frontmatter shape so the accepted candidate can be written through the
 * base `memorySystem` API without further transformation.
 *
 * `sourceExcerptIds` carries the (host, sessionId, eventIdx) triples that
 * justified the proposal. The host displays these so the operator can
 * verify the source before accepting.
 */
export interface MemoryCandidate {
  /** Slug-safe name — becomes `_memory/<name>.md`. */
  readonly name: string;
  /** One-line description for the memory's frontmatter `description` field. */
  readonly description: string;
  /** Memory type: "user" | "feedback" | "project" | "reference". */
  readonly type: string;
  /** Body content (markdown, no frontmatter — the writer adds the header). */
  readonly body: string;
  /** Source events that justified this candidate (audit trail). */
  readonly sourceExcerptIds: readonly SourceExcerptId[];
}

/**
 * Identifier of a single event inside a session — the smallest addressable
 * unit a consolidate proposal can cite. Sticking to (host, sessionId,
 * eventIdx) keeps the citation stable across re-ingest as long as the
 * source files have not been deleted from `_session-archive/normalized/`.
 */
export interface SourceExcerptId {
  readonly host: string;
  readonly sessionId: string;
  readonly eventIdx: number;
}

/**
 * Consolidate proposal — the proactive-curator `Proposal` shape specialized
 * for the consolidate kind. `action` is always `create-file` with
 * `folderPath: "_memory"` and `filename: "<candidate.name>.md"`; this lets
 * the same `/curate`-style host UX render the proposal without a separate
 * code path.
 */
export interface ConsolidateProposal extends Proposal {
  readonly kind: "consolidate-memory";
  readonly action: Extract<ProposalAction, { kind: "create-file" }>;
  /** Full candidate — kept on the proposal so hosts can show structured info beyond `preview`. */
  readonly candidate: MemoryCandidate;
}

/**
 * Result returned by a consolidate proposal's `onAccept`.
 */
export interface ConsolidateAcceptResult extends AcceptResult {
  readonly actionApplied: "create-file";
}

/**
 * Options accepted by {@link Consolidator}. All fields are optional.
 */
export interface ConsolidatorOptions {
  /** Look back this many days when no explicit `sinceMs` is provided. Default 7. */
  readonly defaultLookbackDays?: number;
  /** Cap the number of sessions fed into one LLM call. Default 20. */
  readonly maxSessionsPerRun?: number;
  /** Cap the number of candidates the LLM may propose per run. Default 5. */
  readonly maxCandidatesPerRun?: number;
  /** Days after which a rejected candidate becomes eligible to re-surface. Default 30. */
  readonly rejectionExpiryDays?: number;
}
