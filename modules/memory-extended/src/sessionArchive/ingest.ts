import { homedir } from "node:os";
import { SessionArchiveStore } from "./store.js";
import { applyRedact } from "./normalize.js";
import { ClaudeDesktopRunningError, MAX_TRANSCRIPT_BYTES } from "./types.js";
import type {
  AdapterEnv,
  AdapterOptions,
  HostId,
  ListQuery,
  SessionDescriptor,
  TranscriptAdapter,
} from "./types.js";

const DEFAULT_LIVE_SKIP_MS = 30_000;

export interface IngestParams {
  readonly adapters: readonly TranscriptAdapter[];
  /** Where to write `_session-archive/`. Typically the instance's `data/` directory. */
  readonly dataDir: string;
  /** Filter to sessions started in this cwd. Omit (or use `cwdAnywhere`) to ingest everything. */
  readonly cwd?: string;
  readonly cwdAnywhere?: boolean;
  /** ISO-8601 lower bound for session start. */
  readonly since?: string;
  /** Redaction hook + future per-adapter options. */
  readonly options?: AdapterOptions;
  /** Skip sessions whose source mtime is within this many ms of `now`. Default 30 seconds. */
  readonly liveSessionSkipMs?: number;
  /**
   * Skip sessions with fewer than this many `user_message` events (default 1):
   * a session that was opened and closed without the user ever typing has no
   * recall value and would only pollute the archive and search results. Set 0
   * to archive everything. Note a skipped-as-empty session is re-listed and
   * re-read on every run (it never gets a store row) — acceptable because such
   * transcripts are tiny and the host prunes them on its own schedule.
   */
  readonly minUserMessages?: number;
  /** Optional progress callback for UI / logging. */
  readonly onProgress?: (event: ProgressEvent) => void;
  /** Optional env overrides — for testing or running against a fake home. */
  readonly env?: Partial<AdapterEnv>;
}

export type ProgressEvent =
  | { kind: "detect"; host: HostId; present: boolean }
  | { kind: "list"; host: HostId; count: number }
  | { kind: "read"; host: HostId; sessionId: string }
  | {
      kind: "skip";
      host: HostId;
      sessionId: string;
      reason:
        | "live"
        | "already-ingested"
        | "oversize"
        | "no-user-input"
        | "worker-session"
        | "probe-session";
    }
  | { kind: "host-skip"; host: HostId; reason: string }
  | { kind: "error"; host: HostId; sessionId?: string; error: Error };

export interface IngestResult {
  readonly hostsDetected: readonly HostId[];
  readonly sessionsListed: number;
  readonly sessionsIngested: number;
  readonly sessionsSkipped: number;
  readonly errors: ReadonlyArray<{ host: HostId; sessionId?: string; error: Error }>;
}

/**
 * Orchestrator: detect adapters in parallel, list sessions, read each end-to-end, apply optional
 * redaction, persist via `SessionArchiveStore`. Idempotent — re-runs only ingest sessions whose
 * source mtime advanced past the last persisted value.
 *
 * `ClaudeDesktopRunningError` thrown by the Claude Desktop adapter's `list()` is caught at the
 * host level: that host is skipped (with a `host-skip` progress event) but the orchestrator
 * continues with the remaining adapters.
 */
export async function ingest(params: IngestParams): Promise<IngestResult> {
  const env: AdapterEnv = {
    home: params.env?.home ?? homedir(),
    platform: params.env?.platform ?? process.platform,
    now: params.env?.now ?? (() => new Date()),
  };
  const liveSkipMs = params.liveSessionSkipMs ?? DEFAULT_LIVE_SKIP_MS;
  const minUserMessages = params.minUserMessages ?? 1;
  const nowMs = env.now().getTime();
  const emit = params.onProgress ?? (() => {});

  const store = new SessionArchiveStore(params.dataDir);
  const errors: Array<{ host: HostId; sessionId?: string; error: Error }> = [];
  const hostsDetected: HostId[] = [];
  let sessionsListed = 0;
  let sessionsIngested = 0;
  let sessionsSkipped = 0;

  try {
    // 1. detect all adapters in parallel
    const detections = await Promise.all(
      params.adapters.map(async (adapter) => {
        try {
          const present = await adapter.detect(env);
          emit({ kind: "detect", host: adapter.host, present });
          return present ? adapter : null;
        } catch (err) {
          const error = toError(err);
          errors.push({ host: adapter.host, error });
          emit({ kind: "error", host: adapter.host, error });
          return null;
        }
      }),
    );
    const active = detections.filter((a): a is TranscriptAdapter => a !== null);
    hostsDetected.push(...active.map((a) => a.host));

    // 2. list + read + store per host
    const listQuery: ListQuery = {
      cwd: params.cwd,
      cwdAnywhere: params.cwdAnywhere,
      since: params.since,
    };

    for (const adapter of active) {
      let descriptors: readonly SessionDescriptor[];
      try {
        descriptors = await adapter.list(listQuery, env);
      } catch (err) {
        if (err instanceof ClaudeDesktopRunningError) {
          emit({ kind: "host-skip", host: adapter.host, reason: err.message });
          errors.push({ host: adapter.host, error: err });
          continue;
        }
        const error = toError(err);
        errors.push({ host: adapter.host, error });
        emit({ kind: "error", host: adapter.host, error });
        continue;
      }
      emit({ kind: "list", host: adapter.host, count: descriptors.length });
      sessionsListed += descriptors.length;

      for (const descriptor of descriptors) {
        // Size cap: `descriptor.bytes` was captured from stat.size in list().
        // Skip (and emit) before reading so one oversized file can never be
        // pulled into memory.
        if (descriptor.bytes > MAX_TRANSCRIPT_BYTES) {
          sessionsSkipped++;
          emit({
            kind: "skip",
            host: adapter.host,
            sessionId: descriptor.sessionId,
            reason: "oversize",
          });
          continue;
        }
        if (nowMs - descriptor.mtimeMs < liveSkipMs) {
          sessionsSkipped++;
          emit({
            kind: "skip",
            host: adapter.host,
            sessionId: descriptor.sessionId,
            reason: "live",
          });
          continue;
        }
        if (store.hasIngested(descriptor.host, descriptor.sessionId, descriptor.mtimeMs)) {
          sessionsSkipped++;
          emit({
            kind: "skip",
            host: adapter.host,
            sessionId: descriptor.sessionId,
            reason: "already-ingested",
          });
          continue;
        }

        emit({ kind: "read", host: adapter.host, sessionId: descriptor.sessionId });
        try {
          const session = await adapter.read(descriptor, env);
          // Empty-session gate: nothing the user ever said → nothing to recall.
          // Checked after read (the descriptor can't know) and before any write,
          // so an opened-and-abandoned session leaves no archive footprint.
          if (
            minUserMessages > 0 &&
            session.events.filter((e) => e.kind === "user_message").length < minUserMessages
          ) {
            sessionsSkipped++;
            emit({
              kind: "skip",
              host: adapter.host,
              sessionId: descriptor.sessionId,
              reason: "no-user-input",
            });
            continue;
          }
          // Worker / probe gate (2026-06-28..29): some sessions are extraction machinery or trivial
          // health-probes, NOT real conversations — they pollute recall and show as a phantom extraction
          // backlog, and a probe RE-INGESTS forever (its host log survives, so every sync re-copies it).
          // Skip two classes:
          //   - ontos extraction workers — fixed prompt tagged "VORTEX_ONTOS_WORKER_SESSION" / "You are
          //     the ontos extraction worker".
          //   - trivial probes — a short prompt like "Respond with exactly: OK".
          // We inspect the first TWO user messages, not just the first: Codex CLI auto-loads AGENTS.md as
          // user-message #1, so the real prompt is #2 (Claude `-p` workers put the prompt at #1). Limiting
          // to the head — and requiring the probe text to be SHORT — keeps a real conversation that merely
          // mentions a marker, or says "exactly" mid-stream, from being excluded.
          const headUser = session.events
            .filter((e) => e.kind === "user_message")
            .slice(0, 2)
            .map((e) => String((e as { text?: string }).text ?? ""));
          const isWorkerSession = headUser.some((t) =>
            /VORTEX_ONTOS_WORKER_SESSION|You are the ontos extraction worker/.test(t),
          );
          // A probe's WHOLE message is "respond with exactly <short single token>" (e.g. "Respond with
          // exactly: OK") and nothing else. The $-anchored single-token shape is what keeps a REAL short
          // prompt like "Respond with exactly the SQL for X" (substantive text after "exactly") from being
          // dropped — Codex review 2026-06-29 flagged the looser `\bexactly\b` form as data-loss-prone.
          const isProbeSession = headUser.some((t) => {
            const s = t.trim();
            return (
              s.length < 120 &&
              /^(respond|reply|answer|say|print|output|echo)\s+(with\s+)?(only\s+)?exactly[\s:]+["']?[\w.\-]{1,15}["']?[.!\s]*$/i.test(
                s,
              )
            );
          });
          if (isWorkerSession || isProbeSession) {
            sessionsSkipped++;
            emit({
              kind: "skip",
              host: adapter.host,
              sessionId: descriptor.sessionId,
              reason: isWorkerSession ? "worker-session" : "probe-session",
            });
            continue;
          }
          const normalized = applyRedact(session, params.options);
          store.writeSession(normalized, descriptor.path, descriptor.mtimeMs);
          sessionsIngested++;
        } catch (err) {
          const error = toError(err);
          errors.push({ host: adapter.host, sessionId: descriptor.sessionId, error });
          emit({ kind: "error", host: adapter.host, sessionId: descriptor.sessionId, error });
        }
      }
    }
  } finally {
    store.close();
  }

  return {
    hostsDetected,
    sessionsListed,
    sessionsIngested,
    sessionsSkipped,
    errors,
  };
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}
