import type {
  EventRow,
  SessionMetadataRow,
  SessionArchiveStore,
} from "../sessionArchive/index.js";

/**
 * One archived session's content as the consolidator sees it — metadata
 * plus the full ordered event list. Kept separate from
 * `SessionArchiveStore` so the consolidator can shape its own
 * presentation (LLM prompts, fingerprint inputs) without coupling to the
 * archive's row layout.
 */
export interface ArchivedSession {
  readonly metadata: SessionMetadataRow;
  readonly events: readonly EventRow[];
}

export interface CollectSessionsOptions {
  /** Only sessions ingested strictly after this epoch-ms cutoff. */
  readonly sinceMs?: number;
  /** Cap the number of sessions returned. Newest-ingested first. */
  readonly limit?: number;
}

/**
 * Pull the recently-ingested sessions together with their event bodies.
 * Sessions with zero text events are dropped — they cannot drive a memory
 * proposal, and feeding them to the LLM only wastes tokens.
 */
export function collectRecentSessions(
  store: SessionArchiveStore,
  options?: CollectSessionsOptions,
): readonly ArchivedSession[] {
  const metas = store.listSessions({
    ...(options?.sinceMs !== undefined ? { sinceMs: options.sinceMs } : {}),
    ...(options?.limit !== undefined ? { limit: options.limit } : {}),
  });
  const out: ArchivedSession[] = [];
  for (const m of metas) {
    const events = store.readSessionEvents(m.host, m.sessionId);
    if (events.some((e) => (e.text ?? "").trim().length > 0)) {
      out.push({ metadata: m, events });
    }
  }
  return out;
}

/**
 * Render an archived session as a compact transcript for an LLM prompt.
 * Empty / tool-call-only events are dropped (they rarely carry the kind
 * of insight worth promoting to memory); the remaining events are joined
 * with `[<role>]` prefixes for the LLM to follow turn boundaries.
 */
export function renderSessionForPrompt(session: ArchivedSession): string {
  const lines: string[] = [];
  const header = session.metadata.startedAt
    ? `Session ${session.metadata.host}/${session.metadata.sessionId} (started ${session.metadata.startedAt})`
    : `Session ${session.metadata.host}/${session.metadata.sessionId}`;
  lines.push(`# ${header}`);
  for (const ev of session.events) {
    const text = (ev.text ?? "").trim();
    if (!text) continue;
    lines.push(`[${ev.kind}#${ev.idx}] ${text}`);
  }
  return lines.join("\n");
}
