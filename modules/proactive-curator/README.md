# @vortex-os/proactive-curator

Topic-aware proposal engine for VortEX. Surfaces structural proposals to the user at the right moments — without writing anything until the user accepts.

Two trigger surfaces share a single proposal lifecycle:

1. **In-session insight capture** — during an ongoing conversation, when accumulating exchanges have reached a *worth-capturing* threshold, the module asks the LLM to summarize the insight, scans the user's existing topic tree, and proposes a placement action. Placement is not bucketed into one preset directory; it picks among **create-folder / create-file / append-section / update-file** so the capture lands where the user already organizes related work.
2. **Hub auto-curation** *(Sub-phase b)* — when same-topic documents accumulate across content directories, propose creating `data/hubs/_HUB-<topic>.md` cross-linking them. Hubs are the one structured target; `hubs/` stays flat by convention.

The user accepts or declines; the module writes (or updates) only on accept; the decline is durable across sessions.

## What it is not

- **Not an auto-writer.** Proposals always require explicit user acceptance. The friction of a yes/no prompt is the cost of staying in the loop.
- **Not a session-archive consumer.** Looking across many archived sessions to extract durable facts is `memory-extended/consolidate` (Phase 11d). The two modules cooperate but do not overlap.
- **Not a single-bucket recorder.** There is no `data/work/` or `data/captures/` directory. The proposer decides placement against the user's existing topic tree per proposal.
- **Not a host-LLM provider.** The module defines an `LLMJudge` interface; each host (Claude Code, Codex, Gemini, Claude Desktop) supplies its own adapter.

## Installation (after publish)

```sh
npm install @vortex-os/proactive-curator
```

No peer dependencies — the module is pure logic. Hosts that want the curator surface inject an `LLMJudge` adapter at registration time.

## Sub-phase progress

| Sub-phase | Scope | Status |
|---|---|---|
| **a** | `Proposer` interface + `InsightProposer` + `DeclineStore` + `fingerprint` util + `LLMJudge` interface | In progress |
| **b** | `HubProposer` + scan/group/threshold + asymmetric LLM gate (3 weak / 5 strong) | Planned |
| **c** | `/curate` command in `plugins/session-rituals` + session-end hook + ambient mid-session trigger + backpressure | Planned |
| **d** | verify scenarios + Claude Code `LLMJudge` adapter + bundle into `@vortex-os/base@0.2.0` | Planned |

See `docs/proactive-curator-design.md` in the repository root for full design notes.

## Public surface

The package exports — added incrementally per sub-phase — are listed in `src/index.ts`. Treat that file as the authoritative API surface; this README narrates the *intent*, the source narrates the *contract*.
