import { dot, normalize } from "./math.js";
import type { EmbedFn } from "./types.js";

/**
 * Embedding-similarity topic segmentation (Phase 11c follow-up, 2026-05-29).
 *
 * Splits an ordered list of turns into topic-coherent chunks by watching
 * where the conversation's *meaning* shifts. Each turn is embedded once; a
 * running centroid tracks "the current topic so far"; when a new turn's
 * cosine similarity to that centroid drops below `threshold` (and the chunk
 * already has at least `minUnits` turns), a boundary is cut. Min/max guards
 * keep chunks from being a single "yeah" or growing unbounded.
 *
 * Boundary detection uses the per-turn embeddings (running centroid). The
 * stored chunk vector, however, is a fresh embedding of the chunk's *joined
 * text*, not the mean of its turn vectors: averaging turn vectors dilutes a
 * chunk that spans two related sub-topics (a query for one sub-topic then
 * loses to the averaged direction — observed in a 2026-05-29 smoke). One
 * extra embedding per chunk; chunks are few. This is offline indexing work,
 * not per-query.
 *
 * Why similarity, not time gaps: continuous multi-topic sessions (the
 * operator's pattern — module A → module B back-to-back with no pause) have
 * no time gap at the topic seam; only the meaning shifts. Time-gap
 * heuristics miss those; embedding similarity catches them.
 */

/** One input turn to segment. */
export interface SegmentUnit {
  /** Text of the turn (user + assistant concatenated, tool noise stripped). */
  readonly text: string;
  /** Timestamp of the turn, if known (for chunk start/end bookkeeping). */
  readonly at: string | null;
}

/** One output chunk. */
export interface Segment {
  /** Index of the first unit (inclusive) in the input array. */
  readonly unitStart: number;
  /** Index of the last unit (inclusive). */
  readonly unitEnd: number;
  /** Concatenated text of the chunk's turns. */
  readonly text: string;
  /** Chunk vector — normalized mean of the member turns' vectors. */
  readonly vector: Float32Array;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
}

export interface SegmentOptions {
  /**
   * Cosine-to-centroid below which a new turn is treated as a topic shift.
   * Lower = fewer, larger chunks; higher = more, smaller chunks. Default
   * 0.45 — a starting point to tune against real data.
   */
  readonly threshold?: number;
  /** Minimum turns before a boundary may be cut. Default 2. */
  readonly minUnits?: number;
  /** Hard cap on turns per chunk (forces a cut regardless of similarity). Default 12. */
  readonly maxUnits?: number;
  /** Hard cap on characters per chunk. Default 4000. */
  readonly maxChars?: number;
}

const DEFAULTS = { threshold: 0.45, minUnits: 2, maxUnits: 12, maxChars: 4000 };

/**
 * Segment `units` into topic chunks. Empty-text units are dropped first.
 * Returns at least one chunk when any non-empty unit exists; an empty input
 * yields an empty array.
 */
export async function segmentByEmbedding(
  units: readonly SegmentUnit[],
  embed: EmbedFn,
  options?: SegmentOptions,
): Promise<readonly Segment[]> {
  const opts = { ...DEFAULTS, ...options };
  const live = units.filter((u) => u.text.trim().length > 0);
  if (live.length === 0) return [];

  const vectors: Float32Array[] = [];
  for (const u of live) vectors.push(normalize(await embed(u.text)));

  const raw: Array<{
    unitStart: number;
    unitEnd: number;
    text: string;
    startedAt: string | null;
    endedAt: string | null;
  }> = [];
  let start = 0;
  let centroidSum = new Float64Array(vectors[0]!.length);
  let count = 0;
  let chars = 0;

  const addToCentroid = (v: Float32Array) => {
    for (let i = 0; i < v.length; i++) centroidSum[i] += v[i]!;
    count++;
  };
  const centroidUnit = (): Float32Array => {
    const mean = new Float32Array(centroidSum.length);
    for (let i = 0; i < centroidSum.length; i++) mean[i] = centroidSum[i]! / count;
    return normalize(mean);
  };
  const flush = (endExclusive: number) => {
    const end = endExclusive - 1;
    raw.push({
      unitStart: start,
      unitEnd: end,
      text: live.slice(start, endExclusive).map((u) => u.text).join("\n\n"),
      startedAt: live[start]!.at,
      endedAt: live[end]!.at,
    });
  };
  const reset = (from: number) => {
    start = from;
    centroidSum = new Float64Array(vectors[0]!.length);
    count = 0;
    chars = 0;
  };

  for (let i = 0; i < live.length; i++) {
    const v = vectors[i]!;
    const unitChars = live[i]!.text.length;
    if (count > 0) {
      const sim = dot(v, centroidUnit());
      const topicShift = sim < opts.threshold && count >= opts.minUnits;
      const tooBig = count >= opts.maxUnits || chars + unitChars > opts.maxChars;
      if (topicShift || tooBig) {
        flush(i);
        reset(i);
      }
    }
    addToCentroid(v);
    chars += unitChars;
  }
  flush(live.length);

  // Stored chunk vector = a fresh embedding of the chunk's joined text
  // (not the diluted mean of turn vectors). One embed per chunk.
  const segments: Segment[] = [];
  for (const r of raw) {
    segments.push({ ...r, vector: normalize(await embed(r.text)) });
  }
  return segments;
}
