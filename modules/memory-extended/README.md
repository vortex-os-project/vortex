# @vortex-os/memory-extended

Extended memory layer for VortEX — an **opt-in add-on** that lives on top of `@vortex-os/base`. Adds derived indexes and a conversation archive while keeping the base's markdown `_memory/` layer as the single source of truth.

## What it is

`memory-extended` ships as a **single npm package** with five cooperating **namespaces**:

| Namespace | Purpose | Status |
|---|---|---|
| `sessionArchive` | Append-only JSONL log of agent sessions + SQLite metadata. Four first-party host adapters (Claude Code CLI, Codex CLI, Gemini CLI, Claude Desktop). | Phase 11b — in active development |
| `sqlite` | Structured store derived from markdown memories — hard-filter queries, drift detection. | Phase 11a — planned |
| `vector` | Dense retrieval index over memories + transcripts (default backend: `sqlite-vec`). | Phase 11c — planned |
| `recall` | Hybrid search command `/recall <query>` (SQLite filter → vector similarity → reranker). | Phase 11c — planned |
| `consolidate` | Post-session fact-extraction proposer — read past `sessionArchive` JSONL, propose memory candidates, operator confirms. | Phase 11d — planned |

The companion module **`proactive-curator`** (separate workspace) handles the *in-session* counterpart to `consolidate` — live "this looks worth capturing" prompts during an ongoing conversation. It does not depend on `memory-extended` and can ship independently.

## What it is not

- It does **not** replace `@vortex-os/base`'s `memorySystem`. The markdown layer remains the source of truth; this package adds *derived* indexes that can be deleted and regenerated at any time.
- It does **not** write to `_memory/` directly. The `consolidate` namespace proposes; the operator confirms; writes go through `base`'s `memorySystem`.
- It does **not** require all five namespaces to be present. Use what you need; drop the rest.

## Installation (post-publish)

```sh
npm install @vortex-os/memory-extended better-sqlite3
# Optional — only needed if you ingest from Claude Desktop:
npm install classic-level
```

`better-sqlite3` is a required peer dependency. `classic-level` is optional — required only when the Claude Desktop adapter is registered.

## Quick usage — `sessionArchive`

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
  dataDir: "./data",
  since: "2026-05-01T00:00:00Z",
});
```

The orchestrator runs each adapter's `detect()` in parallel, calls `list()` on the ones that resolve true, reads each session end-to-end, normalizes events to `VortexTranscriptEvent`, and writes raw + normalized JSONL into `data/_session-archive/` along with SQLite metadata for incremental re-scan.

## Design documents

- [`docs/memory-extended-design.md`](../../docs/memory-extended-design.md) — cluster overview, sub-phase breakdown, industry pattern alignment
- [`docs/transcript-adapter-design.md`](../../docs/transcript-adapter-design.md) — `sessionArchive` adapter interface, per-host schema mapping, on-disk storage, SQLite schema, lock-handling UX
- [`docs/proactive-curator-design.md`](../../docs/proactive-curator-design.md) — in-session counterpart (separate module)
- [`docs/architecture.md`](../../docs/architecture.md#multi-layer-memory-architecture) — multi-layer memory architecture, source-of-truth policy
