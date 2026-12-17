# Proactive Curator — Design Notes

> **Design record.** Written before implementation and not kept current. The shipped behavior is described in the package README and `CHANGELOG.md`.

> Design reference for the `proactive-curator` module — the first module fully built under the Proactive-Suggestion-First principle (see [architecture.md](./architecture.md#proactive-suggestion-first-ux-principle) and the code-side rules in [development.md](./development.md#authoring-under-proactive-suggestion-first)).
>
> Captured before construction so the implementing cycle has a stable target. Not a spec — design choices may revise during construction.
>
> Loaded only when planning or starting this module. Routine framework work does not need it.

## Goal & non-goals

**Goal.** A single module that surfaces structural proposals to the user at the right moments. Two trigger surfaces in one module, sharing one proposal lifecycle:

1. **In-session insight capture** — during an ongoing conversation, detect that accumulating exchanges have reached a *worth-capturing* threshold and propose **a placement action** for the captured insight. Placement is **topic-aware and active**, not bucketed: the proposer scans the current `data/` tree (which is organized as topic folders, mirroring the user's mental model — see operator decision 2026-05-29), decides whether the insight belongs in a new topic folder, in an existing topic folder, appended to an existing topic doc, or as an update to an existing in-progress doc. There is **no single fixed bucket directory** (no `data/work/`, no `data/captures/`).
2. **Hub auto-curation** — when same-topic documents accumulate across topic folders (or across designated content categories like `worklog/`, `decision-log/`, `runbooks/`), propose creating `data/hubs/_HUB-<topic>.md` that cross-links them. Hubs are the one structured target — `hubs/_HUB-*` stays a flat directory by convention.

The user accepts or declines; the module writes (or updates) only on accept; the decline is durable across sessions.

**Non-goals.**

- **Auto-write.** Proposals always require explicit user acceptance. The module never silently creates structure. The friction of a yes/no prompt is the cost of staying in the loop — and it is intentional.
- **Cross-session consolidation.** Looking across many archived sessions to extract durable facts is `memory-extended/consolidate` (Phase 11d) — a different module with different data dependencies (sessionArchive + sqlite). The two modules cooperate but do not overlap.
- **Pre-seeded structure.** No starter hubs, no placeholder topic folders, no example files on `/vortex init`. The module is silent until conditions trigger it.
- **Single fixed-bucket placement.** The insight-capture surface does **not** target one preset directory. Placement is decided per-proposal from a scan of the existing topic structure. The system-level meta directories — `worklog/`, `decision-log/`, `runbooks/`, `hubs/`, `_memory/`, `_proactive-curator/` — are reserved for their respective modules and are **not** candidate targets for insight capture. Everything else under `data/` is user topic space.

## Why this is one module, not two

The two trigger surfaces look different at the user level — *"capture this conversation"* vs *"make a hub for these documents"* — but their internals are isomorphic:

| Stage | Surface ① in-session insight | Surface ② hub auto-curate |
|---|---|---|
| Detection input | Live LLM context (recent N turns) **+ scan of existing topic folders** | Filesystem scan over content directories |
| Trigger logic | LLM judges *quality of accumulation* + token-count safety net + **picks a placement action against the current topic tree** | LLM judges *topic coherence* + doc-count thresholds (3 weak / 5 strong) |
| Proposal object | `{ kind: "capture-insight", action, preview, rationale, sourceTurns }` where `action` is one of: `create-folder` / `create-file` / `append-section` / `update-file` (see Interfaces) | `{ kind: "create-hub", action: "create-file", folderPath: "hubs", filename: "_HUB-<topic>.md", topic, sourceDocs, crossLinks }` |
| User UX | *"This conversation produced an insight about <topic>. I propose <action>: <target path>. Preview attached. Accept?"* | *"<N> docs about <topic> have accumulated. Want me to create `_HUB-<topic>.md` cross-linking them?"* with preview |
| On accept | Apply the action — create folder, write new file, append a section, or update an existing file. Emit next-action hint. | Write hub markdown with `[[wiki-link]]`s; trigger reindex |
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
  readonly action: ProposalAction;                     // placement decided by the proposer
  readonly preview: string;                            // markdown body shown to user before accept
  readonly rationale: string;                          // one-line "why now" explanation, including why this action
  readonly sourceRefs: readonly string[];              // source turn IDs or doc paths
  readonly onAccept: () => Promise<AcceptResult>;
  readonly onDecline: () => Promise<void>;
}

/**
 * Placement action chosen by the proposer. The four kinds cover the full
 * lifecycle of topic-aware capture:
 *
 *  - `create-folder` — topic is new; create the folder and seed the first
 *    file inside it. `folderPath` is relative to `data/`.
 *  - `create-file` — topic folder exists; create a new sibling file. The
 *    proposer chose this because the content does not belong in any
 *    existing file in the folder.
 *  - `append-section` — an existing file under `data/` is the right home;
 *    append a new `## <sectionHeader>` section to it. Use this for an
 *    ongoing topic where the new content is an addition, not a rewrite.
 *  - `update-file` — an existing file needs in-place revision (status
 *    update, factual correction, summary refresh). Rare; prefer
 *    `append-section` when the new content is additive.
 *
 * All paths are workspace-relative to `data/` so the proposer never embeds
 * absolute paths in proposals (proposals can be serialized into
 * `_proactive-curator/` and re-evaluated later).
 */
export type ProposalAction =
  | {
      readonly kind: "create-folder";
      readonly folderPath: string;       // e.g. "some-topic/vortex-framework"
      readonly filename: string;         // e.g. "proposer-active-placement.md"
      readonly body: string;             // full file content (including frontmatter)
    }
  | {
      readonly kind: "create-file";
      readonly folderPath: string;       // e.g. "some-topic/vortex-framework"
      readonly filename: string;
      readonly body: string;
    }
  | {
      readonly kind: "append-section";
      readonly filePath: string;         // e.g. "some-topic/vortex-framework/proposer-design.md"
      readonly sectionHeader: string;    // becomes `## <sectionHeader>` (no leading "## ")
      readonly body: string;             // section content without the header line
    }
  | {
      readonly kind: "update-file";
      readonly filePath: string;
      readonly body: string;             // full replacement content (rare)
      readonly reason: string;           // why a rewrite is needed rather than an append
    };

export interface AcceptResult {
  readonly writtenPath: string;          // the file actually written or updated
  readonly actionApplied: ProposalAction["kind"];
  readonly nextActionHint?: string;      // surfaced to the user in plain language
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
2. **LLM judgment gate — capture decision.** Above the safety net, ask the LLM:
   > *"In the last N turns, has the conversation accumulated an insight, decision, or piece of structured thought that would be lost if the session ended right now? If yes, summarize it in 3-5 sentences and identify the topic in 1-3 words. If no, say 'no'."*
   If the LLM says *no*, return `null`.
3. **Topic-tree scan.** Walk `data/` excluding the reserved system directories (`worklog/`, `decision-log/`, `runbooks/`, `hubs/`, `_memory/`, `_templates/`, `_proactive-curator/`, and any other `_*` meta directories). Collect every topic folder and every existing file with their frontmatter `topic`/`tags` and filename keywords. This becomes the placement context.
4. **LLM judgment gate — placement decision.** Pass the LLM (a) the summary from step 2, (b) the topic-tree snapshot from step 3, and ask:
   > *"Given this insight and the existing topic tree, choose one placement action: (a) create a new topic folder, (b) create a new file in an existing folder, (c) append a section to an existing file, (d) update an existing file in place. Justify in one line. If multiple are reasonable, prefer in order: append > create-file > create-folder > update."*
   The preference order biases the proposer toward minimal new structure — extend before creating, create-file before create-folder, update only when truly required.
5. **Decline check.** Compute the fingerprint as a hash of `(recent turn IDs, topic slug, action kind, target path)`. If it matches a previously declined proposal, return `null`. Action-aware fingerprints let the system re-propose the same topic with a different action if the LLM's placement decision shifts.
6. **Otherwise emit** the proposal with the LLM's summary as `preview`, the chosen action embedded in `action`, and the LLM's one-line justification as `rationale`.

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
      "sourceDocs": ["worklog/2026/05/2026-05-15-...", "runbooks/service-restart.md", "..."],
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

## Ambient recall (memory-extended connection)

`memory-extended`'s `recall` engine returns *data, not a report* precisely so it can serve an ambient surface: when the user muses "didn't I design something like this before?", the host weaves the top hit into prose rather than dumping a list. Phase 11c shipped the engine but deferred the *reliable notice-and-offer* to "a `proactive-curator`-connected follow-up". This is that follow-up.

### `AmbientRecaller` — the gate (host-agnostic core)

`AmbientRecaller` (in this module) is the ambient counterpart to the explicit `/recall` command. It does not embed, search, or format — it calls an **injected `RecallFn`** (so the module stays free of any `memory-extended` dependency, mirroring the `LLMJudge` pattern) and applies three gates so the surface stays useful and non-naggy:

1. **Backpressure** — reuses `AmbientBackpressure`; after 3 consecutive declines it goes silent for the session.
2. **Score threshold** (`minScore`, default 0.5) — only confident hits surface. *The* tuning knob; calibrate per instance/embedder against real conversations (the result carries `considered` / `belowThreshold` / `deduped` diagnostics for exactly this).
3. **Session dedup** — a hit already offered this session is not re-offered (`reset()` clears it on re-engage).

It is **stateful across turns** (dedup set + decline streak), so a host keeps *one* instance alive for the session. That statefulness is the hinge of the surface decision below.

### Two host surfaces — default guidance, opt-in hook

The expensive part of recall is the **embedder** (loading the model is seconds; cosine search + sqlite are sub-millisecond). Whether ambient recall taxes a turn comes down to whether the embedder is warm — i.e. whether a process holds it in memory across calls.

- **Default — agent-guidance (zero per-turn tax).** The agent itself is the gate: it calls recall *only* on turns where the user references past work, so unrelated turns cost nothing and there is no daemon to run. This matches the framework's existing "commands + guidance" shape (no hooks) and the "don't depend on personal infra" principle. Cost: the agent must *remember* to look — which a short instruction makes reliable. Instances drop this block into their agent guidance (`CLAUDE.md` / `AGENTS.md`):

  > **Ambient recall.** When the user references prior work, asks "didn't we do this before / how did we handle X", or starts something that echoes an earlier topic, run `/recall <the thing they're referencing>` and, if a confident hit comes back, weave it into your reply in one sentence ("you did — *<name>*, on *<date>*; reuse it?"). One nudge, not a list. If they wave it off, drop it and don't re-surface that memory this session.

- **Opt-in — `UserPromptSubmit` hook + warm-embedder daemon (full automaticity).** For instances that want recall to fire without relying on agent attention: a hook runs `AmbientRecaller.consider()` on each prompt and injects a confident hit as context. To avoid a multi-second cold model-load every prompt, the embedder runs in a **resident daemon** (warm: ~0.1–0.3 s per query). The daemon is *instance-side* infra, so the published package stays pure — it ships only the host-agnostic `AmbientRecaller`; the hook + daemon are an instance opt-in. `session-rituals` `createAmbientRecaller(ctx, { embed, minScore, … })` is the bridge that wires the recall engine into a session-scoped recaller for such a host.

Both surfaces share the same core, so the gate logic (threshold, dedup, backpressure) is defined once and behaves identically whichever way an instance triggers it. Other hosts (Codex, Gemini, Claude Desktop) reuse the same `AmbientRecaller` and only supply their own trigger + `RecallFn`.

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

- ~~**LLMJudge call shape per host.** Each host has a different way to invoke an LLM judge call (sub-agent, inline prompt, MCP). First-host implementation (Claude Code) will set the pattern; subsequent hosts inherit.~~ **Resolved (2026-05-30).** The host difference is entirely the injected raw invoker (`prompt in, string out`); framing + tolerant parsing are host-agnostic and shared. `InjectedLLMJudge` base (`adapters/shared.ts`) owns the shared work; the four first-party adapters — `ClaudeCodeLLMJudge` (sub-agent), `CodexLLMJudge` (inline completion), `GeminiLLMJudge` (MCP call), `ClaudeDesktopLLMJudge` (desktop response) — are thin shells differing only in `host` id + typed error. `frameForJudge` / `parseJudgeResponse` are exported so third-party hosts build an adapter without subclassing. Host ids match the sessionArchive convention.
- **Topic detection accuracy.** Grouping docs by topic uses frontmatter `topic`, tag overlap, and filename keyword overlap. None is precise. Early instances will mis-group and propose nonsense hubs. The decline list absorbs misfires gracefully, but the first cycle should track decline rate as a quality signal and tune the grouping logic. Vector similarity is the obvious upgrade path but waits for Phase 11c.
- **Concurrent proposals.** If both proposers fire in the same session-end run, surface both? Pick the higher-rationale one? Recommend: surface up to **N = 3** proposals per check, ordered by rationale strength. User addresses them one by one.
- **Placement-decision robustness for new topics.** The proposer's `create-folder` action means the LLM names a brand-new directory. Early instances may produce inconsistent naming styles (slug case, language mix). Mitigation: pass the LLM the existing top-level folder names as exemplars in step 4's prompt, and let an instance-side rule (frontmatter `proactive-curator.naming-convention`) override when the operator wants a stricter style. First cycle ships without the override; add it only if real misfires accumulate.
- **First-time-onboarding visibility.** Should `/vortex init` mention this module ("I'll surface proposals as you work — accept or decline as they come up") or stay silent? Recommend silent — the principle is *show value through proposals, not through onboarding text*. The first surfaced proposal is the onboarding.

## What this design does *not* do

- Does not depend on `memory-extended` or any Phase 11 sub-phase.
- Does not touch the system-meta directories under `data/` (`worklog/`, `decision-log/`, `runbooks/`, `hubs/` modify only for hubs, `_memory/`, `_templates/`, and every other `_*` directory) as insight-capture targets. Those directories belong to other modules and have their own write paths.
- Does not modify a source doc as a side effect of hub creation. Hub creation produces a new `_HUB-*.md` only; the docs cross-linked from the hub are untouched. Insight-capture's `update-file` action *does* modify an existing file, but only with explicit user acceptance for that specific update.
- Does not surface proposals as terminal pop-ups or system notifications. Proposals are inline in the agent's conversation flow.
- Does not auto-write under any circumstance — including *"the user is clearly going to accept"* heuristics. The proposal-accept round-trip is the principle, not a removable cost.

## Revision history

- **2026-05-28 (afternoon)** — initial draft. Captures the operator's Proactive-Suggestion-First principle (decided same day, recorded in `architecture.md` and `development.md`) and the two trigger surfaces (in-session insight capture + hub auto-curation) into a single-module design. Module ships under `modules/proactive-curator/` inside the framework monorepo; bundled into `@vortex-os/base@0.2.0`. Independent of Phase 11 — can ship before, after, or alongside.
- **2026-05-30** — two connected surfaces landed. (1) **Ambient recall** — `AmbientRecaller` gates the `memory-extended` recall engine (score threshold + session dedup + backpressure) so a relevant past memory can be woven into conversation; default surface is agent-guidance (zero per-turn latency), opt-in is a hook + warm-embedder daemon. See "Ambient recall (memory-extended connection)". (2) **Host LLMJudge adapters** — the "LLMJudge call shape per host" open question resolved by factoring shared framing/parsing into `InjectedLLMJudge` and shipping four thin first-party adapters (Claude Code / Codex / Gemini / Claude Desktop). Both verified in `modules/proactive-curator/scripts/verify.mjs`.
- **2026-05-29 (early morning)** — insight-capture target restructured: the original single-bucket placeholder (`data/work/`, with alternatives `captures/`, `insights/`, `notes/`) was rejected by the operator. The reference model is the user's own topic-folder tree (e.g. `some-area/<topic>/` in an existing personal knowledge base), where every folder is a topic and depth is content-driven. The proposer now decides among four placement actions (`create-folder` / `create-file` / `append-section` / `update-file`) by scanning the current topic tree, with a built-in preference for extending existing structure over adding new structure. `ProposalAction` union added to the Interfaces section. The open question on `data/work/` naming was retired and replaced with one on placement-decision robustness for new topics.
