import { randomUUID } from "node:crypto";
import { cp, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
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
  /**
   * Where the model weights are cached. Default {@link defaultModelCacheDir}
   * (a per-user folder OUTSIDE node_modules). See that function for why.
   * It also becomes the library's global `env.cacheDir` when the model loads
   * (see getPipe), so other transformers.js users in the same process share it.
   */
  readonly cacheDir?: string;
}

const DEFAULT_MODEL = "Xenova/multilingual-e5-small";

/**
 * The per-user model cache: `VORTEX_MX_MODEL_DIR`, else
 * `~/.vortex/memory-extended/models` (same convention as computer-use's voice
 * model under `~/.vortex/computer-use/`).
 *
 * Why not the library default: transformers.js caches inside its OWN package
 * folder (`node_modules/@huggingface/transformers/.cache`), and npm replaces
 * that folder whenever the library version changes — so any dependency bump
 * silently deleted the ~470 MB model and every user re-downloaded it
 * (measured 2026-12-05: 3.8.1 → 4.3.2 removes `.cache`). A per-user folder
 * survives upgrades and is shared by every instance on the machine.
 */
export function defaultModelCacheDir(): string {
  const env = process.env.VORTEX_MX_MODEL_DIR;
  if (env && env.trim()) return env.trim();
  // An empty HOME makes homedir() return "" (no throw) and join() a RELATIVE path that
  // changes with the working folder — refuse it so the caller falls back (PR #3 round 4).
  const home = homedir();
  if (!home || !isAbsolute(home)) throw new Error("no usable home folder for the model cache");
  return join(home, ".vortex", "memory-extended", "models");
}

/** A file touched this recently may still be mid-download by another process. */
export const MIGRATE_SETTLE_MS = 2 * 60 * 1000;
/** A temp copy older than this is an interrupted migration, safe to remove. */
export const STALE_TEMP_MS = 60 * 60 * 1000;

/**
 * Copy only a model that looks fully downloaded: config + tokenizer + at least
 * one ONNX weight file, and nothing modified within {@link MIGRATE_SETTLE_MS}
 * (transformers writes straight to the final filename, so a file still being
 * written would otherwise be copied truncated and then trusted forever).
 */
async function isCompleteAndSettled(dir: string, now: number): Promise<boolean> {
  try {
    const required = [join(dir, "config.json"), join(dir, "tokenizer.json")];
    const onnx = (await readdir(join(dir, "onnx"))).filter((f) => f.endsWith(".onnx"));
    if (onnx.length === 0) return false;
    for (const f of [...required, ...onnx.map((o) => join(dir, "onnx", o))]) {
      const s = await stat(f);
      if (s.size === 0 || now - s.mtimeMs < MIGRATE_SETTLE_MS) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Remove `<dest>.tmp-*` siblings left by a killed migration (older than STALE_TEMP_MS). */
async function sweepStaleTemps(dest: string, now: number): Promise<void> {
  const parent = dirname(dest);
  const prefix = `${basename(dest)}.tmp-`;
  // Only the exact shape this module creates (`.tmp-<pid>-<uuid>`), so an
  // unrelated folder that merely shares the prefix is never touched.
  const OURS = /^\d+-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  let names: string[];
  try {
    names = await readdir(parent);
  } catch {
    return;
  }
  for (const n of names) {
    if (!n.startsWith(prefix) || !OURS.test(n.slice(prefix.length))) continue;
    const p = join(parent, n);
    try {
      if (now - (await stat(p)).mtimeMs > STALE_TEMP_MS) await rm(p, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * One-time carry-over of a model already downloaded into the library's old
 * in-package cache, so moving the cache does not cost a re-download.
 * Copies (never moves — an older process may still be reading it) into a
 * temp sibling and renames it into place, so a concurrent or interrupted run
 * can never expose a half-copied model; the loser of a race just discards its
 * temp copy. Best-effort: any failure leaves things as before, and the normal
 * load path then downloads (or, with `localFilesOnly`, fails fast) as it
 * always did. Returns what happened, for tests.
 */
export async function migrateLegacyModelCache(
  legacyCacheDir: string | null | undefined,
  cacheDir: string,
  model: string,
): Promise<"migrated" | "skipped"> {
  if (!legacyCacheDir || resolve(legacyCacheDir) === resolve(cacheDir)) return "skipped";
  const parts = model.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return "skipped";
  const src = join(legacyCacheDir, ...parts);
  const dest = join(cacheDir, ...parts);
  if (await exists(dest)) return "skipped";
  if (!(await isCompleteAndSettled(src, Date.now()))) return "skipped";
  await sweepStaleTemps(dest, Date.now());
  // Unique per call (not just per process): two embedders in one process can
  // race too, and a shared temp name made every racer fail (verify caught it).
  const tmp = `${dest}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await cp(src, tmp, { recursive: true, errorOnExist: false });
    await mkdir(join(dest, ".."), { recursive: true });
    await rename(tmp, dest);
    return "migrated";
  } catch {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    return "skipped";
  }
}
/**
 * The library's cache setting as found on the first load (normally its
 * in-package `.cache` default), captured before {@link createLocalEmbedder} repoints the global
 * `env.cacheDir`, so it stays the legacy carry-over source for every embedder.
 */
let libraryDefaultCacheDir: string | null | undefined;

/** Tail of the module-wide load queue (see getPipe in createLocalEmbedder). */
let loadQueue: Promise<void> = Promise.resolve();

/** The two files transformers 4.x's discovery step reads before any load (see getPipe). */
async function hasDiscoveryFiles(cacheDir: string, model: string): Promise<boolean> {
  const parts = model.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return false;
  const dir = join(cacheDir, ...parts);
  return (await exists(join(dir, "config.json"))) && (await exists(join(dir, "tokenizer_config.json")));
}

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
  // homedir() can throw (no HOME, no passwd entry). Then fall back to the library's own
  // cache location — the pre-0.7.8 behaviour — instead of failing the factory (PR #3 round 3).
  let cacheDir: string | null = options?.cacheDir ?? null;
  if (cacheDir === null) {
    try {
      cacheDir = defaultModelCacheDir();
    } catch {
      cacheDir = null;
    }
  }

  // Lazily-created, memoized pipeline promise. Typed loosely because the
  // dependency is optional-at-build-time and resolved at runtime.
  let pipePromise: Promise<(text: string, opts: unknown) => Promise<{ data: ArrayLike<number> }>> | null = null;

  async function getPipe() {
    if (pipePromise) return pipePromise;
    // Loads run one at a time across embedders: each sets the library's global
    // cache folder (below) and needs it to stay put until its load is done.
    pipePromise = loadQueue.then(async () => {
      // Runtime-resolved specifier: keeps tsc from requiring the module's
      // types at build time. The package is a runtime dependency.
      const specifier = "@huggingface/transformers";
      let mod: {
        pipeline: (task: string, model: string, opts?: unknown) => Promise<unknown>;
        env?: { cacheDir: string | null };
      };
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
      // Move the cache out of node_modules (see defaultModelCacheDir), carrying
      // over a model the old in-package cache already holds. The legacy source
      // is the library's cache setting as found on the first load (normally its
      // in-package default), captured before we first change it below.
      if (libraryDefaultCacheDir === undefined) libraryDefaultCacheDir = mod.env?.cacheDir ?? null;
      if (cacheDir) await migrateLegacyModelCache(libraryDefaultCacheDir, cacheDir, model);
      // The new dir is passed per pipeline as `cache_dir`, but 4.x (through at
      // least 4.3.2) first runs a file-discovery step that ignores `cache_dir`
      // and `local_files_only`: it reads config.json and probes
      // tokenizer_config.json through the GLOBAL `env.cacheDir`, going to the
      // network on a miss. Pointing the global at the same dir lets that step
      // find the cached files, so a cached model loads with no network at all
      // (offline, it otherwise failed before reaching the cached weights).
      if (cacheDir && mod.env) mod.env.cacheDir = cacheDir;
      // `local_files_only` cannot stop that discovery step from fetching, so
      // check the two files it reads ourselves and fail fast before calling the
      // library — the background no-network guarantee, kept on any version.
      if (localFilesOnly) {
        const dir = cacheDir ?? mod.env?.cacheDir ?? null;
        if (!dir || !(await hasDiscoveryFiles(dir, model))) {
          throw new Error(
            `createLocalEmbedder: model "${model}" is not in the local cache (${dir}) ` +
              `and localFilesOnly is set, so it is not downloaded.`,
          );
        }
      }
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
        {
          device: "cpu",
          ...(cacheDir ? { cache_dir: cacheDir } : {}),
          // For the DEFAULT model, dtype is pinned to fp32 (its current CPU
          // default) so a library upgrade that changes the default can neither
          // swap the weight file (re-download) nor shift vectors away from an
          // existing index (3.8.1 vs 4.3.2 at fp32 measured identical to ~1e-7,
          // 2026-12-05). A custom model keeps the library's own choice (it may
          // declare e.g. q8 in its config, and its index was built that way).
          ...(model === DEFAULT_MODEL ? { dtype: "fp32" } : {}),
          ...(localFilesOnly ? { local_files_only: true } : {}),
        },
      )) as (text: string, opts: unknown) => Promise<{ data: ArrayLike<number> }>;
      return extractor;
    });
    // The next load waits for this one to settle, success or failure.
    loadQueue = pipePromise.then(
      () => undefined,
      () => undefined,
    );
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
