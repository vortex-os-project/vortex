/**
 * Frontmatter expected on a Decision-Log entry. `type` is the only required
 * field — the store tolerates absence of the rest and surfaces what is present.
 *
 * `privacy` defaults to `personal` by convention; callers should not rely on
 * the store to enforce it.
 */
export interface DecisionLogFrontmatter {
  type: "decision-log";
  status?: "active" | "template" | "archived" | string;
  privacy?: "personal" | "internal" | "public" | string;
  created?: string;
  updated?: string;
  tags?: readonly string[];
  related?: readonly string[];
  [key: string]: unknown;
}

/**
 * A parsed Decision-Log entry.
 *
 * `date` is the ISO date portion of the filename (`YYYY-MM-DD`).
 * `slug` is the trailing portion of the filename without `.md`.
 * `path` is the absolute path of the file on disk.
 */
export interface DecisionEntry {
  readonly date: string;
  readonly slug: string;
  readonly path: string;
  readonly frontmatter: DecisionLogFrontmatter;
  readonly body: string;
}

/** Filter criteria for {@link DecisionStore.filter}. Empty filter matches all. */
export interface DecisionFilter {
  /** Match entries with `frontmatter.status` equal to this value. */
  status?: string;
  /** Match entries that contain this tag (case-sensitive). */
  tag?: string;
  /** Match entries with date >= this value (`YYYY-MM-DD`). */
  fromDate?: string;
  /** Match entries with date <= this value (`YYYY-MM-DD`). */
  toDate?: string;
}

/** Input for {@link renderTemplate}. */
export interface DecisionTemplateInput {
  /** ISO date (`YYYY-MM-DD`). Also written into the body header. */
  date: string;
  /** Short kebab-style identifier used in the filename. */
  slug: string;
  /** One-line decision title shown as the H1. */
  title: string;
  /** Free-form area label (e.g. `work`, `personal`, `home-lab`). */
  area?: string;
  /** Extra tags appended after the default `decision-log` tag. */
  tags?: readonly string[];
}
