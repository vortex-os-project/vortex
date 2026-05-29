import type { EmbedFn } from "./types.js";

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
 * Default model: `Xenova/paraphrase-multilingual-MiniLM-L12-v2` — 384-dim,
 * 50+ languages (incl. Korean), runs locally on CPU, no API key. Chosen as
 * the default because real corpora are often multilingual; the older
 * English-centric `all-MiniLM-L6-v2` scored poorly cross-lingual (e.g. an
 * English query against a Korean memory). The multilingual model's weights
 * are larger (~470 MB vs ~90 MB) — a one-time first-use download. For an
 * English-only corpus where download size matters, pass
 * `{ model: "Xenova/all-MiniLM-L6-v2" }`.
 *
 * NOTE: vectors are model-specific. Changing the model (default or not)
 * requires rebuilding the vector index (`npx rebuild-memory-vector`); the
 * dimension may match (both are 384) yet the embedding *spaces* differ, so
 * stale vectors would produce meaningless similarities until rebuilt.
 */
export interface LocalEmbedderOptions {
  /** HF model id. Default `Xenova/paraphrase-multilingual-MiniLM-L12-v2`. */
  readonly model?: string;
  /**
   * Pooling strategy passed to the feature-extraction pipeline. MiniLM is
   * trained for mean pooling; leave as default unless using another model.
   */
  readonly pooling?: "mean" | "cls";
}

const DEFAULT_MODEL = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";

/**
 * Build an {@link EmbedFn} backed by a local transformers pipeline. The
 * pipeline is created on first invocation and reused for the lifetime of
 * the returned function (so a `rebuild` over N memories loads the model
 * once, not N times).
 */
export function createLocalEmbedder(options?: LocalEmbedderOptions): EmbedFn {
  const model = options?.model ?? DEFAULT_MODEL;
  const pooling = options?.pooling ?? "mean";

  // Lazily-created, memoized pipeline promise. Typed loosely because the
  // dependency is optional-at-build-time and resolved at runtime.
  let pipePromise: Promise<(text: string, opts: unknown) => Promise<{ data: ArrayLike<number> }>> | null = null;

  async function getPipe() {
    if (pipePromise) return pipePromise;
    pipePromise = (async () => {
      // Runtime-resolved specifier: keeps tsc from requiring the module's
      // types at build time. The package is a runtime dependency.
      const specifier = "@huggingface/transformers";
      let mod: { pipeline: (task: string, model: string) => Promise<unknown> };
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
      const extractor = (await pipeline("feature-extraction", model)) as (
        text: string,
        opts: unknown,
      ) => Promise<{ data: ArrayLike<number> }>;
      return extractor;
    })();
    return pipePromise;
  }

  return async (text: string) => {
    const extractor = await getPipe();
    const output = await extractor(text, { pooling, normalize: true });
    return Float32Array.from(output.data);
  };
}
