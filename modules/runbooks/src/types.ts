/**
 * Frontmatter expected on a Runbook entry. `type` is the only required
 * field; the store tolerates absence of the rest and surfaces what is present.
 */
export interface RunbookFrontmatter {
  type: "runbook";
  status?: "active" | "draft" | "archived" | string;
  privacy?: "public" | "internal" | "personal" | string;
  /** ISO date (`YYYY-MM-DD`) when this runbook was last verified end-to-end. */
  last_tested?: string;
  /** Free-form incident category (e.g. `network-outage`, `mail-outage`). */
  "incident-type"?: string;
  created?: string;
  updated?: string;
  tags?: readonly string[];
  related?: readonly string[] | string;
  [key: string]: unknown;
}

/**
 * A parsed runbook entry.
 *
 * `slug` is the filename without the `.md` extension. Runbooks live in a
 * flat directory — no date-prefix convention, since the name is typically
 * descriptive (`service-restart-procedure`, `database-restore`).
 */
export interface RunbookEntry {
  readonly slug: string;
  readonly path: string;
  readonly frontmatter: RunbookFrontmatter;
  readonly body: string;
}

/** Filter criteria for {@link RunbookStore.filter}. */
export interface RunbookFilter {
  /** Match entries with `frontmatter.status` equal to this value. */
  status?: string;
  /** Match entries that contain this tag (case-sensitive). */
  tag?: string;
  /** Match entries with `frontmatter['incident-type']` equal to this value. */
  incidentType?: string;
}
