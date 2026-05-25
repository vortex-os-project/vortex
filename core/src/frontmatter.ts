import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { FrontmatterDoc, Privacy } from "./types.js";

const FENCE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const BOM = "﻿";

/**
 * Parse a markdown source into its YAML frontmatter and body. If no frontmatter
 * fence is present, returns an empty frontmatter object and the source unchanged.
 *
 * A leading UTF-8 BOM is stripped before matching. Windows-authored files
 * frequently begin with `﻿`, which would otherwise prevent the fence
 * regex from anchoring to `---` at byte 0.
 */
export function parseFrontmatter<T = Record<string, unknown>>(
  source: string,
): FrontmatterDoc<T> {
  const cleaned = source.startsWith(BOM) ? source.slice(1) : source;
  const match = cleaned.match(FENCE);
  if (!match) {
    return {
      frontmatter: {} as T & { privacy?: Privacy },
      body: cleaned,
    };
  }
  const yaml = match[1] ?? "";
  const body = cleaned.slice(match[0].length);
  const parsed = (parseYaml(yaml) ?? {}) as T & { privacy?: Privacy };
  return { frontmatter: parsed, body };
}

/**
 * Serialize a `FrontmatterDoc` back into markdown text. If the frontmatter is
 * empty, the body is returned unchanged (no empty fence is emitted).
 */
export function serializeFrontmatter<T = Record<string, unknown>>(
  doc: FrontmatterDoc<T>,
): string {
  const keys = Object.keys(doc.frontmatter ?? {});
  if (keys.length === 0) return doc.body;
  const yaml = stringifyYaml(doc.frontmatter).trimEnd();
  return `---\n${yaml}\n---\n${doc.body}`;
}
