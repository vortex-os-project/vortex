import type { ModuleContext } from "@vortex-os/core";
// Type-only — erased at compile time, so importing it does NOT pull the
// `@vortex-os/memory-extended` add-on (or its native sqlite/level deps) into
// the module graph of consumers that only need the types. The runtime engine
// is loaded lazily inside the function body via `await import(...)`.
import type { sessionArchive } from "@vortex-os/memory-extended";

/**
 * Start-of-session "catch-up": fold conversation transcripts into the local
 * search archive without the user ever having to wrap up a session.
 *
 * Two sources, one pass:
 *  - **local (a)** — this machine's own transcripts that are not archived yet,
 *    read from every detected agent host's transcript store (Claude Code,
 *    Codex, Gemini) and scoped to the current project. Because all hosts are
 *    swept on every start, a single Claude Code session-start also folds in the
 *    Codex/Gemini sessions you ran in the same project, into one archive.
 *  - **pulled (b)** — transcripts created on another machine that arrived as
 *    normalized text via git sync. Their text is present but this machine's
 *    DB (local, derived, gitignored) has never indexed them.
 *
 * Text only — vectorization is deferred to recall/rebuild so session start
 * stays fast. The whole step is gated by `autoRecord.archive` at the call site
 * and is best-effort: callers should treat a thrown archive backend (e.g. the
 * native sqlite module not built) as "skip", never as a fatal start error.
 */
export interface CatchUpResult {
  /** Local transcripts newly archived this run (source a). */
  readonly ingestedLocal: number;
  /** Normalized transcripts from another machine newly indexed (source b). */
  readonly indexedPulled: number;
  /** Per-session ingest errors (source a). */
  readonly errors: number;
}

export interface CatchUpOptions {
  /** Restrict local ingest to one project's transcripts. Default: `ctx.repoRoot`. */
  readonly cwd?: string;
  /**
   * Transcript adapters for local ingest. Default: all CLI hosts — Claude Code,
   * Codex, and Gemini. Each adapter's `detect()` returns false when its host is
   * absent, so registering all three is ~free on a machine that only uses one.
   * (Claude Desktop is opt-in — it needs the `classic-level` dependency — so it
   * is not in the default set; a caller can add it.) Tests inject fakes (or a
   * sandbox `env.home`) so the scan never touches the real home directory.
   */
  readonly adapters?: sessionArchive.IngestParams["adapters"];
  /** Adapter environment override (e.g. a sandbox HOME). Tests use this. */
  readonly env?: sessionArchive.IngestParams["env"];
  /**
   * Live-guard override for the ingest (ms). The session-end finalize path
   * lowers this to the ending transcript's verified age so that one session is
   * admitted in the same hook run; everything else keeps the stock 30s guard
   * (`undefined` = ingest default). See finalize.ts for the safety argument.
   */
  readonly liveSessionSkipMs?: number;
  /**
   * Skip step (b) — indexing pulled normalized transcripts into the local DB.
   * The session-end path sets this (0.14.3): the host kills the SessionEnd
   * hook after an undocumented short grace at exit, and every millisecond
   * spent here is taken from the commit/push that must land inside that
   * window. Pulled-file indexing is a purely local, derived step (the DB is
   * never synced) and the next session start runs it unconditionally — so at
   * end it is deferred, never lost. Local ingest (a) is NOT affected: it
   * indexes its own sessions as part of writing them.
   */
  readonly skipPulledIndex?: boolean;
}

export async function catchUpSessions(
  ctx: ModuleContext,
  opts?: CatchUpOptions,
): Promise<CatchUpResult> {
  // Lazy-load the optional add-on. Base ships without `memory-extended`; this
  // import resolves only when the add-on is installed alongside it. The call
  // site already gates this step on `autoRecord.archive` and treats a thrown
  // backend as "skip", so a missing add-on surfaces as a normal load error
  // the caller can catch.
  const { sessionArchive } = await import("@vortex-os/memory-extended");

  const dataDir = ctx.dataDir;
  const cwd = opts?.cwd ?? ctx.repoRoot;
  const adapters = opts?.adapters ?? [
    sessionArchive.claudeCodeAdapter,
    sessionArchive.codexAdapter,
    sessionArchive.geminiAdapter,
  ];

  // (a) Ingest this machine's not-yet-archived transcripts for the current
  // project. Writes the normalized copy into the archive (which git syncs) and
  // a local DB row. Text only — no vectorization here.
  const ingestResult = await sessionArchive.ingest({
    adapters,
    dataDir,
    cwd,
    env: opts?.env,
    ...(opts?.liveSessionSkipMs !== undefined ? { liveSessionSkipMs: opts.liveSessionSkipMs } : {}),
  });

  // (b) Index normalized transcripts that arrived from another machine via git
  // pull — their text is on disk but this machine's DB has no row yet.
  // Deferred at session end (see CatchUpOptions.skipPulledIndex).
  let indexedPulled = 0;
  if (!opts?.skipPulledIndex) {
    const store = new sessionArchive.SessionArchiveStore(dataDir);
    try {
      indexedPulled = store.reindexFromNormalized().indexed;
    } finally {
      store.close();
    }
  }

  return {
    ingestedLocal: ingestResult.sessionsIngested,
    indexedPulled,
    errors: ingestResult.errors.length,
  };
}
