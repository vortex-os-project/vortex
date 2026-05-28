import type { AdapterOptions, VortexTranscriptEvent, VortexTranscriptSession } from "./types.js";

// ANSI escape sequence regex — CSI (ESC[) and Fe sequences (ESC@-_).
// Same pattern used by the ansi-regex / strip-ansi npm packages.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

/** Strip ANSI escape sequences from a string. Adapter authors call this on free-text fields
 *  (tool_result content, message text where the host emits coloured output). */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

/** Apply the optional redaction hook to every event in a session. Returns a fresh session value. */
export function applyRedact(
  session: VortexTranscriptSession,
  options: AdapterOptions | undefined,
): VortexTranscriptSession {
  if (!options?.redact) return session;
  const redact = options.redact;
  return {
    ...session,
    events: session.events.map((ev) => redact(ev)),
  };
}

/**
 * Derive `turnId` per event by treating each `user_message` as a turn boundary.
 * Returns a parallel array; callers map it back onto their event list.
 *
 * Used by Claude Code (`parentUuid` chain is collapsed before calling) and by Gemini.
 * Codex uses `event_msg/task_started.payload.turn_id` directly and skips this helper.
 */
export function deriveTurnIdsByUserBoundary(
  events: ReadonlyArray<Pick<VortexTranscriptEvent, "kind">>,
): readonly string[] {
  const out: string[] = new Array(events.length);
  let currentTurn = "turn-0";
  let counter = 0;
  events.forEach((ev, idx) => {
    if (ev.kind === "user_message") {
      currentTurn = `turn-${counter}`;
      counter++;
    }
    out[idx] = currentTurn;
  });
  return out;
}
