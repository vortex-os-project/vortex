import type { RecallHit, RecallResult } from "./types.js";

/**
 * Render hits as a compact text list — for the *explicit* `/recall` surface
 * or any host that wants a report. Ambient, in-conversation use should
 * *not* call this; it should read the structured hits and phrase them
 * naturally (operator decision 5). Offered as a convenience, not the
 * mandatory output path. Pure function of the result — no slash-commands
 * dependency, so it stays inside the module.
 */
export function renderRecallHits(result: RecallResult): string {
  if (result.hits.length === 0) {
    return `No memories matched "${result.query}".`;
  }
  const lines = result.hits.map((h, i) => formatHit(h, i + 1));
  const header = `${result.hits.length} match${result.hits.length === 1 ? "" : "es"} for "${result.query}":`;
  return [header, ...lines].join("\n");
}

function formatHit(h: RecallHit, rank: number): string {
  const pct = `${Math.round(h.score * 100)}%`;
  const when = h.updated ? ` · ${h.updated}` : "";
  const tags = h.tags.length ? ` · #${h.tags.slice(0, 4).join(" #")}` : "";
  return `${rank}. [${pct}] ${h.name} (${h.type}${when})${tags}\n   ${h.description || h.excerpt}`;
}
