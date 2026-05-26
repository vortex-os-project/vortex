/**
 * Three-tier privacy classification used across VortEX.
 *
 * - `public`   — safe to share with anyone, including in published repositories.
 * - `internal` — visible to the operator and their organization; not for public release.
 * - `personal` — personal data; never shared, never published.
 */
export const Privacy = {
  Public: "public",
  Internal: "internal",
  Personal: "personal",
} as const;

export type Privacy = (typeof Privacy)[keyof typeof Privacy];

/**
 * Parsed markdown document with separated YAML frontmatter and body.
 */
export interface FrontmatterDoc<T = Record<string, unknown>> {
  frontmatter: T & { privacy?: Privacy };
  body: string;
}

/**
 * Resolved paths for a VortEX repository root.
 *
 * Every module receives a `ModuleContext` from the host (CLI, plugin runtime,
 * or test harness) and resolves its own paths against it. Modules must not
 * derive paths by string manipulation against an assumed layout.
 */
export interface ModuleContext {
  repoRoot: string;
  agentDir: string;
  dataDir: string;
  modulesDir: string;
  pluginsDir: string;
}
