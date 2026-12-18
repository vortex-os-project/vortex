import { lstatSync } from "node:fs";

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
