import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parseFrontmatter } from "@vortex-os/core";
import type { WorklogEntry, WorklogFrontmatter } from "./types.js";

const FILENAME_PATTERN = /^(\d{4}-\d{2}-\d{2})-(.+)\.md$/;
const MONTH_PATTERN = /^\d{2}$/;
const YEAR_PATTERN = /^\d{4}$/;

/**
 * Directory-backed worklog store. Expected layout: `<rootDir>/YYYY/MM/YYYY-MM-DD-keyword.md`.
 *
 * The store treats missing subdirectories as empty, never as errors —
 * a brand-new month with no entries returns an empty list, not a throw.
 */
export class WorklogStore {
  constructor(readonly rootDir: string) {}

  /** All entries across all years and months, sorted by date ascending. */
  async list(): Promise<readonly WorklogEntry[]> {
    const years = await this.listSubdirs(this.rootDir, YEAR_PATTERN);
    const entries: WorklogEntry[] = [];
    for (const year of years) {
      const yearDir = join(this.rootDir, year);
      const months = await this.listSubdirs(yearDir, MONTH_PATTERN);
      for (const month of months) {
        entries.push(...(await this.entriesIn(join(yearDir, month))));
      }
    }
    return entries.sort((a, b) =>
      a.date === b.date ? a.keyword.localeCompare(b.keyword) : a.date.localeCompare(b.date),
    );
  }

  /** Entries within one calendar month. */
  async listByMonth(year: number, month: number): Promise<readonly WorklogEntry[]> {
    const monthDir = join(
      this.rootDir,
      String(year).padStart(4, "0"),
      String(month).padStart(2, "0"),
    );
    const entries = await this.entriesIn(monthDir);
    return entries.sort((a, b) =>
      a.date === b.date ? a.keyword.localeCompare(b.keyword) : a.date.localeCompare(b.date),
    );
  }

  /**
   * The first entry matching `date` (`YYYY-MM-DD`). If multiple files exist
   * for that date with different keywords, the lexicographically-first one
   * is returned. Use `list()` when all are needed.
   */
  async get(date: string): Promise<WorklogEntry | undefined> {
    const [year, month] = date.split("-");
    if (!year || !month) return undefined;
    const monthDir = join(this.rootDir, year, month);
    const entries = (await this.entriesIn(monthDir))
      .filter((e) => e.date === date)
      .sort((a, b) => a.keyword.localeCompare(b.keyword));
    return entries[0];
  }

  /** Most recent entry by date (descending), then keyword (descending). */
  async getLatest(): Promise<WorklogEntry | undefined> {
    const all = await this.list();
    if (all.length === 0) return undefined;
    return all[all.length - 1];
  }

  /** Resolve the file path for a given (date, keyword), without creating it. */
  pathFor(date: string, keyword: string): string {
    const [year, month] = date.split("-");
    if (!year || !month) {
      throw new Error(`Invalid date: ${date} (expected YYYY-MM-DD)`);
    }
    return join(this.rootDir, year, month, `${date}-${keyword}.md`);
  }

  private async listSubdirs(dir: string, pattern: RegExp): Promise<readonly string[]> {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      return entries
        .filter((e) => e.isDirectory() && pattern.test(e.name))
        .map((e) => e.name)
        .sort();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  }

  private async entriesIn(monthDir: string): Promise<WorklogEntry[]> {
    let names: string[];
    try {
      names = await readdir(monthDir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const out: WorklogEntry[] = [];
    for (const name of names) {
      const match = name.match(FILENAME_PATTERN);
      if (!match) continue;
      const path = join(monthDir, name);
      try {
        const info = await stat(path);
        if (!info.isFile()) continue;
      } catch {
        continue;
      }
      const raw = await readFile(path, "utf8");
      const { frontmatter, body } = parseFrontmatter<WorklogFrontmatter>(raw);
      const date = match[1] ?? "";
      const keyword = match[2] ?? "";
      out.push({ date, keyword, path, frontmatter, body });
    }
    return out;
  }
}
