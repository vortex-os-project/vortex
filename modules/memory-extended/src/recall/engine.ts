import type { MemorySqliteStore } from "../sqlite/store.js";
import type { MemoryRow, MemoryQuery } from "../sqlite/types.js";
import type { MemoryVectorStore } from "../vector/store.js";
import type { EmbedFn } from "../vector/types.js";
import type { SessionChunkRow, SessionChunkStore } from "../vector/session.js";
import { parseIntent } from "./intent.js";
import type { RecallHit, RecallParams, RecallResult } from "./types.js";

/** Dependencies the recall engine needs the host to supply. */
export interface RecallDeps {
  readonly sqlite: MemorySqliteStore;
  readonly vector: MemoryVectorStore;
  readonly embed: EmbedFn;
  /**
   * Optional — hydrates `session-archive` hits with timestamp + excerpt.
   * Without it, session hits are dropped (graceful degradation), so a host
   * that has not vectorized sessions still gets memory recall.
   */
  readonly sessionChunks?: SessionChunkStore;
}

const DEFAULT_K = 5;
const EXCERPT_CHARS = 280;

/**
 * Two-stage hybrid recall (operator decision 5 / 2026-05-29). Returns
 * structured {@link RecallResult} data — never a pre-rendered report. The
 * caller decides whether to list the hits (explicit `/recall`) or phrase
 * one in conversation (ambient use).
 *
 * Pipeline:
 *  1. **Parse intent** — pull obvious filters (type / tag / date) out of the
 *     query (regex, no LLM).
 *  2. **Hard filter (loose)** — if filters were found, restrict candidates
 *     via SQLite. *But* if that leaves fewer than `k` candidates, the
 *     filter is dropped and the semantic stage runs over the whole corpus.
 *     This is the safeguard against the over-narrowing risk: a guessed
 *     filter never costs you a relevant-but-unfiltered memory.
 *  3. **Semantic rerank** — embed the (filter-stripped) query text and ask
 *     the vector store for the closest candidates.
 *  4. **Hydrate** — join vector hits back to their memory rows for name,
 *     description, tags, and a body excerpt.
 */
export async function recall(params: RecallParams, deps: RecallDeps): Promise<RecallResult> {
  const { sqlite, vector, embed } = deps;
  const k = params.k ?? DEFAULT_K;
  const intent = parseIntent(params.query);
  const corpusSize = vector.count(params.source);

  let appliedFilters: MemoryQuery = {};
  let ids: ReadonlySet<string> | undefined;
  let hardFilterCandidates = corpusSize;
  let hardFilterDropped = false;

  const hasFilters = hasAnyFilter(intent.filters);
  if (hasFilters && !params.noHardFilter) {
    const filtered = sqlite.query(intent.filters);
    if (filtered.length < k) {
      // Too narrow — drop it. Searching the full corpus is safer than
      // excluding a relevant memory the guessed filter happened to miss.
      hardFilterDropped = true;
      hardFilterCandidates = corpusSize;
    } else {
      appliedFilters = intent.filters;
      ids = new Set(filtered.map((r) => r.id));
      hardFilterCandidates = filtered.length;
    }
  }

  const vectorHits = await vector.search(intent.semanticText, embed, {
    k,
    source: params.source,
    ids,
  });

  const hits: RecallHit[] = [];
  for (const vh of vectorHits) {
    if (vh.source === "session-archive") {
      const chunk = deps.sessionChunks?.getById(vh.id);
      if (!chunk) continue; // no session-chunk metadata (not hydratable) — skip
      hits.push(toSessionHit(chunk, vh.score));
      continue;
    }
    const row = sqlite.getById(vh.id);
    if (!row) continue; // vector exists but memory was deleted — drift; skip
    hits.push(toHit(row, vh.source, vh.score));
  }

  return {
    query: params.query,
    intent,
    stage: { appliedFilters, hardFilterCandidates, hardFilterDropped, corpusSize },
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

function toHit(row: MemoryRow, source: RecallHit["source"], score: number): RecallHit {
  return {
    id: row.id,
    source,
    score,
    name: row.name,
    description: row.description,
    type: row.type,
    updated: row.updated,
    tags: row.tags,
    excerpt: excerpt(row.body),
  };
}

function excerpt(body: string): string {
  const collapsed = body.replace(/\s+/g, " ").trim();
  return collapsed.length <= EXCERPT_CHARS
    ? collapsed
    : `${collapsed.slice(0, EXCERPT_CHARS).trimEnd()}…`;
}

/** Hydrate a session-archive hit from its chunk metadata row. */
function toSessionHit(chunk: SessionChunkRow, score: number): RecallHit {
  const day = chunk.startedAt ? chunk.startedAt.slice(0, 10) : null;
  return {
    id: chunk.id,
    source: "session-archive",
    score,
    name: `${chunk.host} session${day ? ` (${day})` : ""} · part ${chunk.chunkIdx + 1}`,
    description: "",
    type: "session",
    updated: chunk.startedAt,
    tags: [chunk.host],
    excerpt: chunk.excerpt,
  };
}
