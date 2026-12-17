# Transcript Adapter Design (Phase 11b — `sessionArchive` namespace)

> **Design record.** Written before implementation and not kept current. The shipped behavior is described in the package README and `CHANGELOG.md`.

> Design reference for the `sessionArchive` namespace of `@vortex-os/memory-extended`. Captured before construction so Phase 11b has a stable target. Not a spec — choices may revise during construction.
>
> Loaded only when planning or starting Phase 11b. Sister doc: [memory-extended-design.md](./memory-extended-design.md).

## Goal & non-goals

**Goal.** Define a host-agnostic adapter interface that lets the `sessionArchive` namespace ingest conversation transcripts from multiple LLM hosts using a single ingestion pipeline. Ship **four first-party adapters**: Claude Code CLI, Codex CLI, Gemini CLI, **Claude Desktop**.

**Non-goals.**
- Live mid-session reaction. The hook reads *previous* sessions at start time; tail-follow is a later optimization.
- Multi-modal content (images, audio). Phase 11b text-only; binary attachments recorded as opaque references.
- Web / mobile clients (claude.ai web UI, ChatGPT Desktop, mobile apps). No local filesystem surface to parse. Out of scope until an MCP-based conversation-export surface emerges — see [Deferred hosts](#deferred-hosts).

## The standard event schema

All adapters normalize host-specific JSONL into a single `VortexTranscriptEvent` shape. The schema is intentionally narrow — anything host-specific that does not fit the common fields lives under `hostRaw`.

```ts
export interface VortexTranscriptSession {
  readonly host: "claude-code" | "codex" | "gemini" | "claude-desktop" | string;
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
| Encoding rule | `cwd` → drop a trailing separator, then map every non-alphanumeric character to `-` (Claude Code's own project-dir slug). On Windows the drive colon and the separator each map to `-`, so `C:\Users\you\Documents\vortex` → `C--Users-you-Documents-vortex` (note the leading `--`); on POSIX `/home/you/vortex` → `-home-you-vortex`. The adapter must follow Claude Code's scheme — it is matched against the real on-disk directory name. **Verified for ASCII paths** (the common case); the non-alphanumeric → `-` rule is **unverified for non-ASCII paths** (e.g. a Korean directory name) — if Claude Code preserves such characters rather than replacing them, the matcher needs revisiting. |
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

### Claude Desktop

Promoted to 4th first-party adapter on 2026-05-28 (afternoon) to cover users who do not use CLI clients — a population framework adoption cannot ignore. Direct LevelDB parsing (B variant); the previously-considered semi-manual UI Export variant (C) was rejected because requiring the operator to click "Export Data" and wait 24~72h for an Anthropic email zip is exactly the friction we want to avoid.

| Aspect | Value |
|---|---|
| Location (Windows) | `%APPDATA%\Claude\IndexedDB\https_claude.ai_0.indexeddb.leveldb\` (LevelDB store) + `%APPDATA%\Claude\IndexedDB\https_claude.ai_0.indexeddb.blob\` (binary attachments) |
| Location (macOS) | `~/Library/Application Support/Claude/IndexedDB/https_claude.ai_0.indexeddb.leveldb/` |
| Location (Linux) | `~/.config/Claude/IndexedDB/https_claude.ai_0.indexeddb.leveldb/` |
| Parser | `level` npm package (or `classic-level`); open with `{ readOnly: true, createIfMissing: false }` |
| Detect | LevelDB directory exists *and* contains at least one `*.ldb` or `MANIFEST-*` file (empty dir = Claude Desktop installed but never run) |
| List | iterate all key-value pairs, group by conversation UUID embedded in keys |
| Session boundary | each conversation UUID = one `VortexTranscriptSession`; `startedAt` from the earliest message timestamp, `endedAt` from the latest |

Event mapping (subject to refinement once a live LevelDB dump is inspected — the schema is Anthropic-internal and undocumented):

| Host content type | Vortex `kind` | Notes |
|---|---|---|
| message (role=`human` / `user`) | `user_message` | text content; attachments → separate `attachment` events |
| message (role=`assistant`) | `assistant_message` | text content; `thinking` field if present in Desktop format |
| tool use block (when present) | `tool_call` / `tool_result` | Desktop chat surfaces less tool activity than the agent CLIs, but parity with the schema is kept |
| conversation metadata (model, title, settings) | session header fields + `meta` events for non-mapped fields | |

**Lock handling.** Claude Desktop holds an exclusive lock on the LevelDB while running. The adapter:

1. Attempts open with `{ readOnly: true }`. On most platforms this succeeds even with a writer attached, because LevelDB's read snapshot doesn't require the lock.
2. If a `LOCK` / `IO error` surfaces, the adapter's `detect()` returns true (the host *is* present) but `list()` throws a typed `ClaudeDesktopRunningError`. The orchestrator surfaces a user-facing message: *"Claude Desktop is currently running. Close it (right-click the system tray icon → Quit) and re-run the sync to ingest its conversations."* — never a stack trace.
3. The error is recoverable — no retry loop, no daemon. Sync resumes on next `/session-start` after the operator quits Desktop.

This "close-then-sync" UX is explicitly the price of the B variant. It is acceptable because (a) `/session-start` runs at the *start* of a new session, and the operator who just opened a CLI is typically not also actively chatting in Desktop at that moment; (b) attempting to silently coordinate with a running writer (snapshot reads, COW copies of the LevelDB dir, etc.) was judged too brittle for the benefit.

**Source-of-truth caveat.** The LevelDB on disk is a cache of claude.ai cloud state. Conversations deleted on the cloud propagate down and disappear locally; conversations deleted *only* locally may reappear after the next cloud sync. The adapter treats the local view at sync time as authoritative — `sessionArchive`'s append-only JSONL preserves whatever was ingested, even if it later vanishes from the source.

**Future REST API path.** When Anthropic exposes a documented `claude.ai` REST API for conversation read (or an MCP equivalent), the adapter swaps its transport without changing the `TranscriptAdapter` interface — `read()` is a snapshot operation and the contract is identical regardless of where the bytes come from. The LevelDB path stays as the offline fallback.

### Deferred hosts

**Web claude.ai / ChatGPT Desktop / mobile clients.** No local filesystem surface to parse. Web claude.ai's IndexedDB lives in the browser profile (cross-vendor, browser-version-dependent, not a stable target). Other LLM clients have their own storage but no public schema. Out of scope until/unless an MCP-based "conversation export" surface emerges and stabilizes — at which point the same `TranscriptAdapter` interface accepts an MCP-backed implementation transparently.

## Detection & priority

`sessionArchive.ingest()` runs all registered adapters' `detect()` in parallel, keeps the ones that return true, then calls `list()` on each. There is no priority order — sessions are keyed by `host + sessionId` so collision is impossible, and the operator may have used multiple hosts in the same cwd.

Adapter registration is explicit:

```ts
import { ingest } from "@vortex-os/memory-extended/sessionArchive";
import {
  claudeCodeAdapter,
  codexAdapter,
  geminiAdapter,
  claudeDesktopAdapter,
} from "@vortex-os/memory-extended/sessionArchive/adapters";

await ingest({
  adapters: [claudeCodeAdapter, codexAdapter, geminiAdapter, claudeDesktopAdapter],
  cwd: process.cwd(),
  since: "2026-05-01T00:00:00Z",
});
```

External adapters (Cursor, Zed, Cline, etc.) implement `TranscriptAdapter` and are added to the array. Framework ships only the four first-party adapters (Claude Code, Codex, Gemini, Claude Desktop); everything else is opt-in.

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
      ├── gemini.ts
      └── claude-desktop.ts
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
| Claude Desktop | derive from conversation UUID + message-order index; turn starts at each user message within the conversation |

If cross-host workflows become interesting later (e.g., "I asked X in Claude Code, then continued in Codex"), the recall layer joins on `cwd + timestamp window`, not on `turnId`.

### 6. On-disk storage format under `data/_session-archive/`

Two parallel layouts. Both are append-only (git-safe).

```
data/_session-archive/
  raw/
    claude-code/<session-uuid>.jsonl            ← byte-for-byte copy of host file
    codex/<session-uuid>.jsonl
    gemini/<session-uuid>.jsonl
    claude-desktop/<conversation-uuid>.json     ← extracted from LevelDB at sync time
  normalized/
    2026/05/<session-uuid>.jsonl                ← vortex VortexTranscriptEvent JSONL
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

For now: **no redaction**. The same data policy applies — a private repo on a trusted machine (network-restricted), so the operator's machine is trusted.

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
- 2026-05-28 (afternoon) — **Claude Desktop promoted to 4th first-party adapter (B variant: direct LevelDB parse via `level` npm).** Operator rationale: framework must cover users who don't use CLI clients. The C variant (UI Export semi-manual — operator clicks "Export Data", waits 24~72h for Anthropic email zip, drops zip into a watched folder) was considered and rejected; operator's own words: *"users actively pulling out conversations is not a process we want"*. Lock conflict with running Claude Desktop is absorbed by a typed `ClaudeDesktopRunningError` and a "close Desktop and retry" UX message — no silent failure, no daemon, no COW workarounds. Future REST API path (when Anthropic publishes one) replaces the LevelDB transport without changing the `TranscriptAdapter` interface. Three first-party adapters → four.
