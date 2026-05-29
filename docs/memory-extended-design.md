# Memory-Extended — Design Notes

> Design reference for **Phase 11** (`@vortex-os/memory-extended` add-on cluster). Captured before construction so the implementing cycle has a stable target to build against. Not a spec — design choices made during construction may revise this document.
>
> Loaded only when planning or starting Phase 11. Routine framework work does not need this.

## Packaging shape (v2 — capability-cluster)

> **Revised 2026-05-27 — capability-cluster packaging.** The v1 plan envisioned `modules/memory-sqlite`, `modules/memory-vector`, `modules/session-archive`, `plugins/recall`, `plugins/consolidate` as five independently published npm packages. Per the Phase 10 split-plan v2 reshape, the entire memory-extended cluster ships as **one npm package** — `@vortex-os/memory-extended` — with the sub-assets exposed as **namespaces** within that package. Sub-phase numbering (11a-11d) is preserved as the *construction* order; the *publish* artifact is singular.

| Layer | What it is | Namespace in `@vortex-os/memory-extended` |
|---|---|---|
| Markdown SoT (already in base) | `@vortex-os/base` exports `memorySystem` — markdown + frontmatter store | n/a (lives in base) |
| Structured index | SQLite store derived from markdown, hard-filter queries, drift detection | `sqlite` |
| Semantic index | Vector store derived from markdown, semantic similarity search | `vector` |
| Conversation log | Append-only JSONL session archive + SQLite metadata table | `sessionArchive` |
| User-facing | Hybrid `/recall` command + optional `/consolidate` proposer | `recall`, `consolidate` |

Import surface:

```ts
import { sqlite, vector, sessionArchive, recall } from "@vortex-os/memory-extended";
// or selectively
import { sqlite } from "@vortex-os/memory-extended/sqlite";
```

(The per-subpath export uses Node's `package.json` `exports` map; consumers may pick either form.)

`peerDependencies`:

```json
{
  "peerDependencies": {
    "@vortex-os/base": "^0.1.0"
  }
}
```

The add-on never bundles its own copy of the base; it relies on the operator's installed base. Version range is the standard plugin/extension pattern.

### Add-on discovery (resolves OQ-v2-2)

The base package detects this add-on at runtime via `require.resolve`. Pseudo-code in `@vortex-os/base`:

```ts
function detectAddons(): Set<string> {
  const known = ["memory-extended", "dev-toolkit", "vision"];
  const installed = new Set<string>();
  for (const name of known) {
    try {
      require.resolve(`@vortex-os/${name}`);
      installed.add(name);
    } catch { /* not installed */ }
  }
  return installed;
}
```

When the operator runs `/session-start`, the base reports which add-ons are present so they know the active capability set. No registration step; install + import is the entire activation surface.

## Why a memory-extended layer at all

The base's `memorySystem` stores curated memories as markdown + YAML frontmatter. That works because:

- **Human-readable first** — the operator can edit any memory directly in any text editor.
- **Source of truth in plain text** — no proprietary store, no migration risk, no schema versioning headaches.
- **Linear scan is fast at small N** — at ~20 memories, the store reads every file in milliseconds.

The base layer **does not** address four things:

| Limit | Becomes a problem when... |
|---|---|
| Lookup cost is O(N) over file reads | Memory count grows past a few hundred and every session-start spends seconds reloading. |
| Only exact keyword matching | The operator asks "what memories are about *X*?" where *X* is a concept, not a literal substring. |
| Multi-condition queries require ad-hoc code | "All `feedback_*` memories tagged Korean, added after 2026-05" — every such query is a hand-written loop. |
| No conversation context | Past chat sessions vanish unless the operator manually distills them into a TIL or memory. The reasoning behind a decision lives in transcripts that the next session cannot see. |

Memory-extended addresses all four by introducing **derived indexes** (SQLite for structured query, Vector DB for semantic search) and a **conversation archive** that is automatically indexed.

The markdown layer remains the single source of truth; the derived layers are rebuildable at any time and may be deleted with no data loss.

## Source-of-truth policy (carried forward, unchanged)

Per `docs/architecture.md` "Multi-layer memory architecture":

1. The markdown files in `_memory/` are the SoT for curated memory.
2. SQLite, Vector, and any other index namespaces are **derived** — rebuildable from markdown.
3. Code that *writes* memory must write through the markdown layer. It must not mutate derived indexes directly.
4. Layers containing secrets are excluded from sync by default.

This policy stays intact under memory-extended. The `consolidate` namespace may *propose* a new memory based on a conversation excerpt, but the operator (or the operator's agent acting on explicit instruction) writes the markdown file. The agent does not silently rewrite memory.

## Industry pattern alignment

The design above is a deliberately small subset of well-traveled patterns. References:

| Pattern | Source | What we take | What we deliberately skip |
|---|---|---|---|
| Hierarchical memory (core / recall / archival) | Letta (formerly MemGPT) | Tier separation: in-context `_memory/` vs out-of-context `session-archive` + indexes | Self-editing memory — conflicts with the human-readable-first principle |
| Memory consolidation | Mem0 | Conversation → proposed facts → curated memory | Automatic write-back — proposals only; operator commits |
| Temporal awareness | Zep | `valid_from` / `valid_until` columns; "what did the operator believe on date X" queries | Knowledge graph extraction — out of scope for the first cycle |
| Hybrid retrieval + reranking | LangChain / standard RAG | BM25 keyword + dense vector + cross-encoder reranking | Heavy retrieval ensembles — start with two-stage (SQLite filter → vector) |

The deliberate non-goal is "agent that fully manages its own memory." VortEX's principle is that the operator stays in the loop. Memory-extended adds machinery; it does not remove human curation.

## Per-namespace sketches

### `sqlite` namespace

**Purpose**: structured store derived from markdown. Answers queries like `type=feedback AND tag IN (korean, response-tone) AND created > 2026-05`.

**Operator decisions (2026-05-29)** — the five questions reserved at skeleton time (Phase 11a slot):

| # | Decision | Choice | Rationale |
|---|---|---|---|
| 1 | DB file location | `data/_indexes/memory.sqlite` | Groups all derived indexes (sqlite + vector in 11c) under one directory; keeps `_memory/` clean of operational files. |
| 2 | Schema shape | Hybrid — frequently-queried fields as columns, full frontmatter as a JSON column | WHERE clauses stay fast without JSON extraction; the JSON column carries any frontmatter field not promoted to a column, so the schema does not need to migrate every time a new field is added. |
| 3 | Drift policy | Log + skip (non-destructive) | Aligns with `propose-not-auto-create` — a drifted row is reported, not silently overwritten. Operator decides whether to rebuild or accept the markdown as new truth. |
| 4 | Rebuild surface | One-shot script (`npm run rebuild-memory-sqlite`) | Filesystem watcher waits until 11c lands and we know whether reactive update is needed for recall. |
| 5 | Initial query surface | `byType` / `byTag` / `byPrivacy` / `updatedSince` | Covers the common filters; 11c hybrid recall extends the surface from there. |

**Schema (initial)**:

```sql
CREATE TABLE memories (
  id TEXT PRIMARY KEY,           -- filename slug (matches base memorySystem store)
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
import { sqlite } from "@vortex-os/memory-extended";

const store = new sqlite.MemorySqliteStore("./data/_indexes/memory.sqlite");
await store.rebuildFromMemoryDir("./data/_memory");      // full re-derive
store.upsert(row);                                       // single-row update
store.deleteById(id);

// Four initial query helpers — extends in Phase 11c hybrid recall.
const feedback = store.byType("feedback");
const koreanRules = store.byTag("korean");
const visiblePublic = store.byPrivacy("public");
const fresh = store.updatedSince("2026-05-01");

const drift = await store.driftCheck("./data/_memory");  // returns drifted ids; never rewrites
```

**Rebuild semantics**: SQLite file is gitignored. Rebuilt on first run or on demand via `npm run rebuild-memory-sqlite` (one-shot CLI). `driftCheck` compares each row's `body_hash` against the current markdown file — it returns the list of drifted ids and logs them, but never auto-overwrites. Operator decides whether to rebuild or accept the markdown as the new truth.

### `vector` namespace

**Purpose**: semantic similarity. Answers queries like "find memories conceptually close to this paragraph."

**Embedding strategy**:

- Embed `description + body` of each memory as one vector per memory.
- Store vector + memory id in a vector backend.
- Initial backend: `sqlite-vec` (no external service required, ships with SQLite). Swap to Qdrant/Chroma/Pinecone via a `VectorBackend` interface if the operator needs.

**API sketch**:

```ts
import { vector } from "@vortex-os/memory-extended";
import { memorySystem } from "@vortex-os/base";

const store = new vector.MemoryVectorStore({ backend: "sqlite-vec", path: "./data/_memory/.vector" });
await store.rebuild(memorySystem.store, embedFn);   // embedFn = OpenAI/local/etc.
await store.upsert(memory, embedFn);
await store.search(queryText, { k: 10 });           // returns [{id, score}]
```

**Embedding source**: the implementing cycle picks one default and leaves the rest as adapter slots. The default should run locally so the framework does not impose a paid API on first-time users. `sentence-transformers/all-MiniLM-L6-v2` via `@xenova/transformers` (browser-and-node WASM) is a reasonable default.

### `sessionArchive` namespace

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

- Per-session structured metadata (start/end timestamps, message count, summary) → SQLite table (shares the `sqlite` namespace's DB file, separate table)
- Message content → `vector` namespace store with a different namespace so search can target "memories" or "conversations" or both

**Why JSONL** — line-delimited so a partially written file is still readable, and `tail -f` works for live debugging. The format is not the operator-facing artifact; the markdown layer remains the human-readable representation.

### `recall` namespace (slash command)

**Purpose**: hybrid search exposed as a slash command. Composes the three layers above.

**Command shape**: `/recall <query>`

**Search pipeline (default)**:

1. **Parse intent** — pull structured filters out of natural-language query if obvious (e.g. "feedback memories from May" → `type=feedback`, `created>2026-05-01`).
2. **Hard filter** via SQLite using the structured filters.
3. **Semantic rerank** the filtered set with vector similarity to the query embedding.
4. **Return** top-k entries with origin tag (memory / session-archive / both) and similarity score.

**Configuration** — single config object with sensible defaults. Operators can swap the embedding backend, the reranker, or the search pipeline order without touching the namespace code.

**Registration**: the namespace exports a `recall.command` that conforms to base's `Command` interface. The host registers it alongside base commands:

```ts
import { CommandRegistry } from "@vortex-os/base/slash-commands";
import { recall } from "@vortex-os/memory-extended";

registry.register(recall.command);
```

### `consolidate` namespace (optional, Phase 11d — post-session only)

> **Scope clarification (2026-05-28 afternoon)** — this namespace covers **post-session consolidation only**: read accumulated `sessionArchive` JSONL from *past* sessions, propose memory candidates, operator reviews. The **in-session** counterpart — live "this conversation looks like a worth-capturing insight; want me to write `data/work/<topic>.md`?" prompts during an ongoing chat, plus hub auto-curation when 3+/5+ related docs accumulate — is a **separate forthcoming module** (`proactive-curator`, not under memory-extended). Both share the *Proactive-Suggestion-First* principle but depend on different data: in-session needs only the live LLM context; post-session needs sessionArchive + sqlite indexes.
>
> The operator's reasoning for splitting them (2026-05-28): in-session prompts deliver visible value to users who never used CLI agents before, and they should not wait for the whole 11a–c chain to land before that experience exists. See [proactive-curator-design.md](./proactive-curator-design.md) (forthcoming) for that module.

**Purpose**: at the end of a session — or as an explicit batch job over the last N days — propose new memory candidates extracted from past `sessionArchive` JSONL. The operator confirms; the namespace writes the markdown via base's `memorySystem` store.

**Flow**:

1. Namespace scans recent session JSONL via `sessionArchive` queries (typically: sessions since last consolidate run).
2. Sends excerpts to an LLM with a prompt asking for "rules, facts, or decisions worth remembering across sessions."
3. Returns a list of candidate `{name, description, type, body, source_excerpt_ids}` proposals.
4. Operator reviews. Accepted proposals are written as `_memory/<slug>.md` files via base. Rejected proposals are logged to a `consolidate-rejected/` directory so the same proposal does not keep recurring.

**Non-goal**: this namespace never writes memory without operator review on the first cycle. Auto-write may be reconsidered after operators report on first-cycle usage.

## Sub-phase breakdown (Phase 11 construction)

A single 4-hour cycle cannot deliver all five namespaces. Suggested order (construction order; all four ship inside one published `@vortex-os/memory-extended@0.1.0`):

| Sub-phase | Scope | Estimate | Unblocks |
|---|---|---|---|
| **11a** | `sqlite` namespace + rebuild script + drift detection | 3-4h | Structured queries; foundation for hybrid retrieval |
| **11b** | `sessionArchive` namespace + JSONL writer + SQLite metadata table + **4 first-party adapters** (Claude Code, Codex, Gemini, Claude Desktop / LevelDB) | 3-4h | Conversation persistence; vector ingestion source |
| **11c** | `vector` namespace (sqlite-vec backend) + `recall` namespace two-stage hybrid | 5-7h | Semantic search; the user-facing payoff |
| **11d** | `consolidate` namespace proposer + acceptance loop (**post-session only** — in-session curator lives in a separate `proactive-curator` module, see scope clarification above) | 4-5h | Past-conversation → memory promotion path |

11a-11c can ship in either order, but 11c benefits from 11a being in place first. 11d is optional and only useful after 11a-c are running. The npm publish happens once at the end of 11c (minimum) or 11d (full), not per sub-phase.

**Out-of-cluster: `proactive-curator`.** The in-session counterpart of consolidation (live "capture this conversation as a `data/work/<topic>.md`?" prompts + hub auto-curation when same-topic docs cross 3-/5-doc thresholds) is **not** in this cluster. It depends only on the live LLM context, not on `sessionArchive` or `sqlite`, so it can ship independently of Phase 11. The operator's 2026-05-28 decision was to ship it earlier than 11c for faster user-visible value — particularly for users coming from a chat-only background who have no documentation habit yet. See `docs/proactive-curator-design.md` (forthcoming) for the design.

## Open questions to resolve before construction

- **Embedding default** — local (`@xenova/transformers`) vs paid API (OpenAI/Voyage)? Local removes cost barrier; paid is higher quality. Suggest local as default, swap-in API as opt-in via config.
- **Vector backend** — `sqlite-vec` (in-process, zero extra deps) vs Qdrant (separate service, better at scale). Suggest sqlite-vec as default; expose backend interface so operators can change.
- ~~**Conversation source** — `sessionArchive` needs the host (Claude Code · Codex CLI · etc.) to write transcript events somewhere. What is the integration surface? MCP server? Filesystem watcher? Manual export? Decide before starting 11b.~~ **Resolved 2026-05-28 (revised afternoon)** — filesystem watcher with per-host adapters. **Four first-party adapters**: Claude Code CLI (JSONL), Codex CLI (JSONL), Gemini CLI (JSONL), **Claude Desktop (LevelDB direct parse via `level` npm — promoted to first-class so non-CLI users are covered)**. Web / mobile / ChatGPT-Desktop remain deferred — no stable local filesystem surface to parse. See [transcript-adapter-design.md](./transcript-adapter-design.md) for the adapter interface, per-host schema mapping, on-disk storage layout, SQLite schema, and the Claude Desktop lock-handling UX.
- **Forgetting strategy** — never-delete vs TTL on session-archive vs LLM-driven summarization? Suggest never-delete on first cycle; revisit when archive size becomes a real problem (likely ≥1 GB).
- **Bundler choice** (inherited from base 0.1.0) — whichever bundler the base picks, the add-on uses the same. Default candidate: `tsup`.

## What this design does *not* do

- Does not change base's `memorySystem`. Memory-extended consumes the existing namespace; it does not replace it.
- Does not introduce a new SoT. Markdown remains canonical.
- Does not require any of the four namespaces to be present for the framework to work. A fresh instance still operates with just base.
- Does not commit to a vector backend. The `VectorBackend` interface is the commitment; the default implementation is a starting point.
- Does not split into five npm packages (the v1 plan). One package, multiple namespaces.

## When to revisit this document

After Phase 11a or 11b ships, return here and update the per-namespace sketches to reflect what was actually built. The schema, embedding choice, and pipeline ordering will likely refine in contact with real data. Treat this document as a starting point that earns the right to be revised once the cycle hits running code.

## Revision history

- **2026-05-28 (afternoon)** — Three coordinated edits driven by the operator's "cover non-CLI users first" + "split in-session vs post-session consolidation" decisions:
  1. **`sessionArchive` (11b) scope expanded** to four first-party adapters — Claude Desktop added as the fourth (B variant: direct LevelDB parse). 11b time estimate 2-3h → 3-4h.
  2. **`consolidate` (11d) scope narrowed to post-session only.** The in-session "capture this?" prompts + hub auto-curation are split out into a separate forthcoming `proactive-curator` module that does not depend on `sessionArchive` or any other 11* sub-phase — it can ship independently and earlier.
  3. **Open question "Conversation source" updated** to reflect the 4-adapter set.
- **2026-05-27 (v2)** — Reshaped to capability-cluster packaging. `modules/memory-sqlite` etc. → namespaces inside `@vortex-os/memory-extended`. Peer-dependency on `@vortex-os/base` (`^0.1.0`). Add-on discovery via `require.resolve` from base. The construction-order sub-phases (11a-d) are unchanged; the publish artifact is now singular.
- **2026-05-26 (v1)** — Original design assuming per-workspace publish (one npm package per layer). Superseded.
