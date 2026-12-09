// Per-project RESOLVE configuration (P1b): tsconfig path aliases + baseUrl,
// workspace package names, Python source roots, PHP PSR-4 — loaded once per
// index run and hashed into projects.config_hash, so editing tsconfig.json or
// composer.json re-resolves the whole project on the next incremental index.
//
// Same honesty rule as the rest of the resolver: these only GENERATE candidate
// path keys — a candidate resolves only when the file actually exists in the
// project, so a wrong alias can at worst propose a file that is not there.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { pathKey } from "./store.js";

export interface TsAlias {
  /** path_key of the directory whose tsconfig declared this — the alias
   *  applies ONLY to importers under it (nearest-config approximation keeps a
   *  root alias from hijacking an unrelated sub-package's imports). "" = root. */
  scopeDir: string;
  /** pattern split at '*': exact match when `exact`, else prefix/suffix. */
  prefix: string;
  suffix: string;
  exact: boolean;
  /** project-relative target templates, '*' preserved. */
  targets: string[];
}

export interface PkgEntry {
  name: string;
  dir: string; // project-relative path_key ("" = root)
  mains: string[]; // raw main/module fields (relative to dir), may be empty
}

export interface Psr4Entry {
  nsPrefix: string; // e.g. "App\\" (trailing backslash kept)
  dirs: string[]; // project-relative path_keys
}

export interface ResolveConfig {
  hash: string;
  tsAliases: TsAlias[];
  /** dirs of EVERY tsconfig/jsconfig found (even alias-less ones) — the
   *  DEEPEST dir containing the importer is its governing config, and a new
   *  empty nested config must still change the hash (Codex P1b round-2 #2). */
  tsConfigDirs: string[];
  packages: PkgEntry[];
  /** roots tried for Python ABSOLUTE imports (project root "" always). */
  pyRoots: string[];
  psr4: Psr4Entry[];
}

export const EMPTY_RESOLVE_CONFIG: ResolveConfig = { hash: "none", tsAliases: [], tsConfigDirs: [], packages: [], pyRoots: [""], psr4: [] };

const SKIP_DIRS = new Set(["node_modules", "vendor", ".git", "dist", "build", "out", ".next", "__pycache__", "site-packages"]);
const WALK_DEPTH = 3;
const MAX_CONFIG_FILES = 64; // bounded — a monorepo with more nested configs keeps the first 64 found

/** Strip // and /* *\u200B/ comments plus trailing commas — tsconfig is JSONC. */
function parseJsonc(text: string): unknown {
  let out = "";
  let inStr = false;
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inLine) {
      if (c === "\n") {
        inLine = false;
        out += c;
      }
      continue;
    }
    if (inBlock) {
      if (c === "*" && n === "/") {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inStr) {
      out += c;
      if (c === "\\") {
        out += n ?? "";
        i++;
      } else if (c === '"') {
        inStr = false;
      }
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === "/" && n === "/") {
      inLine = true;
      i++;
    } else if (c === "/" && n === "*") {
      inBlock = true;
      i++;
    } else {
      out += c;
    }
  }
  return JSON.parse(stripTrailingCommas(out));
}

/** String-aware trailing-comma removal — a regex would corrupt string values
 *  that themselves contain ",}" or ",]" (Codex P1b loader review). */
function stripTrailingCommas(json: string): string {
  let out = "";
  let inStr = false;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (inStr) {
      out += c;
      if (c === "\\") {
        out += json[i + 1] ?? "";
        i++;
      } else if (c === '"') {
        inStr = false;
      }
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < json.length && /\s/.test(json[j])) j++;
      if (json[j] === "}" || json[j] === "]") continue;
    }
    out += c;
  }
  return out;
}

function readJsonc(file: string): Record<string, unknown> | null {
  try {
    // strip a UTF-8 BOM — a BOM'd tsconfig is valid and must not be dropped
    const raw = readFileSync(file, "utf8");
    const v = parseJsonc(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null; // unreadable/broken config — contribute nothing
  }
}

/** joinRel for config paths (no importer dir semantics — just normalize).
 *  Returns null when the path escapes the project root — an escaping target
 *  must be DROPPED, never clamped to a wrong in-root path (Codex P1b). */
function normRel(...parts: Array<string | null | undefined>): string | null {
  // absolute / drive / UNC paths are OUTSIDE the project by definition — they
  // must be rejected, never re-rooted onto an in-project path (round-2 #4)
  for (const p of parts) {
    if (p && /^([A-Za-z]:|[\\/])/.test(p)) return null;
  }
  const joined = parts.filter((p): p is string => !!p).join("/");
  const out: string[] = [];
  for (const part of joined.replace(/\\/g, "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!out.length) return null; // escapes the root
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out.join("/");
}

function walkConfigs(rootAbs: string): { tsconfigs: string[]; packages: string[] } {
  const tsconfigs: string[] = [];
  const packages: string[] = [];
  const walk = (dirRel: string, depth: number): void => {
    if (depth > WALK_DEPTH || tsconfigs.length + packages.length >= MAX_CONFIG_FILES) return;
    const dirAbs = join(rootAbs, dirRel);
    let entries: string[] = [];
    try {
      entries = readdirSync(dirAbs);
    } catch {
      return;
    }
    entries.sort(); // deterministic hash across filesystem enumeration order
    for (const name of entries) {
      const rel = dirRel ? dirRel + "/" + name : name;
      if (name === "tsconfig.json" || name === "jsconfig.json") tsconfigs.push(rel);
      else if (name === "package.json") packages.push(rel);
      else if (!SKIP_DIRS.has(name) && !name.startsWith(".")) {
        try {
          if (statSync(join(dirAbs, name)).isDirectory()) walk(rel, depth + 1);
        } catch {
          /* unreadable entry */
        }
      }
    }
  };
  walk("", 0);
  return { tsconfigs, packages };
}

/** baseUrl/paths with `extends` resolved (bounded chain, project-internal).
 *  Each option carries the dir of the config that DECLARED it — TS resolves
 *  inherited relative paths against the ORIGINATING config, not the child
 *  (Codex P1b round-2 #3). */
interface TsPathOpts {
  baseUrl?: { value: string; dir: string };
  paths?: { value: Record<string, unknown>; dir: string };
}

function tsPathOptions(rootAbs: string, cfgRel: string, hops = 0): TsPathOpts {
  const cfg = readJsonc(join(rootAbs, cfgRel));
  if (!cfg) return {};
  const dir = cfgRel.split("/").slice(0, -1).join("/");
  let out: TsPathOpts = {};
  const ext = cfg.extends;
  if (typeof ext === "string" && hops < 4 && (ext.startsWith("./") || ext.startsWith("../"))) {
    const parentRel = normRel(dir, ext.endsWith(".json") ? ext : ext + ".json");
    if (parentRel) out = tsPathOptions(rootAbs, parentRel, hops + 1);
  }
  const own = (cfg.compilerOptions ?? {}) as Record<string, unknown>;
  if (typeof own.baseUrl === "string") out.baseUrl = { value: own.baseUrl, dir };
  if (own.paths && typeof own.paths === "object" && !Array.isArray(own.paths)) out.paths = { value: own.paths as Record<string, unknown>, dir };
  return out;
}

export function loadResolveConfig(rootAbs: string): ResolveConfig {
  const tsAliases: TsAlias[] = [];
  const tsConfigDirs = new Set<string>();
  const packages: PkgEntry[] = [];
  const psr4: Psr4Entry[] = [];
  const pyRoots = new Set<string>([""]);

  const { tsconfigs, packages: pkgFiles } = walkConfigs(rootAbs);

  for (const cfgRel of tsconfigs) {
    const co = tsPathOptions(rootAbs, cfgRel);
    const cfgDir = cfgRel.split("/").slice(0, -1).join("/");
    tsConfigDirs.add(pathKey(cfgDir)); // even an alias-less config marks a governing boundary
    // inherited options resolve against their ORIGINATING config's dir. An
    // EXPLICIT baseUrl that is absolute or escapes the root invalidates every
    // mapping that depends on it — silently rebasing paths onto the config dir
    // would resolve them against the wrong base (Codex P1b round-3 #1).
    const baseDir = co.baseUrl ? normRel(co.baseUrl.dir, co.baseUrl.value) : null;
    const baseUrlInvalid = !!co.baseUrl && baseDir === null;
    const paths = baseUrlInvalid ? null : co.paths?.value ?? null;
    const pathsDir = co.paths?.dir ?? cfgDir;
    if (paths) {
      for (const [pattern, rawTargets] of Object.entries(paths)) {
        // TS allows at most ONE '*' per pattern/target — reject the rest
        // rather than substituting partially (Codex P1b loader review)
        if ((pattern.match(/\*/g) ?? []).length > 1) continue;
        const targetList = Array.isArray(rawTargets)
          ? rawTargets.filter((t): t is string => typeof t === "string" && (t.match(/\*/g) ?? []).length <= 1)
          : [];
        if (!targetList.length) continue;
        const star = pattern.indexOf("*");
        // paths are relative to baseUrl (default: the dir of the config that
        // DECLARED the paths); targets escaping the project root are dropped,
        // never clamped; "" (project root itself) is a VALID target (round-2 #7)
        const targets = targetList
          .map((t) => normRel(baseDir !== null ? baseDir : pathsDir, t))
          .filter((t): t is string => t !== null);
        if (!targets.length) continue;
        tsAliases.push({
          scopeDir: pathKey(cfgDir),
          prefix: star >= 0 ? pattern.slice(0, star) : pattern,
          suffix: star >= 0 ? pattern.slice(star + 1) : "",
          exact: star < 0,
          targets,
        });
      }
    }
    if (baseDir !== null && !(paths && Object.prototype.hasOwnProperty.call(paths, "*"))) {
      // baseUrl alone lets BARE specifiers resolve from that directory —
      // candidates only, so a real package name shadowed by a project dir is
      // the same (documented) hazard TS itself has. An EXPLICIT `paths:{"*"}`
      // wins outright: the synthesized rule would collide with and could
      // shadow it in best-pattern selection (Codex P1b round-3 #2).
      tsAliases.push({ scopeDir: pathKey(cfgDir), prefix: "", suffix: "", exact: false, targets: [baseDir ? baseDir + "/*" : "*"] });
    }
  }

  for (const pkgRel of pkgFiles) {
    const pkg = readJsonc(join(rootAbs, pkgRel));
    if (!pkg || typeof pkg.name !== "string" || !pkg.name) continue;
    const dir = pathKey(pkgRel.split("/").slice(0, -1).join("/"));
    const mains: string[] = [];
    for (const f of ["main", "module", "types"]) {
      // fields are relative to the PACKAGE dir; validate from there so an
      // in-project "../shared/index.js" survives (round-2 #6) — but store the
      // field itself (moduleCandidates joins it against the package dir)
      if (typeof pkg[f] !== "string") continue;
      const projRel = normRel(dir, pkg[f] as string);
      if (projRel !== null) mains.push(pkg[f] as string);
    }
    packages.push({ name: pkg.name, dir, mains });
    // composer-style installs sometimes live in package dirs too — only the
    // ROOT composer.json governs PSR-4 (vendor/ is skipped by scan anyway)
  }

  const composer = existsSync(join(rootAbs, "composer.json")) ? readJsonc(join(rootAbs, "composer.json")) : null;
  if (composer) {
    for (const section of ["autoload", "autoload-dev"]) {
      const auto = composer[section] as Record<string, unknown> | undefined;
      const map = auto && typeof auto === "object" ? (auto["psr-4"] as Record<string, unknown> | undefined) : undefined;
      if (!map || typeof map !== "object") continue;
      for (const [ns, rawDirs] of Object.entries(map)) {
        const dirs = (Array.isArray(rawDirs) ? rawDirs : [rawDirs])
          .filter((d): d is string => typeof d === "string")
          .map((d) => normRel(d))
          .filter((d): d is string => d !== null)
          .map((d) => pathKey(d));
        if (dirs.length) psr4.push({ nsPrefix: ns, dirs });
      }
    }
  }

  // Python source roots: the project root plus conventional src dirs that exist
  for (const r of ["src", "lib", "python"]) {
    try {
      if (statSync(join(rootAbs, r)).isDirectory()) pyRoots.add(r);
    } catch {
      /* absent */
    }
  }

  // longest-first with FULL deterministic tiebreaks (down to a stringified
  // compare) — the hash must be stable across directory-listing order
  tsAliases.sort(
    (a, b) =>
      b.prefix.length - a.prefix.length ||
      a.prefix.localeCompare(b.prefix) ||
      a.suffix.localeCompare(b.suffix) ||
      a.scopeDir.localeCompare(b.scopeDir) ||
      Number(b.exact) - Number(a.exact) ||
      a.targets.join("|").localeCompare(b.targets.join("|")),
  );
  psr4.sort((a, b) => b.nsPrefix.length - a.nsPrefix.length || a.nsPrefix.localeCompare(b.nsPrefix) || a.dirs.join("|").localeCompare(b.dirs.join("|")));
  packages.sort((a, b) => b.name.length - a.name.length || a.name.localeCompare(b.name) || a.dir.localeCompare(b.dir) || a.mains.join("|").localeCompare(b.mains.join("|")));

  const payload = { tsAliases, tsConfigDirs: [...tsConfigDirs].sort(), packages, pyRoots: [...pyRoots].sort(), psr4 };
  return { ...payload, hash: createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 12) };
}
