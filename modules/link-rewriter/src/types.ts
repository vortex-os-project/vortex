/**
 * A wiki link extracted from a markdown body.
 *
 * Examples (input → parsed shape):
 *   `[[Foo]]`         → { name: "Foo" }
 *   `[[Foo|bar]]`     → { name: "Foo", alias: "bar" }
 *   `[[Foo#Section]]` → { name: "Foo", anchor: "Section" }
 *   `[[Foo#Sec|bar]]` → { name: "Foo", anchor: "Sec", alias: "bar" }
 */
export interface WikiLink {
  /** Target page name as written, without the `.md` extension. */
  readonly name: string;
  /** Section anchor after `#`, if present. */
  readonly anchor?: string;
  /** Display alias after `|`, if present. */
  readonly alias?: string;
  /** Original raw text including `[[...]]` brackets. */
  readonly raw: string;
}

/**
 * A wiki link that did not resolve against the filesystem index.
 *
 * `sourcePath` is the absolute path of the file that contained the link.
 * `link` is the parsed link itself. Reason is a short string identifying
 * why resolution failed (e.g. `not-found`).
 */
export interface BrokenLink {
  readonly sourcePath: string;
  readonly link: WikiLink;
  readonly reason: "not-found" | "ambiguous";
  /** When `ambiguous`, the candidate paths that matched the name. */
  readonly candidates?: readonly string[];
}

/**
 * Aggregate result of {@link checkDirectory}.
 */
export interface LinkCheckResult {
  /** Number of `.md` files scanned. */
  readonly filesScanned: number;
  /** Total wiki links encountered across all files. */
  readonly totalLinks: number;
  /** Links that resolved to a unique target. */
  readonly resolved: number;
  /** Detail of unresolved links. */
  readonly broken: readonly BrokenLink[];
  /** Detail of ambiguous links (name matched multiple files). */
  readonly ambiguous: readonly BrokenLink[];
}
