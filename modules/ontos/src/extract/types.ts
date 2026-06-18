import type { OntObject, OntRelation } from "../types.js";

/** Which record family a file came from (the rebuild walk knows this from the dir). */
export type RecordCategory = "failure" | "decision" | "memory" | "runbook" | "worklog" | "handoff" | "ontos" | "other";

/** A parsed VortEX markdown record, the input to extraction. */
export interface RecordInput {
  readonly path: string;
  readonly category: RecordCategory;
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
}

export interface ExtractResult {
  readonly objects: OntObject[];
  /** Explicit, deterministic typed relations (recurrence_key, the `rule` field, an `ontos:` block). */
  readonly relations: OntRelation[];
  /** Untyped wikilink seeds — for human typing + confirmation, never auto-stored. */
  readonly links: LinkCandidate[];
}
