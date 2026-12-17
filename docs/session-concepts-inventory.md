# Session Concepts Inventory

> **Historical audit.** A snapshot of the session-related names at the time it was written; not kept current. The shipped behavior is described in the package README and `CHANGELOG.md`.

> Audit and inventory of every concept in VortEX whose name includes "session". Captures layer assignment, role, naming overlap analysis, and disambiguation guidance. Read once when learning the framework; revisit when naming changes are proposed.
>
> Sister docs: [transcript-adapter-design.md](./transcript-adapter-design.md), [session-start-cosmetics-design.md](./session-start-cosmetics-design.md), [architecture.md](./architecture.md) (Multi-layer memory architecture).

## Goal

The word "session" appears in several VortEX concepts at different layers — slash commands, plugin names, planned namespaces, planned hooks. To a first-time reader (or a future maintainer), these can blur together. This document inventories them, assigns each to a layer, and flags naming overlap that may warrant qualification in docs or eventual renaming.

## Inventory

Eight concepts are in use or planned, split across two layers.

### Layer 1 — agent-driven (ritual + UX)

What the agent does at session boundaries: context preparation, ritual orchestration, self-report.

| # | Concept | Location | Status | Role |
|---|---|---|---|---|
| 1 | `/session-start` slash command | `plugins/session-rituals/src/commands/session-start.ts` | Implemented | Emit a start-of-session report: time, repo root, data dir, markdown counts per content directory, list of missing dirs. Side effect: an idempotent reindex of a stale memory index (gated by `autoRecord.reindex`). |
| 2 | `session-rituals` plugin | `plugins/session-rituals/` | Implemented | Bundles `/session-start`, `/reindex`, `/decision`, `/log` (plus `/vortex` root). Agent-driven self-help commands. |
| 3 | Cosmetic boot sequence — Tier 1 (markdown-streamed) | `plugins/session-rituals/` (planned, see [session-start-cosmetics-design.md](./session-start-cosmetics-design.md)) | Designed | Add VortEX banner + 8-line ritual checkpoint readout to `/session-start` output. Renders in any host that supports markdown. Diff-style `+`/`-` coloring only. |
| 4 | Cosmetic boot sequence — Tier 2 (terminal-hooked) | Per-host wrapper (planned, no phase pin) | Designed | OS-level wrapper around the host launcher writes ANSI-colored output to the terminal at session start, before the model's first message. Full color (cyan logo, violet arrows, yellow blink). Terminal hosts only. |

### Layer 2 — host-driven (data ingestion + storage)

What the framework persists from sessions: transcripts, indexes, drift detection.

| # | Concept | Location | Status | Role |
|---|---|---|---|---|
| 5 | `sessionArchive` namespace | `modules/memory-extended/sessionArchive/` (Phase 11b, planned) | Designed | A namespace of `@vortex-os/memory-extended`. Owns transcript ingestion pipeline + JSONL storage + SQLite metadata table. |
| 6 | `TranscriptAdapter` interface | `modules/memory-extended/sessionArchive/adapters/` (Phase 11b) | Designed | Host-agnostic interface (`detect` / `list` / `read`) implemented by per-host adapters. First-party adapters: Claude Code CLI, Codex CLI, Gemini CLI. Schema in [transcript-adapter-design.md](./transcript-adapter-design.md). |
| 7 | SessionStart **hook** | Phase 11b bundled (planned) | Designed | Host-side hook that fires at session start. Responsibilities: previous-session sync, drift detection, worklog inventory, summary inject. Distinct from the `/session-start` slash command (concept #1). |
| 8 | `data/_session-archive/` directory | Instance `data/` (Phase 11b) | Designed | On-disk storage: `raw/<host>/<sessionId>.jsonl` (byte-for-byte copy of host transcript) + `normalized/<YYYY>/<MM>/<sessionId>.jsonl` (vortex standard schema). SQLite indexes derived from `normalized/` are gitignored. |

## Layer separation

Layer 1 and Layer 2 are intentionally distinct. The 5/25 design (section G, "Sync hook model — separating the essence of Hook vs Ritual") committed to this split:

- **Ritual (L1)** prepares the agent's mind for the session: convention, loading chain, self-report.
- **Hook (L2)** moves data into place before the agent starts working: sync, drift detection, archive.

Both can coexist; neither replaces the other. The combination resolves two limitations of pure ritual: ritual depends on the agent reading the first message, and ritual is skipped when the session starts mid-query. The hook fires regardless.

`memory-system` (base, present in every instance) operates at the curated-markdown layer and is orthogonal to both. `memory-extended` (add-on, Phase 11) layers `sqlite`, `vector`, `sessionArchive`, `recall`, `consolidate` on top — see [architecture.md](./architecture.md) "Multi-layer memory architecture".

## Naming overlap — three real cases

The eight concepts all use "session" but cover distinct surfaces. Two name collisions are real enough to warrant qualification in prose; one is borderline.

### Overlap 1. `SessionStart hook` (L2, #7) ↔ `/session-start` slash command (L1, #1)

Both refer to "session start" but operate at different layers. The hook is a host-side fire-and-forget mechanism that runs *before* the model is invoked; the command is a model-invoked tool that prints a report *during* the session.

**Disambiguation in docs:** always qualify the hook as "SessionStart hook" (CamelCase, with the word "hook"). The command is always written `/session-start` (lower kebab-case with leading slash). Never use "session start" as a bare phrase in technical prose — pick one.

**Eventual rename candidate (not committed):** `SessionStart hook` → `session-edge hook` or `session-boundary hook` if the disambiguation discipline breaks down. Postpone until Phase 11b construction surfaces a real confusion case.

### Overlap 2. Tier 2 terminal-hooked cosmetic (L1 UX, #4) ↔ SessionStart hook (L2, #7)

Both contain the word "hook" but are unrelated mechanisms. Tier 2 is a *per-host launcher wrapper* that emits ANSI output for cosmetic effect; the SessionStart hook is a *framework boundary hook* that triggers data ingestion. They share an English word, nothing else.

**Disambiguation in docs:** for the cosmetic, prefer "terminal wrapper" or "Tier 2 wrapper" over "Tier 2 hook" when context is mixed. Reserve "hook" without qualifier for the SessionStart hook.

### Overlap 3. `session-rituals` plugin (L1, #2) ↔ `sessionArchive` namespace (L2, #5)

Both share the `session-` / `Session` prefix. Different layers, different artifact types (plugin vs namespace), different ownership (`@vortex-os/session-rituals` plugin package vs `@vortex-os/memory-extended` add-on package). The prefix is a natural label for the domain and the layer distinction is visible from the artifact type itself.

**Verdict:** acceptable as is. No qualifier needed beyond what architecture.md already says.

## Cross-reference map

For a reader navigating these concepts:

- Start at **AGENTS.md** Loading Chain → routes to `plugins/session-rituals/README.md` for fresh-instance `/vortex init` flow.
- For ritual + UX (L1): `plugins/session-rituals/README.md`, [session-start-cosmetics-design.md](./session-start-cosmetics-design.md).
- For data ingestion + storage (L2): [memory-extended-design.md](./memory-extended-design.md), [transcript-adapter-design.md](./transcript-adapter-design.md).
- For the layer model itself: [architecture.md](./architecture.md) "Multi-layer memory architecture".

## What this audit confirmed

- **No redundancy.** Each of the eight concepts has a distinct purpose. Removing any of them would leave a gap.
- **No phase-pin conflicts.** L1 concepts ship with the existing `session-rituals` plugin or its planned cosmetic enhancement; L2 concepts all land in Phase 11b together as part of `memory-extended`.

## Proposed renames — pending operator review

The audit recommends renaming two concepts before Phase 11b construction begins, to remove cross-layer ambiguity for external contributors. **Not applied yet** — naming choice is the operator's call. Each proposal lists the impact scope so the rename can be executed in a single commit once a choice is made.

### Proposal A — `SessionStart hook` → new name

The hook concept is not yet implemented; only design docs reference it. Renaming costs only doc edits.

| Candidate | Rationale | Drawbacks |
|---|---|---|
| **`session-edge hook`** | "edge" suggests boundary timing without colliding with `/session-start` | "edge" overloaded with edge computing / edge case in other contexts |
| **`session-boundary hook`** | Most self-describing; no ambiguity | Three words; slightly long |
| **`ingest hook`** | Names the function (ingest transcripts into sessionArchive), not the timing | Loses timing nuance — needs qualification for end-of-session variants |
| **`sync hook`** | Matches the 5/25 section G source term ("Sync hook model — separating the essence of Hook vs Ritual") | Generic; "sync" overloaded with database/file sync |
| Keep `SessionStart hook` | Zero churn | Cross-layer ambiguity remains |

Impact scope if accepted:
- `docs/session-concepts-inventory.md` (this file, 4 mentions)
- `docs/transcript-adapter-design.md` (1 mention in Deferred Hosts)
- `docs/memory-extended-design.md` (none direct; planned-namespace bullet implies the hook exists)
- Past worklog entries that mention these concepts — **do not edit**; historical worklog content is append-only and not retroactively rewritten

### Proposal B — `Tier 2 (terminal-hooked)` → `Tier 2 (terminal wrapper)`

The cosmetic Tier 2 is a per-host launcher wrapper. Calling it "terminal-hooked" reuses the word "hook", which collides with the SessionStart hook (Proposal A) regardless of how A is resolved.

| Candidate | Rationale |
|---|---|
| **`Tier 2 (terminal wrapper)`** (recommended) | Accurate — it wraps the host launcher to inject ANSI output |
| `Tier 2 (terminal output)` | Describes the effect, not the mechanism |
| Keep `Tier 2 (terminal-hooked)` | Zero churn but keeps the word collision |

Impact scope if accepted:
- `docs/session-start-cosmetics-design.md` (3 mentions)
- `docs/session-concepts-inventory.md` (this file, 3 mentions)
- `docs/roadmap.md` (1 mention)

### Verdict left to operator

The audit's recommendation: accept **Proposal A with `session-edge hook`** and **Proposal B as written**. Both are reversible doc-only edits with no code impact, but the choice of name is the operator's call because external-facing terminology shapes how contributors perceive the framework.

To execute either rename, edit the files listed in the impact scope sections above. Past worklog entries are excluded, since historical worklog content is append-only and not retroactively rewritten.

## Revision history

- 2026-05-28 — initial inventory. Eight concepts confirmed; layer model from 5/25 design (section G) reaffirmed; three naming overlap cases documented (two L1/L2 cross-layer, one same-prefix L1/L2). No structural change to existing docs or code recommended.
