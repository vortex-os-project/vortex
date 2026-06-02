import type { MemoryQuery } from "../sqlite/types.js";
import type { VectorSource } from "../vector/types.js";
import type { LaneName } from "./fusion.js";

/** Which lanes a recall run exercises. The agent picks this (§2-D); default `hybrid`. */
export type RecallMode = "keyword" | "semantic" | "hybrid";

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
  /**
   * Relevance in [0,1]. Cosine similarity when the semantic lane matched this
   * hit; for a keyword-only hit, `1 / (1 + bestKeywordRank)` (a rank-confidence,
   * since no cosine exists). `fusedScore`/`lanes` carry the fusion truth (§12 R7).
   */
  readonly score: number;
  readonly name: string;
  readonly description: string;
  readonly type: string;
  readonly updated: string | null;
  readonly tags: readonly string[];
  /** A short body excerpt (first ~280 chars, whitespace-collapsed). */
  readonly excerpt: string;
  /**
   * Which lane(s) matched this hit (provenance). Present on a hybrid/keyword
   * run; absent on a pure semantic run (today's shape, unchanged).
   */
  readonly lanes?: readonly LaneName[];
  /** Fused RRF score when fusion ran (monotonic, not 0..1). Absent otherwise. */
  readonly fusedScore?: number;
}

/** Inputs to a recall run. */
export interface RecallParams {
  /** Natural-language query. */
  readonly query: string;
  /** Max hits. Default 5. */
  readonly k?: number;
  /** Which lanes to run. Default `hybrid`. The agent chooses (§2-D). */
  readonly mode?: RecallMode;
  /** Restrict to one corpus. Omit to search both memories and session archives. */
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
  /** The mode the run used (keyword / semantic / hybrid). */
  readonly mode?: RecallMode;
  /** Which lanes actually ran. */
  readonly lanesRun?: readonly LaneName[];
  /** Candidate count produced per lane before fusion (diagnostics). */
  readonly laneCandidates?: Readonly<Record<string, number>>;
}

/** Result of a recall run — structured data, never a pre-rendered report. */
export interface RecallResult {
  readonly query: string;
  readonly intent: ParsedIntent;
  readonly stage: RecallStageInfo;
  readonly hits: readonly RecallHit[];
}
