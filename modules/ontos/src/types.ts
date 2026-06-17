/**
 * @vortex-os/ontos — core types (Phase 1, text-first).
 *
 * Six object types, eight relation types. Object identity ("same-as") is handled
 * by the alias layer (see the sqlite store), NOT as a graph relation — keeping
 * dedup separate from `recurs-as` (pattern recurrence). See the instance design
 * doc "온톨로지-동반자-애드온-Phase1-빌드설계" for the full rationale.
 */

export type ComponentKind = "host" | "service" | "module" | "repo";
export type ProblemKind = "incident" | "failure";

/** §1 — the six object types. `action` includes executable/checkable Guards. */
export type ObjectType = "component" | "problem" | "decision" | "rule" | "action" | "person";

export interface OntObject {
  /** Canonical id, e.g. "component:vortex-os/base" or "problem:failure:dist-trap". */
  readonly id: string;
  readonly type: ObjectType;
  /** Component/Problem subtype, when applicable. */
  readonly subtype?: ComponentKind | ProblemKind | null;
  /** Human-readable label. */
  readonly label: string;
  /** Record path this object was extracted from (provenance). */
  readonly source?: string | null;
}

/** §2 — the eight relation types (standard-friendly names). */
export type RelationType =
  | "causes"
  | "affects"
  | "depends-on"
  | "supersedes"
  | "contradicts"
  | "resolved-by"
  | "covered-by"
  | "recurs-as";

/** Where a relation came from (§4 / §5-bis provenance). */
export type RelationProvenance = "deterministic" | "llm" | "wikilink-promoted";

export interface OntRelation {
  /** §5-bis: relId = hash(sourceId | rel | targetId) — the idempotent upsert key. */
  readonly relId: string;
  readonly rel: RelationType;
  readonly sourceId: string;
  readonly targetId: string;
  readonly provenance: RelationProvenance;
  /** 0..1; deterministic extraction = 1.0. */
  readonly confidence: number;
  /** ISO date a human confirmed it; null = proposed/unconfirmed. */
  readonly confirmed?: string | null;
  /** Record path / snippet pointer backing the relation. */
  readonly evidence?: string | null;
}

/** §3 — alias → canonical object id (identity layer; replaces a `same-as` relation). */
export interface OntAlias {
  readonly alias: string;
  readonly canonicalId: string;
}

/** A single result of a multi-hop walk (§5B; capped at ≤ 3 hops, cycle-guarded). */
export interface WalkStep {
  readonly nodeId: string;
  readonly depth: number;
  readonly path: readonly string[];
}
