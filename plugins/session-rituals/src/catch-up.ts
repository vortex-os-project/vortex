import type { ModuleContext } from "@vortex-os/core";
import { sessionArchive } from "@vortex-os/memory-extended";

/**
 * Start-of-session "catch-up": fold conversation transcripts into the local
 * search archive without the user ever having to wrap up a session.
 *
 * Two sources, one pass:
 *  - **local (a)** — this machine's own transcripts that are not archived yet,
 *    read from the agent's transcript store and scoped to the current project.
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
   * Transcript adapters for local ingest. Default: Claude Code only. Other
   * hosts (Codex, Gemini) can be added by a caller; tests inject fakes so the
   * scan never touches the real home directory.
   */
  readonly adapters?: sessionArchive.IngestParams["adapters"];
  /** Adapter environment override (e.g. a sandbox HOME). Tests use this. */
  readonly env?: sessionArchive.IngestParams["env"];
}

export async function catchUpSessions(
  ctx: ModuleContext,
  opts?: CatchUpOptions,
): Promise<CatchUpResult> {
  const dataDir = ctx.dataDir;
  const cwd = opts?.cwd ?? ctx.repoRoot;
  const adapters = opts?.adapters ?? [sessionArchive.claudeCodeAdapter];

  // (a) Ingest this machine's not-yet-archived transcripts for the current
  // project. Writes the normalized copy into the archive (which git syncs) and
  // a local DB row. Text only — no vectorization here.
  const ingestResult = await sessionArchive.ingest({ adapters, dataDir, cwd, env: opts?.env });

  // (b) Index normalized transcripts that arrived from another machine via git
  // pull — their text is on disk but this machine's DB has no row yet.
  const store = new sessionArchive.SessionArchiveStore(dataDir);
  let indexedPulled = 0;
  try {
    indexedPulled = store.reindexFromNormalized().indexed;
  } finally {
    store.close();
  }

  return {
    ingestedLocal: ingestResult.sessionsIngested,
    indexedPulled,
    errors: ingestResult.errors.length,
  };
}
