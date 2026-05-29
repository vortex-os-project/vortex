import type { MemoryQuery } from "../sqlite/types.js";
import type { VectorSource } from "../vector/types.js";

/**
 * `recall` namespace types — two-stage hybrid retrieval over memories
 * (Phase 11c, 2026-05-29).
 *
 * Design intent (operator decision 5): the engine returns *data*, not a
 * formatted report. The same hits feed two surfaces — an explicit
 * `/recall` command (which may render a compact list) and ambient,
 * in-conversation use where the host weaves a hit into natural prose
 * ("you designed something similar in project A a few days ago — reuse
 * it?"). The engine deliberately does not decide which; it hands back
 * structured hits and lets the host phrase them.
 */

/** Filters parsed out of a natural-language query (loose, regex-based). */
export interface ParsedIntent {
  /** SQLite hard-filter derived from the query, if any obvious filters were found. */
  readonly filters: MemoryQuery;
  /** The query with recognized filter tokens stripped — used for embedding. */
  readonly semanticText: string;
  /** Human-readable note of what was parsed (diagnostics / transparency). */
  readonly notes: readonly string[];
}

/** One recall result. Carries enough for both a list render and prose phrasing. */
export interface RecallHit {
  readonly id: string;
  readonly source: VectorSource;
  /** Cosine similarity to the query (1 = identical direction). */
  readonly score: number;
  readonly name: string;
  readonly description: string;
  readonly type: string;
  readonly updated: string | null;
  readonly tags: readonly string[];
  /** A short body excerpt (first ~280 chars, whitespace-collapsed). */
  readonly excerpt: string;
}

/** Inputs to a recall run. */
export interface RecallParams {
  /** Natural-language query. */
  readonly query: string;
  /** Max hits. Default 5. */
  readonly k?: number;
  /** Restrict to one corpus. Omit to search all (currently only `memory`). */
  readonly source?: VectorSource;
  /**
   * Force-disable the SQLite hard-filter even when intent parsing finds
   * filters. Default behavior keeps the filter *loose* (see engine docs):
   * if the filter would leave fewer than `k` candidates, it is dropped and
   * the semantic stage runs over the full corpus instead.
   */
  readonly noHardFilter?: boolean;
}

/** What the two-stage pipeline actually did — surfaced for transparency. */
export interface RecallStageInfo {
  /** Filters applied as a hard pre-filter (empty if none / dropped). */
  readonly appliedFilters: MemoryQuery;
  /** Candidate count after the hard-filter stage (before semantic rerank). */
  readonly hardFilterCandidates: number;
  /** Whether the hard-filter was dropped for being too narrow. */
  readonly hardFilterDropped: boolean;
  /** Total vectors in the searched corpus. */
  readonly corpusSize: number;
}

/** Result of a recall run — structured data, never a pre-rendered report. */
export interface RecallResult {
  readonly query: string;
  readonly intent: ParsedIntent;
  readonly stage: RecallStageInfo;
  readonly hits: readonly RecallHit[];
}
