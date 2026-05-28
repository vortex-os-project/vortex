/**
 * Host-supplied LLM adapter. The proposer asks structured questions
 * (a prompt plus a JSON-shaped expected answer); the host runs the question
 * against whatever LLM facility it has — a sub-agent tool call (Claude Code),
 * an inline completion (Codex), an MCP call (Gemini), or a Claude Desktop
 * surface. The proposer does not care which.
 *
 * The interface is intentionally narrow: prompt in, structured answer out.
 * No streaming, no tool registration, no token budget knobs. Each
 * `LLMJudge.ask()` call is a single-shot decision query.
 *
 * This mirrors the `TranscriptAdapter` pattern in `@vortex-os/memory-extended`
 * — host-specific work is isolated to one adapter per host; the consumer
 * (`InsightProposer`, `HubProposer`) is host-agnostic.
 */
export interface LLMJudge {
  /**
   * Identifier of the host this adapter speaks to. Used for diagnostics and
   * for proposals to record which judge approved them (`accepted.log`).
   * Open-ended string so third-party hosts can register their own identifier.
   */
  readonly host: string;

  /**
   * Run a single-shot decision query against the host LLM.
   *
   * Implementations must:
   *  - Pass `prompt` to the underlying LLM with whatever system instructions
   *    the host normally uses (no special framing required from the caller).
   *  - Constrain the response to match `expected.shape` — either by JSON-
   *    mode generation, by structured output, or by a retry loop that
   *    reformats the response. The proposer assumes the returned value
   *    conforms to `expected.shape`.
   *  - Throw on persistent format failure rather than returning malformed
   *    data. Callers handle the rejection rather than the host masking it.
   *
   * The return type is `unknown` because the caller knows the shape it
   * expects (it supplied `expected.shape`) and runtime-validates after the
   * call. Keeping the static return loose avoids coupling the interface to
   * a particular validation library.
   */
  ask(prompt: string, expected: ExpectedShape): Promise<unknown>;
}

/**
 * Shape descriptor for the expected LLM response. Kept minimal so any
 * validation library (zod, valibot, hand-rolled) can produce one.
 *
 *  - `shape: "string"` — a single free-form string answer (e.g. a yes/no,
 *    a slug, a summary).
 *  - `shape: "json"` — a JSON value matching the supplied JSON-Schema-like
 *    descriptor. Implementations may pass the descriptor to a structured-
 *    output mode if the underlying LLM supports it; otherwise they must
 *    validate after generation.
 */
export type ExpectedShape =
  | { readonly shape: "string" }
  | {
      readonly shape: "json";
      /**
       * Free-form schema descriptor — passed through to the host's structured
       * output mechanism if any, otherwise informational only. The proposer
       * still runs its own runtime check on the returned value, so this
       * field's contract is best-effort.
       */
      readonly schema: unknown;
    };
