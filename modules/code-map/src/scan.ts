// Target discovery + file scanning with honest freshness (Codex round-2):
// (size, mtime) match is only "probably fresh" — verified freshness requires the
// content hash, computed from the SAME byte buffer that gets parsed (stat is
// re-checked after the read to close the scan/parse TOCTOU window).

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync, lstatSync, existsSync, readFileSync as readSync } from "node:fs";
import { join, resolve } from "node:path";
import { langForPath, type LangId } from "./languages.js";
import { pathKey } from "./store.js";

export interface CodeMapTarget {
  solution: string;
  root: string; // absolute or instance-root-relative
  include?: string[]; // path-prefix filters (relative)
  exclude?: string[]; // path-prefix / substring filters
  maxFileSize?: number;
}

export interface ScannedFile {
  relPath: string;
  key: string;
  lang: LangId;
  size: number;
  mtime: number;
}

const DEFAULT_MAX_FILE_SIZE = 1_500_000;
const DEFAULT_MAX_FILES = 50_000;

/** Directory names that are practically always noise (also applied on top of
 *  git listings, which can contain committed vendor trees). */
const DEFAULT_EXCLUDE_DIRS = new Set([
  "node_modules", "vendor", "dist", "build", "out", "coverage", ".git", ".hg", ".svn",
  "__pycache__", ".venv", "venv", "target", "bin", "obj", ".next", ".nuxt", ".cache",
]);

export function loadTargets(instanceRoot: string): CodeMapTarget[] {
  try {
    const raw = JSON.parse(readFileSync(join(instanceRoot, ".agent", "vortex.json"), "utf8")) as {
      codeMap?: { targets?: CodeMapTarget[] };
    };
    const targets = raw?.codeMap?.targets;
    if (Array.isArray(targets)) {
      return targets.filter((t) => t && typeof t.solution === "string" && typeof t.root === "string");
    }
  } catch {
    /* missing/broken config -> no targets */
  }
  return [];
}

export function targetRootAbs(instanceRoot: string, target: CodeMapTarget): string {
  return resolve(instanceRoot, target.root);
}

function excludedByDefault(relPath: string): boolean {
  const parts = relPath.split("/");
  for (const part of parts.slice(0, -1)) {
    if (DEFAULT_EXCLUDE_DIRS.has(part)) return true;
  }
  const base = parts[parts.length - 1];
  if (/\.min\.(js|css|mjs)$/i.test(base)) return true;
  return false;
}

function userFiltered(relPath: string, target: CodeMapTarget): boolean {
  if (target.include?.length) {
    const k = pathKey(relPath);
    if (!target.include.some((inc) => k.startsWith(pathKey(inc)))) return true;
  }
  if (target.exclude?.length) {
    const k = pathKey(relPath);
    if (target.exclude.some((exc) => k.includes(pathKey(exc)))) return true;
  }
  return false;
}

/** List candidate files. Prefers `git ls-files -co --exclude-standard` (respects
 *  .gitignore, includes untracked-but-not-ignored); falls back to a bounded walk. */
export function listTargetFiles(rootAbs: string, target: CodeMapTarget): { files: ScannedFile[]; truncated: boolean; viaGit: boolean } {
  let rels: string[] | null = null;
  let viaGit = false;
  try {
    const out = execFileSync("git", ["-C", rootAbs, "ls-files", "-co", "--exclude-standard", "-z"], {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 128 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"], // keep "not a git repo" off the console
    });
    rels = out.split("\0").filter(Boolean).map((p) => p.replace(/\\/g, "/"));
    viaGit = true;
  } catch {
    rels = null;
  }
  if (rels === null) {
    rels = [];
    // lstat + skip symlinks entirely: a directory-symlink cycle would otherwise
    // recurse to stack overflow, and file symlinks could index content OUTSIDE
    // the registered root (Codex code review). Depth cap as a second belt.
    const walk = (dir: string, rel: string, depth: number): void => {
      if (rels!.length > DEFAULT_MAX_FILES * 4 || depth > 40) return;
      let entries: string[] = [];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of entries) {
        const childRel = rel ? rel + "/" + name : name;
        const full = join(dir, name);
        let st;
        try {
          st = lstatSync(full);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          if (!DEFAULT_EXCLUDE_DIRS.has(name)) walk(full, childRel, depth + 1);
        } else if (st.isFile()) {
          rels!.push(childRel);
        }
      }
    };
    walk(rootAbs, "", 0);
  }

  const maxSize = target.maxFileSize ?? DEFAULT_MAX_FILE_SIZE;
  const files: ScannedFile[] = [];
  let truncated = false;
  for (const rel of rels) {
    if (files.length >= DEFAULT_MAX_FILES) {
      truncated = true; // budget cap is REPORTED, never silent (design §5)
      break;
    }
    const lang = langForPath(rel);
    if (!lang) continue;
    if (excludedByDefault(rel)) continue;
    if (userFiltered(rel, target)) continue;
    let st;
    try {
      st = statSync(join(rootAbs, rel));
    } catch {
      continue; // listed but unreadable/moved
    }
    if (!st.isFile()) continue;
    if (st.size > maxSize) continue;
    files.push({ relPath: rel, key: pathKey(rel), lang, size: st.size, mtime: Math.floor(st.mtimeMs) });
  }
  return { files, truncated, viaGit };
}

export interface VerifiedRead {
  content: string;
  hash: string;
  size: number;
  mtime: number;
}

/** Read + hash from one buffer; re-stat after reading and retry once if the file
 *  changed underneath us (freshness is only "verified" for the bytes we parsed). */
export function readFileVerified(absPath: string): VerifiedRead | null {
  for (let attempt = 0; attempt < 2; attempt++) {
    let buf: Buffer;
    try {
      buf = readSync(absPath) as unknown as Buffer;
    } catch {
      return null;
    }
    let after;
    try {
      after = statSync(absPath);
    } catch {
      return null;
    }
    if (after.size !== buf.length && attempt === 0) continue; // changed mid-read — retry once
    const hash = createHash("sha256").update(buf).digest("hex");
    return { content: buf.toString("utf8"), hash, size: buf.length, mtime: Math.floor(after.mtimeMs) };
  }
  return null;
}

export function gitHead(rootAbs: string): { head: string | null; dirty: boolean } {
  try {
    const head = execFileSync("git", ["-C", rootAbs, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] }).trim();
    let dirty = false;
    try {
      const st = execFileSync("git", ["-C", rootAbs, "status", "--porcelain", "-uno"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });
      dirty = st.trim().length > 0;
    } catch {
      /* advisory only */
    }
    return { head, dirty };
  } catch {
    return { head: null, dirty: false }; // non-git: manifest is the freshness mechanism
  }
}

export function isMinifiedContent(content: string): boolean {
  const firstNl = content.indexOf("\n");
  const firstLine = firstNl < 0 ? content : content.slice(0, firstNl);
  return firstLine.length > 2000;
}

export function existsUnder(rootAbs: string, rel: string): boolean {
  return existsSync(join(rootAbs, rel));
}
