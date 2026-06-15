import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseFrontmatter } from "../internal/frontmatter.js";
import type { MemorySqliteStore } from "./store.js";
import type { MemoryRow } from "./types.js";

/**
 * Rebuild result returned by {@link rebuildFromMemoryDir}.
 *
 *  - `scanned` — total .md files inspected.
 *  - `upserted` — rows written to sqlite.
 *  - `skipped` — files that lacked the minimum frontmatter (`name` + `type`)
 *    and were ignored rather than half-imported.
 *  - `deleted` — orphan rows removed because their `.md` file is gone
 *    (a deleted or renamed memory). 0 when the wipe-out guard declined to
 *    reconcile (see below).
 */
export interface RebuildResult {
  readonly scanned: number;
  readonly upserted: number;
  readonly skipped: number;
  readonly deleted: number;
}

/**
 * Make the sqlite store a faithful mirror of `data/_memory`: scan every
 * `*.md`, parse it, then in ONE transaction upsert the live rows and delete
 * the orphan rows whose file is gone (a deleted or renamed memory). Markdown
 * is the source of truth; this keeps the derived index — including its FTS and
 * tag lanes — from accumulating stale rows that would otherwise resurface in
 * recall. Idempotent.
 *
 * Files without `name` or `type` frontmatter are skipped (they cannot be
 * keyed); this is by design and not an error. The caller decides whether to
 * surface them.
 *
 * Safety: the scan parses ALL files first and only then reconciles. A read
 * error on any file throws *before* anything is written, so a transient
 * failure can never half-mirror the directory. And if the scan finds zero
 * memory files while the store still holds rows — almost always a transient or
 * partial directory read (a sync in progress, locked files), not a real "every
 * memory was deleted" — the reconcile is declined so it cannot wipe the whole
 * index; the next clean scan reconciles normally. (To genuinely empty the
 * index, delete `memory.sqlite` and rebuild.)
 */
export async function rebuildFromMemoryDir(
  store: MemorySqliteStore,
  memoryDir: string,
): Promise<RebuildResult> {
  if (!existsSync(memoryDir)) {
    return { scanned: 0, upserted: 0, skipped: 0, deleted: 0 };
  }
  let scanned = 0;
  let skipped = 0;
  const rows: MemoryRow[] = [];
  const entries = await readdir(memoryDir, { withFileTypes: true });
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith(".md")) continue;
    if (e.name === "MEMORY.md" || e.name === "README.md" || e.name === "_INDEX.md") continue;
    scanned++;
    const id = e.name.replace(/\.md$/i, "");
    // A read/parse error here throws out of the whole function before any write
    // — the reconcile is all-or-nothing, never a partial mirror.
    const row = await readRowFromFile(id, join(memoryDir, e.name));
    if (!row) {
      skipped++;
      continue;
    }
    rows.push(row);
  }
  // Wipe-out guard — see the doc comment above.
  if (scanned === 0 && store.count() > 0) {
    return { scanned, upserted: 0, skipped, deleted: 0 };
  }
  const { upserted, deleted } = store.reconcile(rows);
  return { scanned, upserted, skipped, deleted };
}

/**
 * Parse one markdown file into a `MemoryRow`. Returns `null` when the
 * file lacks the minimum required frontmatter — keeps the rebuild loop
 * simple by externalizing the skip decision.
 */
export async function readRowFromFile(
  id: string,
  absPath: string,
): Promise<MemoryRow | null> {
  const raw = await readFile(absPath, "utf8");
  const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(raw);
  const name = pickString(frontmatter.name) ?? id;
  const type = pickString(frontmatter.type);
  if (!type) return null;
  const description = pickString(frontmatter.description) ?? "";
  const privacy = pickString(frontmatter.privacy) ?? "internal";
  const created = pickString(frontmatter.created);
  const updated = pickString(frontmatter.updated);
  const tags = pickStringArray(frontmatter.tags);
  const bodyHash = createHash("sha256").update(body).digest("hex");
  return {
    id,
    name,
    description,
    type,
    privacy,
    created,
    updated,
    tags,
    body,
    bodyHash,
    frontmatterJson: JSON.stringify(frontmatter),
  };
}

function pickString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function pickStringArray(v: unknown): readonly string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string");
}
