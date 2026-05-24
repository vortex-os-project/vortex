import type { Privacy } from "@vortex-os/core";

export interface RenderOptions {
  /** Target viewer privacy level. Content above this is stripped. */
  readonly targetPrivacy: Privacy;
  /**
   * Optional HTML template. The placeholders `{{title}}` and `{{content}}`
   * are replaced. If omitted, a minimal default template is used.
   */
  readonly template?: string;
  /** Optional title for the `{{title}}` placeholder. */
  readonly title?: string;
}

export type WarningKind = "section-stripped" | "document-not-visible";

export interface RenderWarning {
  readonly kind: WarningKind;
  readonly reason: string;
}

export interface RenderResult {
  /** Rendered HTML. Empty string if the document is not visible at target. */
  readonly html: string;
  /** Effective document privacy (frontmatter value or default `internal`). */
  readonly documentPrivacy: Privacy;
  /** Whether the document was visible at the requested target privacy. */
  readonly visible: boolean;
  /** Warnings collected during render (stripped sections, skipped docs). */
  readonly warnings: readonly RenderWarning[];
}
