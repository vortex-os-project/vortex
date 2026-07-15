// Language registry: file extension -> grammar, lazy WASM loading.
//
// Grammars come from the OFFICIAL per-language npm packages, which bundle a
// prebuilt .wasm (verified 2026-07-16: all seven load under web-tree-sitter
// 0.26.11, ABI 14/15). The 52MB tree-sitter-wasms bundle was REJECTED — its
// grammars are built with an older toolchain and fail web-tree-sitter 0.26's
// dylink loader. Native parts of the grammar packages are never used.

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { Parser, Language } from "web-tree-sitter";

const require = createRequire(import.meta.url);

export type LangId = "javascript" | "typescript" | "tsx" | "python" | "php" | "java" | "go";

interface LangDef {
  pkg: string;
  wasm: string;
}

const LANG_DEFS: Record<LangId, LangDef> = {
  javascript: { pkg: "tree-sitter-javascript", wasm: "tree-sitter-javascript.wasm" },
  typescript: { pkg: "tree-sitter-typescript", wasm: "tree-sitter-typescript.wasm" },
  tsx: { pkg: "tree-sitter-typescript", wasm: "tree-sitter-tsx.wasm" },
  python: { pkg: "tree-sitter-python", wasm: "tree-sitter-python.wasm" },
  php: { pkg: "tree-sitter-php", wasm: "tree-sitter-php.wasm" },
  java: { pkg: "tree-sitter-java", wasm: "tree-sitter-java.wasm" },
  go: { pkg: "tree-sitter-go", wasm: "tree-sitter-go.wasm" },
};

/** Extension map. `.jsx` uses the JavaScript grammar (JSX is native to it);
 *  `.d.ts` parses as TypeScript (declaration-only files still yield symbols). */
const EXT_TO_LANG: Record<string, LangId> = {
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascript",
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".py": "python",
  ".php": "php",
  ".java": "java",
  ".go": "go",
};

export function langForPath(relPath: string): LangId | null {
  const m = /(\.[^./\\]+)$/.exec(relPath);
  if (!m) return null;
  return EXT_TO_LANG[m[1].toLowerCase()] ?? null;
}

export function supportedExtensions(): string[] {
  return Object.keys(EXT_TO_LANG);
}

function resolveWasmPath(def: LangDef): string {
  // Preferred: resolve the package.json (works unless "exports" hides it),
  // fallback: resolve the package main and walk up to the package root.
  let root: string | null = null;
  try {
    root = dirname(require.resolve(def.pkg + "/package.json"));
  } catch {
    try {
      let dir = dirname(require.resolve(def.pkg));
      for (let i = 0; i < 4 && dir !== dirname(dir); i++) {
        if (existsSync(join(dir, "package.json")) && existsSync(join(dir, def.wasm))) {
          root = dir;
          break;
        }
        dir = dirname(dir);
      }
    } catch {
      /* handled below */
    }
  }
  if (!root) throw new Error(`code-map: cannot locate grammar package ${def.pkg}`);
  const wasmPath = join(root, def.wasm);
  if (!existsSync(wasmPath)) throw new Error(`code-map: ${def.pkg} does not bundle ${def.wasm}`);
  return wasmPath;
}

let parserInitDone = false;
const languageCache = new Map<LangId, Language>();

/** Load (and cache) a grammar; initializes the WASM runtime on first use. */
export async function loadLanguage(id: LangId): Promise<Language> {
  const hit = languageCache.get(id);
  if (hit) return hit;
  if (!parserInitDone) {
    await Parser.init();
    parserInitDone = true;
  }
  const lang = await Language.load(resolveWasmPath(LANG_DEFS[id]));
  languageCache.set(id, lang);
  return lang;
}

const parserCache = new Map<LangId, Parser>();

export async function parserFor(id: LangId): Promise<Parser> {
  const hit = parserCache.get(id);
  if (hit) return hit;
  const lang = await loadLanguage(id); // must run first: Parser.init() gates `new Parser()`
  const parser = new Parser();
  parser.setLanguage(lang);
  parserCache.set(id, parser);
  return parser;
}

export function grammarVersions(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const def of Object.values(LANG_DEFS)) {
    if (out[def.pkg]) continue;
    try {
      const pkg = require(def.pkg + "/package.json") as { version?: string };
      out[def.pkg] = pkg.version ?? "?";
    } catch {
      out[def.pkg] = "?";
    }
  }
  return out;
}

export function allLangIds(): LangId[] {
  return Object.keys(LANG_DEFS) as LangId[];
}
