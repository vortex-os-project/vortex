# @vortex-os/proactive-curator

> Bundled inside [`@vortex-os/base`](https://www.npmjs.com/package/@vortex-os/base) (exported as `proactiveCurator`); not published on npm as a separate package.

Topic-aware proposal engine for VortEX. Surfaces structural proposals to the user at the right moments — without writing anything until the user accepts.

Two trigger surfaces share a single proposal lifecycle:

1. **In-session insight capture** — during an ongoing conversation, when accumulating exchanges have reached a *worth-capturing* threshold, the module asks the LLM to summarize the insight, scans the user's existing topic tree, and proposes a placement action. Placement is not bucketed into one preset directory; it picks among **create-folder / create-file / append-section / update-file** so the capture lands where the user already organizes related work.
2. **Hub auto-curation** — when same-topic documents accumulate across content directories, propose creating `data/hubs/_HUB-<topic>.md` cross-linking them. Hubs are the one structured target; `hubs/` stays flat by convention.

The user accepts or declines; the module writes (or updates) only on accept; the decline is durable across sessions.

## What it is not

- **Not an auto-writer.** Proposals always require explicit user acceptance. The friction of a yes/no prompt is the cost of staying in the loop. This module is the **knowledge-base layer** — the user's topic documentation, where they own the shape. Operational records (worklog, decision log, session ritual, recall index) are auto-maintained by their own modules, *not* proposed; the propose-don't-write discipline applies here, not there. See `docs/architecture.md` → "Proactive-Suggestion-First".
- **Not a session-archive consumer.** Looking across many archived sessions to extract durable facts is `memory-extended/consolidate` (Phase 11d). The two modules cooperate but do not overlap.
- **Not a single-bucket recorder.** There is no `data/work/` or `data/captures/` directory. The proposer decides placement against the user's existing topic tree per proposal.
- **Not a host-LLM provider.** The module defines an `LLMJudge` interface; each host supplies the raw LLM call. The shared `InjectedLLMJudge` base owns framing + parsing, and four first-party adapters ship over it — `ClaudeCodeLLMJudge` (sub-agent), `CodexLLMJudge` (inline completion), `GeminiLLMJudge` (MCP call), `ClaudeDesktopLLMJudge` (desktop response) — each a thin shell differing only in host id + typed error. `frameForJudge` / `parseJudgeResponse` are exported for third-party hosts.

## Installation

Shipped as part of `@vortex-os/base` (not published on its own):

```sh
npm install @vortex-os/base
```

No peer dependencies — the module is pure logic. Hosts that want the curator surface inject an `LLMJudge` adapter at registration time.

## Status

All four original sub-phases have shipped:

| Sub-phase | Scope | Status |
|---|---|---|
| **a** | `Proposer` interface + `InsightProposer` + `DeclineStore` + `fingerprint` util + `LLMJudge` interface | Shipped |
| **b** | `HubProposer` + scan/group/threshold + asymmetric LLM gate (3 weak / 5 strong) | Shipped |
| **c** | `/curate` command in `plugins/session-rituals` (offers to save the current work as a document; writes only after the user says yes) | Shipped |
| **d** | verify scenarios + Claude Code `LLMJudge` adapter (`ClaudeCodeLLMJudge`) + bundled into `@vortex-os/base` | Shipped |

See `docs/proactive-curator-design.md` in the repository root for full design notes.

## Ambient recall surface

A third surface, distinct from the two write-proposal surfaces above: **surfacing an existing memory in conversation** (read-only — no write, no accept-to-write lifecycle). When the user references prior work, the agent should weave a relevant past memory into its reply instead of starting from scratch.

`AmbientRecaller` is the host-agnostic gate for this. It calls an injected `RecallFn` (the module never depends on `@vortex-os/memory-extended`) and applies three gates — **score threshold**, **session dedup**, and **backpressure** (shared with the proposers) — returning the suggestion(s) worth surfacing plus tuning diagnostics. It is stateful across turns, so a host keeps one instance alive per session.

- **Default surface** is agent-guidance (the agent calls `/recall` only when warranted — zero per-turn cost, no daemon).
- **Opt-in surface** is a `UserPromptSubmit` hook + warm-embedder daemon for full automaticity.

`session-rituals` `createAmbientRecaller(ctx, { embed, … })` is the bridge that wires the `memory-extended` recall engine into an `AmbientRecaller`. See `docs/proactive-curator-design.md` → "Ambient recall (memory-extended connection)".

## Public surface

The module's exports are listed in `src/index.ts`. Treat that file as the authoritative API surface; this README narrates the *intent*, the source narrates the *contract*.
