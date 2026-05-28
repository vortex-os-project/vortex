import type { LLMJudge } from "./llm-judge.js";

/**
 * The single contract that both proposer surfaces (insight capture, hub
 * auto-curation) implement. Generic over the input shape so each surface can
 * declare its own evaluation input — a recent-turns buffer for the insight
 * surface, a filesystem snapshot for the hub surface.
 *
 * `evaluate()` is intentionally pure: it inspects its input, optionally
 * consults the LLM, and returns either a {@link Proposal} or `null`. Side
 * effects (writing the captured insight, recording the decline) are
 * captured as thunks inside the returned Proposal and only run after the
 * user decides.
 *
 * A `null` return means "no proposal at this time" — the proposer's
 * thresholds were not met, the LLM declined, the input fingerprint was
 * already on the decline list, or nothing meaningful changed since the last
 * evaluation. The caller must not treat `null` as an error.
 */
export interface Proposer<Input, P extends Proposal = Proposal> {
  readonly kind: string;
  evaluate(input: Input, ctx: ProposerContext): Promise<P | null>;
}

/**
 * Shared evaluation context handed to every proposer call.
 *
 *  - `cwd` is the instance's repository root — proposers resolve `data/`
 *    paths relative to it. Absolute paths never leak into proposals (the
 *    proposal's action carries data-relative paths).
 *  - `declinedFingerprints` is pre-loaded by the orchestrator so the
 *    proposer can do its decline check without touching the filesystem
 *    during evaluation.
 *  - `llm` is the host-supplied judge. Injected so the proposer stays
 *    host-agnostic.
 *  - `now` is injected (rather than `new Date()` inside the proposer) so
 *    verify scenarios can pin time for deterministic fingerprints.
 */
export interface ProposerContext {
  readonly cwd: string;
  readonly declinedFingerprints: ReadonlySet<string>;
  readonly llm: LLMJudge;
  readonly now: Date;
}

/**
 * A single proposal handed to the host for the user to accept or decline.
 *
 * The proposal carries enough preview content that the user can decide
 * without further round-trips. `onAccept` / `onDecline` are thunks — the
 * side-effect logic was captured at evaluation time but does not run until
 * the user decides. This keeps `Proposer.evaluate()` pure.
 *
 * `fingerprint` identifies the proposal for decline-tracking. It must
 * include the chosen `action.kind` and target path so the same topic can
 * re-surface with a different placement decision if the LLM's call shifts
 * (e.g. user declined an `append-section` to file X, but a later evaluation
 * proposes `create-file` in a sibling folder — different fingerprint,
 * eligible to surface).
 */
export interface Proposal {
  readonly kind: string;
  readonly fingerprint: string;
  readonly action: ProposalAction;
  readonly preview: string;
  readonly rationale: string;
  readonly sourceRefs: readonly string[];
  readonly onAccept: () => Promise<AcceptResult>;
  readonly onDecline: () => Promise<void>;
}

/**
 * Placement action chosen by the proposer. Four kinds cover the full
 * lifecycle of topic-aware capture; the proposer biases toward the *least*
 * structural change consistent with the captured content.
 *
 * Preference order (extend before create):
 *   `append-section` > `create-file` > `create-folder` > `update-file`
 *
 *  - `create-folder` — topic is new; create the folder and seed the first
 *    file inside it.
 *  - `create-file` — topic folder exists; create a new sibling file. The
 *    proposer chose this because the content does not belong in any
 *    existing file in the folder.
 *  - `append-section` — an existing file is the right home; append a new
 *    `## <sectionHeader>` section to it. Use this for an ongoing topic
 *    where the new content is an addition, not a rewrite.
 *  - `update-file` — an existing file needs in-place revision (status
 *    update, factual correction, summary refresh). Rare; prefer
 *    `append-section` when the new content is additive.
 *
 * All paths are relative to `data/` so proposals never embed absolute paths
 * (proposals can be serialized into `_proactive-curator/` and re-evaluated
 * later without being tied to a particular workspace location).
 */
export type ProposalAction =
  | {
      readonly kind: "create-folder";
      readonly folderPath: string;
      readonly filename: string;
      readonly body: string;
    }
  | {
      readonly kind: "create-file";
      readonly folderPath: string;
      readonly filename: string;
      readonly body: string;
    }
  | {
      readonly kind: "append-section";
      readonly filePath: string;
      readonly sectionHeader: string;
      readonly body: string;
    }
  | {
      readonly kind: "update-file";
      readonly filePath: string;
      readonly body: string;
      readonly reason: string;
    };

/**
 * Result returned by {@link Proposal.onAccept}. The host uses this to
 * confirm the write succeeded and to surface the next-action hint to the
 * user in plain language.
 */
export interface AcceptResult {
  readonly writtenPath: string;
  readonly actionApplied: ProposalAction["kind"];
  readonly nextActionHint?: string;
}
