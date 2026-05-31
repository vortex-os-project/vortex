// Types shared across the sessionArchive namespace.
// Schema is captured in docs/transcript-adapter-design.md — keep this file aligned with that document.

/**
 * Hard cap on a single transcript's on-disk size. Files larger than this are
 * skipped at ingest (a `skip` progress event with reason `"oversize"` is
 * emitted) and not read into memory, bounding the worst-case heap a single
 * descriptor can demand. 50 MiB is far above any real session and well below a
 * memory-pressure threshold.
 */
export const MAX_TRANSCRIPT_BYTES = 50 * 1024 * 1024;

export type HostId = "claude-code" | "codex" | "gemini" | "claude-desktop" | string;

export interface VortexTranscriptSession {
  readonly host: HostId;
  readonly sessionId: string;
  readonly cwd: string;
  readonly startedAt: string;          // ISO-8601
  readonly endedAt?: string;
  readonly model?: string;
  readonly cliVersion?: string;
  readonly events: readonly VortexTranscriptEvent[];
}

export type VortexTranscriptEvent =
  | UserMessageEvent
  | AssistantMessageEvent
  | ToolCallEvent
  | ToolResultEvent
  | AttachmentEvent
  | UsageEvent
  | MetaEvent;

export interface UserMessageEvent {
  readonly kind: "user_message";
  readonly turnId: string;
  readonly at: string;
  readonly text: string;
  readonly hostRaw?: unknown;
}

export interface AssistantMessageEvent {
  readonly kind: "assistant_message";
  readonly turnId: string;
  readonly at: string;
  readonly text: string;
  readonly thinking?: string;
  readonly hostRaw?: unknown;
}

export interface ToolCallEvent {
  readonly kind: "tool_call";
  readonly turnId: string;
  readonly at: string;
  readonly name: string;
  readonly input: unknown;
  readonly toolUseId: string;
  readonly hostRaw?: unknown;
}

export interface ToolResultEvent {
  readonly kind: "tool_result";
  readonly turnId: string;
  readonly at: string;
  readonly toolUseId: string;
  readonly content: string;
  readonly isError?: boolean;
  readonly hostRaw?: unknown;
}

export interface AttachmentEvent {
  readonly kind: "attachment";
  readonly turnId: string;
  readonly at: string;
  readonly path?: string;
  readonly mime?: string;
  readonly hostRaw?: unknown;
}

export interface UsageEvent {
  readonly kind: "usage";
  readonly turnId: string;
  readonly at: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedTokens?: number;
  readonly hostRaw?: unknown;
}

export interface MetaEvent {
  readonly kind: "meta";
  readonly at: string;
  readonly payload: unknown;
}

export interface SessionDescriptor {
  readonly host: HostId;
  readonly sessionId: string;
  readonly cwd: string;
  readonly path: string;                            // absolute path on disk (file for CLI hosts, LevelDB dir for Claude Desktop)
  readonly mtimeMs: number;
  readonly bytes: number;
}

export interface AdapterEnv {
  readonly home: string;                            // user home dir (%USERPROFILE% on Windows, $HOME on Unix)
  readonly platform: NodeJS.Platform;
  readonly now: () => Date;                         // injectable for testing
}

export interface ListQuery {
  readonly cwd?: string;
  readonly cwdAnywhere?: boolean;                   // skip cwd filter — return everything the adapter sees
  readonly since?: string;                          // ISO-8601 lower bound for session start
}

/**
 * Host-specific transcript adapter. Each first-party host (Claude Code / Codex / Gemini /
 * Claude Desktop) implements this once; external hosts (Cursor, Zed, etc.) can implement
 * it externally and be passed into ingest() at the consumer side.
 *
 * Adapters are stateless: open files, read, close. The orchestrator tracks ingestion progress.
 */
export interface TranscriptAdapter {
  readonly host: HostId;

  /** Cheap probe — does this host appear to be installed on this machine? */
  detect(env: AdapterEnv): Promise<boolean>;

  /** All sessions found on disk, optionally filtered by cwd / since. */
  list(query: ListQuery, env: AdapterEnv): Promise<readonly SessionDescriptor[]>;

  /** Read a single session and yield normalized events. */
  read(descriptor: SessionDescriptor, env: AdapterEnv): Promise<VortexTranscriptSession>;
}

export interface AdapterOptions {
  /** Optional redaction hook — runs after normalization, before storage. First-party adapters leave this undefined. */
  readonly redact?: (event: VortexTranscriptEvent) => VortexTranscriptEvent;
}

/**
 * Typed error surfaced when the Claude Desktop adapter cannot open the LevelDB
 * because Claude Desktop is running and holds the lock. The orchestrator catches
 * this specifically and surfaces a user-facing "quit Desktop and retry" message
 * instead of a stack trace.
 */
export class ClaudeDesktopRunningError extends Error {
  readonly host: HostId = "claude-desktop";
  constructor(message = "Claude Desktop is currently running and holds the LevelDB lock. Quit it (system tray → Quit) and retry.") {
    super(message);
    this.name = "ClaudeDesktopRunningError";
  }
}
