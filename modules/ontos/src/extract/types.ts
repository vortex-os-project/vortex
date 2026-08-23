import type { OntObject, OntRelation } from "../types.js";

/** Which record family a file came from (the rebuild walk knows this from the dir). */
/**
 * Extraction categories. The `doc`-producing ones (0.4.0) are the user's own document roots;
 * each must also appear in CATEGORY_PRIVACY_DEFAULT, so adding a root forces a privacy choice.
 */
export type RecordCategory =
  | "failure" | "decision" | "memory" | "runbook" | "worklog" | "handoff" | "ontos" | "other"
  | "project" | "reference" | "report" | "personal-record";

/** A parsed VortEX markdown record, the input to extraction. */
export interface RecordInput {
  readonly path: string;
  readonly category: RecordCategory;
  /**
   * Identity slug for this record, computed by the COLLECTOR (which alone knows the
   * source root). Omit it and the basename is used, which is what the flat legacy
   * categories produce — so a root-relative slug keeps every existing id byte-identical
   * for files that sit directly in a source root, while nested files get a path-shaped
   * slug instead of colliding on their basename (12 real collisions measured 2026-08-23).
   */
  readonly slug?: string;
  readonly frontmatter: Readonly<Record<string, unknown>>;
  readonly body: string;
}

/**
 * An untyped `[[wikilink]]` seed (§4). NOT stored as a typed relation — it is a
 * candidate connection that still needs a human to *type* it (supersedes? causes?)
 * and confirm. Kept separate from `relations` on purpose.
 */
export interface LinkCandidate {
  readonly sourceId: string;
  /** The wikilink target text (a slug/title), `[[target|alias]]` reduced to `target`. */
  readonly targetRef: string;
  readonly evidence: string;
  /**
   * The trimmed LINE the link occurred on (first occurrence, capped at 400 chars).
   * Two consumers need it: the agent that types the relation reads the sentence to
   * decide WHICH relation it is, and the store scopes a human dismissal to this
   * anchor's hash — so a typo fix elsewhere in a long record does not un-dismiss a
   * candidate, while a rewritten sentence re-surfaces it.
   */
  readonly anchor: string;
  /** How many times this (source, target) pair occurs in the record — a ranking hint. */
  readonly occurrences: number;
}

/**
 * A `relations:` frontmatter entry that was REJECTED at extraction (unknown
 * relation type, untyped/ambiguous target, or a domain/range violation). Surfaced
 * by the rebuild so an authoring mistake is loud, not silently dropped. (A target
 * that is well-formed but points at a non-existent object is NOT a diagnostic
 * here — it FK-orphans at upsert and the rebuild counts/lists that separately.)
 */
export interface RelationDiagnostic {
  /** Record path the bad entry was authored in. */
  readonly source: string;
  /** The relation type as written. */
  readonly rel: string;
  /** The target ref as written. */
  readonly target: string;
  /** Why it was rejected. */
  readonly reason: string;
}

export interface ExtractResult {
  readonly objects: OntObject[];
  /** Explicit, deterministic typed relations (recurrence_key, the `rule` field, an `ontos:` block, a `relations:` field). */
  readonly relations: OntRelation[];
  /** Untyped wikilink seeds — for human typing + confirmation, never auto-stored. */
  readonly links: LinkCandidate[];
  /** Rejected `relations:` entries (optional; absent = none). */
  readonly diagnostics?: RelationDiagnostic[];
}
