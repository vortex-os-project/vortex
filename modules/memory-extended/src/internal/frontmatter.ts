import { parse as parseYaml } from "yaml";

/**
 * Inlined YAML-frontmatter parser (Phase 11c follow-up, 2026-05-29).
 *
 * memory-extended ships as a public add-on (`base` + add-ons is the intended
 * public surface). It previously imported `parseFrontmatter` from the
 * internal `@vortex-os/core` package, which forced `core` onto the public
 * registry just to satisfy the import. To keep `core` private, the single
 * helper memory-extended needs is inlined here — the add-on is now
 * self-contained (only `yaml` is an external dependency).
 *
 * Behavior mirrors `@vortex-os/core`'s `parseFrontmatter`: BOM-safe, returns
 * empty frontmatter + the source unchanged when no fence is present, and
 * tolerates a malformed fence by treating it as no frontmatter.
 */
const FENCE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const BOM = "\uFEFF";

export interface FrontmatterDoc<T> {
  readonly frontmatter: T;
  readonly body: string;
}

export function parseFrontmatter<T = Record<string, unknown>>(
  source: string,
): FrontmatterDoc<T> {
  const cleaned = source.startsWith(BOM) ? source.slice(1) : source;
  const match = cleaned.match(FENCE);
  if (!match) {
    return { frontmatter: {} as T, body: cleaned };
  }
  const yaml = match[1] ?? "";
  const body = cleaned.slice(match[0].length);
  let parsed: T;
  try {
    parsed = (parseYaml(yaml) ?? {}) as T;
  } catch {
    // Fence present but its YAML body did not parse (copy/paste artifacts,
    // a stray mid-document `---`, etc.). Treat as no frontmatter so callers
    // can still read the body; the fence content is discarded.
    parsed = {} as T;
  }
  return { frontmatter: parsed, body };
}
