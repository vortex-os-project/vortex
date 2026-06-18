/**
 * @vortex-os/ontos — LLM enrichment types (0.2.0, agent-mediated).
 *
 * The ontos library has no generative LLM of its own (memory-extended ships only
 * a local embedder). So enrichment is AGENT-MEDIATED: ontos emits an extraction
 * REQUEST, the running agent (Claude Code) fulfils it and returns RAW proposals
 * (already self/cross-checked), and the library validates → tiers → stores them as
 * PROPOSALS — never into the trusted `relations` graph. See the 0.2.0 design.
 */

import type { ObjectType, RelationType } from "../types.js";
import type { ExtractResult, RecordInput } from "../extract/types.js";

/** Trust tier of a stored proposal (surfacing rank, NOT graph membership). */
export type Trust = "high" | "medium" | "low";

/** How a proposal earned its trust. */
export type VerifiedBy = "deterministic" | "cross-model" | "self";

export const TRUST_RANK: Readonly<Record<Trust, number>> = { high: 3, medium: 2, low: 1 };

/** Domain/range constraint for a relation type (object types, by id prefix). */
export interface DomainRange {
  /** Allowed source object types; empty = any. */
  readonly domain: readonly ObjectType[];
  /** Allowed target object types; empty = any. */
  readonly range: readonly ObjectType[];
  /** Symmetric relations (contradicts): both ends must be the same type set. */
  readonly symmetric?: boolean;
}

/**
 * What ontos hands the agent for one record: the prose to read, what deterministic
 * extraction already found (so the agent fills GAPS, not duplicates), the controlled
 * vocabulary + domain/range, and the output contract. Pure data — no I/O.
 */
export interface EnrichmentRequest {
  readonly path: string;
  readonly category: string;
  readonly prose: string;
  /** Already-known objects/relations from deterministic extraction (don't re-propose). */
  readonly alreadyFound: { readonly objectIds: readonly string[]; readonly relations: readonly string[] };
  readonly vocabulary: {
    readonly objectTypes: readonly ObjectType[];
    readonly relationTypes: readonly RelationType[];
    readonly domainRange: Readonly<Record<RelationType, DomainRange>>;
  };
  /** Existing canonical object ids the agent should REUSE rather than invent. */
  readonly knownObjectIds: readonly string[];
  readonly rules: readonly string[];
}

/**
 * One relation the agent proposes, with its own cross/self verification verdict.
 * The agent does extract + check and submits the final verdict per proposal.
 */
export interface RawProposal {
  readonly sourceRef: string;
  readonly rel: string;
  readonly targetRef: string;
  readonly evidencePath: string;
  readonly evidenceSpan?: string | null;
  readonly confidence: number;
  /** Which checker the agent used for this proposal. */
  readonly verifier: "cross-model" | "self";
  /** Did the checker agree the relation is real? */
  readonly agreed: boolean;
}

/** A proposal that passed validation (vocab + domain/range + id resolution). */
export interface ValidatedProposal {
  readonly relId: string;
  readonly rel: RelationType;
  readonly sourceId: string;
  readonly targetId: string;
  readonly sourceResolved: boolean;
  readonly targetResolved: boolean;
  readonly confidence: number;
  readonly evidencePath: string;
  readonly evidenceSpan: string | null;
}

/** A fully tiered proposal, ready to store in `relation_proposals`. */
export interface RelationProposal extends ValidatedProposal {
  readonly trust: Trust;
  readonly trustRank: number;
  readonly verifiedBy: VerifiedBy;
  readonly sourceRecordHash?: string | null;
  readonly proposedAt?: string | null;
  /** ISO date promoted into the trusted graph; null = still a proposal. */
  readonly confirmed?: string | null;
  /** ISO date a human rejected it (sticky — not re-surfaced or re-asked). */
  readonly rejectedAt?: string | null;
  /** ISO date last surfaced as an in-context question (cooldown for re-asking). */
  readonly askedAt?: string | null;
}

/** Why a raw proposal was dropped (collected into the run report; never stored). */
export type RejectReason =
  | "unknown-relation"
  | "domain-range"
  | "no-evidence"
  | "bad-confidence"
  | "bad-verdict"
  | "verifier-disagreed";

export interface IngestReport {
  readonly accepted: number;
  readonly rejected: readonly { readonly reason: RejectReason; readonly raw: RawProposal }[];
}

export type { ExtractResult, RecordInput };
