/**
 * `vortex guard memory-router` — a deterministic UserPromptSubmit hook that
 * makes the highest-value memory/graph consumption RELIABLE instead of
 * depending on the agent remembering to do it (the documented failure class:
 * standing directives dropped under task focus). When the user's prompt looks
 * like one of three narrow intents, it injects a short directive telling the
 * agent to ground its answer in the records BEFORE replying:
 *
 *   1. decision-why   → decision chain (`vortex ontos why <target>` / decision-log)
 *   2. recurrence-why → failure ledger (`vortex failure list`) + known patterns
 *   3. past-record    → `/recall <terms>` over memories & past sessions
 *
 * It is a FORCING FUNCTION, not an auto-executor: it does not run ontos/recall
 * itself — (a) target selection from free text is the agent's judgment, and
 * (b) recall loads a large embedding model per fresh process, far too costly
 * per prompt. The hook only guarantees the TRIGGER is never dropped.
 *
 * Precision over volume: the patterns are deliberately NARROW (a bare "why"
 * must not fire) and cover Korean and English asks. Ambiguous → no fire (a
 * false negative just falls back to the agent's own judgment — the status
 * quo; a false positive injects noise). FAIL-OPEN: any error → exit 0 with no
 * output, never a blocked prompt. Promoted 2026-07-04 from a maintainer
 * instance hook in daily use since 2026-06-27.
 */

import { readFileSync } from "node:fs";
import { vortexHookCommand } from "./hook-command.js";

/** Hook command `vortex init` wires (self-silencing like the other guards). */
export const MEMORY_ROUTER_COMMAND = vortexHookCommand("guard memory-router");

interface Intent {
  readonly id: "decision-why" | "recurrence-why" | "past-record";
  readonly test: (p: string) => boolean;
  readonly directive: string;
}

// NOTE: JS `\b` is ASCII-only — `왜\b` would NOT match "왜 " (Korean + space has
// no word boundary), so the Korean anchors use lookaheads / bounded gaps.
// `[^]{0,N}?` = any char incl. newline, lazy, clause-bounded.
const INTENTS: readonly Intent[] = [
  {
    id: "decision-why",
    test: (p) =>
      /왜(?!냐)[^]{0,40}?(결정|선택|골랐|정했|채택|도입|하기로\s*했|쓰기로|안\s*쓰기로|바꾸기로|이렇게\s*(?:했|구현|돼|되))/.test(p) ||
      /(?:무슨|어떤)\s*이유로[^]{0,30}?(결정|선택|정했|채택|도입|골랐|하기로|쓰기로|유지|바꾸|만들|설계)/.test(p) ||
      /어쩌다[^]{0,30}?(결정|골랐|채택|이렇게\s*(?:만들|구현|설계|짰|했))/.test(p) ||
      // Unambiguous decision verbs may follow any subject; ambiguous choice
      // verbs (go with / pick / select / opt for) require first-person past
      // framing ("why did we/you …") so current-state questions like "why is
      // this selected?" or "why does this go with that?" don't route.
      // (Codex 2026-07-04, rounds 1-2.)
      /\bwhy\s+(?:did|do|does|is|was)\s+(?:we|you|this|that|it)\b[^]{0,40}?(decide|decided|decision|chose|chosen|choose)/i.test(
        p,
      ) ||
      /\bwhy\s+did\s+(?:we|you)\b[^]{0,40}?(go\s+with|went\s+with|opt(?:ed)?\s+for|pick(?:ed)?|select(?:ed)?)/i.test(p),
    directive:
      "This looks like a decision-rationale question. Before answering, check the decision chain (`vortex ontos why <target>` and/or the decision-log) and present the reasoning WITH sources; ground the answer only in what the records actually say (no invented rationale when none is recorded).",
  },
  {
    id: "recurrence-why",
    test: (p) =>
      /왜(?!냐)[^]{0,30}?(자꾸|계속|매번|또)[^]{0,24}?(터지|깨지|실패|안\s*돼|안되|반복|에러|망가|발생|실수|문제)/.test(p) ||
      /(자꾸|계속|매번)[^]{0,24}?(터지|깨지|실패|반복|같은\s*(?:실수|문제|에러|버그))/.test(p) ||
      /\bwhy\s+(?:does|do)\s+(?:this|it|that|we|you)\s+keep\b/i.test(p),
    directive:
      "This looks like a recurrence question. Before answering, check the failure ledger (`vortex failure list`) and `vortex ontos why <target>` for the recorded pattern; if it exists, answer with \"this happened N times before, guarded by X\" and cite the records.",
  },
  {
    id: "past-record",
    test: (p) =>
      /(저번|지난번|지난주|예전|그때|이전에)[^]{0,30}?(했|한\s*거|한\s*적|얘기|논의|결정|작업|만들|고친|고쳤|봤|말씀|다뤘|짰|였|구현)/.test(p) ||
      /(예전에|저번에|지난번에)[^]{0,20}?(어떻게|뭐였|뭐라고|어디|무슨)/.test(p) ||
      /\b(?:earlier|previously|last\s+time|before)\b[^]{0,40}?(?:we|you)\s+(?:did|said|decided|discussed|made|built|talked)/i.test(p),
    directive:
      "This looks like a reference to earlier work. Before answering, run `/recall <key terms>` over memories and past sessions and answer on top of what it finds (search first, ask back second).",
  },
];

/** Which intents a prompt triggers (pure; exported for tests). */
export function classifyPromptIntents(prompt: string): readonly Intent["id"][] {
  const out: Intent["id"][] = [];
  for (const it of INTENTS) {
    try {
      if (it.test(prompt)) out.push(it.id);
    } catch {
      /* skip a bad detector */
    }
  }
  return out;
}

/** The injected context for a set of intents, or null when none fire (pure). */
export function buildRouterContext(prompt: string): string | null {
  if (!prompt.trim()) return null;
  if (/^\s*\//.test(prompt)) return null; // slash-commands aren't memory questions

  // For a long paste the routing-worthy ask is almost always at the head or the
  // tail (a question around a dump), so inspect a bounded window rather than
  // bailing — "why does this keep breaking?" after a 50KB log must still route.
  const text = prompt.length > 4000 ? prompt.slice(0, 800) + "\n…\n" + prompt.slice(-1600) : prompt;

  const hits = INTENTS.filter((it) => {
    try {
      return it.test(text);
    } catch {
      return false;
    }
  });
  if (!hits.length) return null;
  const lines = ["↪ [memory routing — auto-detected] Ground the answer before replying:"];
  for (const h of hits) lines.push(`· ${h.directive}`);
  return lines.join("\n");
}

/** Hook body: stdin payload → optional additionalContext. Always exits 0. */
export function runMemoryRouter(out: (s: string) => void): number {
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(readFileSync(0, "utf8") || "{}") as Record<string, unknown>;
  } catch {
    return 0;
  }
  const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
  const context = buildRouterContext(prompt);
  if (!context) return 0;
  try {
    out(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context },
      }) + "\n",
    );
  } catch {
    /* broken pipe → fail open */
  }
  return 0;
}
