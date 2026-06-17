import type { OntObject, OntRelation } from "../types.js";

/** A parsed VortEX markdown record, the input to extraction. */
export interface RecordInput {
  readonly path: string;
  readonly frontmatter: Readonly<Record<string, unknown>>;
  readonly body: string;
}

export interface ExtractResult {
  readonly objects: OntObject[];
  /** Explicit, deterministic relations (frontmatter `ontos:` block, ledger fields). */
  readonly relations: OntRelation[];
  /** Unconfirmed candidates ([[wikilinks]], LLM proposals) — need human confirm (§4). */
  readonly candidates: OntRelation[];
}

/**
 * Deterministic extraction (Phase 1 §4 step 2) — the fast-proof core, no LLM.
 * Will parse: the canonical frontmatter `ontos:` block, failure-ledger fields
 * (recurrence_key → recurs-as, rule → covered-by), decision-log headings, and
 * [[wikilinks]] (as candidates only — see §4 wikilink rule).
 *
 * TODO(phase1): implement the parsing + object-id resolution. The skeleton
 * returns empty so the pipeline wires up cleanly; the exact field→relation
 * mapping is in the instance build spec (§4).
 */
export function extractDeterministic(_record: RecordInput): ExtractResult {
  return { objects: [], relations: [], candidates: [] };
}

/**
 * LLM enrichment (Phase 1 §4 step 3) — runs ONLY on changed, weakly-structured
 * files after deterministic extraction shows gaps, proposing typed relations
 * with confidence + evidence (never auto-confirmed).
 *
 * TODO(phase1): implement against the host LLM. The skeleton is a pass-through.
 */
export function enrichWithLlm(_record: RecordInput, deterministic: ExtractResult): ExtractResult {
  return deterministic;
}
