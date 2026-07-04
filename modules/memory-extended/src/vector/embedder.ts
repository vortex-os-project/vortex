import type { EmbedFn, EmbedKind } from "./types.js";

/**
 * Default local embedder (operator decision 1 / 2026-05-29).
 *
 * Ships with `@vortex-os/memory-extended` so installing the package gives
 * you a working embedder with no separate manual step. The embedding
 * *library* (`@huggingface/transformers`) is a declared dependency and
 * installs with the package; the embedding *model weights* download once on
 * first call and are cached by the library thereafter. Nothing the operator
 * has to fetch by hand.
 *
 * The heavy library is loaded lazily — and via a runtime-resolved
 * specifier so the TypeScript build does not require its types to be
 * present. Hosts that prefer an API embedder (OpenAI / Voyage) simply pass
 * their own `EmbedFn` and never trigger this code path.
 *
 * Default model: `Xenova/multilingual-e5-small` — 384-dim, 50+ languages
 * (incl. Korean), 512-token input, runs locally on CPU, no API key. Same
 * weight class as the older MiniLM default (~118M, ~470 MB) but it is a
 * *retrieval-trained* model (better at query↔document matching than a
 * paraphrase model) and accepts 512 tokens vs MiniLM's 128, easing the
 * within-chunk truncation that hurt session recall.
 *
 * **e5 prefixes (asymmetric):** e5 expects `"query: "` before a search query
 * and `"passage: "` before an indexed document. This embedder applies them
 * automatically from `kind` (passed by the store: indexing → passage,
 * recall → query). If you override `model` to a *symmetric* model
 * (MiniLM, all-MiniLM-L6-v2) pass `prefixes: null` to disable them.
 *
 * NOTE: vectors are model-specific. Changing the model requires rebuilding
 * the vector index (`npx rebuild-memory-vector`); even when the dimension
 * matches, the embedding *spaces* differ, so stale vectors would produce
 * meaningless similarities until rebuilt.
 */
export interface LocalEmbedderOptions {
  /** HF model id. Default `Xenova/multilingual-e5-small`. */
  readonly model?: string;
  /**
   * Pooling strategy passed to the feature-extraction pipeline. e5 and
   * MiniLM both use mean pooling; leave as default unless using another model.
   */
  readonly pooling?: "mean" | "cls";
  /**
   * Instruction prefixes for asymmetric retrieval models. Default = e5's
   * `query:` / `passage:`. Pass `null` for symmetric models (no prefix).
   */
  readonly prefixes?: { readonly query: string; readonly passage: string } | null;
  /**
   * Load only from the local model cache — never hit the network. When the
   * model is not yet cached this makes the **first embed fail fast (no
   * download)** instead of blocking on a ~470 MB fetch. Use it for
   * automatic/background paths (e.g. session-start vectorization) so they can
   * never trigger an unprompted download: if the model is absent they error
   * immediately and the caller skips. The explicit, user-consented `/recall`
   * setup uses the default (`false`) and is what brings the model into the
   * cache in the first place.
   */
  readonly localFilesOnly?: boolean;
}

const DEFAULT_MODEL = "Xenova/multilingual-e5-small";
const E5_PREFIXES = { query: "query: ", passage: "passage: " } as const;

/**
 * Hard cap on embed INPUT length (characters). The transformer tokenizer is
 * O(n²) on a single huge string, and only ~512 tokens survive truncation
 * anyway — so a pathological input (e.g. one ~480k-char conversation turn) spun
 * for ~1.5h / overflowed the stack BEFORE the model ever truncated, stalling the
 * whole index build (and starving its lock heartbeat). Capping the raw string to
 * 8000 chars — far more than 512 tokens' worth in any script — removes the O(n²)
 * blow-up with no quality loss (the kept tokens are identical). Applied at the
 * single embed choke point so EVERY path is covered: session chunks, memories,
 * and queries (queries are short, so unaffected). Verified: a 480k-char turn went
 * 1.5h-hang → ~8s.
 */
export const MAX_EMBED_CHARS = 8000;

/**
 * The exact text the embedder will actually see for `text` (the cap applied).
 * Content-hash callers MUST hash THIS, not the raw text: hashing the full text
 * while embedding only the capped prefix made every >8000-char memory whose
 * tail changed re-embed into an IDENTICAL vector (harmless but wasted model
 * runs — the "memory hash cap" follow-up to the 0.7.3 input cap).
 */
export function embedInputText(text: string): string {
  return text.length > MAX_EMBED_CHARS ? text.slice(0, MAX_EMBED_CHARS) : text;
}

/**
 * Build an {@link EmbedFn} backed by a local transformers pipeline. The
 * pipeline is created on first invocation and reused for the lifetime of
 * the returned function (so a `rebuild` over N memories loads the model
 * once, not N times).
 */
export function createLocalEmbedder(options?: LocalEmbedderOptions): EmbedFn {
  const model = options?.model ?? DEFAULT_MODEL;
  const pooling = options?.pooling ?? "mean";
  // undefined → e5 defaults; null → disabled (symmetric models).
  const prefixes = options?.prefixes === undefined ? E5_PREFIXES : options.prefixes;
  const localFilesOnly = options?.localFilesOnly ?? false;

  // Lazily-created, memoized pipeline promise. Typed loosely because the
  // dependency is optional-at-build-time and resolved at runtime.
  let pipePromise: Promise<(text: string, opts: unknown) => Promise<{ data: ArrayLike<number> }>> | null = null;

  async function getPipe() {
    if (pipePromise) return pipePromise;
    pipePromise = (async () => {
      // Runtime-resolved specifier: keeps tsc from requiring the module's
      // types at build time. The package is a runtime dependency.
      const specifier = "@huggingface/transformers";
      let mod: { pipeline: (task: string, model: string, opts?: unknown) => Promise<unknown> };
      try {
        mod = (await import(specifier)) as typeof mod;
      } catch (e) {
        throw new Error(
          `createLocalEmbedder: failed to load "@huggingface/transformers". ` +
            `It ships as a dependency of @vortex-os/memory-extended; if it is missing, ` +
            `run \`npm install\`, or pass your own EmbedFn (e.g. an OpenAI adapter) ` +
            `to avoid the local model entirely. Original error: ${(e as Error).message}`,
        );
      }
      const pipeline = mod.pipeline;
      // Pin CPU explicitly. The local embedder must NEVER run on the GPU: on a
      // machine with an integrated GPU (which shares system RAM) a GPU execution
      // provider would contend with the desktop compositor and risk a driver
      // timeout/hang during a long index — keeping the heavy work on the CPU keeps
      // it off the display path. CPU is already transformers.js's Node default;
      // pinning it guards against a future default drifting to GPU/DML.
      // `local_files_only` keeps transformers.js off the network: a cache miss
      // throws immediately instead of downloading ~470 MB (background callers pass
      // it so an unprompted fetch can never happen).
      const extractor = (await pipeline(
        "feature-extraction",
        model,
        { device: "cpu", ...(localFilesOnly ? { local_files_only: true } : {}) },
      )) as (text: string, opts: unknown) => Promise<{ data: ArrayLike<number> }>;
      return extractor;
    })();
    return pipePromise;
  }

  return async (text: string, kind?: EmbedKind) => {
    const extractor = await getPipe();
    const prefix = prefixes ? (kind === "query" ? prefixes.query : prefixes.passage) : "";
    // Cap raw input BEFORE tokenization — see MAX_EMBED_CHARS. The model truncates
    // to its token limit regardless, so this is lossless but avoids the O(n²) hang.
    const capped = embedInputText(text);
    const output = await extractor(prefix + capped, { pooling, normalize: true });
    return Float32Array.from(output.data);
  };
}
