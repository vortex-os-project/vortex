# Transcript Adapter Design (Phase 11b — `sessionArchive` namespace)

> Design reference for the `sessionArchive` namespace of `@vortex-os/memory-extended`. Captured before construction so Phase 11b has a stable target. Not a spec — choices may revise during construction.
>
> Loaded only when planning or starting Phase 11b. Sister doc: [memory-extended-design.md](./memory-extended-design.md).

## Goal & non-goals

**Goal.** Define a host-agnostic adapter interface that lets the `sessionArchive` namespace ingest conversation transcripts from multiple LLM CLI hosts using a single ingestion pipeline. Ship three first-party adapters: Claude Code CLI, Codex CLI, Gemini CLI.

**Non-goals.**
- Live mid-session reaction. The hook reads *previous* sessions at start time; tail-follow is a later optimization.
- Multi-modal content (images, audio). Phase 11b text-only; binary attachments recorded as opaque references.
- Cloud-only hosts (Claude Desktop, Claude on web). LevelDB / cloud-API path is acknowledged but deferred — see [Deferred hosts](#deferred-hosts).

## The standard event schema

All adapters normalize host-specific JSONL into a single `VortexTranscriptEvent` shape. The schema is intentionally narrow — anything host-specific that does not fit the common fields lives under `hostRaw`.

```ts
export interface VortexTranscriptSession {
  readonly host: "claude-code" | "codex" | "gemini" | string;
  readonly sessionId: string;          // host's session UUID, unmodified
  readonly cwd: string;                // absolute path the session ran in
  readonly startedAt: string;          // ISO-8601
  readonly endedAt?: string;           // present only if session has terminated
  readonly model?: string;             // host-reported model identifier, when available
  readonly cliVersion?: string;
  readonly events: readonly VortexTranscriptEvent[];
}

export type VortexTranscriptEvent =
  | { kind: "user_message"; turnId: string; at: string; text: string; hostRaw?: unknown }
  | { kind: "assistant_message"; turnId: string; at: string; text: string; thinking?: string; hostRaw?: unknown }
  | { kind: "tool_call"; turnId: string; at: string; name: string; input: unknown; toolUseId: string; hostRaw?: unknown }
  | { kind: "tool_result"; turnId: string; at: string; toolUseId: string; content: string; isError?: boolean; hostRaw?: unknown }
  | { kind: "attachment"; turnId: string; at: string; path?: string; mime?: string; hostRaw?: unknown }
  | { kind: "usage"; turnId: string; at: string; inputTokens?: number; outputTokens?: number; cachedTokens?: number; hostRaw?: unknown }
  | { kind: "meta"; at: string; payload: unknown };          // catch-all for host-specific events that do not map cleanly
```

`hostRaw` preserves the original JSON object from the host's JSONL. The recall pipeline (Phase 11c) reads only the normalized fields; `hostRaw` is kept for audit and for future enrichment without re-parsing.

## The adapter interface

```ts
export interface TranscriptAdapter {
  readonly host: string;                          // "claude-code" | "codex" | "gemini"

  /** Cheap probe — does this host appear to be installed on this machine? */
  detect(env: AdapterEnv): Promise<boolean>;

  /** All sessions found on disk, optionally filtered by cwd. */
  list(query: { cwd?: string; since?: string }): Promise<SessionDescriptor[]>;

  /** Read a single session's JSONL and yield normalized events. */
  read(descriptor: SessionDescriptor): Promise<VortexTranscriptSession>;
}

export interface SessionDescriptor {
  readonly host: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly path: string;                          // absolute path to JSONL file
  readonly mtimeMs: number;
  readonly bytes: number;
}

export interface AdapterEnv {
  readonly home: string;        // user home dir (Windows: %USERPROFILE%, Unix: $HOME)
  readonly platform: NodeJS.Platform;
  readonly now: () => Date;     // injectable for testing
}
```

Adapters are stateless. They open files, read, close. The orchestrator (`sessionArchive.ingest()`) is the one that tracks which sessions have already been processed (via a SQLite `ingested_sessions` table keyed by `host + sessionId`).

## Per-host adapter sketches

The mapping table below reflects what was observed in live transcript files on 2026-05-28. Versions: Claude Code 2.1.x, Codex 0.134.0, Gemini CLI 0.43.0.

### Claude Code CLI

| Aspect | Value |
|---|---|
| Location | `~/.claude/projects/<encoded-cwd>/<uuid>.jsonl` |
| Encoding rule | `cwd` → replace `\` and `/` with `-`, prepend drive letter (Windows): `C:\Users\me\Documents\vortex` → `C--Users-me-Documents-vortex` |
| Detect | `home/.claude/projects/` directory exists |
| List | walk subdirs, each `.jsonl` is one session |
| Session boundary | First line `{"type":"mode","sessionId":...}`; no explicit end marker — `mtime` proxies last activity |

Event mapping:

| Host `type` | Vortex `kind` | Notes |
|---|---|---|
| `mode`, `permission-mode`, `file-history-snapshot`, `last-prompt` | `meta` | session-level housekeeping |
| `user` (message.content text) | `user_message` | strip ANSI escape codes in text |
| `user` (message.content tool_result) | `tool_result` | `tool_use_id` from content block |
| `assistant` (message.content text) | `assistant_message` | combine consecutive text blocks into one |
| `assistant` (message.content thinking) | merge `thinking` field of next `assistant_message` | Claude emits thinking and text as sibling blocks; combine |
| `assistant` (message.content tool_use) | `tool_call` | `name`, `input`, `id` (→ `toolUseId`) |
| `assistant.message.usage` | `usage` | inputTokens, outputTokens, cacheReadInputTokens → cachedTokens |
| `attachment` | `attachment` | path + mime when present |

`turnId`: derive from `parentUuid` chain — a turn starts at each `user` event and accumulates until the next `user`.

### Codex CLI

| Aspect | Value |
|---|---|
| Location | `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl` |
| Detect | `home/.codex/sessions/` directory exists |
| List | recursive scan of `sessions/`; date hierarchy makes `since` filter cheap (skip whole day dirs) |
| Session boundary | First line `type:"session_meta"`; end inferred from `event_msg/task_complete` of last turn (no explicit session-end record) |

Event mapping:

| Host `type` / `payload.type` | Vortex `kind` | Notes |
|---|---|---|
| `session_meta` | session header → populate `host`, `cwd`, `cliVersion`, `model` | `payload.base_instructions` discarded (or stored as `meta`) |
| `turn_context` | `meta` | model context window info |
| `event_msg/task_started` | turn boundary marker | mark `turnId = payload.turn_id` |
| `event_msg/task_complete` | turn boundary marker | end of turn |
| `event_msg/user_message` | `user_message` | text in payload |
| `event_msg/agent_message` | `assistant_message` | text in payload |
| `response_item/message` (role=user) | `user_message` | sometimes duplicate of event_msg; deduplicate by `id` if present |
| `response_item/message` (role=assistant) | `assistant_message` | content array → join text blocks |
| `response_item/function_call` | `tool_call` | function name + arguments |
| `response_item/function_call_output` | `tool_result` | matched by `call_id` |
| `event_msg/token_count` | `usage` | input/output tokens |

Open question: deduplication strategy between `event_msg/*_message` and `response_item/message` — they overlap in some sessions. Provisional rule: prefer `response_item/message` for content, use `event_msg/*_message` only for timing.

### Gemini CLI

| Aspect | Value |
|---|---|
| Location | `~/.gemini/tmp/<project-name>/chats/session-<ts>-<short-id>.jsonl` |
| `<project-name>` resolution | `~/.gemini/projects.json` maps absolute cwd (lowercased) → project name |
| Detect | `home/.gemini/projects.json` exists and parses |
| List | for each project in `projects.json`, walk `tmp/<project>/chats/*.jsonl` |
| Session boundary | First line `{sessionId, projectHash, startTime, kind:"main"}`; no end marker |

Event mapping:

| Host `type` | Vortex `kind` | Notes |
|---|---|---|
| First line `{sessionId, projectHash, startTime}` | session header | `startedAt = startTime` |
| `user` | `user_message` | content array → join text blocks |
| `gemini` | `assistant_message` | content is string; `thoughts[]` → join into `thinking` field |
| `gemini.tokens` | `usage` (emitted alongside `assistant_message` or as separate event) | richest token info of three hosts: input, output, cached, thoughts, tool, total |
| `{"$set": {...}}` | discard | mutation marker for in-memory state, not a real event |
| `gemini.model` | populate session `model` from first occurrence | |

`turnId`: Gemini's event `id` is per-event; derive turn as `user` → next `user`.

Gemini has the richest schema (explicit `thoughts`, granular tokens). It is the best benchmark for what the standard schema should preserve.

### Deferred hosts

**Claude Desktop.** Storage is LevelDB at `%APPDATA%\Claude\IndexedDB\https_claude.ai_0.indexeddb.leveldb\` plus a blob directory. Three blockers:

1. Binary format requires a LevelDB parser (e.g., `level` / `leveldown` npm package).
2. The schema is Anthropic's internal IndexedDB layout — undocumented, may change.
3. Source of truth is the claude.ai cloud; the local LevelDB is a sync cache.

When this host becomes relevant, the preferred path is the **claude.ai REST API** with an operator-supplied token, not the LevelDB. The adapter interface above admits either implementation transparently.

**Web / mobile clients.** No filesystem access. Out of scope until/unless an MCP-based "conversation export" surface emerges.

## Detection & priority

`sessionArchive.ingest()` runs all registered adapters' `detect()` in parallel, keeps the ones that return true, then calls `list()` on each. There is no priority order — sessions are keyed by `host + sessionId` so collision is impossible, and the operator may have used multiple hosts in the same cwd.

Adapter registration is explicit:

```ts
import { ingest } from "@vortex-os/memory-extended/sessionArchive";
import { claudeCodeAdapter, codexAdapter, geminiAdapter } from "@vortex-os/memory-extended/sessionArchive/adapters";

await ingest({
  adapters: [claudeCodeAdapter, codexAdapter, geminiAdapter],
  cwd: process.cwd(),
  since: "2026-05-01T00:00:00Z",
});
```

External adapters (Cursor, Zed, Cline, etc.) implement `TranscriptAdapter` and are added to the array. Framework ships only the three first-party adapters; everything else is opt-in.

## Live streaming vs batch read

Phase 11b first cut: **batch read only**. The hook fires at session start, lists all sessions newer than the last successful ingest, reads them end-to-end, and writes JSONL + SQLite metadata. Sessions still in progress (mtime within last N seconds) are skipped to avoid partial reads — they get picked up on the next session start.

Future optimization (post-Phase 11): tail-follow with `fs.watch` so the active session is queryable in near-real-time. Out of scope here; the adapter interface is forward-compatible because `read()` is a snapshot operation and a future `watch()` method can be added without breaking existing callers.

## Resolved decisions

All eight items below were settled 2026-05-28 so Phase 11b can start construction without further blocking questions.

### 1. Adapter module location — colocate inside `sessionArchive`

```
modules/memory-extended/sessionArchive/
  ├── ingest.ts
  ├── normalize.ts
  ├── store.ts
  └── adapters/
      ├── claude-code.ts
      ├── codex.ts
      └── gemini.ts
```

The deeper reason this is right, not just convenient: **reading transcripts off disk is not a standalone capability**. It only becomes useful once a sessionArchive store + SQLite indexes + recall pipeline turn the events into something the operator can query later. A consumer who only wants "list me the JSONL files for this cwd" is not a real use case — they could shell out to `Get-ChildItem` themselves and skip the framework entirely.

Therefore vortex-base, without the memory-extended add-on, has **no transcript ingest at all**. That is the intended behavior, not a gap. Splitting the adapters into a `modules/transcript-adapters/` module would advertise a separation that does not exist in the product: there is no scenario where an operator installs the adapters but not the storage layer they feed.

Per-package publishing (one npm package per adapter) is reserved for the case where external contributors want to publish adapters for hosts the first party does not support (e.g., `@cursor-team/vortex-adapter-cursor`). That is an ecosystem question, not an architecture question, and it can be addressed by exposing the `TranscriptAdapter` interface in the public API surface of `@vortex-os/memory-extended` so external packages can implement against it and be passed into `ingest({ adapters: [...] })`. No restructuring of the first-party adapters is needed for that.

### 2. Host events that don't fit any vortex kind

Default: emit as `kind: "meta"` with `payload = hostRaw`. The recall pipeline filters by `kind`, so meta events are invisible by default; anyone who cares can grep `hostRaw`.

Exception: events that are pure in-memory state mutations with no semantic content **are dropped at the adapter**. Concretely, Gemini's `{"$set":{...}}` lastUpdated markers do not become events at all.

Decision rule for adapter authors:
- Represents an interaction, context shift, or anything an operator might want to recall → `meta`.
- Pure internal state housekeeping → drop.

### 3. cwd matching across heterogeneous encodings

Each adapter implements its own forward-encoding (cwd → directory name) and its own filter logic for `list({ cwd })`. The standard `list()` matches with:

- Case-insensitive comparison on Windows (`win32` platform).
- Resolved real paths (symlinks followed, `..` collapsed).
- Trailing-separator normalization.

For cross-machine cases (vault copied to another machine; old sessions reference the source machine's cwd), the adapter offers an opt-out: `list({ cwdAnywhere: true })` skips the cwd filter and returns every session the adapter can see. The operator can then re-tag in bulk if needed.

### 4. ANSI escape stripping

Strip at the adapter. Preserve the original string in `hostRaw`.

```ts
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const cleanText = rawText.replace(ANSI_RE, "");
```

Reasons: vector embeddings degrade on ANSI tokens, FTS5 indexes them as random tokens (wasted index space), and any UI replay can fall back to `hostRaw`.

Applies to: tool_result content (most common — PowerShell output in Claude Code) and any other string field. The strip is unconditional; an operator who actually wants colors would re-render from `hostRaw` themselves.

### 5. `turnId` is host-local

No cross-host correlation. Each adapter sets `turnId` per its host's own concept:

| Host | Source of `turnId` |
|---|---|
| Claude Code | walk `parentUuid` chain; start a new turn at each `user` event |
| Codex | `payload.turn_id` from `event_msg/task_started` |
| Gemini | derive: turn starts at each `user` event; use that event's `id` |

If cross-host workflows become interesting later (e.g., "I asked X in Claude Code, then continued in Codex"), the recall layer joins on `cwd + timestamp window`, not on `turnId`.

### 6. On-disk storage format under `data/_session-archive/`

Two parallel layouts. Both are append-only (git-safe).

```
data/_session-archive/
  raw/
    claude-code/<session-uuid>.jsonl       ← byte-for-byte copy of host file
    codex/<session-uuid>.jsonl
    gemini/<session-uuid>.jsonl
  normalized/
    2026/05/<session-uuid>.jsonl           ← vortex VortexTranscriptEvent JSONL
```

`raw/` exists for audit and for future re-normalization if the standard schema evolves. `normalized/` is what the indexes read. Both are checked into git; the SQLite indexes that derive from them are gitignored (consistent with the memory-extended-design storage strategy).

### 7. SQLite schema for `sessionArchive`

Minimum two tables plus an FTS5 virtual table:

```sql
CREATE TABLE ingested_sessions (
  host             TEXT NOT NULL,
  session_id       TEXT NOT NULL,
  cwd              TEXT NOT NULL,
  started_at       TEXT NOT NULL,    -- ISO-8601
  ended_at         TEXT,             -- nullable; live session has no end
  model            TEXT,
  event_count      INTEGER NOT NULL,
  raw_path         TEXT NOT NULL,    -- relative to data/_session-archive/
  normalized_path  TEXT NOT NULL,
  ingested_at      TEXT NOT NULL,
  source_mtime_ms  INTEGER NOT NULL, -- for incremental re-scan
  PRIMARY KEY (host, session_id)
);

CREATE TABLE events (
  host         TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  idx          INTEGER NOT NULL,    -- position within session
  turn_id      TEXT,
  kind         TEXT NOT NULL,       -- user_message | assistant_message | tool_call | tool_result | attachment | usage | meta
  at           TEXT NOT NULL,
  text         TEXT,                -- nullable for non-text kinds
  tool_use_id  TEXT,                -- for tool_call and tool_result correlation
  PRIMARY KEY (host, session_id, idx),
  FOREIGN KEY (host, session_id) REFERENCES ingested_sessions(host, session_id)
);

CREATE INDEX events_kind_at ON events(kind, at);
CREATE INDEX events_turn ON events(host, session_id, turn_id);

-- BM25 full-text search over event text. Maintained by trigger on `events`.
CREATE VIRTUAL TABLE events_fts USING fts5(
  text,
  content = 'events',
  content_rowid = 'rowid'
);
```

The orchestrator re-scans by comparing `source_mtime_ms` against the current file's mtime. Sessions whose `mtime` falls within the last N seconds (default: 30) are skipped — they may still be live and a partial read corrupts the row.

### 8. Redaction of secrets in transcripts

For now: **no redaction**. The same vault policy applies — private repo, Cloudflare Zero Trust, the operator's machine is trusted ([[feedback-vault-secrets-intentional]]).

However, the adapter interface exposes a hook for external operators who run vortex in a less trusted environment:

```ts
export interface AdapterOptions {
  redact?: (event: VortexTranscriptEvent) => VortexTranscriptEvent;
}
```

The hook runs after normalization, before storage. A simple operator-supplied implementation could regex-strip Bearer tokens, API keys, etc. First-party adapters ship with `redact` undefined; turning it on is an explicit opt-in.

## Remaining unknowns

None known to block Phase 11b. Edges that will surface during construction will go into this section as they appear.

## Revision history

- 2026-05-28 — initial draft. Schemas confirmed against live JSONL from Claude Code 2.1.x, Codex 0.134.0, Gemini CLI 0.43.0 on a Windows machine. Claude Desktop deferred. Three first-party adapters proposed; batch-read only for first cut.
- 2026-05-28 — eight open questions resolved (5 from initial draft + 3 surfaced during resolution: on-disk storage layout, SQLite schema, redaction hook). Document moved from "design with open questions" to "Phase 11b ready-to-build".
