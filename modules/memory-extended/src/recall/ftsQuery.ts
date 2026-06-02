/** Result of parsing a recall query into FTS5-safe tokens (P3 hybrid search). */
export interface FtsQuery {
  /**
   * FTS5 MATCH string: each >=3-codepoint token as a double-quoted phrase,
   * space-joined (implicit AND). Empty string when no long token is present.
   */
  readonly match: string;
  /**
   * Sub-3-codepoint terms the `trigram` tokenizer cannot match (a trigram
   * needs >=3 codepoints — verified on SQLite 3.53.1). These need a LIKE
   * fallback over the source text instead.
   */
  readonly shortTerms: readonly string[];
  /** Whether the query yielded any usable token at all (long or short). */
  readonly hasTokens: boolean;
}

/** The `trigram` tokenizer cannot form a trigram from fewer than 3 codepoints. */
const TRIGRAM_MIN = 3;

/**
 * Parse a natural-language query into an FTS5-safe MATCH string plus the short
 * terms that need a LIKE fallback. Pure + deterministic — the one shared query
 * builder for BOTH the memory and session keyword lanes (design §2-B / §11).
 *
 * Each whitespace-delimited token of >=3 codepoints becomes a double-quoted
 * phrase (internal `"` doubled) so paths, `:`, `-`, and error codes are treated
 * as literal phrases, never FTS5 operators — an unquoted `:`/path throws
 * (`no such column` — verified), so the quoting is load-bearing. Shorter tokens
 * go to `shortTerms` for the LIKE branch.
 */
export function buildFtsQuery(query: string): FtsQuery {
  const tokens = query
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  const phrases: string[] = [];
  const shortTerms: string[] = [];
  for (const tok of tokens) {
    const codepoints = [...tok].length; // surrogate-safe codepoint count
    if (codepoints >= TRIGRAM_MIN) {
      phrases.push(`"${tok.replace(/"/g, '""')}"`);
    } else {
      shortTerms.push(tok);
    }
  }

  return {
    match: phrases.join(" "),
    shortTerms: [...new Set(shortTerms)],
    hasTokens: phrases.length > 0 || shortTerms.length > 0,
  };
}
