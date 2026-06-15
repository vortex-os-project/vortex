import { join } from "node:path";
import type { ModuleContext } from "@vortex-os/core";
// Type-only — erased at compile time, so importing it does NOT pull the
// `@vortex-os/memory-extended` add-on (or its native deps) into the module
// graph of consumers that only need the types. The runtime engine is loaded
// lazily inside the function body via `await import(...)`.
import type { vector } from "@vortex-os/memory-extended";

/**
 * Start-of-session vectorization: fold newly-archived sessions and memories
 * into the semantic-recall index so `/recall` and the ambient "did we discuss
 * this?" path stay current without a manual rebuild.
 *
 * The heavy one-time cost (downloading the embedding model + embedding the
 * whole backlog) happens the first time recall is set up — via an explicit
 * `/recall`, or via the `vortex vectorize` setup worker that session start
 * spawns in the background when the add-on is installed and
 * `autoRecord.vectorizeAutoDownload` is on. From then on the model is cached
 * and this runs **incrementally** — memory rows whose embeddable text changed
 * (content-hash compare), plus sessions not yet vectorized (`onlyMissing`) —
 * so the per-session-start cost is small (an unchanged corpus embeds nothing).
 *
 * `allowDownload` defaults false, so the automatic inline session-start call is
 * cache-only and never triggers a model download on its own; only the explicit
 * setup paths pass `allowDownload: true`. A throw is treated as "skip"
 * (best-effort): a missing model, a rebuild hiccup, or the add-on being absent
 * must never fail session start.
 */
export interface VectorizeResult {
  /** Memory rows (re)embedded this run. */
  readonly memories: number;
  /** Session chunks embedded this run (only the not-yet-vectorized ones). */
  readonly sessionChunks: number;
}

export interface VectorizeOptions {
  /**
   * Embedding function. Default: the bundled local model
   * (`vector.createLocalEmbedder()`). Tests inject a deterministic fake so the
   * run needs no model and no network.
   */
  readonly embed?: vector.EmbedFn;
  /** Override the index DB path. Default `<dataDir>/_indexes/memory.sqlite`. */
  readonly dbPath?: string;
  /**
   * Allow the embedder to DOWNLOAD the model when it is not cached. Default
   * `false`: the automatic session-start path stays cache-only (a cache miss
   * throws fast — no ~470 MB download). The explicit `vortex vectorize` setup
   * worker passes `true` to bring the model into the cache the first time.
   * Ignored when `embed` is supplied (tests inject their own embedder).
   */
  readonly allowDownload?: boolean;
}

export async function vectorizeIndex(
  ctx: ModuleContext,
  opts?: VectorizeOptions,
): Promise<VectorizeResult> {
  // Lazy-load the optional add-on (mirrors catch-up). Resolves only when
  // `memory-extended` is installed alongside base; a lean install throws here
  // and the call site treats it as "skip".
  const { sqlite, vector, sessionArchive } = await import("@vortex-os/memory-extended");

  const dbPath = opts?.dbPath ?? join(ctx.dataDir, "_indexes", "memory.sqlite");
  const memoryDir = join(ctx.dataDir, "_memory");
  // `localFilesOnly` is the real safety gate for this automatic path: if the
  // embedding model is not already cached, the first embed throws immediately
  // (no ~470 MB download) and the caller skips. So session-start vectorization
  // can never trigger an unprompted download, even if the index db exists for
  // some other reason. The model is downloaded only by the explicit, consented
  // `/recall` setup, which uses the default network-enabled embedder.
  const embed = opts?.embed ?? vector.createLocalEmbedder({ localFilesOnly: !opts?.allowDownload });

  const sqlStore = new sqlite.MemorySqliteStore(dbPath);
  const vecStore = new vector.MemoryVectorStore({ db: dbPath });
  const archive = new sessionArchive.SessionArchiveStore(ctx.dataDir);
  try {
    // Memory: refresh the sqlite hard-filter index (no model needed) then its
    // vectors. Best-effort per step — a missing _memory dir must not abort the
    // session pass. `rebuildFromMemoryDir` mirrors the dir (upserts live rows,
    // prunes orphans of deleted/renamed files) so the vector prune below sees a
    // truthful row set.
    try {
      await sqlite.rebuildFromMemoryDir(sqlStore, memoryDir);
    } catch {
      // no _memory dir yet — nothing to index
    }
    // Incremental by content: the memory rebuild re-embeds only rows whose
    // embeddable text changed (content-hash compare) and prunes deleted ones;
    // sessions stay `onlyMissing` (lazy backlog of not-yet-chunked sessions).
    // So the per-session-start cost is bounded to what actually changed —
    // usually nothing.
    const mem = await vecStore.rebuild(sqlStore, embed);
    const sess = await vecStore.rebuildSessions(archive, embed, { onlyMissing: true });
    return { memories: mem.indexed, sessionChunks: sess.chunks };
  } finally {
    archive.close();
    vecStore.close();
    sqlStore.close();
  }
}
