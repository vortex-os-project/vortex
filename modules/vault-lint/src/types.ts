export type Severity = "error" | "warning" | "info";

/**
 * A single problem found by a rule.
 */
export interface LintFinding {
  readonly rule: string;
  readonly severity: Severity;
  readonly file: string;
  readonly line?: number;
  readonly message: string;
}

/**
 * Input passed to a rule's `check` function.
 */
export interface LintInput {
  readonly file: string;
  readonly content: string;
}

/**
 * A registrable lint rule.
 *
 * Rules are pure: same input produces the same findings, no side effects.
 * `check` may be async — useful for rules that need to consult other
 * files (e.g. resolving wiki links).
 */
export interface LintRule {
  readonly id: string;
  readonly description: string;
  readonly check: (input: LintInput) => readonly LintFinding[] | Promise<readonly LintFinding[]>;
}

/**
 * Aggregated result of a lint run.
 */
export interface LintReport {
  readonly findings: readonly LintFinding[];
  readonly filesScanned: number;
  readonly rulesRun: number;
  readonly durationMs: number;
}
