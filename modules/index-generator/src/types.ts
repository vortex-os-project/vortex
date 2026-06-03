/**
 * One entry surfaced in a generated `_INDEX.md`.
 */
export interface IndexEntry {
  /** Path relative to the directory being indexed (forward slashes). */
  readonly relPath: string;
  /** Filename without extension. */
  readonly name: string;
  /** Title — `# H1` from the body, or filename fallback. */
  readonly title: string;
  /** Short description — frontmatter `description`, or first body paragraph fallback. */
  readonly description?: string;
  /** Frontmatter `type` value, if present (e.g. `worklog`, `decision-log`, `memory`). */
  readonly type?: string;
  /** Frontmatter `updated` or `created` value, ISO `YYYY-MM-DD` when parseable. */
  readonly updated?: string;
  /**
   * Frontmatter `scope` value, if present. `always` marks a memory the agent
   * should load every session (the always-on tier); absent means on-demand
   * (load by relevance from the index). Surfaced as a column in `_INDEX.md`
   * only when some entry sets it.
   */
  readonly scope?: string;
}

/**
 * Options controlling {@link scanDirectory}.
 */
export interface ScanOptions {
  /**
   * Recurse into subdirectories. Default: false (flat scan).
   *
   * When true, the scanner descends into all subdirectories whose name does
   * not start with `.` or `_`. The reserved files `README.md` and
   * `_INDEX.md` are always skipped at every depth.
   */
  recursive?: boolean;
  /**
   * Filenames to skip in addition to the always-skipped reserved files
   * (`README.md`, `_INDEX.md`). Comparison is case-sensitive on the basename.
   */
  skipFilenames?: readonly string[];
  /**
   * Filename prefixes to skip (e.g. `["_TEMPLATE"]`). Comparison is
   * case-sensitive against the basename without extension.
   */
  skipPrefixes?: readonly string[];
}

/**
 * Input for {@link renderIndex}.
 */
export interface RenderIndexInput {
  /** Page H1 — typically the directory's human name (e.g. "Memory", "Worklog"). */
  title: string;
  /**
   * One-line blockquote shown beneath the H1. Pass an empty string to omit
   * the blockquote.
   */
  description?: string;
  /** Entries to list. Order is preserved as given. */
  entries: readonly IndexEntry[];
  /** Frontmatter `updated` field. Default: today's date in `YYYY-MM-DD`. */
  updated?: string;
  /** Frontmatter `privacy` field. Default: `internal`. */
  privacy?: "public" | "internal" | "personal" | string;
  /** Extra frontmatter tags besides the default `[index]`. */
  extraTags?: readonly string[];
  /** Optional "Related" links rendered after the entry list. */
  related?: readonly string[];
}
