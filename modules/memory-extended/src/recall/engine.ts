import type { MemorySqliteStore } from "../sqlite/store.js";
import type { MemoryRow, MemoryQuery } from "../sqlite/types.js";
import type { MemoryVectorStore } from "../vector/store.js";
import type { EmbedFn } from "../vector/types.js";
import type { SessionChunkRow, SessionChunkStore } from "../vector/session.js";
import type { SessionArchiveStore, SessionKeywordHit } from "../sessionArchive/index.js";
import { parseIntent } from "./intent.js";
import {
  fuse,
  fetchK,
  fusionKey,
  TOOL_RESULT_MULTIPLIER,
  type Lane,
  type LaneItem,
  type LaneName,
} from "./fusion.js";
import type { RecallHit, RecallMode, RecallParams, RecallResult } from "./types.js";

/** Dependencies the recall engine needs the host to supply. */
export interface RecallDeps {
  readonly sqlite: MemorySqliteStore;
  readonly vector: MemoryVectorStore;
  readonly embed: EmbedFn;
  /**
   * Hydrates session-archive SEMANTIC hits (vector → chunk metadata). Without
   * it the session semantic lane is skipped (graceful degradation), so a host
   * that has not vectorized sessions still gets memory recall.
   */
  readonly sessionChunks?: SessionChunkStore;
  /**
   * Enables the session KEYWORD lane (`searchEvents`). Without it the session
   * keyword lane is skipped — the same graceful-degradation precedent.
   */
  readonly sessionArchive?: SessionArchiveStore;
}

const DEFAULT_K = 5;
const EXCERPT_CHARS = 280;

/** Per-key hydration data gathered while building lanes (avoids re-fetching). */
interface MemRef {
  readonly kind: "memory";
  readonly row: MemoryRow;
}
interface SessRef {
  kind: "session";
  /** Best semantic chunk for this session, if the semantic lane matched it. */
  chunk?: SessionChunkRow;
  /** Best keyword event for this session, if the keyword lane matched it (§12 R2). */
  keywordEvent?: SessionKeywordHit;
  /** Legacy per-chunk hit (mode:"semantic"): hit id = chunk id, "· part N" name (§12 R1). */
  perChunk?: boolean;
}
type HydrationRef = MemRef | SessRef;

/** Optional fusion provenance, attached only when fusion ran (omitted for mode:"semantic", §12 R1). */
type FusionMeta = { readonly lanes?: readonly LaneName[]; readonly fusedScore?: number };

/**
 * Hybrid recall (P3). Branches on `mode`:
 *  - `semantic` — the original cosine pipeline (memory hard-filter → vector
 *    rerank), unchanged in behavior.
 *  - `keyword`  — FTS5 over memories + session events.
 *  - `hybrid` (default) — both lanes, fused by Reciprocal Rank Fusion.
 *
 * Returns structured {@link RecallResult} data — never a pre-rendered report.
 * The memory hard-filter (parsed type/tag/date) constrains the MEMORY lanes
 * only; session lanes filter by their own semantics (§12 R8). Session hits fuse
 * at the SESSION level — the semantic lane is de-duped to one best chunk per
 * session before ranking (§13). The tool_result keyword downweight applies in
 * `hybrid` only (§12 R6). `score` stays cosine for any semantically-matched
 * hit; a keyword-only hit gets `1/(1+rank)` (§12 R7).
 */
export async function recall(params: RecallParams, deps: RecallDeps): Promise<RecallResult> {
  const { sqlite, vector, embed } = deps;
  const k = params.k ?? DEFAULT_K;
  const mode: RecallMode = params.mode ?? "hybrid";
  const intent = parseIntent(params.query);
  const corpusSize = vector.count(params.source);
  const fk = fetchK(k);

  // ---- memory hard-filter — MEMORY lanes only (never session lanes, §12 R8) ----
  let appliedFilters: MemoryQuery = {};
  let memIds: ReadonlySet<string> | undefined;
  let hardFilterCandidates = corpusSize;
  let hardFilterDropped = false;
  if (hasAnyFilter(intent.filters) && !params.noHardFilter) {
    const filtered = sqlite.query(intent.filters);
    if (filtered.length < k) {
      // Too narrow — drop it; searching the full corpus is safer than excluding
      // a relevant memory the guessed filter happened to miss.
      hardFilterDropped = true;
    } else {
      appliedFilters = intent.filters;
      memIds = new Set(filtered.map((r) => r.id));
      hardFilterCandidates = filtered.length;
    }
  }

  const runKeyword = mode !== "semantic";
  const runSemantic = mode !== "keyword";
  const wantMemory = params.source !== "session-archive";
  const wantSession = params.source !== "memory";

  const hydration = new Map<string, HydrationRef>();
  const semanticItems: LaneItem[] = [];
  const keywordItems: LaneItem[] = [];

  // ---- SEMANTIC lane (cosine) ----
  if (runSemantic) {
    if (wantMemory) {
      const hits = await vector.search(intent.semanticText, embed, {
        source: "memory",
        ids: memIds,
        k: fk,
      });
      for (const vh of hits) {
        const row = sqlite.getById(vh.id);
        if (!row) continue; // drift: vector present, memory deleted
        const key = fusionKey("memory", vh.id);
        if (!hydration.has(key)) hydration.set(key, { kind: "memory", row });
        semanticItems.push({ key, weight: 1, score: vh.score, recency: row.updated });
      }
    }
    if (wantSession && deps.sessionChunks) {
      const sessCount = vector.count("session-archive");
      const vhits = await vector.search(intent.semanticText, embed, {
        source: "session-archive",
        k: sessCount > 0 ? sessCount : fk,
      });
      if (mode === "semantic") {
        // Legacy behavior: PER-CHUNK session hits (id = chunk id), no collapse —
        // mode:"semantic" reproduces the original cosine pipeline exactly (§12 R1).
        for (const vh of vhits.slice(0, fk)) {
          const chunk = deps.sessionChunks.getById(vh.id);
          if (!chunk) continue;
          const key = fusionKey("session-archive", chunk.id);
          hydration.set(key, { kind: "session", chunk, perChunk: true });
          semanticItems.push({ key, weight: 1, score: vh.score, recency: chunk.startedAt });
        }
      } else {
        // Hybrid: collapse to the single best chunk per session so the keyword and
        // semantic lanes fuse on a shared SESSION-level key (§13). Over-fetch in
        // DISTINCT sessions (§14) — search broadly, collapse, then take fk sessions.
        const best = new Map<string, { chunk: SessionChunkRow; score: number }>();
        for (const vh of vhits) {
          const chunk = deps.sessionChunks.getById(vh.id);
          if (!chunk) continue;
          const sk = `${chunk.host}/${chunk.sessionId}`;
          const prev = best.get(sk);
          if (
            !prev ||
            vh.score > prev.score ||
            (vh.score === prev.score && chunk.chunkIdx < prev.chunk.chunkIdx)
          ) {
            best.set(sk, { chunk, score: vh.score });
          }
        }
        const sessions = [...best.entries()]
          .map(([sk, v]) => ({ sk, chunk: v.chunk, score: v.score }))
          .sort(compareSessionSemantic)
          .slice(0, fk);
        for (const { sk, chunk, score } of sessions) {
          const key = fusionKey("session-archive", sk);
          const ref = hydration.get(key) as SessRef | undefined;
          if (ref) ref.chunk = chunk;
          else hydration.set(key, { kind: "session", chunk });
          semanticItems.push({ key, weight: 1, score, recency: chunk.startedAt });
        }
      }
    }
  }

  // ---- KEYWORD lane (FTS5) ----
  if (runKeyword) {
    if (wantMemory) {
      const mids = sqlite.keywordSearch(intent.semanticText, { limit: fk, ids: memIds });
      mids.forEach((mid, i) => {
        const key = fusionKey("memory", mid);
        let ref = hydration.get(key) as MemRef | undefined;
        if (!ref) {
          const row = sqlite.getById(mid);
          if (!row) return; // drift
          ref = { kind: "memory", row };
          hydration.set(key, ref);
        }
        keywordItems.push({ key, weight: 1, score: rankConfidence(i), recency: ref.row.updated });
      });
    }
    if (wantSession && deps.sessionArchive) {
      // Fetch broadly so the per-session collapse below still yields fk DISTINCT
      // sessions even when one chatty session owns many of the top events (Codex F3).
      // O(window) at current archive scale; a SQL GROUP-BY per session is the scale follow-up.
      const evHits = deps.sessionArchive.searchEvents(intent.semanticText, {
        limit: Math.max(fk * 50, 500),
      });
      // Collapse to the best (first = best-ranked) event per session.
      const bestEv = new Map<string, SessionKeywordHit>();
      for (const ev of evHits) {
        const sk = `${ev.host}/${ev.sessionId}`;
        if (!bestEv.has(sk)) bestEv.set(sk, ev);
      }
      let r = 0;
      for (const [sk, ev] of bestEv) {
        if (r >= fk) break; // distinct-session over-fetch budget
        const key = fusionKey("session-archive", sk);
        // tool_result downweight is HYBRID-only — keyword-only forensic recall
        // must not be penalized (§12 R6).
        const weight = mode === "hybrid" && ev.kind === "tool_result" ? TOOL_RESULT_MULTIPLIER : 1;
        keywordItems.push({ key, weight, score: rankConfidence(r), recency: ev.at });
        const ref = hydration.get(key) as SessRef | undefined;
        if (ref) ref.keywordEvent = ev; // §12 R2: prefer the matched event's snippet
        else hydration.set(key, { kind: "session", keywordEvent: ev });
        r++;
      }
    }
  }

  // ---- total per-lane ordering before RRF rank assignment (§13 R3) ----
  semanticItems.sort(compareLaneItem);
  keywordItems.sort(compareLaneItem);

  const lanes: Lane[] = [];
  if (runSemantic) lanes.push({ name: "semantic", items: semanticItems });
  if (runKeyword) lanes.push({ name: "keyword", items: keywordItems });

  const fused = fuse(lanes, k);

  const hits: RecallHit[] = [];
  for (const entry of fused) {
    const ref = hydration.get(entry.key);
    if (!ref) continue;
    const score = entry.scoreByLane.semantic ?? entry.scoreByLane.keyword ?? 0;
    // mode:"semantic" keeps the original hit shape — no fusion metadata (§12 R1).
    const meta: FusionMeta =
      mode === "semantic" ? {} : { lanes: entry.lanes, fusedScore: entry.fusedScore };
    hits.push(ref.kind === "memory" ? hydrateMemory(ref, score, meta) : hydrateSession(ref, score, meta));
  }

  return {
    query: params.query,
    intent,
    stage: {
      appliedFilters,
      hardFilterCandidates,
      hardFilterDropped,
      corpusSize,
      mode,
      lanesRun: lanes.map((l) => l.name),
      laneCandidates: { semantic: semanticItems.length, keyword: keywordItems.length },
    },
    hits,
  };
}

function hasAnyFilter(q: MemoryQuery): boolean {
  return Boolean(
    (q.type && q.type.length) ||
      (q.tags && q.tags.length) ||
      (q.privacy && q.privacy.length) ||
      q.updatedSinceMs !== undefined,
  );
}

function hydrateMemory(ref: MemRef, score: number, meta: FusionMeta): RecallHit {
  const row = ref.row;
  return {
    id: row.id,
    source: "memory",
    score,
    name: row.name,
    description: row.description,
    type: row.type,
    updated: row.updated,
    tags: row.tags,
    excerpt: excerpt(row.body),
    ...meta,
  };
}

function hydrateSession(ref: SessRef, score: number, meta: FusionMeta): RecallHit {
  const chunk = ref.chunk;
  const ev = ref.keywordEvent;
  if (ref.perChunk && chunk) {
    // Legacy per-CHUNK session hit (mode:"semantic") — original id/name shape (§12 R1).
    const cday = chunk.startedAt ? chunk.startedAt.slice(0, 10) : null;
    return {
      id: chunk.id,
      source: "session-archive",
      score,
      name: `${chunk.host} session${cday ? ` (${cday})` : ""} · part ${chunk.chunkIdx + 1}`,
      description: "",
      type: "session",
      updated: chunk.startedAt,
      tags: [chunk.host],
      excerpt: chunk.excerpt,
      ...meta,
    };
  }
  const host = chunk?.host ?? ev?.host ?? "session";
  const sessionId = chunk?.sessionId ?? ev?.sessionId ?? "";
  const when = chunk?.startedAt ?? ev?.at ?? null;
  const day = when ? when.slice(0, 10) : null;
  // §12 R2: when the keyword lane matched, prefer the matched event's text as
  // the excerpt (the actual evidence — e.g. the error line) over an unrelated
  // semantic chunk; otherwise use the chunk excerpt.
  const excerptText = ev?.text ? excerpt(ev.text) : chunk ? chunk.excerpt : "";
  return {
    id: `${host}/${sessionId}`,
    source: "session-archive",
    score,
    name: `${host} session${day ? ` (${day})` : ""}`,
    description: "",
    type: "session",
    updated: when,
    tags: [host],
    excerpt: excerptText,
    ...meta,
  };
}

function excerpt(body: string): string {
  const collapsed = body.replace(/\s+/g, " ").trim();
  return collapsed.length <= EXCERPT_CHARS
    ? collapsed
    : `${collapsed.slice(0, EXCERPT_CHARS).trimEnd()}…`;
}

/** Display/tie-break confidence for a keyword hit at 0-based position `i` → `1/(1+rank)` (§12 R7). */
function rankConfidence(i: number): number {
  return 1 / (2 + i);
}

/** Total order for a lane's items before RRF (§13 R3): score desc, recency desc (null last), key asc. */
function compareLaneItem(a: LaneItem, b: LaneItem): number {
  if (b.score !== a.score) return b.score - a.score;
  const r = compareRecencyDesc(a.recency, b.recency);
  if (r !== 0) return r;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/** Total order for best-chunk-per-session: score desc, startedAt desc (null last), chunkIdx asc, key asc. */
function compareSessionSemantic(
  a: { sk: string; chunk: SessionChunkRow; score: number },
  b: { sk: string; chunk: SessionChunkRow; score: number },
): number {
  if (b.score !== a.score) return b.score - a.score;
  const r = compareRecencyDesc(a.chunk.startedAt, b.chunk.startedAt);
  if (r !== 0) return r;
  if (a.chunk.chunkIdx !== b.chunk.chunkIdx) return a.chunk.chunkIdx - b.chunk.chunkIdx;
  return a.sk < b.sk ? -1 : a.sk > b.sk ? 1 : 0;
}

/** Order newer-first; null sorts last (ISO strings compare chronologically). */
function compareRecencyDesc(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? 1 : -1;
}
