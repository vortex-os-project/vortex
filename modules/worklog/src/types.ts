/**
 * Frontmatter expected on a worklog file. All fields besides `type` are
 * conventional — the store tolerates absence and surfaces what is present.
 */
export interface WorklogFrontmatter {
  type: "worklog";
  status?: string;
  privacy?: string;
  created?: string;
  updated?: string;
  tags?: readonly string[];
  related?: readonly string[];
  [key: string]: unknown;
}

/**
 * A parsed worklog entry.
 *
 * `date` is the ISO date portion of the filename (`YYYY-MM-DD`).
 * `time` is the optional `HHMM` creation-time segment (`YYYY-MM-DD_HHMM-…`);
 * absent on legacy names that predate the time convention.
 * `keyword` is the trailing slug portion of the filename without `.md`.
 * `path` is the absolute path of the file on disk.
 */
export interface WorklogEntry {
  readonly date: string;
  readonly time?: string;
  readonly keyword: string;
  readonly path: string;
  readonly frontmatter: WorklogFrontmatter;
  readonly body: string;
}
