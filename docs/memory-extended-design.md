# Memory-Extended — Design Notes

> **Design record.** Written before implementation and not kept current. The shipped behavior is described in the package README and `CHANGELOG.md`.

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

> **Phase 11c shipped (2026-05-29).** Built as described below, with two operator decisions that revise the original sketch — recorded inline. Five 11c decisions total (vector backend, embedder bundling, storage location, intent parsing, recall surface); see the revision-history entry and `Personal-Records/.../Decision-Log/2026-05-29-vortex-phase-11c-*` in the vault.

**Purpose**: semantic similarity. Answers queries like "find memories conceptually close to this paragraph."

**Embedding strategy**:

- Embed `name + description + body` of each memory as one vector per memory.
- Store the L2-normalized vector + memory id + `source` discriminator (`memory` / `session-archive`).
- **Backend (revised) — default is in-process brute-force cosine, not `sqlite-vec`.** At the real corpus size (tens to low hundreds of memories) a full scan of unit vectors is sub-millisecond and needs *zero* native extensions — which sidesteps `sqlite-vec`'s loadable-extension friction on Windows. The `VectorBackend` interface keeps `sqlite-vec` / Qdrant / Chroma as drop-in upgrades for when the corpus reaches ~10k+ vectors. The original doc defaulted to `sqlite-vec`; this was revised once the cycle met the actual data scale (the doc explicitly licenses this — "earns the right to be revised once the cycle hits running code").
- **Storage** — vectors live in the *same* `memory.sqlite` as the `sqlite` namespace, in a plain `memory_vectors(id, source, dim, vector BLOB)` table. One DB, one rebuild path; no second file, no extension.

**API sketch (as built)**:

```ts
import { vector, sqlite } from "@vortex-os/memory-extended";

const sql = new sqlite.MemorySqliteStore("./data/_indexes/memory.sqlite");
const store = new vector.MemoryVectorStore({ db: "./data/_indexes/memory.sqlite" }); // default brute-force backend
const embed = vector.createLocalEmbedder();          // or your own EmbedFn (OpenAI/Voyage)

await store.rebuild(sql, embed);                      // embed every memory, prune stale
await store.upsert(memoryRow, embed);
await store.search(queryText, embed, { k: 10 });      // → [{ id, source, score }]
```

**Embedding source (decision — bundled default, host-swappable).** The embedder is a host-injected `EmbedFn`, matching the `LLMJudge` / `TranscriptAdapter` pattern. A working default ships with the package — `createLocalEmbedder()` wraps `@huggingface/transformers`. The operator's requirement (2026-05-29): installing `memory-extended` should *bring* the embedder, not tell the user to fetch it separately. Resolution: the library is declared in `optionalDependencies` (auto-installs; degrades gracefully where the platform can't build it), and the model weights download once on first `/recall` use and are cached — no manual step. Hosts that prefer a paid API embedder pass their own `EmbedFn` and never load the local model. Verify uses a deterministic fake embedder (no model, no network).

**Default model — multilingual (revised 2026-05-29, 0.4.0).** Initially `Xenova/all-MiniLM-L6-v2` (English-centric, ~90 MB). A smoke test showed weak cross-lingual recall — an English query against a Korean memory scored ~18%. Switched the default to `Xenova/paraphrase-multilingual-MiniLM-L12-v2` (384-dim, 50+ languages, ~470 MB); the same cross-lingual queries jumped to 43–62%. Tradeoff: a larger one-time download. English-only corpora can opt back via `{ model: "Xenova/all-MiniLM-L6-v2" }`. **Vectors are model-specific** — changing the model requires `rebuild-memory-vector` even when the dimension matches (both are 384-dim; the spaces differ).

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

> **Phase 11c shipped (2026-05-29).** Two design revisions from operator review, recorded inline below: (a) the engine returns *data*, not a pre-rendered report; (b) the `/recall` command is defined in the host plugin (`session-rituals`), not in the module — mirroring how `/curate` is defined there over `proactive-curator`, so the module stays free of any slash-commands dependency. This cycle populates the `memory` source only; `session-archive` vectorization is plumbing (the `source` column + origin tagging exist) for a later cycle.

**Purpose**: hybrid search composing the sqlite + vector layers. Two surfaces over one engine.

**Decision — engine returns data, host phrases it (not a report every time).** `recall(params, deps)` returns a structured `RecallResult` (hits with id, score, name, description, tags, excerpt — plus stage transparency). It never formats a report itself. That lets the *same* engine serve two very different surfaces:
- **Explicit `/recall <query>`** — a deliberate search; the host may render a compact list (`renderRecallHits` is provided for this).
- **Ambient, in-conversation** — when the user muses "didn't I design something like this a few days ago?", the host calls the engine and weaves the top hit into natural prose ("you did — project A's AA module on the 26th; reuse it?"). No SQL-result-style dump.

The *engine + callable surface* ship in 11c. Making the ambient trigger *reliable* (the agent noticing the moment to call recall) is host-guidance territory that overlaps `proactive-curator`'s `ambient-tracker`; that polish was a connected follow-up, not part of 11c.

> **Follow-up landed (2026-05-30).** The ambient "notice and offer" surface is now `proactive-curator`'s `AmbientRecaller` — a host-agnostic gate (score threshold + session dedup + backpressure) that calls this recall engine via an injected `RecallFn` and returns the suggestion(s) worth weaving into prose. The plugin wires the two together (`session-rituals` `createAmbientRecaller`). The *default* Claude Code surface is agent-guidance (zero per-turn latency — the agent is the gate); an *opt-in* `UserPromptSubmit` hook + warm-embedder daemon gives full automaticity for instances that want it. See `docs/proactive-curator-design.md` → "Ambient recall (memory-extended connection)".

> **P3 landed (2026-06-02) — true keyword + semantic hybrid.** "Hybrid" in 11c meant *metadata-filter → vector*; the keyword (FTS5) lane was built but unread. P3 activates it across **both** corpora — a `trigram` `memory_fts` over memories + the session `events_fts` (migrated unicode61→trigram) — and fuses it with the e5 vector lane via **Reciprocal Rank Fusion** (scale-free over bm25 vs cosine). The agent picks `--mode keyword|semantic|hybrid` (default hybrid); the CLI does no ML classification. Sub-3-codepoint Korean terms fall back to a bounded LIKE; session hits fuse at the **session** level (semantic de-duped to one best chunk per session); the memory hard-filter scopes to the memory lanes only; **ambient recall stays semantic-only** (its `AmbientRecaller` gates by a cosine threshold). Full design + the four-round Codex adversarial review: `modules/memory-extended/docs/P3-hybrid-search-design.md`. (Embedder note: the bundled default is **`Xenova/multilingual-e5-small`** — earlier "MiniLM" references in this doc predate that swap.)

**Command shape**: `/recall <query> [--k N] [--source memory] [--no-filter]`

**Search pipeline (default)**:

1. **Parse intent** — pull *obvious* structured filters out of the query (rule-based regex: `type:`/`tag:`/`#tag`, ISO dates, Korean month tokens like `N월`). LLM-based intent parsing is a later slot. Bare English month words (`may`/`march`) are intentionally *not* parsed — they collide with the modal/imperative and a wrong date filter is the over-narrowing risk below.
2. **Hard filter (loose)** via SQLite — *but* if the filter would leave fewer than `k` candidates, it is dropped and the semantic stage runs over the full corpus instead. This is the safeguard the operator flagged (2026-05-29): the "smart" comes from the semantic stage, so a guessed filter must never cost a relevant-but-unfiltered memory.
3. **Semantic rerank** the candidate set with cosine similarity to the (filter-stripped) query embedding.
4. **Return** structured hits with origin tag (`source`) and similarity score — as data, for the host to list or phrase.

**Configuration** — host supplies the `EmbedFn`; `k`, `source`, and `--no-filter` are per-call. The backend is swappable via `VectorBackend`.

**Registration (revised — command in plugin):** the module exports the **engine** (`recall.recall`) and helpers (`recall.renderRecallHits`, `recall.parseIntent`); it does *not* export a `Command`. The `/recall` command is defined in the host plugin (`session-rituals`) over the engine, exactly like `/curate` is defined there over `proactive-curator`. This keeps the module free of any slash-commands dependency.

```ts
// in the plugin:
import { createRitualRegistry } from "@vortex-os/session-rituals";
import { vector } from "@vortex-os/memory-extended";

const registry = createRitualRegistry({ recall: { embed: vector.createLocalEmbedder() } });
// /recall is registered only when an embedder is supplied (graceful degradation).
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
| **11c** | `vector` namespace (brute-force backend, revised from sqlite-vec) + `recall` two-stage hybrid + `/recall` (in plugin) — **shipped 2026-05-29** | 5-7h | Semantic search; the user-facing payoff |
| **11d** | `consolidate` namespace proposer + acceptance loop (**post-session only** — in-session curator lives in a separate `proactive-curator` module, see scope clarification above) | 4-5h | Past-conversation → memory promotion path |

11a-11c can ship in either order, but 11c benefits from 11a being in place first. 11d is optional and only useful after 11a-c are running. The npm publish happens once at the end of 11c (minimum) or 11d (full), not per sub-phase.

**Out-of-cluster: `proactive-curator`.** The in-session counterpart of consolidation (live "capture this conversation as a `data/work/<topic>.md`?" prompts + hub auto-curation when same-topic docs cross 3-/5-doc thresholds) is **not** in this cluster. It depends only on the live LLM context, not on `sessionArchive` or `sqlite`, so it can ship independently of Phase 11. The operator's 2026-05-28 decision was to ship it earlier than 11c for faster user-visible value — particularly for users coming from a chat-only background who have no documentation habit yet. See `docs/proactive-curator-design.md` (forthcoming) for the design.

## Open questions to resolve before construction

- ~~**Embedding default** — local vs paid API?~~ **Resolved 2026-05-29 (11c)** — host-injected `EmbedFn` with a bundled local default (`@huggingface/transformers` MiniLM, `optionalDependencies`, model downloads on first use). Paid API is opt-in by passing your own `EmbedFn`.
- ~~**Vector backend** — `sqlite-vec` vs Qdrant?~~ **Resolved 2026-05-29 (11c) — revised to brute-force default.** In-process brute-force cosine is the default at this corpus size (no native extension, no Windows loading friction); `sqlite-vec`/Qdrant remain `VectorBackend` slots for ~10k+ vectors.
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

- **2026-06-16 (derived-index self-heal on edit + delete)** — closed two drift gaps where the index stopped mirroring `data/_memory` between full rebuilds. (1) **Orphan prune:** `rebuildFromMemoryDir` now reconciles the store to the directory in one transaction — upsert live files, delete the rows of removed/renamed files (FTS + tags in lockstep) — instead of upsert-only, which left orphan rows (and, via the sqlite-keyed vector prune, orphan vectors) that resurfaced in `/recall` until `memory.sqlite` was deleted. It parses all files before writing (read error → abort, no partial mirror) and a wipe-out guard refuses to prune when a scan yields zero files over a non-empty store (transient/partial read). (2) **Content-hash re-embed:** `memory_vectors` gained a nullable `content_hash`; the memory vector rebuild re-embeds only rows whose embeddable text changed and reuses the rest, so an edited memory refreshes on the next pass (incl. the session-start vectorize) rather than holding a stale vector until a manual full rebuild — superseding `onlyMissing` for the memory corpus and mirroring the session-chunk `source_ingested_at` staleness marker. Deferred (logged, not done this cycle): the inline session-start vectorize has no cross-process lock, so concurrent sessions can race the reconcile/prune; and deleting a normalized session file does not prune the archive `ingested_sessions` metadata, so a full session rebuild alone won't drop a removed session.
- **2026-05-29 (session vectorization shipped, 0.5.0)** — the deferred `session-archive` half of the `vector`/`recall` namespaces landed. Per-session-single-vector was rejected up front (a long multi-topic session blurs into one averaged vector; the embedder only encodes ~256 tokens, so late topics vanish). Two granularities were built — **`segment`** (embedding-similarity topic chunks: embed each turn, track a running centroid, cut where cosine-to-centroid drops; chunk vector = a fresh embedding of the chunk text) and **`turn`** (one chunk per user+assistant exchange). Chunks store a `session_chunks` metadata row (`memory.sqlite`) so `recall` hydrates session hits with a timestamp + excerpt; `recall` takes an optional `sessionChunks` store (absent → session hits skipped). `rebuild-memory-vector --sessions` drives it.
  - **Tuning conclusion (real Claude Code sessions, 2 rounds):** the dominant quality lever is **not granularity but content filtering** — `buildTurnUnits` now keeps only `user_message`/`assistant_message` text and strips host system-reminder blocks, because tool output (git/grep/ls dumps, npm logs) and reminders otherwise dominate the index and drown the discussion. With that filter, **`turn` ≈ `segment` in quality and is simpler, so `turn` is the default** (segmentation merging caused within-chunk truncation that lost the queried sub-topic — observed in a smoke). Remaining precision is **model-bound**: `paraphrase-multilingual-MiniLM-L12-v2` discriminates short Korean turns softly (relevant hits cluster ~0.45–0.63, unrelated short text floors ~0.5). Usable for "surface the relevant past turn," not pinpoint retrieval. **Follow-up (same day): the default embedder was upgraded `paraphrase-multilingual-MiniLM-L12-v2` → `multilingual-e5-small`** (same ~118M weight class, retrieval-tuned, 512-token input, asymmetric query/passage prefixes). A smoke that MiniLM failed — an on-topic memory losing to an unrelated one — now ranks the on-topic hit #1 with a clear margin (88% vs 80%) across all test queries. Absolute cosines still run high for Korean, but the *ranking* is correct. A stronger embedder (e.g. `bge-m3`, ~5× heavier — better hosted on GPU and called via a remote `EmbedFn`) remains the future lever for sharper retrieval, swappable with no code change.
- **2026-05-29 (Phase 11c shipped)** — `vector` + `recall` built; five operator decisions, two of which revise this doc:
  1. **Embedder** — host-injected `EmbedFn` + bundled local default (`@huggingface/transformers` MiniLM, `optionalDependencies`, weights on first use). Operator intent: install brings the embedder, no manual fetch.
  2. **Vector backend (revised)** — default is **in-process brute-force cosine**, not `sqlite-vec`. Justified by real corpus size + Windows native-loading risk; `VectorBackend` keeps sqlite-vec/Qdrant as upgrade slots.
  3. **Storage** — vectors in the *same* `memory.sqlite` (`memory_vectors` table), not a second file/extension.
  4. **Intent parsing** — conservative rule-based (type/tag/Korean-month/ISO); loose hard-filter that **drops itself** if it would leave < k candidates (operator-flagged over-narrowing safeguard).
  5. **Recall surface (revised)** — engine returns *data, not a report*; `/recall` command defined in the `session-rituals` plugin (like `/curate`), not exported by the module. `memory` source only this cycle; `session-archive` vectorization is plumbing. Ambient "notice and offer" reliability deferred to a `proactive-curator`-connected follow-up.
- **2026-05-28 (afternoon)** — Three coordinated edits driven by the operator's "cover non-CLI users first" + "split in-session vs post-session consolidation" decisions:
  1. **`sessionArchive` (11b) scope expanded** to four first-party adapters — Claude Desktop added as the fourth (B variant: direct LevelDB parse). 11b time estimate 2-3h → 3-4h.
  2. **`consolidate` (11d) scope narrowed to post-session only.** The in-session "capture this?" prompts + hub auto-curation are split out into a separate forthcoming `proactive-curator` module that does not depend on `sessionArchive` or any other 11* sub-phase — it can ship independently and earlier.
  3. **Open question "Conversation source" updated** to reflect the 4-adapter set.
- **2026-05-27 (v2)** — Reshaped to capability-cluster packaging. `modules/memory-sqlite` etc. → namespaces inside `@vortex-os/memory-extended`. Peer-dependency on `@vortex-os/base` (`^0.1.0`). Add-on discovery via `require.resolve` from base. The construction-order sub-phases (11a-d) are unchanged; the publish artifact is now singular.
- **2026-05-26 (v1)** — Original design assuming per-workspace publish (one npm package per layer). Superseded.
