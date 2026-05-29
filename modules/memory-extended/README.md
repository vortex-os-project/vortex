# @vortex-os/memory-extended

Extended memory layer for VortEX — an **opt-in add-on** that lives on top of `@vortex-os/base`. Adds derived indexes and a conversation archive while keeping the base's markdown `_memory/` layer as the single source of truth.

## What it is

`memory-extended` ships as a **single npm package** with five cooperating **namespaces**:

| Namespace | Purpose | Status |
|---|---|---|
| `sessionArchive` | Append-only JSONL log of agent sessions + SQLite metadata. Four first-party host adapters (Claude Code CLI, Codex CLI, Gemini CLI, Claude Desktop). | Phase 11b — **shipped (0.1.0)** |
| `consolidate` | Post-session fact-extraction proposer — read past `sessionArchive` events, propose memory candidates, operator confirms. | Phase 11d — **shipped (0.1.0)** |
| `sqlite` | Structured store derived from markdown memories — hard-filter queries (`byType` / `byTag` / `byPrivacy` / `updatedSince`), drift detection (log + skip, non-destructive). | Phase 11a — **shipped (0.2.0)**. Five operator decisions recorded in `docs/memory-extended-design.md`. |
| `vector` | Dense retrieval index over memories + transcripts (default backend: `sqlite-vec`). | Phase 11c — planned |
| `recall` | Hybrid search command `/recall <query>` (SQLite filter → vector similarity → reranker). | Phase 11c — planned |

The companion module **`proactive-curator`** (shipped inside `@vortex-os/base`) handles the *in-session* counterpart to `consolidate` — live "this looks worth capturing" prompts during an ongoing conversation. `memory-extended/consolidate` reuses its `Proposal` / `LLMJudge` types via the base aggregate, so a single host UX renders both surfaces.

## What it is not

- It does **not** replace `@vortex-os/base`'s `memorySystem`. The markdown layer remains the source of truth; this package adds *derived* indexes that can be deleted and regenerated at any time.
- It does **not** write to `_memory/` directly. The `consolidate` namespace proposes; the operator confirms; writes go through `base`'s `memorySystem`.
- It does **not** require all five namespaces to be present. Use what you need; drop the rest.

## Installation

```sh
npm install @vortex-os/memory-extended @vortex-os/base better-sqlite3
# Optional — only needed if you ingest from Claude Desktop:
npm install classic-level
```

`@vortex-os/base` is a required peer dependency — `consolidate` reuses the `proactiveCurator` namespace it exposes for `Proposal` / `LLMJudge` types. `better-sqlite3` is required for the SQLite metadata layer. `classic-level` is optional — required only when the Claude Desktop adapter is registered.

## Quick usage — `sessionArchive`

```ts
import {
  ingest,
  claudeCodeAdapter,
  codexAdapter,
  geminiAdapter,
  claudeDesktopAdapter,
} from "@vortex-os/memory-extended/sessionArchive";

await ingest({
  adapters: [claudeCodeAdapter, codexAdapter, geminiAdapter, claudeDesktopAdapter],
  cwd: process.cwd(),
  dataDir: "./data",
  since: "2026-05-01T00:00:00Z",
});
```

The orchestrator runs each adapter's `detect()` in parallel, calls `list()` on the ones that resolve true, reads each session end-to-end, normalizes events to `VortexTranscriptEvent`, and writes raw + normalized JSONL into `data/_session-archive/` along with SQLite metadata for incremental re-scan.

## Quick usage — `sqlite`

```ts
import { MemorySqliteStore, rebuildFromMemoryDir, driftCheck } from "@vortex-os/memory-extended/sqlite";

const store = new MemorySqliteStore("./data/_indexes/memory.sqlite");

// One-shot rebuild from data/_memory/*.md (or run `npx rebuild-memory-sqlite`).
await rebuildFromMemoryDir(store, "./data/_memory");

// Four hard-filter helpers.
const rules = store.byType("feedback");
const koreanRules = store.byTag("korean");
const visiblePublic = store.byPrivacy("public");
const fresh = store.updatedSince("2026-05-01");

// Composite query (AND across fields, OR within a list).
const recent = store.query({
  type: ["feedback", "project"],
  tags: ["vortex"],
  updatedSinceMs: Date.parse("2026-05-20"),
});

// Drift check — non-destructive. Returns the drifted ids; the operator
// decides whether to re-run rebuild or treat the markdown as new truth.
const report = await driftCheck(store, "./data/_memory");
console.log(`drifted ${report.drifted.length}/${report.rowsScanned}`);

store.close();
```

The sqlite file lives under `data/_indexes/` (gitignored). Markdown remains the source of truth — the sqlite index is derived and rebuildable. See the operator decision table in [`docs/memory-extended-design.md`](../../docs/memory-extended-design.md#sqlite-namespace) for the rationale.

## Quick usage — `consolidate`

```ts
import { SessionArchiveStore } from "@vortex-os/memory-extended/sessionArchive";
import { Consolidator } from "@vortex-os/memory-extended/consolidate";
import { proactiveCurator } from "@vortex-os/base";

const store = new SessionArchiveStore("./data");
const consolidator = new Consolidator(store, process.cwd(), {
  defaultLookbackDays: 7,
});

// Host-supplied LLM adapter — see @vortex-os/base "Opt-in /curate surface"
// for the Claude Code wiring example.
const llm = new proactiveCurator.ClaudeCodeLLMJudge(async ({ prompt }) => {
  return await invokeMySubAgent(prompt);
});

const proposals = await consolidator.propose({}, { llm, now: new Date() });
// Each proposal carries onAccept / onDecline thunks. Surface them to the
// operator; on accept the memory file is written under data/_memory/<name>.md
// via a single create-file action.
```

The consolidator queries recently-ingested sessions from `sessionArchive`, asks the LLM for memory candidates with explicit source-event citations, drops candidates whose fingerprint is on the rejected list (30-day expiry), and returns proposals shaped exactly like `proactive-curator` outputs — so a single `/curate`-style host UX renders both in-session capture and post-session consolidation.

## Design documents

- [`docs/memory-extended-design.md`](../../docs/memory-extended-design.md) — cluster overview, sub-phase breakdown, industry pattern alignment
- [`docs/transcript-adapter-design.md`](../../docs/transcript-adapter-design.md) — `sessionArchive` adapter interface, per-host schema mapping, on-disk storage, SQLite schema, lock-handling UX
- [`docs/proactive-curator-design.md`](../../docs/proactive-curator-design.md) — in-session counterpart (separate module)
- [`docs/architecture.md`](../../docs/architecture.md#multi-layer-memory-architecture) — multi-layer memory architecture, source-of-truth policy
