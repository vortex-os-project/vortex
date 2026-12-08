// Update lifecycle — ownership manifest + `vortex update --templates-only`.
//
// VortEX ships framework-owned templates (the per-agent routers, the slash-
// command prompts, the instance config) that `vortex init` copies into an
// instance once. After that they are "install-once": a newer `@vortex-os/base`
// improves the shipped templates, but the instance's copies never refresh, so
// the improvement is stranded. This module closes that gap WITHOUT ever losing
// a user's edits.
//
// The transaction model is the whole point (see docs/STATUS.md "Update
// lifecycle"):
//   - never overwrite a framework file the user has edited — surface a
//     `<file>.new` alongside it and leave the user's file untouched;
//   - never record a manifest state that disagrees with disk — back up before
//     replacing, write each file atomically (temp → rename), apply each file
//     under its own try/catch and record the ACTUAL post-state, and write the
//     manifest LAST, so even a crash/partial failure mid-update leaves the
//     manifest agreeing with disk (never a stale claim that turns an already-
//     applied file into a phantom conflict on the next run).
//
// The "ownership manifest" (`data/.vortex/ownership.json`) is how we tell a
// pristine instance copy (safe to replace) from a user-edited one (must not be
// clobbered): for every framework-owned file it records `sourceSha256` (the
// shipped template's hash when last reconciled) and `installedSha256` (the hash
// of the copy on disk when it matches the template). On update we compare the
// file on disk to `installedSha256` — equal ⇒ pristine ⇒ replaceable; diverged
// ⇒ user-edited ⇒ conflict. `installedSha256: null` marks a slot whose on-disk
// file diverges from the template (a foreign / user-owned file) — never auto-
// replaced. Two escape hatches keep a `null` slot from being stranded forever:
// if its on-disk file later becomes byte-identical to the template, a plain
// update silently re-tracks it (nothing to lose); and `update --adopt <path>`
// force-refreshes a named diverged file to the template (backing up the prior
// bytes first) and re-tracks it — config files are user-owned and refused.
//
// Three more rules keep an instance from losing rules when a version moves
// content out of the rules files and into the guides (design: "migration
// paths"):
//   - guides first, rules files last — a rules file (`routers/*`) is refreshed
//     only when every guide is the framework's own version; otherwise it is
//     `held` at its current version and retried on the next run;
//   - a guide's slot holds the framework's version, or `<guide>.new` beside it
//     does (written for a foreign file and for an edited guide, refreshed when
//     the template moves) — so the procedure is always readable somewhere;
//   - the record is evidence — an entry already in the manifest is never
//     re-derived from disk (`writeOwnershipManifest`), and a file with NO
//     record is at most RECOGNIZED as an older stock copy (`history.json`),
//     never replaced on that evidence.
//
// `--templates-only` is local and needs no network: the "newer templates" come
// from the currently-installed package's `templates/` dir (the same dir `init`
// copies from). Package upgrade + re-exec + version awareness are later build-
// order items; this module is MVP step (1).

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { atomicWriteFile, type ModuleContext } from "@vortex-os/core";
import { detectInterruptedGitOp } from "./archive-sync.js";

/**
 * Schema tag for the ownership manifest; bump on a breaking shape change.
 * v2: hashes are EOL-normalized (LF) content hashes, not raw bytes — a pre-v2
 * (raw-byte) manifest is migrated in memory on read (see `migrateOwnershipToV2`).
 */
export const OWNERSHIP_SCHEMA = "vortex-ownership/2";

/** The pre-v2 schema (raw-byte hashes) — the ONLY schema we migrate from. */
const OWNERSHIP_SCHEMA_V1 = "vortex-ownership/1";

/** A single framework-owned file the instance tracks for updates. */
export interface OwnershipEntry {
  /** Stable id across path moves — currently the template-relative path. */
  readonly templateId: string;
  /** Instance destination, repoRoot-relative, forward-slashed (portable). */
  readonly path: string;
  /** sha256 of the shipped template when this entry was last reconciled. */
  readonly sourceSha256: string;
  /**
   * When the on-disk file equals the current template, this holds that hash
   * (the copy is pristine — safe to refresh, since identical content has
   * nothing to lose, and the first time the user edits it the hash diverges
   * and it becomes a conflict instead). `null` means the on-disk file diverges
   * from the template — a foreign / user-owned file we never auto-replace.
   */
  readonly installedSha256: string | null;
}

export interface OwnershipManifest {
  readonly schema: string;
  /** The `@vortex-os/base` version whose template index this reconciles to. */
  readonly baseVersion: string;
  /**
   * Legacy: ISO timestamp the manifest was written. No longer written — a
   * per-machine clock value made two machines that applied the SAME update
   * produce different bytes, so their update commits always conflicted.
   * Still tolerated on read (older manifests carry it).
   */
  readonly generatedAt?: string;
  readonly files: readonly OwnershipEntry[];
}

/** The build-time template index shipped at `templates/manifest.json`. */
interface TemplateIndex {
  readonly schema: string;
  readonly baseVersion: string;
  readonly files: readonly { templateId: string; path: string; sha256: string }[];
}

export type UpdateFileActionKind =
  | "replace" // pristine instance copy → refreshed to the new template
  | "restore" // framework file was missing → re-written from the template
  | "install" // new framework file in this version → written for the first time
  | "conflict" // user edited the file → new template written to `<file>.new`
  | "locally-modified" // user edited it but the template is unchanged → left alone
  | "unmanaged" // foreign slot (installedSha256 === null) → skipped
  | "adopt" // user named it in --adopt → overwritten with the template and re-tracked
  | "removed-upstream" // template no longer shipped → file kept, dropped from manifest
  | "held" // rules file kept at its current version until every guide is the framework's own
  | "unchanged"; // already matches the current template

export interface UpdateFileAction {
  readonly path: string;
  readonly templateId: string;
  readonly action: UpdateFileActionKind;
  readonly detail?: string;
  /** For `replace` (or a backed-up `.new`): where the prior bytes were saved. */
  readonly backupPath?: string;
  /** For `conflict`: the `<file>.new` carrying the new template content. */
  readonly newFilePath?: string;
  /** Set when applying this file threw — the file was NOT changed destructively. */
  readonly error?: string;
  /**
   * The on-disk file is byte-for-byte an EARLIER shipped version of this
   * template, but the instance has no record that vortex installed it. It is
   * only recognized, never replaced on that evidence: equal content says where
   * the file came from, not that the user wants it refreshed. The agent asks
   * once and runs `update --adopt <path>`.
   */
  readonly legacyStock?: boolean;
}

/** A guide under `.agent/guides/` that is not the framework's own version. */
export interface GuideNotReady {
  /** Instance path, repoRoot-relative, forward-slashed. */
  readonly path: string;
  /**
   * `<path>.new` when that file holds the current framework version of the
   * guide (so the agent can read the procedure there); null when it does not
   * exist yet or is out of date — `vortex update` writes it.
   */
  readonly frameworkCopy: string | null;
  /**
   * foreign: a file vortex never installed sits in the slot;
   * edited: vortex installed it and it was changed since;
   * failed: installing or refreshing it failed in this run.
   */
  readonly reason: "foreign" | "edited" | "failed";
}

export interface VortexUpdateResult {
  readonly subcommand: "update";
  readonly status:
    | "ok" // nothing to do — everything already current
    | "updated" // files were replaced/restored/installed
    | "conflicts" // one or more user-edited files left a `<file>.new`
    | "dry-run" // preview only, nothing written
    | "no-manifest" // instance has no ownership manifest (run init / adopt)
    | "no-templates"; // no shipped template index found (broken install)
  readonly mode: "templates-only";
  readonly dryRun: boolean;
  /** Instance's recorded base version before the update (manifest baseVersion). */
  readonly fromVersion?: string;
  /** Shipped template index's base version (what we reconcile to). */
  readonly toVersion?: string;
  readonly actions: readonly UpdateFileAction[];
  readonly summary: {
    readonly replaced: number;
    readonly restored: number;
    readonly installed: number;
    readonly conflicts: number;
    readonly unchanged: number;
    readonly unmanaged: number;
    /** Files force-refreshed to the template via `--adopt` (prior bytes backed up). */
    readonly adopted: number;
    readonly locallyModified: number;
    readonly removedUpstream: number;
    /** Rules files kept at their current version because a guide is not ready. */
    readonly held: number;
    /** Files whose apply threw (left unchanged) — surfaces a partial run. */
    readonly errors: number;
  };
  /**
   * Guides that are not the framework's own version after this run (in a dry
   * run: as things stand). While any is listed, the rules files that point into
   * the guides (`routers/*`) are not moved to a newer version.
   */
  readonly guidesNotReady: readonly GuideNotReady[];
  /** Paths recognized as unmodified copies of an earlier shipped version (see `UpdateFileAction.legacyStock`). */
  readonly legacyStock: readonly string[];
  readonly nextActions: readonly string[];
}

const MANIFEST_NAME = "manifest.json";
/** Hashes of every earlier shipped version of each template (see `readTemplateHistory`). */
const HISTORY_NAME = "history.json";
/** Schema tag of `templates/history.json`. */
export const TEMPLATE_HISTORY_SCHEMA = "vortex-template-history/1";

/** Absolute path of the instance ownership manifest. */
export function ownershipManifestPath(ctx: ModuleContext): string {
  return join(ctx.dataDir, ".vortex", "ownership.json");
}

/** The ownership manifest's repoRoot-relative POSIX path (as git names it). */
export function ownershipManifestRelPath(ctx: ModuleContext): string {
  return toPosix(relative(ctx.repoRoot, ownershipManifestPath(ctx)));
}

/**
 * The repoRoot-relative, POSIX, trailing-slash prefix of the framework's
 * bookkeeping tree (`data/.vortex/` — the ownership manifest and update
 * backups). This is framework-GENERATED plumbing the user never hand-edits, so:
 *  - the session-start carryover warning excludes it (not the user's WIP), and
 *  - `vortex update` auto-commits the manifest under it (see
 *    `committableUpdatePaths`).
 * Derived from `ctx.dataDir` (not hardcoded `data/`) so a non-default data dir
 * still resolves correctly.
 */
export function frameworkBookkeepingPrefix(ctx: ModuleContext): string {
  return toPosix(relative(ctx.repoRoot, join(ctx.dataDir, ".vortex"))) + "/";
}

/** True when a repoRoot-relative POSIX path lies in the bookkeeping tree above. */
export function isFrameworkBookkeepingPath(ctx: ModuleContext, repoRelPosix: string): boolean {
  const prefix = frameworkBookkeepingPrefix(ctx);
  return repoRelPosix === prefix.slice(0, -1) || repoRelPosix.startsWith(prefix);
}

/**
 * The repoRoot-relative, POSIX paths an update may safely commit so it leaves no
 * uncommitted trail: the framework files it just (re)wrote to the shipped
 * template — `replace` / `restore` / `install` / `adopt` (all now byte-identical
 * to the template, with any prior bytes already backed up) — plus the ownership
 * manifest it rewrote to record the new state. Deliberately EXCLUDES:
 *  - `conflict` — the user's file is untouched and a `<file>.new` awaits a manual
 *    merge; auto-committing the `.new` (or the unchanged user file) would be wrong;
 *  - `locally-modified` / `unmanaged` — the user owns those bytes;
 *  - errored ops — the file was not changed.
 * The caller still checks `git status` per path, so a path with no actual change
 * is a harmless no-op. Pure — never touches git or disk.
 */
export function committableUpdatePaths(ctx: ModuleContext, result: VortexUpdateResult): string[] {
  const out = new Set<string>();
  for (const a of result.actions) {
    if (a.error) continue;
    if (a.action === "replace" || a.action === "restore" || a.action === "install" || a.action === "adopt") {
      out.add(a.path); // already repoRoot-relative POSIX
    }
  }
  out.add(toPosix(relative(ctx.repoRoot, ownershipManifestPath(ctx))));
  return [...out];
}

/** Forward-slash a path so the manifest is portable across OSes. */
function toPosix(p: string): string {
  return p.split(sep).join("/");
}

/** The npm scope whose dependency pins `vortex update` may auto-commit. */
const VORTEX_SCOPE = "@vortex-os/";

/** The package.json sections where a framework install rewrites pins. */
const PIN_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Structural equality over JSON-parsed values (objects/arrays/primitives). */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

/**
 * `obj` minus the `@vortex-os/*` entries of the three pin sections. A section
 * left EMPTY by that filter is removed entirely, so "no dependencies key" and
 * "dependencies that were all vortex pins" normalize to the same shape — a
 * fresh instance whose first `npm i @vortex-os/base` CREATES the dependencies
 * section must still compare equal to a HEAD that never had one. The kept maps
 * are null-prototype: a JSON key literally named `__proto__` must remain an
 * ordinary, comparable data property (on a `{}` map, `kept["__proto__"] = v`
 * silently sets the prototype instead, which would HIDE a foreign change to
 * that key from the comparison).
 */
function stripVortexPins(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...obj };
  for (const section of PIN_SECTIONS) {
    const deps = out[section];
    if (!isPlainObject(deps)) continue;
    const kept: Record<string, unknown> = Object.create(null);
    for (const [name, range] of Object.entries(deps)) {
      if (!name.startsWith(VORTEX_SCOPE)) kept[name] = range;
    }
    if (Object.keys(kept).length === 0) delete out[section];
    else out[section] = kept;
  }
  return out;
}

/**
 * Is the difference between two package.json texts confined to `@vortex-os/*`
 * dependency pins (changed, added, or removed in dependencies/devDependencies/
 * optionalDependencies)? That is the safety test behind auto-committing the
 * pin change `npm i @vortex-os/...` leaves in the instance repo: everything
 * OUTSIDE that scope must be structurally identical (key order and EOL are
 * irrelevant — both sides are parsed, not text-diffed). Unparseable input is
 * `false` (never auto-commit what we cannot read). NOTE this proves the diff
 * is vortex-SCOPED, not machine-MADE — a hand-edited pin that npm then
 * installed is indistinguishable and gets committed too; that residue risk is
 * accepted (the commit is scoped, transparent, and revertable in git).
 */
export function isVortexScopedPackageDiff(headText: string, worktreeText: string): boolean {
  let head: unknown;
  let worktree: unknown;
  try {
    head = JSON.parse(headText);
    worktree = JSON.parse(worktreeText);
  } catch {
    return false;
  }
  if (!isPlainObject(head) || !isPlainObject(worktree)) return false;
  return deepEqual(stripVortexPins(head), stripVortexPins(worktree));
}

/**
 * Is the difference between two package-lock.json texts confined to
 * `@vortex-os/*` package entries and lockfile metadata? Used for the
 * lockfile-ONLY residue (package.json untouched — e.g. npm refreshing
 * metadata, the 2026-06-12 divergence) AND as the companion check when a
 * vortex-scoped package.json change brings the lockfile along: entries under
 * `node_modules/@vortex-os/` (at any nesting), the root `""` entry's
 * `@vortex-os/*` pins, the legacy v1 `dependencies` map's `@vortex-os/*` keys,
 * and `lockfileVersion` may differ; anything else — a hoisted transitive dep
 * (`node_modules/yaml`), a foreign pin inside the root entry — must be
 * identical, because a change there could be the user's own unrelated work.
 * Unparseable input is `false`. pnpm/yarn lockfiles are NOT parsed by this
 * (YAML/custom formats) — their lockfile-only changes are reported, not
 * committed.
 */
export function isVortexScopedLockfileDiff(headText: string, worktreeText: string): boolean {
  let head: unknown;
  let worktree: unknown;
  try {
    head = JSON.parse(headText);
    worktree = JSON.parse(worktreeText);
  } catch {
    return false;
  }
  if (!isPlainObject(head) || !isPlainObject(worktree)) return false;
  return deepEqual(stripVortexLockEntries(head), stripVortexLockEntries(worktree));
}

/**
 * `lock` minus vortex-scoped package entries and metadata. The root `""` entry
 * is NOT dropped wholesale — it mirrors package.json, so only its `@vortex-os/*`
 * pins are filtered (via `stripVortexPins`) and everything else in it still
 * has to match: dropping the whole entry would let a foreign root change
 * (`packages[""].dependencies.lodash`) ride a "vortex-scoped" verdict. Kept
 * maps are null-prototype for the same `__proto__` reason as stripVortexPins.
 */
function stripVortexLockEntries(lock: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...lock };
  delete out["lockfileVersion"];
  const packages = out["packages"];
  if (isPlainObject(packages)) {
    const kept: Record<string, unknown> = Object.create(null);
    for (const [path, entry] of Object.entries(packages)) {
      if (path === "") {
        kept[path] = isPlainObject(entry) ? stripVortexPins(entry) : entry;
        continue;
      }
      if (path.startsWith("node_modules/" + VORTEX_SCOPE)) continue;
      if (path.includes("/node_modules/" + VORTEX_SCOPE)) continue;
      kept[path] = entry;
    }
    out["packages"] = kept;
  }
  const legacy = out["dependencies"];
  if (isPlainObject(legacy)) {
    const kept: Record<string, unknown> = Object.create(null);
    for (const [name, entry] of Object.entries(legacy)) {
      if (!name.startsWith(VORTEX_SCOPE)) kept[name] = entry;
    }
    out["dependencies"] = kept;
  }
  return out;
}

/**
 * Fold CRLF and lone CR to LF. The update hash-guard compares template CONTENT,
 * not its line-ending encoding: a Windows (CRLF) checkout of a shipped LF
 * template is the SAME file and must hash identically, or every router/command
 * file would be misreported as `locally-modified`. Text-only — every tracked
 * template is UTF-8 text (`routers/*`, `commands/*.md`, `config/*.json`); there
 * are no binary templates, so decoding to a string is safe.
 */
function normalizeEol(input: Buffer | string): string {
  const s = typeof input === "string" ? input : input.toString("utf8");
  return s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(normalizeEol(buf)).digest("hex");
}

async function sha256File(absPath: string): Promise<string> {
  return sha256(await readFile(absPath));
}

/**
 * Does `bytes` reproduce a pre-v2 RAW-byte hash once you account for EOL? A v1
 * ownership manifest stored `createHash(rawBytes)` — on Windows that captured
 * CRLF, on Linux LF. To recognize "same content as when this hash was stored"
 * without the original bytes, hash the current content in BOTH canonical EOL
 * forms (raw, un-normalized) and see if either matches. Migration-only.
 */
function matchesLegacyRawHash(legacyRawHash: string, bytes: Buffer): boolean {
  const raw = (s: Buffer | string): string => createHash("sha256").update(s).digest("hex");
  // Exact raw-byte match first: the strongest "same content as recorded" signal,
  // and the ONLY one that recognizes a v1 hash taken over mixed-EOL or lone-CR
  // bytes (where neither the all-LF nor all-CRLF reconstruction reproduces it).
  if (raw(bytes) === legacyRawHash) return true;
  const lf = normalizeEol(bytes);
  const crlf = lf.replace(/\n/g, "\r\n");
  return raw(lf) === legacyRawHash || raw(crlf) === legacyRawHash;
}

/**
 * Map a template-relative path (as listed in the template index, e.g.
 * `routers/AGENTS.md`) to the instance destination, repoRoot-relative. The
 * SINGLE place that knows the init copy layout — `init` (manifest writer) and
 * `update` both derive destinations here, so they can never drift apart.
 *
 * Returns `null` for paths that are not copied into an instance (the index file
 * itself, or any unrecognized top-level dir) — those are not framework-owned
 * instance files and are skipped.
 */
export function templateDestRelPath(templateRelPath: string): string | null {
  const parts = templateRelPath.split("/");
  if (parts.length < 2) return null; // top-level file (e.g. manifest.json)
  // Reject any `..` / `.` / empty segment, and any segment carrying a
  // BACKSLASH: a legitimate template path is always plain `<family>/<name>`
  // with forward slashes, so traversal can only come from a malformed/hostile
  // index — including the Windows-only shape `guides/roles\..\..\x`, where the
  // backslashes survive this `/`-split as one segment and `join()` would later
  // expand them into real separators (which `assertUnderRoot` would NOT catch
  // while the result stays inside the root). Defense-in-depth above the
  // containment guard.
  if (parts.some((p) => p === ".." || p === "." || p === "" || p.includes("\\"))) return null;
  const [top, ...rest] = parts;
  const tail = rest.join("/");
  if (top === "routers") return tail; // → instance root (AGENTS.md, .cursorrules, …)
  if (top === "commands") return join(".claude", "commands", tail);
  if (top === "config") return join(".agent", tail);
  if (top === "guides") return join(".agent", "guides", tail); // cross-agent on-demand guides (first-steps coach etc.)
  return null; // unknown layout — not managed
}

/**
 * Whether anything occupies `p` — a file, a folder, or a symbolic link, including a
 * link whose target is gone. `existsSync` follows links, so it reports such a
 * link as "nothing there"; writing would then replace the link (a rename swaps
 * the link itself) or write through it (a copy follows it). A slot that is
 * occupied but cannot be read is treated as the user's: never written over.
 */
export function slotOccupied(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Containment guard: a computed destination must stay under the instance root.
 * The destinations derive from the shipped (trusted) template index, but this
 * is cheap defense-in-depth against a malformed index path ever escaping.
 */
function assertUnderRoot(rootAbs: string, candidateAbs: string): void {
  const rel = relative(rootAbs, candidateAbs);
  const up = ".." + sep;
  const winsensitive = sep === "\\";
  const cmp = winsensitive ? rel.toLowerCase() : rel;
  const upCmp = winsensitive ? up.toLowerCase() : up;
  if (rel === ".." || cmp.startsWith(upCmp) || isAbsolute(rel)) {
    throw new Error(`Refusing to write outside the instance root: ${candidateAbs}`);
  }
}

async function readTemplateIndex(templatesDir: string): Promise<TemplateIndex | null> {
  const indexPath = join(templatesDir, MANIFEST_NAME);
  if (!existsSync(indexPath)) return null;
  try {
    const parsed = JSON.parse(await readFile(indexPath, "utf8")) as TemplateIndex;
    if (!parsed || !Array.isArray(parsed.files)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * The shipped list of content hashes each template has ever had
 * (`templates/history.json`, written from the framework's git history at
 * release time; EOL-normalized like every other hash here). It answers one
 * question for a file the instance holds NO record of: "is this an unmodified
 * copy of an earlier version?" Missing or malformed → empty (nothing is
 * recognized, which is the conservative answer).
 */
async function readTemplateHistory(templatesDir: string): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  try {
    const parsed = JSON.parse(await readFile(join(templatesDir, HISTORY_NAME), "utf8")) as {
      schema?: unknown;
      files?: unknown;
    };
    if (!parsed || parsed.schema !== TEMPLATE_HISTORY_SCHEMA || !isPlainObject(parsed.files)) return out;
    for (const [templateId, hashes] of Object.entries(parsed.files)) {
      if (!Array.isArray(hashes)) continue;
      out.set(templateId, new Set(hashes.filter((h): h is string => typeof h === "string")));
    }
  } catch {
    // no history shipped (older package, dev tree) — recognize nothing
  }
  return out;
}

const isGuideTemplate = (templatePath: string): boolean => templatePath.startsWith("guides/");
/** The rules files: the core router and the per-host files. They point into the guides. */
const isRouterTemplate = (templatePath: string): boolean => templatePath.startsWith("routers/");
const isConfigTemplate = (templatePath: string): boolean => templatePath.startsWith("config/");

/**
 * Reconcile the shipped template index against what is currently on disk and
 * produce an ownership manifest. For each framework-owned file:
 *   - `sourceSha256` is the hash of the actual shipped template file (computed
 *     fresh, not trusted from the index — robust to a stale index);
 *   - `installedSha256` is `sourceSha256` when the on-disk copy matches the
 *     template (pristine — whether `init` wrote it or the user already had the
 *     identical stock content; either way there is nothing to lose), and `null`
 *     when the slot is missing or holds a divergent foreign file.
 *
 * Used by `init` to write the manifest from day one. Pure read — never writes.
 */
export async function buildOwnershipManifest(
  ctx: ModuleContext,
  templatesDir: string,
): Promise<OwnershipManifest | null> {
  const index = await readTemplateIndex(templatesDir);
  if (!index) return null;

  const seenDest = new Set<string>();
  const files: OwnershipEntry[] = [];
  for (const entry of index.files) {
    const destRel = templateDestRelPath(entry.path);
    if (!destRel) continue;
    if (seenDest.has(destRel)) continue; // malformed index: two entries → one dest
    seenDest.add(destRel);
    const shippedAbs = join(templatesDir, entry.path);
    if (!existsSync(shippedAbs)) continue; // index lists a file that isn't there
    const sourceSha256 = await sha256File(shippedAbs);

    const destAbs = join(ctx.repoRoot, destRel);
    assertUnderRoot(ctx.repoRoot, destAbs);
    let installedSha256: string | null = null;
    if (existsSync(destAbs)) {
      const onDisk = await sha256File(destAbs);
      installedSha256 = onDisk === sourceSha256 ? sourceSha256 : null;
    }
    files.push({ templateId: entry.templateId, path: toPosix(destRel), sourceSha256, installedSha256 });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));

  return {
    schema: OWNERSHIP_SCHEMA,
    baseVersion: index.baseVersion,
    files,
  };
}

/**
 * Write the ownership manifest for this instance, atomically. Called by
 * `vortex init` (best-effort — a failure never blocks init). Returns the
 * written path and file count, or `null` when there is no template index to
 * reconcile against (a dev tree without a built `templates/manifest.json`).
 *
 * An entry that is ALREADY recorded is never rewritten. The record is the only
 * evidence of what vortex installed: re-deriving it from disk after a newer
 * package was installed (and before `update` ran) would compare the old stock
 * files to the NEW templates, find them different, and mark every one of them
 * "not ours" — stranding them from updates for good. So when a manifest exists,
 * only templates it has no entry for are added, and its base version is kept
 * (it still describes the version the recorded files came from). A manifest
 * that exists but cannot be read is left alone and reported (throws).
 */
export async function writeOwnershipManifest(
  ctx: ModuleContext,
  templatesDir: string | null,
): Promise<{ path: string; fileCount: number; added: number } | null> {
  if (!templatesDir) return null;
  const built = await buildOwnershipManifest(ctx, templatesDir);
  if (!built) return null;
  const mp = ownershipManifestPath(ctx);
  if (existsSync(mp)) {
    let existing = await readOwnershipManifest(ctx);
    if (!existing) {
      throw new Error(
        "the existing ownership manifest (data/.vortex/ownership.json) cannot be read — it was left as it is. Restore it from a backup or from git history, or delete it and run `vortex doctor --repair-manifest` to rebuild it from your current files",
      );
    }
    const wasLegacy = existing.schema === OWNERSHIP_SCHEMA_V1;
    if (wasLegacy) existing = await migrateOwnershipToV2(existing, ctx, templatesDir);
    const haveIds = new Set(existing.files.map((e) => e.templateId));
    const havePaths = new Set(existing.files.map((e) => e.path));
    const added = built.files.filter((e) => !haveIds.has(e.templateId) && !havePaths.has(e.path));
    const files = [...existing.files, ...added].sort((a, b) => a.path.localeCompare(b.path));
    if (added.length > 0 || wasLegacy) {
      const merged: OwnershipManifest = { schema: OWNERSHIP_SCHEMA, baseVersion: existing.baseVersion, files };
      await atomicWriteFile(mp, JSON.stringify(merged, null, 2) + "\n");
    }
    return { path: mp, fileCount: files.length, added: added.length };
  }
  await mkdir(join(ctx.dataDir, ".vortex"), { recursive: true });
  await atomicWriteFile(mp, JSON.stringify(built, null, 2) + "\n");
  return { path: mp, fileCount: built.files.length, added: built.files.length };
}

/**
 * Put `content` at `<destAbs>.new` without losing a different `.new` that is
 * already there: an identical one is left alone, a different one is copied
 * under `backupRoot` first. Returns that backup's repoRoot-relative path.
 */
async function parkDotNew(ctx: ModuleContext, backupRoot: string, destAbs: string, content: string): Promise<string | undefined> {
  const newPath = destAbs + ".new";
  if (slotOccupied(newPath) && !existsSync(newPath)) {
    throw new Error("a link that leads nowhere sits at " + toPosix(relative(ctx.repoRoot, newPath)) + " — left as it is; remove it and run the update again");
  }
  if (existsSync(newPath)) {
    if (normalizeEol(await readFile(newPath)) === normalizeEol(content)) return undefined; // already parked
    const backupAbs = join(backupRoot, toPosix(relative(ctx.repoRoot, newPath)));
    await mkdir(dirname(backupAbs), { recursive: true });
    await copyFile(newPath, backupAbs);
    await atomicWriteFile(newPath, content);
    return toPosix(relative(ctx.repoRoot, backupAbs));
  }
  await mkdir(dirname(newPath), { recursive: true });
  await atomicWriteFile(newPath, content);
  return undefined;
}

function newBackupRoot(ctx: ModuleContext): string {
  return join(ctx.dataDir, ".vortex", "backups", new Date().toISOString().replace(/[:.]/g, "-"));
}

/**
 * For `vortex init`: a guide's place may already hold a file of the user's
 * own. `init` never overwrites it — but skipping it silently would leave the
 * rules pointing at a procedure that is not there. So the framework's version
 * is parked beside it as `<file>.new` (the same outcome `update` gives), and
 * the session-start report tells the agent to read that until it is resolved.
 *
 * A guide that is still exactly what vortex last installed is NOT parked: it is
 * a stock copy of an older version, and the next `update` simply refreshes it.
 * Returns the instance paths (repoRoot-relative) whose `.new` now holds the
 * framework's version. Call it BEFORE `writeOwnershipManifest`.
 */
export async function parkForeignGuides(ctx: ModuleContext, templatesDir: string | null): Promise<string[]> {
  if (!templatesDir) return [];
  // Walk the shipped `guides/` folder itself — the same source `init` copies
  // from — rather than the template index: a dev tree has no built index, and
  // this must hold wherever `init` can install a guide.
  const guidePaths: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // no guides shipped
    }
    for (const e of entries) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) await walk(join(dir, e.name), r);
      else if (e.isFile() && e.name.endsWith(".md")) guidePaths.push(r);
    }
  };
  await walk(join(templatesDir, "guides"), "guides");
  guidePaths.sort();
  const own = await readOwnershipManifest(ctx);
  const ownById = new Map((own?.files ?? []).map((e) => [e.templateId, e]));
  const legacy = own?.schema === OWNERSHIP_SCHEMA_V1;
  const backupRoot = newBackupRoot(ctx);
  const parked: string[] = [];
  for (const templatePath of guidePaths) {
    const idx = { path: templatePath, templateId: templatePath };
    const destRel = templateDestRelPath(idx.path);
    if (!destRel) continue;
    const shippedAbs = join(templatesDir, idx.path);
    const destAbs = join(ctx.repoRoot, destRel);
    assertUnderRoot(ctx.repoRoot, destAbs);
    if (!existsSync(shippedAbs) || !existsSync(destAbs)) continue;
    try {
      const content = await readFile(shippedAbs, "utf8");
      const diskBuf = await readFile(destAbs);
      if (sha256(diskBuf) === sha256(content)) continue; // the framework's version already
      const prior = ownById.get(idx.templateId);
      if (prior && prior.installedSha256 !== null) {
        const stock = legacy ? matchesLegacyRawHash(prior.installedSha256, diskBuf) : sha256(diskBuf) === prior.installedSha256;
        if (stock) continue; // an older stock copy — `update` refreshes it
      }
      await parkDotNew(ctx, backupRoot, destAbs, content);
      parked.push(toPosix(destRel));
    } catch {
      // best-effort, like the rest of init's scaffolding — the session-start
      // check still reports a guide that is not the framework's version
    }
  }
  return parked;
}

/** Read-only health snapshot of the ownership manifest vs what's on disk. */
export interface OwnershipDiagnosis {
  /** Whether an ownership manifest exists and parsed. */
  readonly present: boolean;
  /** The manifest file exists on disk but could not be parsed/validated. */
  readonly malformed: boolean;
  readonly total: number;
  /** Tracked file on disk still equals the recorded copy (safe to refresh). */
  readonly pristine: number;
  /** Tracked file on disk diverges from the recorded copy (user edited it). */
  readonly modified: number;
  /** Tracked file is gone from disk (an update would restore it). */
  readonly missing: number;
  /** Slot recorded as foreign (installedSha256 === null) — never auto-managed. */
  readonly unmanaged: number;
}

/**
 * Inspect the ownership manifest against the current instance files — a pure
 * read used by `vortex doctor` to report whether the instance's framework
 * files are stock, user-edited, missing, or foreign. No template index needed
 * (it compares disk to the recorded `installedSha256`, not to a new template).
 */
export async function inspectOwnership(
  ctx: ModuleContext,
  templatesDir?: string | null,
): Promise<OwnershipDiagnosis> {
  let own = await readOwnershipManifest(ctx);
  if (!own) {
    // Distinguish a missing manifest from one that exists but won't parse, so
    // doctor can tell the user to restore/delete a corrupt file rather than
    // "there is no manifest".
    const malformed = existsSync(ownershipManifestPath(ctx));
    return { present: false, malformed, total: 0, pristine: 0, modified: 0, missing: 0, unmanaged: 0 };
  }
  // Migrate a pre-v2 (raw-byte hash) manifest in memory so EOL-only differences
  // are not reported as edits. Read-only by design: doctor never persists here
  // (that is `vortex doctor --repair-manifest`); the rewrite lands on the next
  // `vortex update`. Without a templates dir we cannot migrate — report as-is.
  if (templatesDir && own.schema === OWNERSHIP_SCHEMA_V1) {
    own = await migrateOwnershipToV2(own, ctx, templatesDir);
  }
  let pristine = 0;
  let modified = 0;
  let missing = 0;
  let unmanaged = 0;
  for (const e of own.files) {
    if (e.installedSha256 === null) { unmanaged++; continue; }
    const abs = join(ctx.repoRoot, e.path);
    if (!existsSync(abs)) { missing++; continue; }
    try {
      if ((await sha256File(abs)) === e.installedSha256) pristine++;
      else modified++;
    } catch {
      // Unreadable (locked/permissions) — can't confirm it's stock, so count
      // it conservatively as edited (an update will never auto-replace it).
      modified++;
    }
  }
  return { present: true, malformed: false, total: own.files.length, pristine, modified, missing, unmanaged };
}

/**
 * Adopt / repair the ownership manifest for an instance that lacks one (e.g.
 * created before the update lifecycle existed). Conservative by design: it does
 * NOTHING when a manifest already exists — rewriting could downgrade a tracked-
 * but-edited file to "foreign" and lose its update path — so a healthy instance
 * is never disturbed. Only a missing/unreadable manifest is (re)built from the
 * current on-disk state (diverged files recorded as foreign/null, never falsely
 * claimed pristine). `vortex update --templates-only` is the way to refresh once
 * a manifest exists.
 */
export async function repairOwnershipManifest(
  ctx: ModuleContext,
  templatesDir: string | null,
): Promise<{
  status: "created" | "already-present" | "recovered" | "unreadable" | "no-templates";
  path?: string;
  fileCount?: number;
  restoredFrom?: string;
  backupPath?: string;
}> {
  const mp = ownershipManifestPath(ctx);
  // Only ever CREATE when the manifest is genuinely absent. A file that exists
  // but won't parse is NOT silently rebuilt — rebuilding would reclassify a
  // tracked-but-edited file as foreign and lose its update path. Surface it
  // instead so the user restores from a backup or removes it deliberately.
  if (existsSync(mp)) {
    let existing = await readOwnershipManifest(ctx);
    if (existing) return { status: "already-present", path: mp, fileCount: existing.files.length };
    // The one unreadable case with clear evidence — merge-conflict marks — is
    // restored from git (backup first); anything else stays the user's call.
    const rec = await recoverConflictedOwnershipManifest(ctx, templatesDir).catch(() => null);
    existing = rec ? await readOwnershipManifest(ctx) : null;
    return existing
      ? { status: "recovered", path: mp, fileCount: existing.files.length, ...(rec ? { restoredFrom: rec.restoredFrom, backupPath: rec.backupPath } : {}) }
      : { status: "unreadable", path: mp };
  }
  const w = await writeOwnershipManifest(ctx, templatesDir); // null when no template index ships
  return w ? { status: "created", path: w.path, fileCount: w.fileCount } : { status: "no-templates" };
}

async function readOwnershipManifest(ctx: ModuleContext): Promise<OwnershipManifest | null> {
  const mp = ownershipManifestPath(ctx);
  if (!existsSync(mp)) return null;
  try {
    return parseOwnershipManifestText(await readFile(mp, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Recover an ownership manifest that a cross-machine git merge broke — the
 * file carries committed conflict markers, so it no
 * longer parses and `vortex update` would otherwise stop at "no-manifest"
 * forever. Acts ONLY on that evidence; any other unreadable manifest is left
 * for the user (rebuilding it from disk could mark edited files as foreign).
 *
 * A merge still in progress is left alone (the user may be mid-resolution).
 * Candidates come from git, in order: HEAD, then the file's recent history. A
 * candidate that parses and whose `baseVersion` matches the installed template
 * index is preferred; otherwise the first one that parses. Any parseable
 * candidate is safe to restore: the update plan still compares every tracked
 * file on disk against its recorded hash, so a stale entry can only produce a
 * `.new` beside an edited file, never overwrite one. The broken file is backed
 * up under `data/.vortex/backups/` first.
 */
export async function recoverConflictedOwnershipManifest(
  ctx: ModuleContext,
  templatesDir: string | null,
): Promise<{ restoredFrom: string; backupPath: string } | null> {
  const mp = ownershipManifestPath(ctx);
  if (!existsSync(mp)) return null;
  let text: string;
  try {
    text = await readFile(mp, "utf8");
  } catch {
    return null;
  }
  if (parseOwnershipManifestText(text)) return null; // healthy — nothing to recover
  const rel = ownershipManifestRelPath(ctx);
  const repoGit = (args: string[]): string =>
    execFileSync("git", args, {
      cwd: ctx.repoRoot,
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1" },
      stdio: ["ignore", "pipe", "ignore"],
    });
  if (!/^(<{7}|>{7})( |$)/m.test(text)) return null; // no conflict evidence — the user's call
  try {
    // A merge still in progress belongs to the user: picking a side here would
    // overwrite a partial resolution and leave the index unmerged. Only a
    // conflict that was already COMMITTED is recovered.
    if (repoGit(["ls-files", "-u", "--", rel]).trim()) return null;
    if (detectInterruptedGitOp(ctx.repoRoot)) return null; // merge / rebase / cherry-pick in progress
  } catch {
    return null; // not a git repo — no trustworthy source to recover from
  }

  const revs: string[] = ["HEAD"];
  try {
    for (const sha of repoGit(["log", "--format=%H", "-n", "20", "--", rel]).split(/\r?\n/)) {
      if (sha.trim()) revs.push(sha.trim());
    }
  } catch {
    // no history — the fixed candidates above still apply
  }
  const index = templatesDir ? await readTemplateIndex(templatesDir) : null;
  let chosen: { rev: string; text: string } | null = null;
  for (const rev of revs) {
    let candidate: string;
    try {
      candidate = repoGit(["show", `${rev}:${rel}`]);
    } catch {
      continue;
    }
    const parsed = parseOwnershipManifestText(candidate);
    if (!parsed) continue;
    if (!chosen) chosen = { rev, text: candidate };
    if (index && parsed.baseVersion === index.baseVersion) {
      chosen = { rev, text: candidate };
      break;
    }
  }
  if (!chosen) return null;

  const backupAbs = join(
    ctx.dataDir,
    ".vortex",
    "backups",
    `ownership-unreadable-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
  );
  await mkdir(dirname(backupAbs), { recursive: true });
  await copyFile(mp, backupAbs);
  await atomicWriteFile(mp, chosen.text);
  const label =
    chosen.rev === "HEAD" ? "the last commit"
    : `commit ${chosen.rev.slice(0, 8)}`;
  return { restoredFrom: label, backupPath: toPosix(relative(ctx.repoRoot, backupAbs)) };
}

function parseOwnershipManifestText(text: string): OwnershipManifest | null {
  try {
    const parsed = JSON.parse(text) as OwnershipManifest;
    if (!parsed || !Array.isArray(parsed.files)) return null;
    // Only known schemas are understood: v2 (current, EOL-normalized hashes) and
    // v1 (legacy raw-byte hashes, migrated in memory on read). An unknown/newer
    // schema (e.g. written by a future version) must NOT be assumed to be v2 —
    // treat it as unreadable so we degrade safely instead of rewriting it wrong.
    if (parsed.schema !== OWNERSHIP_SCHEMA && parsed.schema !== OWNERSHIP_SCHEMA_V1) return null;
    // Validate each entry's shape — a malformed entry (e.g. a null path) would
    // otherwise crash a later `join(repoRoot, e.path)`. Treat any malformation
    // as "unreadable" (return null) rather than as a healthy manifest.
    for (const e of parsed.files) {
      if (
        !e ||
        typeof e.templateId !== "string" ||
        typeof e.path !== "string" ||
        typeof e.sourceSha256 !== "string" ||
        (e.installedSha256 !== null && typeof e.installedSha256 !== "string")
      ) {
        return null;
      }
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Migrate a pre-v2 ownership manifest (raw-byte hashes) to v2 (EOL-normalized
 * hashes) IN MEMORY. v1 hashed raw bytes, so a Windows (CRLF) checkout stored a
 * CRLF hash; once we hash CONTENT (LF-normalized), those stored hashes no longer
 * match and every tracked file would look edited. We recover the true state from
 * the bytes themselves — without needing the (unavailable) old template bytes:
 *   - `srcUnchanged`: the CURRENT template reproduces the stored `sourceSha256`
 *     in some EOL form → upstream content did not change since the manifest.
 *   - `diskPristine`: the on-disk file reproduces the stored `installedSha256`
 *     in some EOL form → the user has not edited it since install.
 * The two v2 hashes are then chosen so the UNCHANGED plan logic — pristine ⟺
 * `curHash === installedSha256`, templateChanged ⟺ `newSource !== sourceSha256`
 * — classifies each file correctly (unchanged / replace / locally-modified /
 * conflict), even when this same release changed the template content.
 * `baseVersion` is preserved so the update report's fromVersion is intact; a
 * successful update advances it as usual. Pure — the caller persists.
 */
async function migrateOwnershipToV2(
  own: OwnershipManifest,
  ctx: ModuleContext,
  templatesDir: string,
): Promise<OwnershipManifest> {
  const index = await readTemplateIndex(templatesDir);
  const tmplAbsById = new Map<string, string>();
  if (index) {
    for (const idx of index.files) {
      if (templateDestRelPath(idx.path)) tmplAbsById.set(idx.templateId, join(templatesDir, idx.path));
    }
  }
  const files: OwnershipEntry[] = [];
  for (const e of own.files) {
    const tmplAbs = tmplAbsById.get(e.templateId);
    if (!tmplAbs || !existsSync(tmplAbs)) {
      files.push(e); // template no longer ships → handled as removed-upstream; hashes unused
      continue;
    }
    const tmplBuf = await readFile(tmplAbs);
    const normTemplate = sha256(tmplBuf);
    if (e.installedSha256 === null) {
      files.push({ ...e, sourceSha256: normTemplate }); // foreign slot stays foreign
      continue;
    }
    const srcUnchanged = matchesLegacyRawHash(e.sourceSha256, tmplBuf);
    const destAbs = join(ctx.repoRoot, e.path);
    let diskPristine = false;
    let normDisk: string | null = null;
    if (existsSync(destAbs)) {
      try {
        const diskBuf = await readFile(destAbs);
        normDisk = sha256(diskBuf);
        diskPristine = matchesLegacyRawHash(e.installedSha256, diskBuf);
      } catch {
        diskPristine = false; // unreadable → treat as edited (never auto-replaced)
      }
    }
    // Choose hashes so the existing plan classifies correctly:
    //   pristine + !templateChanged → unchanged ; pristine + templateChanged → replace
    //   !pristine + !templateChanged → locally-modified ; !pristine + templateChanged → conflict
    const installedSha256 = diskPristine && normDisk ? normDisk : normTemplate;
    // Pure v2: never carry a legacy raw hash forward. `normDisk` is null only when
    // the disk file is missing/unreadable — PLAN handles those via `restore` (or
    // aborts before comparing), so this fallback's value never drives a decision;
    // `normTemplate` keeps the persisted manifest in the normalized hash space.
    const sourceSha256 = srcUnchanged ? normTemplate : (normDisk ?? normTemplate);
    files.push({ templateId: e.templateId, path: e.path, sourceSha256, installedSha256 });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { schema: OWNERSHIP_SCHEMA, baseVersion: own.baseVersion, files };
}

/** A planned per-file operation (computed before any write so dry-run is free). */
interface PlannedOp {
  readonly action: UpdateFileAction;
  /** Shipped template to copy from (for replace/restore/install/conflict). */
  readonly shippedAbs?: string;
  readonly destAbs?: string;
  /** Manifest entry to record after this op (null ⇒ drop from manifest). */
  readonly entry: OwnershipEntry | null;
  /** Which family the template belongs to — guides are applied first, rules files last. */
  readonly family?: "guide" | "router" | "other";
  /** For a guide that is not the framework's version: why (see `GuideNotReady.reason`). */
  readonly guideReason?: "foreign" | "edited";
}

/**
 * `vortex update --templates-only` — refresh framework-owned templates from the
 * currently-installed package, hash-guarded so user edits are never lost. Two
 * phases: PLAN (all reads — safe in dry-run) then APPLY (writes, skipped in
 * dry-run), with the manifest written LAST and always reflecting real disk.
 */
export async function runTemplatesUpdate(
  ctx: ModuleContext,
  templatesDir: string | null,
  options: { dryRun?: boolean; adopt?: ReadonlySet<string> } = {},
): Promise<VortexUpdateResult> {
  const dryRun = options.dryRun ?? false;
  // Dest paths (repoRoot-relative, POSIX) the user explicitly asked to re-adopt:
  // force-refresh to the template and re-track, even if foreign/edited. Empty by
  // default — adoption only ever happens on an explicit `--adopt`.
  const adopt = options.adopt ?? new Set<string>();
  const base: Omit<VortexUpdateResult, "status" | "actions" | "summary" | "nextActions" | "guidesNotReady" | "legacyStock"> = {
    subcommand: "update",
    mode: "templates-only",
    dryRun,
  };

  let own = await readOwnershipManifest(ctx);
  // A manifest broken by a cross-machine merge (conflict markers) is restored
  // from git before planning, so the update is not stuck on "no-manifest".
  const recoveryNotes: string[] = [];
  if (!own && !dryRun) {
    try {
      const rec = await recoverConflictedOwnershipManifest(ctx, templatesDir);
      if (rec) {
        own = await readOwnershipManifest(ctx);
        recoveryNotes.push(
          `The ownership manifest had merge-conflict marks and could not be read — restored it from ${rec.restoredFrom} (the broken copy is saved at ${rec.backupPath}).`,
        );
      }
    } catch {
      // best-effort — fall through to the no-manifest report below
    }
  }
  if (!own) {
    const unreadable = existsSync(ownershipManifestPath(ctx));
    return {
      ...base,
      status: "no-manifest",
      actions: [],
      summary: emptySummary(),
      guidesNotReady: [],
      legacyStock: [],
      nextActions: unreadable
        ? [
            "The ownership manifest (data/.vortex/ownership.json) exists but cannot be read, and no clean copy could be recovered from git automatically.",
            "Restore it from a backup or from git history, or delete it and run `vortex doctor --repair-manifest` to rebuild it from your current files.",
          ]
        : [
            "This instance has no ownership manifest (data/.vortex/ownership.json).",
            "Run `npx vortex init` to write one (non-destructive — it reconciles against your current files).",
          ],
    };
  }

  const index = templatesDir ? await readTemplateIndex(templatesDir) : null;
  if (!index || !templatesDir) {
    return {
      ...base,
      status: "no-templates",
      actions: [],
      summary: emptySummary(),
      guidesNotReady: [],
      legacyStock: [],
      nextActions: [
        "No shipped template index found — the installed @vortex-os/base may be incomplete.",
        "Reinstall the package (`npm i @vortex-os/base`) and retry.",
      ],
    };
  }

  // Migrate a pre-v2 (raw-byte hash) manifest to EOL-normalized hashing in
  // memory before planning, so a CRLF checkout is not misread as edited. The
  // migrated manifest is persisted by the manifest-LAST write below (only when
  // !dryRun) — `migratedFromLegacy` forces that write even if entries are equal.
  const migratedFromLegacy = own.schema === OWNERSHIP_SCHEMA_V1;
  if (migratedFromLegacy) own = await migrateOwnershipToV2(own, ctx, templatesDir);

  const fromVersion = own.baseVersion;
  const toVersion = index.baseVersion;
  const ownByTemplateId = new Map(own.files.map((e) => [e.templateId, e]));
  const seenTemplateIds = new Set<string>();
  const seenDest = new Set<string>();
  // `--adopt` bookkeeping: which named paths matched a real slot (so the rest are
  // reported as unknown), and which were refused because they are user-owned config.
  const adoptMatched = new Set<string>();
  const adoptRefusedConfig: string[] = [];

  const history = await readTemplateHistory(templatesDir);

  // ── PLAN ──
  const ops: PlannedOp[] = [];
  const plan = (op: PlannedOp): void => {
    ops.push(op);
  };
  for (const idx of index.files) {
    const destRel = templateDestRelPath(idx.path);
    if (!destRel) continue;
    if (seenDest.has(destRel)) continue; // malformed index: two entries → one dest
    seenDest.add(destRel);
    seenTemplateIds.add(idx.templateId);
    const shippedAbs = join(templatesDir, idx.path);
    if (!existsSync(shippedAbs)) continue;
    const newSource = await sha256File(shippedAbs);

    const destAbs = join(ctx.repoRoot, destRel);
    assertUnderRoot(ctx.repoRoot, destAbs);
    const path = toPosix(destRel);
    const templateId = idx.templateId;
    // `exists` is "something occupies the slot"; `curHash` stays null when it
    // cannot be read as a file (a link to nowhere) — never equal to any template,
    // so every branch below treats it as content of the user's own.
    const exists = slotOccupied(destAbs);
    const curHash = existsSync(destAbs) ? await sha256File(destAbs) : null;
    const prior = ownByTemplateId.get(templateId);
    const family: PlannedOp["family"] = isGuideTemplate(idx.path) ? "guide" : isRouterTemplate(idx.path) ? "router" : "other";
    const push = (op: Omit<PlannedOp, "family">): void => plan({ ...op, family });
    // A file with no record that is byte-for-byte an earlier shipped version.
    // Config is the user's settings file — never offered for adoption.
    const legacyStock =
      exists && curHash !== null && curHash !== newSource && !isConfigTemplate(idx.path) && (history.get(templateId)?.has(curHash) ?? false);
    const stockNote = legacyStock ? " (an unmodified copy of an earlier framework version — `--adopt` refreshes it)" : "";
    const newFilePath = toPosix(relative(ctx.repoRoot, destAbs + ".new"));
    // Guides keep one invariant: the slot holds the framework's version, or
    // `<file>.new` beside it does — so the procedure is always readable.
    const dotNewCurrent = async (): Promise<boolean> => {
      try {
        return existsSync(destAbs + ".new") && (await sha256File(destAbs + ".new")) === newSource;
      } catch {
        return false;
      }
    };

    // Explicit `--adopt <path>`: the user chose to force this file back to the
    // shipped template and re-track it, whatever its current state (foreign,
    // edited, or conflicted). Config is user-owned (adoption would wipe live
    // settings) — refuse and fall through to the file's normal (no-write) branch.
    if (adopt.has(path)) {
      adoptMatched.add(path);
      if (!idx.path.startsWith("config/")) {
        if (exists && curHash === newSource) {
          // Already identical to the template — nothing to overwrite; just track.
          push({
            action: { path, templateId, action: "unchanged", detail: "already matches the template — re-tracked" },
            entry: { templateId, path, sourceSha256: newSource, installedSha256: newSource },
          });
        } else {
          push({
            action: { path, templateId, action: "adopt", detail: "re-adopted to the template — your version is backed up" },
            shippedAbs,
            destAbs,
            entry: { templateId, path, sourceSha256: newSource, installedSha256: newSource },
          });
        }
        continue;
      }
      adoptRefusedConfig.push(path); // user-owned config — never adopt; fall through
    }

    // New framework file in this version (no prior manifest entry).
    if (!prior) {
      if (!exists) {
        push({
          action: { path, templateId, action: "install", detail: "new framework file — written" },
          shippedAbs,
          destAbs,
          entry: { templateId, path, sourceSha256: newSource, installedSha256: newSource },
        });
      } else if (curHash === newSource) {
        push({
          action: { path, templateId, action: "unchanged" },
          entry: { templateId, path, sourceSha256: newSource, installedSha256: newSource },
        });
      } else {
        // A foreign file already sits in a newly-shipped slot — never clobber.
        push({
          action: {
            path,
            templateId,
            action: "conflict",
            detail: "a file already exists in a newly-shipped slot — wrote .new" + stockNote,
            newFilePath,
            ...(legacyStock ? { legacyStock: true } : {}),
          },
          shippedAbs,
          destAbs,
          entry: { templateId, path, sourceSha256: newSource, installedSha256: null },
          guideReason: "foreign",
        });
      }
      continue;
    }

    // Foreign slot — on-disk diverges from the template (installedSha256===null).
    // Never auto-OVERWRITTEN (would clobber a user-owned file). But if the file is
    // now byte-identical to the template, there is nothing to lose by tracking it,
    // so re-adopt it automatically (mirrors buildOwnershipManifest's pristine
    // detection) — this rescues a file the user manually brought back in line,
    // which the old `=== null` short-circuit stranded from updates forever.
    if (prior.installedSha256 === null) {
      if (exists && curHash === newSource) {
        push({
          action: { path, templateId, action: "unchanged", detail: "matches the template — re-tracked" },
          entry: { templateId, path, sourceSha256: newSource, installedSha256: newSource },
        });
        continue;
      }
      if (!exists) {
        // Recorded as "not ours", yet nothing is on disk (a copy that failed at
        // init, or a manifest rebuilt while the file was missing): there is
        // nothing to protect, so install it instead of stranding the slot.
        push({
          action: { path, templateId, action: "install", detail: "framework file was never installed here — written" },
          shippedAbs,
          destAbs,
          entry: { templateId, path, sourceSha256: newSource, installedSha256: newSource },
        });
        continue;
      }
      if (family === "guide" && !(await dotNewCurrent())) {
        // Your file stays; the framework's version of the procedure is parked
        // beside it (and refreshed here whenever the template moves).
        push({
          action: {
            path,
            templateId,
            action: "conflict",
            detail: "a file of your own is in this guide's place — framework version written to .new; your file is untouched" + stockNote,
            newFilePath,
            ...(legacyStock ? { legacyStock: true } : {}),
          },
          shippedAbs,
          destAbs,
          entry: { ...prior, sourceSha256: newSource },
          guideReason: "foreign",
        });
        continue;
      }
      push({
        action: {
          path,
          templateId,
          action: "unmanaged",
          detail:
            (family === "guide"
              ? "a file of your own is in this guide's place — left untouched; the framework version is beside it as .new"
              : "on-disk file diverges from the template — left untouched") + stockNote,
          ...(legacyStock ? { legacyStock: true } : {}),
        },
        entry: { ...prior, sourceSha256: newSource },
        ...(family === "guide" ? { guideReason: "foreign" as const } : {}),
      });
      continue;
    }

    // Tracked file that has gone missing → restore it (nothing to clobber).
    if (!exists) {
      push({
        action: { path, templateId, action: "restore", detail: "framework file was missing — restored" },
        shippedAbs,
        destAbs,
        entry: { templateId, path, sourceSha256: newSource, installedSha256: newSource },
      });
      continue;
    }

    // Already the current template (e.g. the user copied `<file>.new` over
    // it): nothing to lose and nothing to merge — track it as stock again.
    if (curHash === newSource) {
      push({
        action: { path, templateId, action: "unchanged" },
        entry: { templateId, path, sourceSha256: newSource, installedSha256: newSource },
      });
      continue;
    }

    const pristine = curHash === prior.installedSha256;
    const templateChanged = newSource !== prior.sourceSha256;

    if (pristine) {
      // Still exactly what vortex installed, and (by the check above) not the
      // current template: refresh it. Deliberately NOT gated on `templateChanged`:
      // an earlier conflict already advanced the recorded source hash, so a file
      // the user edited and then put back would look "untouched, template
      // unchanged" while still holding the OLD version.
      push({
        action: { path, templateId, action: "replace", detail: `${fromVersion} → ${toVersion}` },
        shippedAbs,
        destAbs,
        entry: { templateId, path, sourceSha256: newSource, installedSha256: newSource },
      });
    } else {
      // User edited the file since install.
      if (!templateChanged && family === "guide" && !(await dotNewCurrent())) {
        push({
          action: {
            path,
            templateId,
            action: "conflict",
            detail: "you edited this guide — framework version written to .new; your file is untouched",
            newFilePath,
          },
          shippedAbs,
          destAbs,
          entry: { ...prior, sourceSha256: newSource },
          guideReason: "edited",
        });
      } else if (!templateChanged) {
        push({
          action: { path, templateId, action: "locally-modified", detail: "you edited this; template unchanged — left as-is" },
          entry: { ...prior, sourceSha256: newSource },
          ...(family === "guide" ? { guideReason: "edited" as const } : {}),
        });
      } else {
        push({
          action: {
            path,
            templateId,
            action: "conflict",
            detail: "you edited this and the template changed — wrote .new; your file is untouched",
            newFilePath,
          },
          shippedAbs,
          destAbs,
          // installedSha256 stays the prior value: the user's file is unchanged.
          entry: { templateId, path, sourceSha256: newSource, installedSha256: prior.installedSha256 },
          guideReason: "edited",
        });
      }
    }
  }

  // Orphans: tracked entries whose template is no longer shipped. Keep the file
  // (it may hold user content), drop it from the manifest, report it.
  const orphanOps: PlannedOp[] = [];
  for (const e of own.files) {
    if (seenTemplateIds.has(e.templateId)) continue;
    orphanOps.push({
      action: { path: e.path, templateId: e.templateId, action: "removed-upstream", detail: "no longer shipped — file kept, untracked" },
      entry: null,
    });
  }

  const allOps = [...ops, ...orphanOps];

  // ── APPLY (skipped entirely in dry-run) ──
  // Each op is applied under its own try/catch and the manifest entry recorded
  // reflects the ACTUAL post-state on disk — so even a mid-run failure leaves
  // the manifest agreeing with disk, never a stale claim that turns an already-
  // applied file into a phantom conflict next run.
  const appliedActions: UpdateFileAction[] = [];
  const finalEntries: OwnershipEntry[] = [];
  const backupRoot = newBackupRoot(ctx);
  let applyError = false;

  // Write `<dest>.new` without clobbering a different `.new` already there (it is
  // backed up first; an identical one is skipped). Returns that backup's path.
  const writeDotNew = (destAbs: string, content: string): Promise<string | undefined> => parkDotNew(ctx, backupRoot, destAbs, content);

  const applyOp = async (op: PlannedOp): Promise<{ action: UpdateFileAction; entry: OwnershipEntry | null }> => {
    let action = op.action;
    let entry = op.entry; // the state to record (default: no-write outcome)
    if (!dryRun && op.shippedAbs && op.destAbs) {
      const destAbs = op.destAbs;
      try {
        const content = await readFile(op.shippedAbs, "utf8");
        const newSource = op.entry ? op.entry.sourceSha256 : sha256(content);
        if (action.action === "replace") {
          const prior = ownByTemplateId.get(action.templateId);
          if (!slotOccupied(destAbs)) {
            // Vanished since planning — nothing to clobber; just write it.
            await mkdir(dirname(destAbs), { recursive: true });
            await atomicWriteFile(destAbs, content);
          } else if (existsSync(destAbs) && (await sha256File(destAbs)) === (prior?.installedSha256 ?? null)) {
            // Re-checked still pristine → safe to back up and replace.
            const backupAbs = join(backupRoot, action.path);
            await mkdir(dirname(backupAbs), { recursive: true });
            await copyFile(destAbs, backupAbs);
            await atomicWriteFile(destAbs, content);
            action = { ...action, backupPath: toPosix(relative(ctx.repoRoot, backupAbs)) };
          } else {
            // Changed since planning — do NOT overwrite the user's edit; park
            // the new template at `.new` (same outcome as a planned conflict).
            const backupPath = await writeDotNew(destAbs, content);
            action = {
              path: action.path,
              templateId: action.templateId,
              action: "conflict",
              detail: "file changed since planning — wrote .new instead of overwriting",
              newFilePath: toPosix(relative(ctx.repoRoot, destAbs + ".new")),
              ...(backupPath ? { backupPath } : {}),
            };
            entry = { templateId: action.templateId, path: action.path, sourceSha256: newSource, installedSha256: prior?.installedSha256 ?? null };
          }
        } else if (action.action === "restore" || action.action === "install") {
          // Re-check at write time: if the absent target reappeared and now
          // differs, park the template at `.new` rather than clobber it.
          let sameAsTemplate = false;
          if (existsSync(destAbs)) sameAsTemplate = (await sha256File(destAbs)) === newSource;
          if (slotOccupied(destAbs) && !sameAsTemplate) {
            const backupPath = await writeDotNew(destAbs, content);
            action = {
              path: action.path,
              templateId: action.templateId,
              action: "conflict",
              detail: "target appeared since planning — wrote .new instead of overwriting",
              newFilePath: toPosix(relative(ctx.repoRoot, destAbs + ".new")),
              ...(backupPath ? { backupPath } : {}),
            };
            entry = { templateId: action.templateId, path: action.path, sourceSha256: newSource, installedSha256: null };
          } else {
            await mkdir(dirname(destAbs), { recursive: true });
            await atomicWriteFile(destAbs, content);
          }
        } else if (action.action === "conflict") {
          await mkdir(dirname(destAbs), { recursive: true });
          const backupPath = await writeDotNew(destAbs, content);
          if (backupPath) action = { ...action, backupPath };
        } else if (action.action === "adopt") {
          // Explicit re-adopt: back up whatever the user has on disk, then
          // overwrite with the template. No divert-to-`.new` — the user asked for
          // the template. (The entry already records installedSha256 = newSource.)
          if (existsSync(destAbs)) {
            const backupAbs = join(backupRoot, action.path);
            await mkdir(dirname(backupAbs), { recursive: true });
            await copyFile(destAbs, backupAbs);
            action = { ...action, backupPath: toPosix(relative(ctx.repoRoot, backupAbs)) };
          }
          await mkdir(dirname(destAbs), { recursive: true });
          await atomicWriteFile(destAbs, content);
        }
      } catch (e) {
        action = { ...action, error: (e as Error).message };
        // Record the PRIOR entry (or null when there is none) so the manifest
        // stays truthful AND the failed op is retried next run. The dest was
        // never destructively changed (replace is atomic and aborted; restore/
        // install never wrote; conflict only touched `.new`). Falling back to
        // prior keeps `sourceSha256` un-advanced, so a failed conflict/replace
        // is still detected as a pending change and retried rather than being
        // silently dropped (a fresh install with no prior → null → re-planned).
        entry = ownByTemplateId.get(action.templateId) ?? null;
      }
    }
    return { action, entry };
  };

  // Order matters for one reason: the rules files (`routers/*`) point into the
  // guides, so a rules file only moves to a newer version once EVERY guide is
  // the framework's own. Guides are therefore applied first, and the rules
  // files last, when the outcome of the guides is known. Results are reported
  // in plan order.
  const results: ({ action: UpdateFileAction; entry: OwnershipEntry | null } | undefined)[] = new Array(allOps.length);
  const indexesOf = (pred: (op: PlannedOp) => boolean): number[] =>
    allOps.map((op, i) => (pred(op) ? i : -1)).filter((i) => i >= 0);
  for (const i of indexesOf((op) => op.family === "guide")) results[i] = await applyOp(allOps[i]!);

  // A guide is the framework's own after: unchanged / replace / restore /
  // install / adopt without an error. Anything else — a file of the user's in
  // its place, an edited guide, a failed write — leaves it not ready.
  const READY_OUTCOMES: ReadonlySet<UpdateFileActionKind> = new Set(["unchanged", "replace", "restore", "install", "adopt"]);
  const guidesNotReady: GuideNotReady[] = [];
  for (let i = 0; i < allOps.length; i++) {
    const op = allOps[i]!;
    const r = results[i];
    if (op.family !== "guide" || !r) continue;
    if (!r.action.error && READY_OUTCOMES.has(r.action.action)) continue;
    const newAbs = op.destAbs ? op.destAbs + ".new" : join(ctx.repoRoot, r.action.path) + ".new";
    let frameworkCopy: string | null = null;
    try {
      // The planned new source — not the recorded one: after a failed write the
      // record falls back to the previous version, and an OLD `.new` must not be
      // offered as the current framework copy.
      const wanted = op.entry?.sourceSha256 ?? r.entry?.sourceSha256;
      if (wanted && existsSync(newAbs) && (await sha256File(newAbs)) === wanted) {
        frameworkCopy = toPosix(relative(ctx.repoRoot, newAbs));
      }
    } catch {
      // unreadable .new — reported as missing
    }
    guidesNotReady.push({
      path: r.action.path,
      frameworkCopy,
      reason: r.action.error ? "failed" : (op.guideReason ?? "foreign"),
    });
  }

  for (const i of indexesOf((op) => op.family !== "guide" && op.family !== "router")) results[i] = await applyOp(allOps[i]!);

  for (const i of indexesOf((op) => op.family === "router")) {
    const op = allOps[i]!;
    // Only a REFRESH is held: a missing rules file is still written (there is
    // no older one to keep), and `--adopt` is the user's explicit choice.
    if (guidesNotReady.length > 0 && op.action.action === "replace") {
      results[i] = {
        action: {
          path: op.action.path,
          templateId: op.action.templateId,
          action: "held",
          detail: `kept at its current version — ${guidesNotReady.length} guide(s) under .agent/guides/ are not the framework's version yet`,
        },
        // The prior entry, un-advanced: the refresh is planned again next run.
        entry: ownByTemplateId.get(op.action.templateId) ?? null,
      };
      continue;
    }
    results[i] = await applyOp(op);
  }

  for (const r of results) {
    if (!r) continue;
    if (r.action.error) applyError = true;
    appliedActions.push(r.action);
    if (r.entry) finalEntries.push(r.entry);
  }

  // ── Manifest LAST — reflects real disk state; written only when it changed ──
  // Dedup by destination path (keep last) so a malformed index can't produce a
  // manifest with duplicate paths.
  const byPath = new Map<string, OwnershipEntry>();
  for (const e of finalEntries) byPath.set(e.path, e);
  const newEntries = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  const priorSorted = [...own.files].sort((a, b) => a.path.localeCompare(b.path));
  const entriesChanged = JSON.stringify(newEntries) !== JSON.stringify(priorSorted);
  // On a partial failure keep the recorded baseVersion (still mid-migration);
  // only advance it when the whole reconcile to the shipped version succeeded.
  const summary = summarize(appliedActions);
  // …and the same when a rules file was held back: the instance is not fully at
  // the shipped version until the guides are resolved and the refresh lands.
  const newBaseVersion = applyError || summary.held > 0 ? fromVersion : toVersion;
  if (!dryRun && (entriesChanged || newBaseVersion !== fromVersion || migratedFromLegacy)) {
    const manifest: OwnershipManifest = {
      schema: OWNERSHIP_SCHEMA,
      baseVersion: newBaseVersion,
      files: newEntries,
    };
    await mkdir(join(ctx.dataDir, ".vortex"), { recursive: true });
    await atomicWriteFile(ownershipManifestPath(ctx), JSON.stringify(manifest, null, 2) + "\n");
  }

  const changes = summary.replaced + summary.restored + summary.installed + summary.adopted;
  const status: VortexUpdateResult["status"] = dryRun
    ? "dry-run"
    : summary.conflicts > 0 || summary.held > 0
      ? "conflicts"
      : changes > 0
        ? "updated"
        : "ok";

  return {
    ...base,
    status,
    fromVersion,
    toVersion,
    actions: appliedActions,
    summary,
    guidesNotReady,
    legacyStock: appliedActions.filter((a) => a.legacyStock).map((a) => a.path),
    nextActions: [
      ...recoveryNotes,
      ...buildNextActions(
        status,
        summary,
        appliedActions,
        dryRun,
        fromVersion,
        toVersion,
        {
          adoptRefusedConfig,
          adoptUnknown: [...adopt].filter((p) => !adoptMatched.has(p)),
        },
        guidesNotReady,
      ),
    ],
  };
}

function emptySummary(): VortexUpdateResult["summary"] {
  return { replaced: 0, restored: 0, installed: 0, conflicts: 0, unchanged: 0, unmanaged: 0, adopted: 0, locallyModified: 0, removedUpstream: 0, held: 0, errors: 0 };
}

function summarize(actions: readonly UpdateFileAction[]): VortexUpdateResult["summary"] {
  const s = {
    replaced: 0, restored: 0, installed: 0, conflicts: 0,
    unchanged: 0, unmanaged: 0, adopted: 0, locallyModified: 0, removedUpstream: 0, held: 0, errors: 0,
  };
  for (const a of actions) {
    // An errored apply did NOT change the file destructively — count it as an
    // error, not as the success it was planned to be.
    if (a.error) { s.errors++; continue; }
    if (a.action === "replace") s.replaced++;
    else if (a.action === "restore") s.restored++;
    else if (a.action === "install") s.installed++;
    else if (a.action === "conflict") s.conflicts++;
    else if (a.action === "unchanged") s.unchanged++;
    else if (a.action === "unmanaged") s.unmanaged++;
    else if (a.action === "adopt") s.adopted++;
    else if (a.action === "locally-modified") s.locallyModified++;
    else if (a.action === "removed-upstream") s.removedUpstream++;
    else if (a.action === "held") s.held++;
  }
  return s;
}

function buildNextActions(
  status: VortexUpdateResult["status"],
  summary: VortexUpdateResult["summary"],
  actions: readonly UpdateFileAction[],
  dryRun: boolean,
  fromVersion: string,
  toVersion: string,
  adopt: { adoptRefusedConfig: readonly string[]; adoptUnknown: readonly string[] } = {
    adoptRefusedConfig: [],
    adoptUnknown: [],
  },
  guidesNotReady: readonly GuideNotReady[] = [],
): string[] {
  const out: string[] = [];
  if (dryRun) {
    const changes = summary.replaced + summary.restored + summary.installed + summary.adopted;
    out.push(
      changes + summary.conflicts + summary.held === 0
        ? `Dry run: templates already current (base ${toVersion}). Nothing would change.`
        : `Dry run (base ${fromVersion} → ${toVersion}): would update ${changes}, conflict ${summary.conflicts}${summary.held > 0 ? `, keep ${summary.held} rules file(s) at their current version` : ""}. Re-run without --dry-run to apply.`,
    );
  } else if (status === "ok") {
    out.push(`Templates already current (base ${toVersion}). Nothing to do.`);
  } else if (status === "updated") {
    const n = summary.replaced + summary.restored + summary.installed + summary.adopted;
    out.push(
      summary.errors > 0
        ? `Refreshed ${n} framework file(s); ${summary.errors} could not be applied — base stays ${fromVersion} until those resolve. Backups under data/.vortex/backups/.`
        : `Refreshed ${n} framework file(s) to base ${toVersion}. Backups under data/.vortex/backups/.`,
    );
  } else if (status === "conflicts") {
    out.push(
      summary.conflicts > 0
        ? `Updated what was safe; ${summary.conflicts} file(s) you edited were left untouched — the new template is alongside as \`<file>.new\`.`
        : "Updated what was safe; the rules files were kept at their current version (see below).",
    );
    for (const a of actions) {
      if (a.action === "conflict" && a.newFilePath && !a.error) out.push(`  conflict: ${a.path} — review ${a.newFilePath} and merge by hand.`);
    }
  }
  if (summary.adopted > 0) {
    out.push(
      dryRun
        ? `Would re-adopt ${summary.adopted} file(s) to the template (your versions would be backed up). Re-run without --dry-run to apply.`
        : `Re-adopted ${summary.adopted} file(s) to the template — your prior versions are backed up under data/.vortex/backups/.`,
    );
  }
  if (summary.errors > 0) {
    out.push(`⚠️ ${summary.errors} file(s) could not be applied (left unchanged) — see the per-file \`error\`. Re-run after resolving; your files are intact.`);
  }
  // Divergent foreign files split into two kinds with different remedies: framework
  // files the user can re-adopt to the template, and user-owned config that is
  // intentionally never updated (new options fall back to defaults instead).
  // The guides, and the rules files that wait for them.
  if (guidesNotReady.length > 0) {
    const held = actions.filter((a) => a.action === "held").map((a) => a.path);
    out.push(
      `${guidesNotReady.length} guide(s) under .agent/guides/ are not the framework's version — your files were left untouched:`,
    );
    for (const g of guidesNotReady) {
      const why = g.reason === "failed" ? "could not be written" : g.reason === "edited" ? "you edited it" : "a file of your own is in its place";
      out.push(`  guide: ${g.path} — ${why}${g.frameworkCopy ? `; the framework's version is ${g.frameworkCopy}` : dryRun ? "" : "; its framework version could not be placed beside it"}`);
    }
    if (held.length > 0) {
      out.push(
        `Because the rules files point into the guides, ${held.join(", ")} ${held.length === 1 ? "was" : "were"} ${dryRun ? "would be " : ""}kept at ${held.length === 1 ? "its" : "their"} current version (still complete) instead of being refreshed.`,
      );
    }
    out.push(
      "To finish: for each guide, take the framework's version with `vortex update --adopt <path>` (yours is backed up first; keep a procedure of your own under data/_guides/ instead), then run `vortex update` again.",
    );
  }
  // Files with no record that are unmodified copies of an earlier version: recognized, never replaced unasked.
  const stock = actions.filter((a) => a.legacyStock);
  if (stock.length > 0) {
    out.push(
      `${stock.length} file(s) are unmodified copies of an EARLIER framework version, but this instance has no record that vortex installed them, so they are not refreshed automatically. Ask the user once; to refresh them (each is backed up first): \`vortex update ${stock.map((a) => `--adopt ${a.path}`).join(" ")}\``,
    );
  }
  // User-owned means the settings file (`config/*`), not everything under
  // `.agent/` — the guides live there too and ARE framework files.
  const unmanaged = actions.filter((a) => a.action === "unmanaged" && !a.legacyStock);
  const adoptable = unmanaged.filter((a) => !isConfigTemplate(a.templateId) && !isGuideTemplate(a.templateId));
  const userOwned = unmanaged.filter((a) => isConfigTemplate(a.templateId));
  if (adoptable.length > 0) {
    out.push(
      `${adoptable.length} framework file(s) diverge from the template and are NOT getting updates — run \`vortex update --adopt <path>\` to refresh one to the template (your version is backed up first):`,
    );
    for (const a of adoptable) out.push(`  diverged: ${a.path}`);
  }
  if (userOwned.length > 0) {
    out.push(`${userOwned.length} user-owned file(s) (your settings) are intentionally not updated — new options fall back to defaults.`);
  }
  for (const p of adopt.adoptRefusedConfig) {
    out.push(`--adopt ${p}: refused — that is your settings file; adopting would wipe your settings, and new options already fall back to defaults.`);
  }
  for (const p of adopt.adoptUnknown) {
    out.push(`--adopt ${p}: not a framework-managed file — nothing to adopt.`);
  }
  if (summary.locallyModified > 0) out.push(`${summary.locallyModified} file(s) you edited are unchanged upstream — kept as-is.`);
  return out;
}
