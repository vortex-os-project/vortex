import type { ExpectedShape, LLMJudge } from "../llm-judge.js";

/**
 * Claude Code host adapter for `LLMJudge`.
 *
 * Claude Code's natural surface for a single-shot decision query is a
 * **sub-agent tool call** — a separate, ephemeral agent invoked by the
 * outer session with a focused prompt, returning its single answer. The
 * adapter does not know how to invoke a sub-agent itself (that is Claude
 * Code runtime territory); the host injects an invoker callback at
 * construction time, and the adapter handles prompt shaping + response
 * parsing on top of it.
 *
 * The adapter's responsibilities:
 *
 *  1. Wrap the proposer-supplied prompt with a small framing instruction
 *     so the sub-agent knows to return only the requested shape (no
 *     prose preamble, no markdown).
 *  2. Pass the wrapped prompt to the host invoker.
 *  3. Parse the raw response according to `ExpectedShape` — strings pass
 *     through, JSON answers are extracted from the response (tolerant of
 *     a leading "```json" code fence, a trailing fence, or surrounding
 *     whitespace) and `JSON.parse`'d.
 *  4. Throw a typed error on persistent format failure so the caller can
 *     surface it rather than silently degrade.
 *
 * The invoker callback is intentionally minimal — a single async function
 * that takes a string and returns a string. Hosts that want to thread
 * additional metadata (session id, tool budget) can capture them in the
 * closure when they create the invoker.
 */

export interface ClaudeCodeSubAgentInvoker {
  (input: { readonly prompt: string }): Promise<string>;
}

export class ClaudeCodeLLMJudgeError extends Error {
  constructor(message: string, readonly raw?: string) {
    super(message);
    this.name = "ClaudeCodeLLMJudgeError";
  }
}

export class ClaudeCodeLLMJudge implements LLMJudge {
  readonly host = "claude-code";

  constructor(private readonly invoker: ClaudeCodeSubAgentInvoker) {}

  async ask(prompt: string, expected: ExpectedShape): Promise<unknown> {
    const framed = frameForSubAgent(prompt, expected);
    const raw = await this.invoker({ prompt: framed });
    return parseResponse(raw, expected);
  }
}

function frameForSubAgent(prompt: string, expected: ExpectedShape): string {
  const tail = expected.shape === "json"
    ? "\n\nReturn ONLY the JSON object described above. No prose, no markdown code fences, no explanation around it. If you cannot answer, return the JSON with verdict=\"no\" (for capture decisions) or actionKind=\"create-file\" with a brief rationale (for placement decisions)."
    : "\n\nReturn ONLY the answer string. No prose preamble, no markdown formatting around it.";
  return prompt + tail;
}

function parseResponse(raw: string, expected: ExpectedShape): unknown {
  if (typeof raw !== "string") {
    throw new ClaudeCodeLLMJudgeError("Sub-agent returned a non-string response.");
  }
  const stripped = raw.trim();
  if (expected.shape === "string") {
    return stripped;
  }
  // JSON shape — accept either a bare object or a fenced ```json ... ``` block.
  const jsonPayload = extractJsonPayload(stripped);
  try {
    return JSON.parse(jsonPayload);
  } catch (e) {
    throw new ClaudeCodeLLMJudgeError(
      `Sub-agent response was not valid JSON: ${(e as Error).message}`,
      raw,
    );
  }
}

function extractJsonPayload(s: string): string {
  // Strip leading/trailing markdown code fences if present.
  const fenced = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) return fenced[1]!.trim();
  // Find the first { and matching last } — tolerant of a leading sentence.
  const firstBrace = s.indexOf("{");
  const lastBrace = s.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return s.slice(firstBrace, lastBrace + 1);
  }
  return s;
}
