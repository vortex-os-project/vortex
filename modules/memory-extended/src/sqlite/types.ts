/**
 * Row stored in the `memories` table — mirrors a markdown file under
 * `data/_memory/`. Hybrid schema (operator decision 2 / 2026-05-29):
 * frequently-queried fields are promoted to columns; the full frontmatter
 * lands in `frontmatter_json` so adding a new frontmatter field does not
 * trigger a schema migration.
 *
 * `id` is the filename stem (e.g. `feedback_response_concise` for
 * `feedback_response_concise.md`). `body_hash` is sha256 over the markdown
 * body and is the load-bearing field for drift detection: if the rebuilt
 * hash differs from the stored one, the markdown file has changed since
 * the last rebuild.
 */
export interface MemoryRow {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly type: string;
  readonly privacy: string;
  readonly created: string | null;
  readonly updated: string | null;
  readonly tags: readonly string[];
  readonly bodyHash: string;
  readonly body: string;
  /** Full frontmatter serialized as JSON. Source of truth for any field not in columns. */
  readonly frontmatterJson: string;
}

/**
 * Structured query input. All fields optional — the store treats absent
 * fields as "no constraint." Composition is AND across fields, OR within a
 * field that takes a list (`type: ["feedback", "project"]` matches either).
 *
 * The 11a surface deliberately starts narrow: type / tag / privacy /
 * updatedSince. Phase 11c hybrid recall extends from here with text search
 * + vector similarity; that surface lives in the `recall` namespace, not
 * here, so the sqlite query type does not grow to swallow it.
 */
export interface MemoryQuery {
  readonly type?: readonly string[];
  readonly tags?: readonly string[];
  readonly privacy?: readonly string[];
  readonly updatedSinceMs?: number;
}

/** Single entry returned by `driftCheck`. */
export interface DriftEntry {
  readonly id: string;
  readonly kind: "missing-in-sqlite" | "missing-on-disk" | "body-hash-mismatch";
  readonly storedHash?: string;
  readonly currentHash?: string;
}

/** Aggregate result of a drift scan. */
export interface DriftReport {
  readonly filesScanned: number;
  readonly rowsScanned: number;
  readonly drifted: readonly DriftEntry[];
}
