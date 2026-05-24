export type ToolRuleSeverity = "advisory" | "strict" | "absolute";

/**
 * A single tool-usage rule.
 *
 * Tool rules express constraints the operator wants agents to obey when
 * invoking specific tools. They are catalog entries, not active enforcers.
 */
export interface ToolRule {
  readonly id: string;
  readonly title: string;
  readonly scope: string;
  readonly severity: ToolRuleSeverity;
  readonly condition: string;
  readonly action: string;
  /** Free-form trailing markdown (examples, notes); empty string if none. */
  readonly body: string;
}

/**
 * Frontmatter shape expected on a tool-rule `.md` file.
 *
 * `id` is optional in the source — if omitted, the filename stem is used.
 */
export interface ToolRuleFrontmatter {
  id?: string;
  title: string;
  scope: string;
  severity: ToolRuleSeverity;
  condition: string;
  action: string;
}
