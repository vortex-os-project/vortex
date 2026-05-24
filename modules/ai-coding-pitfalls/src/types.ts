export type PitfallSeverity = "info" | "warning" | "error";

/**
 * A single AI coding pitfall.
 *
 * Pitfalls describe failure modes that recur across AI coding work, along
 * with how to recognize them and what to do instead. They are catalog
 * entries, not active detectors.
 */
export interface Pitfall {
  readonly id: string;
  readonly title: string;
  readonly category: string;
  readonly severity: PitfallSeverity;
  readonly signal: string;
  readonly cause: string;
  readonly mitigation: string;
  /** Free-form trailing markdown (examples, notes); empty string if none. */
  readonly body: string;
}

/**
 * Frontmatter shape expected on a pitfall `.md` file.
 *
 * `id` is optional in the source — if omitted, the filename stem is used.
 */
export interface PitfallFrontmatter {
  id?: string;
  title: string;
  category: string;
  severity: PitfallSeverity;
  signal: string;
  cause: string;
  mitigation: string;
}
