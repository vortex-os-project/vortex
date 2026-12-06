// Which VortEX instance does a bare `rebuild-ontos` / `enrich-*` belong to?
//
// These CLIs used to default their data dir to `<cwd>/data`. Run from a
// SUBDIRECTORY of an instance — which is where you are whenever you are working
// on a project the instance holds — that pointed at a folder which is not the
// instance, so the tool read nothing and (for anything that writes) created a
// nested `data/` tree inside the instance's own content. base fixed the same
// defect in `resolveRepoRoot()` (0.18.30); this is the add-on-side counterpart.
//
// It is deliberately a copy rather than an import: ontos does not depend on
// @vortex-os/base and must not start to for six lines of path logic. Keep the
// precedence identical to base so a guard and a writer never disagree about
// which instance is current.
//
// Precedence: VORTEX_REPO_ROOT > (hooks only: CLAUDE_PROJECT_DIR when it is an
// instance — the folder the Claude Code session started in, so a hook still reads
// THIS instance after the agent cd-ed elsewhere; scripts run directly keep using the
// folder they are run in) > cwd itself > nearest enclosing instance > the
// caller's own fallback. An explicit `--data-dir` still wins over all of it —
// the callers apply this only when no flag was given.
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** The authoritative "an instance lives here" marker, written by `vortex init`. */
function hasInstanceManifest(dir) {
  return existsSync(join(dir, ".agent", "vortex.json"));
}

/**
 * Nearest ancestor of `startDir` (inclusive) carrying the manifest, or null.
 * Termination is structural — `dirname(dir) === dir` holds at POSIX, Windows
 * drive, and UNC share roots — so no depth cap is needed, and a cap would
 * silently fail exactly the deeply nested paths that need this most.
 */
function walkUp(startDir) {
  let dir = resolve(startDir);
  for (;;) {
    if (hasInstanceManifest(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * `walkUp` over both spellings of the path. A junction/symlink has lexical
 * ancestors that are not its real ones, so a lexical-only walk can miss the
 * instance entirely; when the two walks disagree the PHYSICAL root wins, since
 * the files being read and written live at the real path.
 */
export function findInstanceRoot(startDir) {
  const lexical = walkUp(startDir);
  let physical = null;
  try {
    const real = realpathSync(startDir);
    if (real !== resolve(startDir)) physical = walkUp(real);
  } catch {
    /* unreadable — the lexical answer is all we have */
  }
  if (physical && lexical && physical !== lexical) return physical;
  return lexical ?? physical;
}

/**
 * The data dir to use when the caller was given no explicit `--data-dir`.
 * `fallback` preserves each script's own historical default for the case where
 * no instance encloses the cwd, so nothing changes outside the broken case.
 */
export function resolveInstanceDataDir(fallback, opts = {}) {
  const override = process.env.VORTEX_REPO_ROOT?.trim();
  if (override) return join(resolve(override), "data");
  if (opts.preferProjectDir) {
    const projectDir = process.env.CLAUDE_PROJECT_DIR?.trim();
    if (projectDir && hasInstanceManifest(resolve(projectDir))) return join(resolve(projectDir), "data");
  }
  const root = findInstanceRoot(process.cwd());
  return root ? join(root, "data") : fallback;
}
