import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseFrontmatter } from "../internal/frontmatter.js";
import type { MemorySqliteStore } from "./store.js";
import type { DriftEntry, DriftReport } from "./types.js";

/**
 * Compare the sqlite store against `data/_memory/` markdown on disk.
 *
 * Operator decision 3 (2026-05-29): drift is reported, not auto-fixed.
 * The caller decides whether to re-run rebuild (treat markdown as truth)
 * or accept the row (treat sqlite as truth). Auto-overwrite would silently
 * lose local edits — out of scope for first cycle.
 *
 * Three drift kinds surface:
 *  - `missing-in-sqlite` — file exists on disk, no row in sqlite.
 *  - `missing-on-disk`   — row in sqlite, no file on disk.
 *  - `body-hash-mismatch` — both present, body bytes differ.
 *
 * Frontmatter-only changes that do not touch the body are *not* drift in
 * the body-hash sense. They are still re-imported on the next rebuild.
 * If frontmatter-level drift detection becomes useful, it lands here as
 * a separate kind.
 */
export async function driftCheck(
  store: MemorySqliteStore,
  memoryDir: string,
): Promise<DriftReport> {
  const rows = store.listAll();
  const drifted: DriftEntry[] = [];
  const seenOnDisk = new Set<string>();
  const rowById = new Map(rows.map((r) => [r.id, r]));
  let filesScanned = 0;

  if (existsSync(memoryDir)) {
    const entries = await readdir(memoryDir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith(".md")) continue;
      if (e.name === "MEMORY.md" || e.name === "README.md" || e.name === "_INDEX.md") continue;
      filesScanned++;
      const id = e.name.replace(/\.md$/i, "");
      seenOnDisk.add(id);
      const row = rowById.get(id);
      const raw = await readFile(join(memoryDir, e.name), "utf8");
      const { body } = parseFrontmatter<Record<string, unknown>>(raw);
      const currentHash = createHash("sha256").update(body).digest("hex");
      if (!row) {
        drifted.push({ id, kind: "missing-in-sqlite", currentHash });
        continue;
      }
      if (row.bodyHash !== currentHash) {
        drifted.push({
          id,
          kind: "body-hash-mismatch",
          storedHash: row.bodyHash,
          currentHash,
        });
      }
    }
  }

  for (const row of rows) {
    if (!seenOnDisk.has(row.id)) {
      drifted.push({
        id: row.id,
        kind: "missing-on-disk",
        storedHash: row.bodyHash,
      });
    }
  }

  return { filesScanned, rowsScanned: rows.length, drifted };
}
