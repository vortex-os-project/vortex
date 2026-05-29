import type { MemoryQuery } from "../sqlite/types.js";
import type { ParsedIntent } from "./types.js";

/**
 * Parse obvious structured filters out of a natural-language query
 * (operator decision 4 / 2026-05-29). Deliberately conservative — it only
 * recognizes filters the user clearly intended, because the heavy lifting
 * is the semantic stage, not this. Over-eager parsing would wrongly narrow
 * the candidate set; the engine additionally drops the filter if it leaves
 * too few candidates (see engine docs).
 *
 * Recognized today (rule-based, no LLM — that is a later slot):
 *  - `type:feedback` / `type=feedback`           → type filter
 *  - `tag:priming` / `#priming`                  → tag filter
 *  - `2026-05` / `2026-05-12`                     → updatedSince that date
 *  - Korean month `5월`                            → updatedSince that month
 *    (current year) — only when no explicit ISO date was given
 *
 * Date parsing deliberately omits bare English month words: "may" / "march"
 * collide with the modal verb and the imperative, and a wrong date filter
 * is exactly the over-narrowing the operator flagged in decision 4. English
 * callers use ISO dates (`2026-05`) for date intent. Everything recognized
 * is stripped from the query to form `semanticText`, which gets embedded.
 */
export function parseIntent(query: string, now: Date = new Date()): ParsedIntent {
  const notes: string[] = [];
  const types: string[] = [];
  const tags: string[] = [];
  let updatedSinceMs: number | undefined;
  let remaining = query;

  // key:value / key=value for type and tag (also #tag)
  remaining = remaining.replace(/\b(type)[:=]("[^"]+"|\S+)/gi, (_m, _k: string, v: string) => {
    const val = unquote(v);
    types.push(val);
    notes.push(`type=${val}`);
    return " ";
  });
  remaining = remaining.replace(/\b(tag)[:=]("[^"]+"|\S+)/gi, (_m, _k: string, v: string) => {
    const val = unquote(v);
    tags.push(val);
    notes.push(`tag=${val}`);
    return " ";
  });
  remaining = remaining.replace(/(^|\s)#([\p{L}\p{N}_-]+)/gu, (_m, lead: string, v: string) => {
    tags.push(v);
    notes.push(`tag=${v}`);
    return lead;
  });

  // Explicit ISO date (YYYY-MM-DD or YYYY-MM) takes precedence over month words.
  const iso = remaining.match(/\b(\d{4})-(\d{2})(?:-(\d{2}))?\b/);
  if (iso) {
    const y = Number(iso[1]);
    const mo = Number(iso[2]);
    const d = iso[3] ? Number(iso[3]) : 1;
    updatedSinceMs = Date.UTC(y, mo - 1, d);
    notes.push(`updatedSince=${iso[0]}`);
    remaining = remaining.replace(iso[0], " ");
  } else {
    const monthIdx = matchMonth(remaining);
    if (monthIdx) {
      const y = now.getUTCFullYear();
      updatedSinceMs = Date.UTC(y, monthIdx.index, 1);
      notes.push(`updatedSince=${y}-${String(monthIdx.index + 1).padStart(2, "0")} (from "${monthIdx.token}")`);
      remaining = remaining.replace(monthIdx.token, " ");
    }
  }

  const filters: MemoryQuery = {};
  if (types.length > 0) (filters as Mutable<MemoryQuery>).type = dedupe(types);
  if (tags.length > 0) (filters as Mutable<MemoryQuery>).tags = dedupe(tags);
  if (updatedSinceMs !== undefined) (filters as Mutable<MemoryQuery>).updatedSinceMs = updatedSinceMs;

  return {
    filters,
    semanticText: remaining.replace(/\s+/g, " ").trim() || query.trim(),
    notes,
  };
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function unquote(s: string): string {
  return s.replace(/^"(.*)"$/, "$1");
}

function dedupe(xs: string[]): string[] {
  return [...new Set(xs)];
}

/**
 * Match a Korean `N월` month reference (1–12), not preceded by another
 * digit so "15월" does not match "5월". Returns the 0-based month index and
 * the matched token to strip.
 */
function matchMonth(s: string): { index: number; token: string } | null {
  const hit = s.match(/(?<!\d)(1[0-2]|[1-9])월/);
  if (!hit) return null;
  return { index: Number(hit[1]) - 1, token: hit[0] };
}
