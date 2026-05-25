# Memory-Extended — Design Notes

> Design reference for **Phase 11** (`modules/memory-extended` + companion modules and plugin). Captured before construction so the implementing cycle has a stable target to build against. Not a spec — design choices made during construction may revise this document.
>
> Loaded only when planning or starting Phase 11. Routine framework work does not need this.

## Why a memory-extended layer at all

The shipped `modules/memory-system` stores curated memories as markdown + YAML frontmatter. That works because:

- **Human-readable first** — the operator can edit any memory directly in any text editor.
- **Source of truth in plain text** — no proprietary store, no migration risk, no schema versioning headaches.
- **Linear scan is fast at small N** — at ~20 memories, `MemoryStore.list()` reads every file in milliseconds.

The shipped layer **does not** address four things, however:

| Limit | Becomes a problem when... |
|---|---|
| Lookup cost is O(N) over file reads | A vault grows past a few hundred memories and every session-start spends seconds reloading. |
| Only exact keyword matching | The operator asks "what memories are about *X*?" where *X* is a concept, not a literal substring. |
| Multi-condition queries require ad-hoc code | "All `feedback_*` memories tagged Korean, added after 2026-05" — every such query is a hand-written loop. |
| No conversation context | Past chat sessions vanish unless the operator manually distills them into a TIL or memory. The reasoning behind a decision lives in transcripts that the next session cannot see. |

Memory-extended addresses all four by introducing **derived indexes** (SQLite for structured query, Vector DB for semantic search) and a **conversation archive** that is automatically indexed.

The markdown layer remains the single source of truth; the derived layers are rebuildable at any time and may be deleted with no data loss.

## Source-of-truth policy (carried forward, not changed)

Per `docs/architecture.md` "Multi-layer memory architecture":

1. The markdown files in `_memory/` are the SoT for curated memory.
2. SQLite, Vector, and any other index modules are **derived** — rebuildable from markdown.
3. Modules that *write* memory must write through the markdown layer. They must not mutate derived indexes directly.
4. Layers containing secrets are excluded from sync by default.

This policy stays intact under memory-extended. A `consolidate` plugin may *propose* a new memory based on a conversation excerpt, but the operator (or the operator's agent acting on explicit instruction) writes the markdown file. The agent does not silently rewrite memory.

## The four layers (concrete decomposition)

```
modules/memory-system           markdown SoT, curated facts                       (shipped)
    ↓ derived
modules/memory-sqlite           structured store: hard filters, fast lookup       (Phase 11)
    ↓ derived
modules/memory-vector           dense retrieval: semantic similarity search       (Phase 11)
    ↑ consumer
modules/session-archive         conversation JSONL log + temporal metadata        (Phase 11)
    ↑ orchestrates
plugins/recall                  hybrid search across all layers                   (Phase 11)
    │                           (SQLite hard-filter → Vector similarity → reranker)
    └── /recall <query>
plugins/consolidate             post-session fact extraction proposer             (Phase 11, optional)
    │                           (LLM proposes memory candidates; operator writes)
    └── /consolidate
```

Each module is `core/`-only at the import layer. Inter-module communication goes through the markdown layer or through structured outputs returned to the host.

## Industry pattern alignment

The design above is a deliberately small subset of well-traveled patterns. References:

| Pattern | Source | What we take | What we deliberately skip |
|---|---|---|---|
| Hierarchical memory (core / recall / archival) | Letta (formerly MemGPT) | Tier separation: in-context `_memory/` vs out-of-context `session-archive` + indexes | Self-editing memory — conflicts with the human-readable-first principle |
| Memory consolidation | Mem0 | Conversation → proposed facts → curated memory | Automatic write-back — proposals only; operator commits |
| Temporal awareness | Zep | `valid_from` / `valid_until` columns; "what did the operator believe on date X" queries | Knowledge graph extraction — out of scope for the first cycle |
| Hybrid retrieval + reranking | LangChain / standard RAG | BM25 keyword + dense vector + cross-encoder reranking | Heavy retrieval ensembles — start with two-stage (SQLite filter → vector) |

The deliberate non-goal is "agent that fully manages its own memory." VortEX's principle is that the operator stays in the loop. Memory-extended adds machinery; it does not remove human curation.

## Per-module sketches

### `modules/memory-sqlite`

**Purpose**: structured store derived from markdown. Answers queries like `type=feedback AND tag IN (korean, response-tone) AND created > 2026-05`.

**Schema (initial)**:

```sql
CREATE TABLE memories (
  id TEXT PRIMARY KEY,           -- filename slug (matches MemoryStore.list)
  name TEXT NOT NULL,            -- frontmatter name
  description TEXT,              -- frontmatter description
  type TEXT NOT NULL,            -- user|feedback|project|reference|...
  body TEXT NOT NULL,            -- full markdown body
  body_hash TEXT NOT NULL,       -- sha256 — detect drift between SQLite and markdown
  created TEXT,                  -- ISO date from frontmatter, if present
  updated TEXT,                  -- ISO date from frontmatter, if present
  valid_from TEXT,               -- temporal — when this memory became active
  valid_until TEXT               -- temporal — when retired (NULL = still active)
);
CREATE TABLE memory_tags (
  memory_id TEXT REFERENCES memories(id),
  tag TEXT NOT NULL,
  PRIMARY KEY (memory_id, tag)
);
CREATE INDEX idx_memories_type ON memories(type);
CREATE INDEX idx_memories_created ON memories(created);
CREATE INDEX idx_memory_tags_tag ON memory_tags(tag);
```

**API sketch**:

```ts
import { MemorySqliteStore } from "@vortex-os/memory-sqlite";
const store = new MemorySqliteStore("./data/_memory/.sqlite");
await store.rebuild(markdownStore);        // full re-derive
await store.upsert(memory);                 // single-memory update
await store.delete(id);
await store.query({                         // structured query
  type: ["feedback"],
  tags: ["korean"],
  createdAfter: "2026-05-01",
});
await store.driftCheck(markdownStore);     // body_hash compare; flags out-of-sync entries
```

**Rebuild semantics**: SQLite file is gitignored. Rebuilt on first run or on demand. Drift check warns if markdown changed without SQLite catching up.

### `modules/memory-vector`

**Purpose**: semantic similarity. Answers queries like "find memories conceptually close to this paragraph."

**Embedding strategy**:

- Embed `description + body` of each memory as one vector per memory.
- Store vector + memory id in a vector backend.
- Initial backend: `sqlite-vec` (no external service required, ships with SQLite). Swap to Qdrant/Chroma/Pinecone via a `VectorBackend` interface if the operator needs.

**API sketch**:

```ts
import { MemoryVectorStore } from "@vortex-os/memory-vector";
const store = new MemoryVectorStore({ backend: "sqlite-vec", path: "./data/_memory/.vector" });
await store.rebuild(markdownStore, embedFn);   // embedFn = OpenAI/local/etc.
await store.upsert(memory, embedFn);
await store.search(queryText, { k: 10 });      // returns [{id, score}]
```

**Embedding source**: the implementing cycle picks one default and leaves the rest as adapter slots. The default should run locally so the framework does not impose a paid API on first-time users. `sentence-transformers/all-MiniLM-L6-v2` via `@xenova/transformers` (browser-and-node WASM) is a reasonable default.

### `modules/session-archive`

**Purpose**: append-only JSONL log of every agent session. Indexed and queryable; original transcripts preserved.

**Layout**:

```
data/_session-archive/
  2026/
    05/
      2026-05-26-session-<uuid>.jsonl
```

Each line is one structured event: `{ts, role: user|assistant|tool, content, metadata}`. Sessions never overwrite — only append.

**Index strategy**:

- Per-session structured metadata (start/end timestamps, message count, summary) → SQLite table
- Message content → memory-vector store with a different namespace so search can target "memories" or "conversations" or both

**Why JSONL** — line-delimited so a partially written file is still readable, and `tail -f` works for live debugging. The format is not the operator-facing artifact; the markdown layer remains the human-readable representation.

### `plugins/recall`

**Purpose**: hybrid search exposed as a slash command. Composes the three layers above.

**Command shape**: `/recall <query>`

**Search pipeline (default)**:

1. **Parse intent** — pull structured filters out of natural-language query if obvious (e.g. "feedback memories from May" → `type=feedback`, `created>2026-05-01`).
2. **Hard filter** via SQLite using the structured filters.
3. **Semantic rerank** the filtered set with vector similarity to the query embedding.
4. **Return** top-k entries with origin tag (memory / session-archive / both) and similarity score.

**Configuration** — single config object with sensible defaults. Operators can swap the embedding backend, the reranker, or the search pipeline order without touching the plugin code.

### `plugins/consolidate` (optional, Phase 11d)

**Purpose**: at session end, propose new memory candidates extracted from the conversation. The operator confirms; the plugin writes the markdown.

**Flow**:

1. Plugin scans the most recent session JSONL.
2. Sends excerpts to an LLM with a prompt that asks for "rules, facts, or decisions worth remembering across sessions."
3. Returns a list of candidate `{name, description, type, body, source_excerpt_ids}` proposals.
4. Operator reviews. Accepted proposals are written as `_memory/<slug>.md` files. Rejected proposals are logged to a `consolidate-rejected/` directory so the same proposal does not keep recurring.

**Non-goal**: this plugin never writes memory without operator review on the first cycle. Auto-write may be reconsidered after operators report on first-cycle usage.

## Sub-phase breakdown (Phase 11)

A single 4-hour cycle cannot deliver all five assets. Suggested order:

| Sub-phase | Scope | Estimate | Unblocks |
|---|---|---|---|
| **11a** | `memory-sqlite` + rebuild script + drift detection | 3–4h | Structured queries; foundation for hybrid retrieval |
| **11b** | `session-archive` + JSONL writer + SQLite metadata table | 2–3h | Conversation persistence; vector ingestion source |
| **11c** | `memory-vector` (sqlite-vec backend) + `plugins/recall` two-stage hybrid | 5–7h | Semantic search; the user-facing payoff |
| **11d** | `plugins/consolidate` proposer + acceptance loop | 4–5h | Conversation → memory promotion path |

11a–11c can ship in either order, but 11c benefits from 11a being in place first. 11d is optional and only useful after 11a–c are running.

## Open questions to resolve before construction

- **Embedding default** — local (`@xenova/transformers`) vs paid API (OpenAI/Voyage)? Local removes cost barrier; paid is higher quality. Suggest local as default, swap-in API as opt-in via config.
- **Vector backend** — `sqlite-vec` (in-process, zero extra deps) vs Qdrant (separate service, better at scale). Suggest sqlite-vec as default; expose backend interface so operators can change.
- **Conversation source** — session-archive needs the host (Claude Code · Codex CLI · etc.) to write transcript events somewhere. What is the integration surface? MCP server? Filesystem watcher? Manual export? Decide before starting 11b.
- **Forgetting strategy** — never-delete vs TTL on session-archive vs LLM-driven summarization? Suggest never-delete on first cycle; revisit when archive size becomes a real problem (likely ≥1 GB).

## What this design does *not* do

- Does not change `modules/memory-system`. Memory-extended consumes the existing module; it does not replace it.
- Does not introduce a new SoT. Markdown remains canonical.
- Does not require any of the four extension modules to be installed for the framework to work. A fresh instance still operates with just `memory-system` (Phase 3).
- Does not commit to a vector backend. The `VectorBackend` interface is the commitment; the default implementation is a starting point.

## When to revisit this document

After Phase 11a or 11b ships, return here and update the per-module sketches to reflect what was actually built. The schema, embedding choice, and pipeline ordering will likely refine in contact with real data. Treat this document as a starting point that earns the right to be revised once the cycle hits running code.
