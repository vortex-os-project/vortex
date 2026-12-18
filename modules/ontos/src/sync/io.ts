/**
 * Extraction sync — file I/O: exclusive-create writers (§15.3), the reader that loads and
 * verifies every artifact / verdict file (§7 step 1), symlink-safe path resolution (§17),
 * and the input ledger that lets a reconcile re-verify, before commit, that nothing it read
 * changed mid-run (§15.4).
 */

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { canonicalJson, isAbsolutePathValue, isDataKey, normalizeSharedPaths, toDataKey } from "./canonical.js";
import { artifactIdFor, eventIdFor, validateArtifact, validateVerdict } from "./validate.js";
import type { ExtractionArtifact, SyncDiagnostic, VerdictEvent } from "./types.js";

/** `data/ontos/sync` — git-synced, write-once files. */
export function syncRoot(dataDir: string): string {
  return join(dataDir, "ontos", "sync");
}
/** `data/ontos/local` — durable, machine-local, never synced (gitignored by the instance). */
export function localRoot(dataDir: string): string {
  return join(dataDir, "ontos", "local");
}

/**
 * Create `data/ontos/local/` (symlink-safe) and make it SELF-IGNORING: a `.gitignore` holding
 * `*` inside it keeps every machine-local file out of git in any instance, without depending on
 * the instance's own top-level `.gitignore` (base ships no managed template for it). Idempotent.
 */
export function ensureLocalRoot(dataDir: string): string {
  const root = localRoot(dataDir);
  ensureDirNoSymlink(dataDir, root);
  const gi = join(root, ".gitignore");
  try {
    assertNoEntryAt(gi);
    writeFileSync(gi, "# machine-local ontos sync state — never synced (design §10)\n*\n", { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  return root;
}

function monthDir(root: string, kind: "extract" | "verdict", at: string): string {
  return join(root, kind, at.slice(0, 4), at.slice(5, 7));
}

// ── symlinks / containment (§17) ─────────────────────────────────────────────

/** Components of `target` below `dataDir` (empty when target === dataDir; null when outside). */
function componentsBelow(dataDir: string, target: string): string[] | null {
  const rel = relative(dataDir, target);
  if (rel === "") return [];
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.split(sep).filter(Boolean);
}

/**
 * True when any EXISTING component from `dataDir` (exclusive) down to `target` (inclusive)
 * is a symlink or junction (lstat — junctions report as symbolic links on Windows), or when
 * `target` is not below `dataDir` at all.
 */
export function hasSymlinkInChain(dataDir: string, target: string): boolean {
  const parts = componentsBelow(dataDir, target);
  if (parts === null) return true;
  let cur = dataDir;
  for (const p of parts) {
    cur = join(cur, p);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return false; // the rest does not exist yet
    }
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

/**
 * Throw `EEXIST` when anything — a dangling symlink or junction included — is at `path`. Call it
 * right before an exclusive create (`wx`) of a predictable name: on Windows `wx` FOLLOWS a
 * dangling link and creates the file at its target, outside the intended directory (POSIX
 * refuses). Copy of `assertNoEntryAt` in @vortex-os/core (core/src/safe-fs.ts) — this package
 * cannot depend on core; keep the two in step.
 */
export function assertNoEntryAt(path: string): void {
  try {
    lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  const err = new Error(`EEXIST: file already exists, '${path}'`) as NodeJS.ErrnoException;
  err.code = "EEXIST";
  err.path = path;
  throw err;
}

/**
 * Writer side (§17): create `dir` under `dataDir` one component at a time, refusing if any
 * component is a symlink/junction or a non-directory — a write can never escape the root.
 * A junction swapped in between this check and the write is NOT defended: that needs a local
 * attacker with write access to the data dir, which is outside the §0 threat model.
 */
export function ensureDirNoSymlink(dataDir: string, dir: string): void {
  const parts = componentsBelow(dataDir, dir);
  if (parts === null) throw new Error(`refusing to write outside the data dir: ${dir}`);
  let cur = dataDir;
  for (const p of parts) {
    cur = join(cur, p);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      try {
        mkdirSync(cur);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      st = lstatSync(cur);
    }
    if (st.isSymbolicLink()) throw new Error(`refusing to write through a symlink/junction: ${cur}`);
    if (!st.isDirectory()) throw new Error(`refusing to write: not a directory: ${cur}`);
  }
}

/**
 * Reader side (§17): this machine's absolute path for a data key, or null when the key is
 * malformed, the file is absent, any component is a symlink/junction (so key resolution
 * agrees with the directory walkers, which never follow links), or its realpath escapes
 * `realpath(dataDir)`. Null = "source absent".
 */
export function resolveSourcePath(dataDir: string, key: string): string | null {
  if (!isDataKey(key)) return null;
  const path = join(dataDir, ...key.split("/"));
  if (hasSymlinkInChain(dataDir, path)) return null;
  try {
    const real = realpathSync(path);
    const root = realpathSync(dataDir);
    const parts = componentsBelow(root, real);
    if (parts === null || parts.length === 0) return null;
    return path;
  } catch {
    return null;
  }
}

// ── exclusive create ─────────────────────────────────────────────────────────

export interface ExclusiveOptions {
  /** Test seam: the hard-link primitive (default `fs.linkSync`). */
  readonly link?: (existingPath: string, newPath: string) => void;
  /** Test seam: the write primitive (default `fs.writeSync` with buffer/offset/length). */
  readonly write?: (fd: number, buf: Buffer, off: number, len: number) => number;
}

/**
 * Create `path` with `bytes`, NEVER replacing an existing file (§15.3). The payload is first
 * written COMPLETELY to a temp file in the same directory and fsynced; it is then hard-linked
 * into place, which fails with EEXIST instead of replacing. So the final name only ever
 * appears with complete bytes — no partial final file can exist. An existing file with
 * IDENTICAL bytes is a no-op (content-addressed); different bytes throw. There is
 * deliberately NO fallback: a filesystem without hard links is refused outright.
 */
export function writeExclusive(path: string, bytes: string, opts: ExclusiveOptions = {}): { created: boolean } {
  const link = opts.link ?? linkSync;
  const write = opts.write ?? ((fd: number, buf: Buffer, off: number, len: number) => writeSync(fd, buf, off, len));
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx");
  try {
    // writeSync may write fewer bytes than asked: loop until the whole buffer is on disk, and
    // never link a file that is not complete (a short write would publish a corrupt
    // write-once file that no later write could replace — Codex impl-review R4).
    const buf = Buffer.from(bytes, "utf8");
    let off = 0;
    while (off < buf.length) {
      const n = write(fd, buf, off, buf.length - off);
      if (n <= 0) throw new Error(`short write to ${tmp}: wrote ${off} of ${buf.length} bytes`);
      off += n;
    }
    fsyncSync(fd);
  } catch (e) {
    try {
      closeSync(fd);
    } catch {
      /* already closed — still remove the temp below */
    }
    try {
      unlinkSync(tmp);
    } catch {
      /* already gone */
    }
    throw e;
  }
  closeSync(fd);
  try {
    link(tmp, path);
    return { created: true };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      let existing: string | null = null;
      try {
        existing = readFileSync(path, "utf8");
      } catch {
        existing = null;
      }
      if (existing === bytes) return { created: false };
      throw Object.assign(new Error(`refusing to replace existing sync file: ${path}`), { code: "EEXIST" });
    }
    if (code === "EPERM" || code === "ENOTSUP" || code === "ENOSYS" || code === "EXDEV" || code === "EOPNOTSUPP") {
      throw Object.assign(new Error(`sync requires a filesystem with hard links (link failed: ${code}): ${path}`), {
        code: "ENOHARDLINK",
      });
    }
    throw e;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      /* already gone */
    }
  }
}

// ── file checks shared by the writers and the reader ─────────────────────────

/**
 * Full check of one sync file's TEXT: parses, validates (shared files also refuse sensitive
 * candidates), is byte-identical to its canonical JSON, and name ↔ id ↔ payload hash agree.
 */
export function checkSyncFileText(
  kind: "extract" | "verdict",
  text: string,
  name: string,
  shared: boolean,
): { ok: true; value: ExtractionArtifact | VerdictEvent } | { ok: false; reason: string } {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    return { ok: false, reason: "not valid JSON" };
  }
  const err = kind === "extract" ? validateArtifact(obj, { shared }) : validateVerdict(obj);
  if (err) return { ok: false, reason: err };
  let canon: string;
  try {
    canon = canonicalJson(obj);
  } catch (e) {
    return { ok: false, reason: `not canonicalisable: ${(e as Error).message}` };
  }
  if (canon !== text) return { ok: false, reason: "bytes are not the canonical JSON form" };
  if (kind === "extract") {
    const a = obj as ExtractionArtifact;
    if (name !== a.artifactId) return { ok: false, reason: "file name does not match artifactId" };
    if (artifactIdFor(a) !== a.artifactId) return { ok: false, reason: "artifactId does not match the payload hash" };
    return { ok: true, value: a };
  }
  const v = obj as VerdictEvent;
  if (name !== v.eventId) return { ok: false, reason: "file name does not match eventId" };
  if (eventIdFor(v) !== v.eventId) return { ok: false, reason: "eventId does not match the payload hash" };
  return { ok: true, value: v };
}

// ── writers ──────────────────────────────────────────────────────────────────

export interface WriteResult<T> {
  readonly value: T;
  readonly path: string;
  readonly created: boolean;
}

/**
 * Write an extraction artifact (§4). Runs the path-field normaliser (§17), replaces every
 * `raw.evidencePath` / `raw.transcriptPath` with the artifact's `source.key`, VALIDATES
 * (before any hashing), derives the content-addressed id, and exclusive-creates the file.
 * The shared writer refuses sensitive candidates; `local: true` writes the machine-local
 * copy (withheld sensitive candidates, §10) under `data/ontos/local/extract/`.
 */
export function writeExtractionArtifact(
  dataDir: string,
  input: Omit<ExtractionArtifact, "artifactId"> & { artifactId?: string },
  opts: { readonly local?: boolean } = {},
): WriteResult<ExtractionArtifact> {
  const { artifactId: _ignored, ...rest } = input;
  void _ignored;
  const norm = normalizeSharedPaths(rest, dataDir) as Omit<ExtractionArtifact, "artifactId">;
  const key = norm.source?.key;
  const withKeys: Omit<ExtractionArtifact, "artifactId"> = {
    ...norm,
    candidates: (Array.isArray(norm.candidates) ? norm.candidates : []).map((c) => {
      const raw: Record<string, unknown> = { ...c.raw };
      if ("evidencePath" in raw) raw.evidencePath = key;
      if ("transcriptPath" in raw) raw.transcriptPath = key;
      return { ...c, raw };
    }),
  };
  const shared = !opts.local;
  const pre = validateArtifact({ ...withKeys, artifactId: "pending" }, { shared });
  if (pre) throw new Error(`invalid extraction artifact: ${pre}`);
  const artifact = { ...withKeys, artifactId: artifactIdFor(withKeys) } as ExtractionArtifact;
  const root = shared ? syncRoot(dataDir) : localRoot(dataDir);
  const dir = monthDir(root, "extract", artifact.completedAt);
  if (!shared) ensureLocalRoot(dataDir);
  ensureDirNoSymlink(dataDir, dir);
  const path = join(dir, `${artifact.artifactId}.json`);
  const { created } = writeExclusive(path, canonicalJson(artifact));
  return { value: artifact, path, created };
}

/**
 * Write a verdict event (§5). The file IS the commit. `local: true` writes a local verdict
 * (sensitive local-only targets, §10) under `data/ontos/local/verdict/` — never `sync/`.
 */
export function writeVerdictEvent(
  dataDir: string,
  input: Omit<VerdictEvent, "eventId"> & { eventId?: string },
  opts: { readonly local?: boolean } = {},
): WriteResult<VerdictEvent> {
  const { eventId: _ignored, ...rest } = input;
  void _ignored;
  const norm = normalizeSharedPaths(rest, dataDir) as Omit<VerdictEvent, "eventId">;
  const pre = validateVerdict({ ...norm, eventId: "pending" });
  if (pre) throw new Error(`invalid verdict event: ${pre}`);
  const event = { ...norm, eventId: eventIdFor(norm) } as VerdictEvent;
  const shared = !opts.local;
  const root = shared ? syncRoot(dataDir) : localRoot(dataDir);
  const dir = monthDir(root, "verdict", event.at);
  if (!shared) ensureLocalRoot(dataDir);
  ensureDirNoSymlink(dataDir, dir);
  const path = join(dir, `${event.eventId}.json`);
  const { created } = writeExclusive(path, canonicalJson(event));
  return { value: event, path, created };
}

// ── input ledger (§15.4) ─────────────────────────────────────────────────────

/**
 * Reads files once per reconcile attempt and remembers the sha256 of every byte string it
 * handed out (null = absent). `changed()` re-reads them all: a non-empty result means some
 * input moved mid-run and the attempt must not commit.
 */
export class InputLedger {
  /** The FIRST observation per path in this attempt (stat signature or content hash; null = absent). */
  private readonly seen = new Map<string, string | null>();
  /** Paths observed with a value that differs from their first observation (round 7 BLOCKER 1). */
  private readonly dirty = new Set<string>();
  private readonly cache = new Map<string, Buffer | null>();

  /** Record an observation: the first one is kept for the whole attempt; a differing later one
   *  marks the input changed — it is never REPLACED (a later read must not launder an edit). */
  private observe(path: string, value: string | null): void {
    if (!this.seen.has(path)) this.seen.set(path, value);
    else if (this.seen.get(path) !== value) this.dirty.add(path);
  }

  /**
   * `statOnly` (the source-hash-cache mode, design §17): an input is fingerprinted by its stat
   * (size + mtime + ctime in ns, taken BEFORE the read) instead of a content hash, and `changed()`
   * re-stats instead of re-reading. A full verification uses content hashes (the default).
   */
  constructor(private readonly opts: { readonly statOnly?: boolean } = {}) {}

  read(path: string): Buffer | null {
    if (this.cache.has(path)) return this.cache.get(path)!;
    const sig = this.opts.statOnly ? statSignature(path) : null;
    let buf: Buffer | null;
    try {
      buf = readFileSync(path);
    } catch {
      buf = null;
    }
    this.cache.set(path, buf);
    this.observe(path, this.opts.statOnly ? sig : buf === null ? null : createHash("sha256").update(buf).digest("hex"));
    return buf;
  }

  /**
   * Track an input that was NOT read: by its stat signature (its hashes came from the cache), or
   * as `null` = absent (a known source missing now must still be missing at commit). In full mode
   * the ledger compares content hashes, so a non-null signature is not recorded there.
   */
  track(path: string, sig: string | null): void {
    if (sig !== null && !this.opts.statOnly) return;
    this.observe(path, sig);
  }

  readText(path: string): string | null {
    const b = this.read(path);
    return b === null ? null : b.toString("utf8");
  }

  private readonly listings = new Map<string, { fn: () => unknown; names: string }>();

  /**
   * A directory listing this attempt depends on (§15.4 + review): `fn` is re-run at commit
   * time and any new or removed entry counts as a changed input — a sync file, record or
   * transcript that APPEARS (or vanishes) after the listing would otherwise be silently
   * missed by an attempt that commits. `id` names the listing in `changed()`.
   */
  listing<T>(id: string, fn: () => T): T {
    const names = fn();
    this.listings.set(id, { fn, names: JSON.stringify(names) });
    return names;
  }

  /** Paths whose current bytes differ from what this ledger handed out, plus listing roots
   *  whose set of names changed. */
  changed(): string[] {
    const out: string[] = [];
    for (const [id, l] of this.listings) if (JSON.stringify(l.fn()) !== l.names) out.push(id);
    for (const path of this.dirty) out.push(path);
    for (const [path, hash] of this.seen) {
      if (this.dirty.has(path)) continue;
      let now: string | null;
      if (this.opts.statOnly) {
        now = statSignature(path);
      } else {
        try {
          now = createHash("sha256").update(readFileSync(path)).digest("hex");
        } catch {
          now = null;
        }
      }
      if (now !== hash) out.push(path);
    }
    return out.sort();
  }

  get size(): number {
    return this.seen.size;
  }
}

/** size:mtimeNs:ctimeNs of a file (bigint stat), or null when absent. */
export function statSignature(path: string): string | null {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return null;
  }
}

/**
 * Sorted recursive listing of `*.json` files. Never follows a symlinked entry (Dirent uses
 * lstat semantics), and returns nothing when the root itself sits behind a symlink/junction
 * below `dataDir` (§17). Dot-files = in-flight temps, skipped.
 */
export function listJsonFiles(root: string, dataDir?: string): string[] {
  if (dataDir !== undefined && hasSymlinkInChain(dataDir, root)) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (e.name.startsWith(".")) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".json")) out.push(p);
    }
  };
  walk(root);
  return out;
}

// ── reader ───────────────────────────────────────────────────────────────────

export interface LoadedArtifact {
  readonly artifact: ExtractionArtifact;
  /** true = from `data/ontos/local/` (machine-local input). */
  readonly local: boolean;
  readonly file: string;
}
export interface LoadedVerdict {
  readonly event: VerdictEvent;
  readonly local: boolean;
  readonly file: string;
}

export interface SyncInputs {
  readonly artifacts: LoadedArtifact[];
  readonly verdicts: LoadedVerdict[];
  readonly diagnostics: SyncDiagnostic[];
}

/**
 * Load every artifact / verdict under `sync/` and `local/`. A file is accepted only when
 * `checkSyncFileText` passes (shared files also refuse sensitive candidates) AND it sits in
 * the `<kind>/<YYYY>/<MM>/` directory its own timestamp names (§17). Accepted files are
 * de-duplicated by id (shared before local), so a stray copy can never double an occurrence.
 * A rejection depends on the file alone, never on index history (§4).
 */
export function readSyncInputs(dataDir: string, ledger: InputLedger = new InputLedger()): SyncInputs {
  const artifacts: LoadedArtifact[] = [];
  const verdicts: LoadedVerdict[] = [];
  const diagnostics: SyncDiagnostic[] = [];
  const seenIds = new Set<string>();
  const rel = (p: string): string => toDataKey(dataDir, p) ?? basename(p);
  for (const local of [false, true]) {
    const root = local ? localRoot(dataDir) : syncRoot(dataDir);
    for (const kind of ["extract", "verdict"] as const) {
      const kindRoot = join(root, kind);
      for (const file of ledger.listing(kindRoot, () => listJsonFiles(kindRoot, dataDir))) {
        const text = ledger.readText(file);
        if (text === null) {
          diagnostics.push({ file: rel(file), reason: "unreadable" });
          continue;
        }
        const res = checkSyncFileText(kind, text, basename(file, ".json"), !local);
        if (!res.ok) {
          diagnostics.push({ file: rel(file), reason: res.reason });
          continue;
        }
        const at = kind === "extract" ? (res.value as ExtractionArtifact).completedAt : (res.value as VerdictEvent).at;
        const dirParts = relative(kindRoot, dirname(file)).split(sep);
        if (dirParts.length !== 2 || dirParts[0] !== at.slice(0, 4) || dirParts[1] !== at.slice(5, 7)) {
          diagnostics.push({ file: rel(file), reason: "directory does not match the file's own timestamp" });
          continue;
        }
        const id = kind === "extract" ? (res.value as ExtractionArtifact).artifactId : (res.value as VerdictEvent).eventId;
        if (seenIds.has(`${kind}\n${id}`)) continue; // identical payload by construction
        seenIds.add(`${kind}\n${id}`);
        if (kind === "extract") artifacts.push({ artifact: res.value as ExtractionArtifact, local, file });
        else verdicts.push({ event: res.value as VerdictEvent, local, file });
      }
    }
  }
  return { artifacts, verdicts, diagnostics };
}

/**
 * A LEGACY row's stored path → this instance's data key, or null. Legacy rows hold absolute
 * paths of the machine/root they were written on, a relative `data/<key>` form, or pseudo-paths
 * (`data/(위키링크 앵커)`). Accepted, in order: an absolute path under `dataDir`; a relative
 * `data/<key>`; a FOREIGN absolute path re-rooted at one of its `data` segments (an instance
 * that was moved, copied or synced from another machine). The latter two only when the key names
 * a real file here — a pseudo-path never becomes a key.
 */
export function legacyPathToKey(dataDir: string, p: string | null | undefined): string | null {
  return legacyPathResolution(dataDir, p).key;
}

/**
 * {@link legacyPathToKey} with the reason a path did NOT map: `ambiguous` when a foreign absolute
 * path has several `data` segments whose suffixes all name existing files here (never guess).
 */
export function legacyPathResolution(dataDir: string, p: string | null | undefined): { key: string | null; ambiguous: boolean } {
  if (!p) return { key: null, ambiguous: false };
  const direct = toDataKey(dataDir, p);
  if (direct) return { key: direct, ambiguous: false };
  const exists = (key: string): boolean => isDataKey(key) && resolveSourcePath(dataDir, key) !== null;
  if (!isAbsolutePathValue(p)) {
    // relative: ONLY the exact `data/<key>` form (not `docs/data/...`)
    const m = /^data[\\/](.+)$/.exec(p);
    const key = m ? m[1].replace(/\\/g, "/") : null;
    return { key: key && exists(key) ? key : null, ambiguous: false };
  }
  const parts = p.split(/[\\/]+/);
  const found = new Set<string>();
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i] !== "data") continue;
    const key = parts.slice(i + 1).join("/");
    if (exists(key)) found.add(key);
  }
  if (found.size === 1) return { key: [...found][0], ambiguous: false };
  return { key: null, ambiguous: found.size > 1 };
}
