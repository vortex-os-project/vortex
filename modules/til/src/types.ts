/**
 * Frontmatter expected on a TIL file. All fields besides `type` are
 * conventional — the store tolerates absence and surfaces what is present.
 */
export interface TilFrontmatter {
  type: "til";
  status?: string;
  privacy?: string;
  created?: string;
  updated?: string;
  tags?: readonly string[];
  related?: readonly string[];
  [key: string]: unknown;
}

/**
 * A parsed TIL entry.
 *
 * `date` is the ISO date portion of the filename (`YYYY-MM-DD`).
 * `keyword` is the trailing slug portion of the filename without `.md`.
 * `path` is the absolute path of the file on disk.
 */
export interface TilEntry {
  readonly date: string;
  readonly keyword: string;
  readonly path: string;
  readonly frontmatter: TilFrontmatter;
  readonly body: string;
}
