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
 */
export interface RebuildResult {
  readonly scanned: number;
  readonly upserted: number;
  readonly skipped: number;
}

/**
 * Scan a memory directory, parse each `*.md` file, and upsert into the
 * store. Idempotent — running twice on an unchanged directory writes the
 * same rows back without surprise.
 *
 * Files without `name` or `type` frontmatter are skipped (they cannot be
 * keyed); this is by design and not an error. The caller decides whether
 * to surface them.
 */
export async function rebuildFromMemoryDir(
  store: MemorySqliteStore,
  memoryDir: string,
): Promise<RebuildResult> {
  if (!existsSync(memoryDir)) {
    return { scanned: 0, upserted: 0, skipped: 0 };
  }
  let scanned = 0;
  let upserted = 0;
  let skipped = 0;
  const entries = await readdir(memoryDir, { withFileTypes: true });
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith(".md")) continue;
    if (e.name === "MEMORY.md" || e.name === "README.md" || e.name === "_INDEX.md") continue;
    scanned++;
    const id = e.name.replace(/\.md$/i, "");
    const row = await readRowFromFile(id, join(memoryDir, e.name));
    if (!row) {
      skipped++;
      continue;
    }
    store.upsert(row);
    upserted++;
  }
  return { scanned, upserted, skipped };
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
