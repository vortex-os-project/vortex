import { readdir, stat } from "node:fs/promises";
import { basename, extname, join, relative } from "node:path";

/**
 * Filesystem index keyed by basename (without `.md`).
 *
 * Each name maps to all absolute paths that share that name, mirroring
 * Obsidian's wiki-link resolution: a link `[[Foo]]` matches any
 * `Foo.md` anywhere in the vault. When multiple files share a name,
 * the link is ambiguous.
 */
export type FileIndex = ReadonlyMap<string, readonly string[]>;

/**
 * Walk `rootDir` recursively and build an index of every `.md` file.
 *
 * Hidden directories (`.foo`) are skipped. `_foo` directories (and
 * specifically `_INDEX.md` / `README.md` filenames) ARE indexed —
 * an Obsidian wiki link can target any markdown file regardless of
 * underscore prefix, so we mirror that behavior.
 *
 * A missing root directory returns an empty index rather than throwing.
 */
export async function buildFileIndex(rootDir: string): Promise<FileIndex> {
  const acc = new Map<string, string[]>();
  await walk(rootDir, acc);
  return acc;
}

async function walk(dir: string, acc: Map<string, string[]>): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  for (const dirent of entries) {
    const name = dirent.name;
    if (dirent.isDirectory()) {
      if (name.startsWith(".")) continue;
      await walk(join(dir, name), acc);
      continue;
    }
    if (!dirent.isFile()) continue;
    if (extname(name) !== ".md") continue;
    const path = join(dir, name);
    try {
      const info = await stat(path);
      if (!info.isFile()) continue;
    } catch {
      continue;
    }
    const key = basename(name, ".md");
    const list = acc.get(key);
    if (list) {
      list.push(path);
    } else {
      acc.set(key, [path]);
    }
  }
}

/**
 * Resolution outcome for a single wiki link name (anchors/aliases are
 * irrelevant for resolution — only the target file matters).
 *
 * - `unique`: one and only one file matched.
 * - `not-found`: no file matched.
 * - `ambiguous`: multiple files share the name.
 */
export type ResolveOutcome =
  | { kind: "unique"; path: string }
  | { kind: "not-found" }
  | { kind: "ambiguous"; candidates: readonly string[] };

/**
 * Look up a wiki link name in the index. The match is exact and
 * case-sensitive — Obsidian by default treats wiki links case-sensitively
 * on case-sensitive filesystems, and we mirror that.
 */
export function resolveLink(name: string, index: FileIndex): ResolveOutcome {
  const list = index.get(name);
  if (!list || list.length === 0) return { kind: "not-found" };
  if (list.length === 1) return { kind: "unique", path: list[0]! };
  return { kind: "ambiguous", candidates: list };
}

/**
 * Reduce an absolute path to one relative to `rootDir`, using forward
 * slashes. Useful for reporting.
 */
export function toRel(path: string, rootDir: string): string {
  return relative(rootDir, path).split(/[\\/]/).join("/");
}
