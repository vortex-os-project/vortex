# Proactive Curator — Design Notes

> Design reference for the `proactive-curator` module — the first module fully built under the Proactive-Suggestion-First principle (see [architecture.md](./architecture.md#proactive-suggestion-first-ux-principle) and the code-side rules in [development.md](./development.md#authoring-under-proactive-suggestion-first)).
>
> Captured before construction so the implementing cycle has a stable target. Not a spec — design choices may revise during construction.
>
> Loaded only when planning or starting this module. Routine framework work does not need it.

## Goal & non-goals

**Goal.** A single module that surfaces structural proposals to the user at the right moments. Two trigger surfaces in one module, sharing one proposal lifecycle:

1. **In-session insight capture** — during an ongoing conversation, detect that accumulating exchanges have reached a *worth-capturing* threshold and propose creating a `data/work/<topic>.md` summary.
2. **Hub auto-curation** — when same-topic documents accumulate across `worklog/`, `decision-log/`, `runbooks/`, and other content directories, propose creating `data/hubs/_HUB-<topic>.md` that cross-links them.

The user accepts or declines; the module writes only on accept; the decline is durable across sessions.

**Non-goals.**

- **Auto-write.** Proposals always require explicit user acceptance. The module never silently creates structure. The friction of a yes/no prompt is the cost of staying in the loop — and it is intentional.
- **Cross-session consolidation.** Looking across many archived sessions to extract durable facts is `memory-extended/consolidate` (Phase 11d) — a different module with different data dependencies (sessionArchive + sqlite). The two modules cooperate but do not overlap.
- **Pre-seeded structure.** No starter hubs, no example `data/work/` files, no placeholder proposals on `/vortex init`. The module is silent until conditions trigger it.
- **Auto-discovery of arbitrary directories.** The module operates on a configured set of content categories (worklog, decision-log, runbooks, hubs, memory, work). It does not crawl unknown directories.

## Why this is one module, not two

The two trigger surfaces look different at the user level — *"capture this conversation"* vs *"make a hub for these documents"* — but their internals are isomorphic:

| Stage | Surface ① in-session insight | Surface ② hub auto-curate |
|---|---|---|
| Detection input | Live LLM context (recent N turns) | Filesystem scan over content directories |
| Trigger logic | LLM judges *quality of accumulation* + token-count safety net | LLM judges *topic coherence* + doc-count thresholds (3 weak / 5 strong) |
| Proposal object | `{ kind: "capture-insight", suggestedPath, preview, sourceTurns }` | `{ kind: "create-hub", suggestedPath, topic, sourceDocs, crossLinks }` |
| User UX | *"Want me to write `data/work/<topic>.md` summarizing this?"* with preview | *"Want me to create `_HUB-<topic>.md` cross-linking these 7 docs?"* with preview |
| On accept | Write markdown file; emit next-action hint | Write hub markdown with `[[wiki-link]]`s; trigger reindex |
| On decline | Record in `data/_proactive-curator/declined.json` with input fingerprint | Same store, different fingerprint shape |

A second module would duplicate the proposal lifecycle, the decline list, the threshold-vs-LLM gating logic, and the UX surface. Same `Proposer` interface, two input adapters.

## Module placement

Under `modules/proactive-curator/` as a new workspace inside the framework monorepo. Reasons:

- Depends on `@vortex-os/core` only (`FrontmatterDoc`, `parseFrontmatter`, `ModuleContext`). No dependency on `memory-extended`, `sessionArchive`, `vector`, or `sqlite`.
- Opt-in like any module — instances that do not want proactive proposals omit the workspace or disable the surface via config.
- Bundled into the next minor of the base aggregate (`@vortex-os/base@0.2.0`) under the capability-cluster packaging adopted in Phase 10 v2. No separate add-on package.

Slash-command surfaces (`/curate`, accept/decline UI) live in `plugins/session-rituals` and call into `modules/proactive-curator`. The module exposes the proposer; the plugin exposes the UX.

```
modules/proactive-curator/
├── README.md
├── package.json
├── tsconfig.json
├── src/
│   ├── index.ts
│   ├── proposer.ts             ← Proposer interface
│   ├── insight-proposer.ts     ← Surface ① implementation
│   ├── hub-proposer.ts         ← Surface ② implementation
│   ├── decline-store.ts        ← declined.json persistence + re-surface logic
│   ├── llm-judge.ts            ← LLMJudge adapter interface
│   └── fingerprint.ts          ← input-hashing for decline tracking
└── scripts/
    └── verify.mjs
```

## Interfaces

### Proposer — the single contract both surfaces implement

```ts
export interface Proposer<Input, P extends Proposal> {
  readonly kind: string;                              // "capture-insight" | "create-hub"
  evaluate(input: Input, ctx: ProposerContext): Promise<P | null>;
  // null = no proposal at this time
  //   (LLM declined, thresholds not met, already declined, no fresh input)
}

export interface ProposerContext {
  readonly cwd: string;
  readonly declinedFingerprints: ReadonlySet<string>;  // pre-loaded by orchestrator
  readonly llm: LLMJudge;                              // injected adapter (host-specific)
  readonly now: Date;
}

export interface Proposal {
  readonly kind: string;
  readonly fingerprint: string;                        // input hash for decline tracking
  readonly suggestedPath: string;                      // e.g. "data/work/transcript-adapter-design.md"
  readonly preview: string;                            // markdown body shown to user before accept
  readonly rationale: string;                          // one-line "why now" explanation
  readonly sourceRefs: readonly string[];              // source turn IDs or doc paths
  readonly onAccept: () => Promise<AcceptResult>;
  readonly onDecline: () => Promise<void>;
}

export interface AcceptResult {
  readonly writtenPath: string;
  readonly nextActionHint?: string;                    // surfaced to the user in plain language
}
```

The `Proposal` is a thunk — `onAccept` / `onDecline` carry the side-effect logic but do not run until the user decides. This keeps the proposer pure during evaluation.

### Surface ① — `InsightProposer`

```ts
import { InsightProposer } from "@vortex-os/proactive-curator";

const proposer = new InsightProposer({
  minTurnsBeforeFirstCheck: 6,
  recheckEveryNTurns: 4,
  minTokensAccumulated: 2000,
});

const proposal = await proposer.evaluate(
  { recentTurns: liveContext.lastN(20), accumulatedTokens: liveContext.tokenCount() },
  ctx
);
```

**Trigger logic.**

1. **Token-count safety net.** Below `minTokensAccumulated`, return `null` — prevents proposals during short exchanges.
2. **LLM judgment gate.** Above the safety net, ask the LLM:
   > *"In the last N turns, has the conversation accumulated an insight, decision, or piece of structured thought that would be lost if the session ended right now? If yes, summarize it in 3-5 sentences and suggest a topic slug. If no, say 'no'."*
   If the LLM says *no*, return `null`.
3. **Decline check.** If the input fingerprint (hash of recent turn IDs + summarized topic) matches a previously declined proposal, return `null`.
4. **Otherwise emit** the proposal with the LLM's summary as `preview` and the LLM's slug suggestion as `suggestedPath`.

### Surface ② — `HubProposer`

```ts
import { HubProposer } from "@vortex-os/proactive-curator";

const proposer = new HubProposer({
  weakSignalAt: 3,
  strongSignalAt: 5,
  scanCategories: ["worklog", "decision-log", "runbooks"],
});

const proposal = await proposer.evaluate({ dataDir: ctx.cwd + "/data" }, ctx);
```

**Trigger logic.**

1. **Scan input.** Walk `scanCategories` directories. Group docs by candidate topic using frontmatter `topic` field, tag overlap, and filename keyword overlap.
2. **Count threshold.** Topics with fewer than `weakSignalAt` docs are filtered out before any LLM call.
3. **LLM judgment gate — asymmetric by signal strength**:
   - **At weak signal (3-4 docs)**: ask *"Are these docs about a coherent topic that would benefit from a hub? Answer yes only if the topic is clearly cross-cutting and the cluster has real cohesion."* — the LLM must affirm.
   - **At strong signal (≥5 docs)**: ask *"Are these docs incoherent enough that no hub should exist?"* — default is *propose*; the LLM must actively suppress.
4. **Decline check.** If the topic + source-doc-set fingerprint matches a declined proposal, return `null`.
5. **Otherwise emit** the proposal with the topic name, source doc list, and a pre-drafted hub body (cross-link list + LLM-written brief context paragraph).

The asymmetry is intentional. At weak signal the LLM has **propose-veto** power (must affirm to surface). At strong signal the LLM has **suppress-veto** power (must reject to hide). The threshold catches what the LLM might miss; the LLM catches what counts miss (quality not quantity).

### LLMJudge — host adapter

```ts
export interface LLMJudge {
  readonly host: "claude-code" | "codex" | "gemini" | "claude-desktop" | string;

  /** Single-shot yes/no/structured-answer query against the host LLM. */
  ask(prompt: string, schema: ZodSchema): Promise<unknown>;
}
```

The proposer does not know how the host runs an LLM. Each host implements `LLMJudge` — Claude Code uses a sub-agent tool call, Codex uses an inline prompt, Gemini uses an MCP call, Claude Desktop uses whatever surface emerges. The interface is intentionally narrow: prompt in, structured answer out.

This is analogous to `TranscriptAdapter` in Phase 11b (one adapter per host) — the proposer is host-agnostic; the adapter does the host-specific work.

## Decline durability

Declined proposals are persisted so the same proposal does not resurface every session.

```
data/_proactive-curator/
  declined.json     ← keyed by proposal kind + fingerprint
  accepted.log      ← append-only audit trail
```

`declined.json` shape:

```json
{
  "capture-insight": {
    "<fingerprint-1>": {
      "declinedAt": "2026-05-28T12:30:00Z",
      "topic": "transcript-adapters",
      "expiresAt": "2026-06-27T12:30:00Z"
    }
  },
  "create-hub": {
    "<fingerprint-2>": {
      "declinedAt": "2026-05-28T13:00:00Z",
      "topic": "deployment-runbooks",
      "sourceDocs": ["worklog/2026/05/2026-05-15-...", "runbooks/k3s-restart.md", "..."],
      "expiresAt": "2026-06-27T13:00:00Z"
    }
  }
}
```

**Re-surfacing rules.** A declined proposal re-surfaces only when:

1. **Input changes meaningfully** — for hubs, new docs join the cluster and shift the fingerprint. For insights, new turns extend the conversation and produce a new fingerprint.
2. **Time-based expiry** — after 30 days (configurable), the fingerprint is eligible for re-evaluation. The user may have changed their mind; conditions may have changed.
3. **Explicit reset** — `/curate --reset-declined` clears the list. An escape hatch, not a routine option.

## Slash command surface (`plugins/session-rituals`)

The module exposes proposers; the plugin exposes the user-facing command and the runtime hooks.

### `/curate` — manual invocation

- `/curate` — run both proposers against the current session and current data snapshot; surface any proposals.
- `/curate --insight` — only the in-session insight proposer.
- `/curate --hub` — only the hub proposer.
- `/curate --reset-declined` — clear the decline list (rare).

### Session-end hook

When the host signals session termination, or at user-initiated `/session-end`, the plugin runs `/curate` automatically. Proposals surface as a final prompt before the session closes. The user can accept, decline, or *"remind me next session"* (sets a flag in `accepted.log` to re-surface at next `/session-start`).

### In-session ambient triggers

During the session, the plugin tracks token count + turn count. When `InsightProposer`'s thresholds are met, the plugin runs `evaluate()` in the background and surfaces returned proposals inline in the agent's conversation flow (same channel as everything else the agent says — not a popup, not a notification).

The hub proposer **does not** run ambient mid-session — filesystem-scan cost is non-trivial and the data does not change inside the session. Hub proposer runs only at `/session-start` (catching new docs from the previous session) and at explicit `/curate`.

### Backpressure

If the user declines several proposals in a row, the ambient trigger should pause. *"Don't be naggy"* is part of the principle. Default: **3 consecutive declines → ambient trigger off for the session**; user can re-enable with `/curate`.

## Two-population adoption effect

This module covers both ends of the user spectrum simultaneously, with the same code path and the same UX:

- **Chat-only users** (no prior documentation habit) — through declining and accepting prompts, they learn that capturing decisions and topics is useful. The framework demonstrates value before requiring effort. *"Oh, the agent noticed I made a decision worth saving"* is a more inviting entry than *"create a decision-log entry for that"*.
- **Existing documentation users** — through accepted prompts, they see that VortEX remembers prior conversations, links accumulating documents, and reduces the chore of keeping a knowledge base tidy. The framework augments an existing habit instead of imposing a new one.

The same principle, the same module, the same proposals — both populations enter at the same level. This is the explicit design intent (operator decision, 2026-05-28): the framework must not have a "for power users" and a "for newcomers" mode.

## Sub-phase breakdown (single-cycle module)

Unlike Phase 11 (multi-sub-phase), `proactive-curator` is small enough to ship in one cycle:

| Sub-phase | Scope | Estimate |
|---|---|---|
| **a** | `Proposer` interface + `InsightProposer` + decline-store persistence + fingerprint util | 2-3h |
| **b** | `HubProposer` + scan/group/threshold logic + LLM gate (asymmetric) | 2-3h |
| **c** | `/curate` command in `plugins/session-rituals` + session-end hook + ambient mid-session trigger + backpressure | 1-2h |
| **d** | Verify scenarios + LLMJudge adapter for Claude Code (first host) + bundling into `@vortex-os/base@0.2.0` | 1-2h |

Total estimate: **6-10 hours**. Ships in a single weekend cycle.

Independent of Phase 11 — `proactive-curator` and Phase 11b (sessionArchive + adapters) can ship in either order. The operator's stated preference (2026-05-28) is to ship `proactive-curator` *before* Phase 11c so user-visible value lands earlier.

## Cross-link with other docs

- **[architecture.md — Proactive-Suggestion-First (UX principle)](./architecture.md#proactive-suggestion-first-ux-principle)** — the principle this module implements first.
- **[development.md — Authoring under Proactive-Suggestion-First](./development.md#authoring-under-proactive-suggestion-first)** — code-side rules this module's source satisfies.
- **[memory-extended-design.md — `consolidate` namespace (Phase 11d)](./memory-extended-design.md#consolidate-namespace-optional-phase-11d--post-session-only)** — the post-session counterpart, intentionally separate.
- **[transcript-adapter-design.md](./transcript-adapter-design.md)** — `LLMJudge` follows the same host-adapter pattern as `TranscriptAdapter`.

## Open questions

- **LLMJudge call shape per host.** Each host has a different way to invoke an LLM judge call (sub-agent, inline prompt, MCP). First-host implementation (Claude Code) will set the pattern; subsequent hosts inherit.
- **Topic detection accuracy.** Grouping docs by topic uses frontmatter `topic`, tag overlap, and filename keyword overlap. None is precise. Early instances will mis-group and propose nonsense hubs. The decline list absorbs misfires gracefully, but the first cycle should track decline rate as a quality signal and tune the grouping logic. Vector similarity is the obvious upgrade path but waits for Phase 11c.
- **Concurrent proposals.** If both proposers fire in the same session-end run, surface both? Pick the higher-rationale one? Recommend: surface up to **N = 3** proposals per check, ordered by rationale strength. User addresses them one by one.
- **`data/work/` naming convention.** Is `work/` the right name for the insight-capture target? Alternatives: `notes/`, `captures/`, `_drafts/`. Operator preference TBD; `work/` is the current placeholder.
- **First-time-onboarding visibility.** Should `/vortex init` mention this module ("I'll surface proposals as you work — accept or decline as they come up") or stay silent? Recommend silent — the principle is *show value through proposals, not through onboarding text*. The first surfaced proposal is the onboarding.

## What this design does *not* do

- Does not depend on `memory-extended` or any Phase 11 sub-phase.
- Does not write outside `data/work/`, `data/hubs/`, and `data/_proactive-curator/`.
- Does not modify existing files. Hub creation produces new `_HUB-*.md`; insight capture produces new `data/work/*.md`. The source docs are untouched.
- Does not surface proposals as terminal pop-ups or system notifications. Proposals are inline in the agent's conversation flow.
- Does not auto-write under any circumstance — including *"the user is clearly going to accept"* heuristics. The proposal-accept round-trip is the principle, not a removable cost.

## Revision history

- **2026-05-28 (afternoon)** — initial draft. Captures the operator's Proactive-Suggestion-First principle (decided same day, recorded in `architecture.md` and `development.md`) and the two trigger surfaces (in-session insight capture + hub auto-curation) into a single-module design. Module ships under `modules/proactive-curator/` inside the framework monorepo; bundled into `@vortex-os/base@0.2.0`. Independent of Phase 11 — can ship before, after, or alongside.
