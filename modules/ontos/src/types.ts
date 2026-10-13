/**
 * @vortex-os/ontos — core types (Phase 1, text-first).
 *
 * Six object types, eleven relation types. Object identity ("same-as") is handled
 * by the alias layer (see the sqlite store), NOT as a graph relation — keeping
 * dedup separate from `recurs-as` (pattern recurrence). See the maintainer's
 * instance Phase 1 build spec for the full rationale.
 */

export type ComponentKind = "host" | "service" | "module" | "repo";
export type ProblemKind = "incident" | "failure";

/** §1 — the six object types. `action` includes executable/checkable Guards. */
/**
 * §1 — object types. `action` includes executable/checkable Guards. `doc` (0.4.0) is the
 * user's OWN documents (projects, reference, reports, personal records): it exists because
 * 74 of the wikilinks the author had already written pointed at documents the ontology could
 * not represent at all, so the link had nothing to attach to (measured 2026-08-23).
 */
export type ObjectType = "component" | "problem" | "decision" | "rule" | "action" | "person" | "doc";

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
  /**
   * Privacy class of the SOURCE record, carried on the object so the cross-vendor egress
   * gate can resolve any triple back to a verdict (it never sees frontmatter). See
   * `privacy.ts` for how an absent field differs from an unrecognised one.
   */
  readonly privacy?: string | null;
}

/**
 * §2 — the relation types (standard-friendly names). The first eight are the
 * Phase-1 core; `applies` / `builds-on` / `relates-to` were added to model the
 * decision↔decision / decision→rule links that decision-logs actually carry
 * (most cross-refs are lineage / rule-application / generic association, none of
 * which fit supersedes/contradicts). They are emitted deterministically from a
 * record's `relations:` frontmatter field (see the extractor).
 */
export type RelationType =
  | "causes"
  | "affects"
  | "depends-on"
  | "supersedes"
  | "contradicts"
  | "resolved-by"
  | "covered-by"
  | "recurs-as"
  // decision/rule cross-references (authored in a record's `relations:` field):
  | "applies" // a decision/action/rule APPLIES a rule (구현/적용); range = rule
  | "builds-on" // a decision/rule EXTENDS a prior one (선례/연장선/확장); directional: source is the newer
  | "relates-to" // generic association (관련/연결) when nothing more specific fits
  // 0.4.0 — added from MEASUREMENT, not taste: of 92 wikilink candidates judged by hand
  // (2026-08-23), 42 could not be expressed at all. The two shapes below were 36 and 6 of
  // them. Both are deliberately NARROW in domain/range so neither can drift into a second
  // `relates-to`: the existing checks (deterministic extract / proposal validate / promote)
  // then reject a wrong-typed pair with no new machinery.
  | "sibling-of" // rule↔rule, SYMMETRIC: same family, or a boundary drawn between two rules
  //             ("이 규칙과 같은 계열" / "그쪽은 A 한정, 이쪽은 B 한정"). Answers "which rules
  //             do I read together, and which one do I keep confusing this with?"
  | "documented-in" // X → doc: the detail or evidence for this record lives in that document.
  //             Added with `doc` itself: every one of the 74 blocked wikilinks was a record
  //             pointing at a document for detail, and only the banned catch-all could hold it.
  | "enforced-by"; // rule|decision → action: the guard/runbook that carries it out. Answers
  //             "what actually stops this from recurring?" — the failure-ladder question,
  //             and the neighbour of `resolved-by` (problem → action).

/** Where a relation came from (§4 / §5-bis provenance). */
export type RelationProvenance = "deterministic" | "llm" | "wikilink-promoted" | "llm-local";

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
