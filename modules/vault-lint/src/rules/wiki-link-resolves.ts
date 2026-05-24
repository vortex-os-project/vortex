import { readdir } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import type { LintFinding, LintRule } from "../types.js";

const WIKI_LINK = /\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g;

export interface WikiLinkResolvesOptions {
  /** Directory under which valid link targets live. Searched recursively. */
  readonly searchRoot: string;
  /** Target file extensions. Defaults to `[".md"]`. */
  readonly extensions?: readonly string[];
}

/**
 * Rule that checks wiki-style links `[[target]]` resolve to an existing
 * file under `searchRoot` (by basename match, recursive). Aliases
 * (`[[target|alias]]`) and anchors (`[[target#section]]`) are stripped
 * before lookup.
 *
 * The target index is built lazily on the first invocation and cached for
 * the lifetime of the rule instance.
 */
export function wikiLinkResolves(options: WikiLinkResolvesOptions): LintRule {
  let cache: Set<string> | undefined;
  const extensions = options.extensions ?? [".md"];

  async function buildIndex(): Promise<Set<string>> {
    if (cache) return cache;
    const out = new Set<string>();
    const stack: string[] = [options.searchRoot];
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === undefined) break;
      let entries;
      try {
        entries = await readdir(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (
          entry.isFile() &&
          extensions.some((ext) => entry.name.endsWith(ext))
        ) {
          out.add(basename(entry.name, extname(entry.name)));
        }
      }
    }
    cache = out;
    return out;
  }

  return {
    id: "wiki-link-resolves",
    description: "Check [[wiki links]] resolve to an existing file by basename",
    async check({ file, content }) {
      const findings: LintFinding[] = [];
      const index = await buildIndex();
      const lines = content.split("\n");
      lines.forEach((line, idx) => {
        for (const match of line.matchAll(WIKI_LINK)) {
          const target = match[1]?.trim();
          if (target && !index.has(target)) {
            findings.push({
              rule: "wiki-link-resolves",
              severity: "warning",
              file,
              line: idx + 1,
              message: `Unresolved wiki link: [[${target}]]`,
            });
          }
        }
      });
      return findings;
    },
  };
}
