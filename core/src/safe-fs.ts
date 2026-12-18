import { lstatSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * Path-safety primitives shared by every VortEX write path.
 *
 * Two concerns are deliberately separated:
 *
 *  - {@link validateDataRelativePath} is the *gate* — it turns an
 *    untrusted, possibly-LLM-chosen `data/`-relative path into a vetted
 *    absolute path under `dataDir`, or throws. It must run before ANY write
 *    so a traversal/absolute/drive-qualified/system-dir path can never reach
 *    the filesystem.
 *  - {@link exclusiveCreateFile} is the *write* — an exclusive create that
 *    refuses to overwrite, so an accidental collision surfaces as an error
 *    rather than silent data loss.
 *
 * The validator is the security boundary. The proactive-curator's placement
 * decisions come from an LLM; the CLI accept path takes a serialized payload
 * from an agent. Neither is trusted to stay inside `data/` on its own.
 */

/**
 * Directories at the top of `data/` that VortEX maintains structurally and
 * that the curate value loop must never write into. Mirrors the
 * proactive-curator's own `SYSTEM_META_DIRS`, plus the leading-`_` rule
 * (any `_*` first segment is reserved) enforced separately below.
 */
const SYSTEM_META_DIRS = new Set([
  "worklog",
  "decision-log",
  "runbooks",
  "hubs",
  "_memory",
  "_templates",
  "_proactive-curator",
  // Framework metadata carve-out: `data/.vortex/` holds the update-lifecycle
  // ownership manifest and template backups. It is NOT user space — the curate
  // value loop (and any LLM-chosen write path) must never target it, even
  // though it does not start with `_`. (The leading-`_` rule below does not
  // cover a leading-dot dir, so it is listed explicitly.)
  ".vortex",
]);

/** Match a drive-qualified prefix such as `C:` or `c:/...` (Windows). */
const DRIVE_QUALIFIED = /^[a-zA-Z]:/;

/** Control characters (U+0000–U+001F) are never valid in a path we accept. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001F]/;

/**
 * Options for {@link validateDataRelativePath}. Shaped so a future
 * symlink-aware mode can be added WITHOUT changing any caller: today every
 * caller passes no options (or `{}`) and gets the lexical check. When the
 * realpath mode lands it becomes `{ resolveSymlinks: true }` and callers that
 * want it opt in; the default stays lexical-only.
 *
 * The symlink/realpath ancestor check is intentionally DEFERRED for v1 — the
 * lexical containment check (resolve + `path.relative`) already blocks
 * traversal, absolute, and drive-qualified paths. A symlink *inside* `data/`
 * pointing outside it is the remaining gap; closing it needs an async
 * `realpath` walk, which this synchronous API leaves room for.
 */
export interface ValidateDataRelativePathOptions {
  /**
   * Reserved for the deferred realpath/symlink-ancestor mode. Currently
   * ignored — accepted now so enabling it later is not a breaking change.
   */
  readonly resolveSymlinks?: boolean;
}

/**
 * Validate an untrusted `data/`-relative path and return the vetted absolute
 * path under `dataDir`, or throw a clear {@link Error}.
 *
 * Rejection rules (in order — the cheap lexical checks run before the
 * resolve so a hostile input never even reaches `path.resolve`):
 *
 *  1. Not a non-empty string.
 *  2. Contains a control character (U+0000–U+001F).
 *  3. After normalizing `\` → `/`: empty, `.`, drive-qualified (`C:`),
 *     absolute, or has a leading separator.
 *  4. Any segment is empty (collapsed `//`), `.`, or `..` (traversal).
 *  5. The final segment (the filename) is empty.
 *  6. The first segment is a system/meta dir (worklog, decision-log,
 *     runbooks, hubs, _memory, _templates, _proactive-curator) or starts
 *     with `_` (any reserved/meta dir).
 *
 * Then it resolves against `dataDir` and confirms containment using
 * `path.relative` (NOT a string prefix — `data` vs `data-evil` would fool a
 * prefix check). On Windows the relative check is done case-insensitively.
 *
 * @param dataDir Absolute path of the instance's `data/` directory.
 * @param rel     Untrusted `data/`-relative path (LLM- or agent-supplied).
 * @returns The validated absolute path, guaranteed under `dataDir`.
 */
export function validateDataRelativePath(
  dataDir: string,
  rel: string,
  // Options are accepted for forward-compatibility (deferred symlink mode);
  // unused today. Underscore-prefixed so noUnusedParameters stays happy.
  _options: ValidateDataRelativePathOptions = {},
): string {
  if (typeof rel !== "string" || rel.length === 0) {
    throw new Error("Invalid data-relative path: must be a non-empty string.");
  }
  if (CONTROL_CHARS.test(rel)) {
    throw new Error("Invalid data-relative path: contains control characters.");
  }

  const normalized = rel.replace(/\\/g, "/");

  if (normalized === "" || normalized === ".") {
    throw new Error(`Invalid data-relative path: "${rel}" is empty or '.'.`);
  }
  if (DRIVE_QUALIFIED.test(normalized)) {
    throw new Error(`Invalid data-relative path: "${rel}" is drive-qualified (must be data-relative).`);
  }
  if (isAbsolute(normalized) || normalized.startsWith("/")) {
    throw new Error(`Invalid data-relative path: "${rel}" is absolute (must be data-relative).`);
  }

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(
        `Invalid data-relative path: "${rel}" contains an empty, '.', or '..' segment (path traversal).`,
      );
    }
  }

  // The final segment is the filename; it must not itself be a separator-
  // bearing value (defensive — split already removed separators) and must
  // be non-empty (covered by the segment loop, asserted here for clarity).
  const filename = segments[segments.length - 1]!;
  if (filename.length === 0 || filename.includes("/") || filename.includes("\\")) {
    throw new Error(`Invalid data-relative path: "${rel}" has an invalid filename.`);
  }

  const first = segments[0]!;
  if (SYSTEM_META_DIRS.has(first) || first.startsWith("_")) {
    throw new Error(
      `Invalid data-relative path: "${rel}" targets a reserved system/meta directory ("${first}"). ` +
        "The curate value loop writes user documents only — not worklog/decision-log/runbooks/hubs or any _* directory.",
    );
  }

  const absPath = resolve(dataDir, normalized);
  const rootResolved = resolve(dataDir);

  // Containment via path.relative — a true ancestor relationship, not a
  // string prefix (which would accept a sibling like `<dataDir>-evil`).
  let relToData = relative(rootResolved, absPath);
  let relCompare = relToData;
  let upPrefix = ".." + sep;
  if (sep === "\\") {
    // Windows: filesystem is case-insensitive — compare case-folded so a
    // drive-letter/segment casing difference does not read as "escaped".
    relCompare = relToData.toLowerCase();
    upPrefix = upPrefix.toLowerCase();
  }
  if (
    relCompare === ".." ||
    relCompare.startsWith(upPrefix) ||
    isAbsolute(relToData)
  ) {
    throw new Error(`Invalid data-relative path: "${rel}" resolves outside the data directory.`);
  }

  return absPath;
}

/**
 * Throw an `EEXIST` error when ANYTHING is at `path` — a file, a directory, or a
 * symlink/junction, dangling or not. Call it right before an exclusive create
 * (`wx`) of a predictable name.
 *
 * Why: on POSIX `O_CREAT|O_EXCL` refuses any existing entry, a dangling symlink
 * included. On Windows an exclusive create FOLLOWS a dangling symlink or
 * junction and creates the file (or, through a junction, a directory) at the
 * link's target — outside the directory the caller meant to write in. `lstat`
 * sees the link itself, so this check restores the POSIX behaviour. The error
 * carries `code: "EEXIST"`, so callers' existing EEXIST handling ("already
 * there", "lock is held", "try the next name") applies unchanged.
 *
 * At a lock path a link therefore reads as "held": a lock whose stale check
 * reads through the link (stat, existsSync) stays held until someone removes
 * the link — refusing is preferred to creating anything outside.
 *
 * It narrows, but cannot close, a race with a process that plants a link
 * between this check and the create; that needs concurrent write access to the
 * directory. A name nobody can predict (random temp names, `mkdtemp`) needs no
 * check. Packages that cannot depend on core keep a copy of this function;
 * keep them in step.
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
 * Create a file exclusively (refusing to overwrite). Writes `body` with the
 * `wx` flag so an existing target throws `EEXIST`, which is re-thrown as a
 * clear "refusing to overwrite" error. Use for the create-file action where
 * clobbering an existing document would be silent data loss.
 *
 * The caller is responsible for ensuring the parent directory exists (the
 * create-file path in the curator does its own `mkdir` after validation).
 *
 * @param absPath Absolute target path (already validated by
 *                {@link validateDataRelativePath}).
 * @param body    File contents (UTF-8).
 */
export async function exclusiveCreateFile(absPath: string, body: string): Promise<void> {
  try {
    assertNoEntryAt(absPath);
    await writeFile(absPath, body, { encoding: "utf8", flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        `Refusing to overwrite existing file: ${absPath}. ` +
          "create-file is an exclusive create; to add to an existing document use append-section instead.",
      );
    }
    throw e;
  }
}

/**
 * Write `body` to `absPath` atomically: stage to a sibling temp file, then
 * `rename` over the target. A reader of `absPath` therefore sees either the old
 * bytes or the new bytes in full — never a partially-written file. The temp
 * file is a sibling (same directory ⇒ same filesystem) so the rename is atomic;
 * `counter` disambiguates concurrent writers in the same process.
 *
 * This is the write primitive for the update lifecycle's transaction model —
 * template replacements and the ownership manifest must never leave a half-
 * written file on a crash mid-update. The caller ensures the parent directory
 * exists.
 *
 * @param absPath Absolute target path.
 * @param body    File contents (UTF-8).
 */
let atomicWriteCounter = 0;
export async function atomicWriteFile(absPath: string, body: string): Promise<void> {
  const tmp = `${absPath}.tmp-${process.pid}-${atomicWriteCounter++}`;
  try {
    await writeFile(tmp, body, { encoding: "utf8" });
    await rename(tmp, absPath);
  } catch (e) {
    // Best-effort cleanup of the temp file if the rename never happened.
    try {
      const { rm } = await import("node:fs/promises");
      await rm(tmp, { force: true });
    } catch {
      // ignore — the temp file is named distinctly and harmless if it lingers
    }
    throw e;
  }
}
