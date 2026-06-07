import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ModuleContext } from "@vortex-os/core";
import { WorklogStore } from "@vortex-os/worklog";

/**
 * Ensure a dated worklog entry exists — the host-side **create** primitive
 * the worklog module deliberately leaves out (`WorklogStore` reads; `/log`
 * only appends and errors when today's entry is missing). Auto-worklog
 * (the agent at wind-down, or the SessionEnd net) needs *creation*, so it
 * lives here, where instance frontmatter conventions belong.
 *
 * Idempotent: if a worklog already exists for the date (with any keyword), it
 * is returned untouched (`created: false`) — never overwritten. Pair with
 * `appendSection` from `@vortex-os/worklog` to add the session's content.
 */
export interface EnsureWorklogResult {
  readonly path: string;
  readonly date: string;
  readonly keyword: string;
  /** True when this call created the file; false when one already existed. */
  readonly created: boolean;
}

export async function ensureWorklogEntry(
  ctx: ModuleContext,
  opts?: {
    readonly now?: Date;
    readonly keyword?: string;
    readonly title?: string;
    readonly body?: string;
  },
): Promise<EnsureWorklogResult> {
  const now = opts?.now ?? new Date();
  const date = isoDate(now);
  const time = isoTime(now);
  const keyword = (opts?.keyword ?? "worklog").trim() || "worklog";
  const store = new WorklogStore(join(ctx.dataDir, "worklog"));

  // Any existing entry for the date (any keyword) counts — never duplicate a day.
  const existing = await store.get(date);
  if (existing) {
    return { path: existing.path, date: existing.date, keyword: existing.keyword, created: false };
  }

  const path = store.pathFor(date, keyword, time);
  const title = opts?.title ?? `${date} worklog`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, renderWorklogFile(date, title, opts?.body ?? ""), "utf8");
  return { path, date, keyword, created: true };
}

function renderWorklogFile(date: string, title: string, body: string): string {
  const trimmed = body.trimEnd();
  return (
    `---\n` +
    `type: worklog\n` +
    `created: ${date}\n` +
    `updated: ${date}\n` +
    `tags: [worklog]\n` +
    `---\n\n` +
    `# ${title}\n` +
    (trimmed ? `\n${trimmed}\n` : ``)
  );
}

function isoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function isoTime(d: Date): string {
  const h = String(d.getHours()).padStart(2, "0");
  const m = String(d.getMinutes()).padStart(2, "0");
  return `${h}${m}`;
}
