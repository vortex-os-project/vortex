// Archive sync — the deterministic conversation-archive step shared by
// `session-start`, `session-end`, and the explicit `vortex catch-up`:
//
//   1. catch-up ingest — fold finished transcripts into
//      `data/_session-archive/` (via the optional memory-extended add-on);
//   2. raw-retention sweep — delete LOCAL raw transcript copies older than
//      `autoRecord.archiveRawRetentionDays` (raw is a byte-for-byte duplicate
//      kept for debugging; recall/reindex/cross-machine sync use only the
//      normalized files, which are kept forever);
//   3. pathspec auto-commit (`autoRecord.archiveCommit`) — commit EXACTLY the
//      archive's `raw/` + `normalized/` subtrees and nothing else, so archived
//      conversations never linger as "N uncommitted change(s)" noise in the
//      next session-start report. Deliberately NOT the whole
//      `_session-archive/` dir: the derived `metadata.sqlite` (+ sidecars) and
//      the `.sync.lock` below live there too, and an instance without a
//      .gitignore must never get them committed;
//   4. opt-in push (`sync.autoPush`) — fast-forward pull, then push. The one
//      configured exception to "push stays explicit"; a push sends every
//      unpushed commit on the branch, which the config doc spells out.
//
// Concurrency: multiple sessions can start/end at once (and a SessionEnd can
// overlap the next SessionStart). A repo-level lock file — same atomic
// `open("wx")` + ownership-token pattern as the vectorize setup lock — makes
// overlapping runs skip instead of fighting over the sqlite store and the git
// index. Skipping is always safe: whatever a skipped run would have done, the
// next session-start does.
//
// Every step is best-effort: a failure (missing add-on, locked index, git
// error) degrades to "skipped", never throws out of the hook.

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ModuleContext, VortexConfig } from "@vortex-os/core";
import { commitFrameworkPaths } from "./git-commit.js";
import type { CatchUpOptions, CatchUpResult } from "./catch-up.js";

/**
 * Run a git command, returning its stdout; git's own stderr is suppressed so a
 * plain non-git folder never leaks `fatal: not a git repository` into hook
 * output. Callers treat a non-zero exit (throw) as "no git" / "step skipped".
 */
export function gitOut(cwd: string, gitArgs: readonly string[]): string {
  return execFileSync("git", [...gitArgs], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

/**
 * Detect an interrupted git operation — a near-certain crashed-session signal:
 * a merge / rebase / cherry-pick / revert / bisect left mid-flight, or a stray
 * index lock. Uses `git rev-parse --git-path` so the marker resolves correctly
 * even when `.git` is a FILE (a linked worktree or submodule), not a directory.
 * Returns the FIRST matching marker name, or null when the tree is clean / not
 * a git repo. Exported for tests. (Tier-1 carryover; decision-log 2026-06-04.)
 */
export function detectInterruptedGitOp(repoRoot: string): string | null {
  const markers = [
    "MERGE_HEAD",
    "rebase-merge",
    "rebase-apply",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "index.lock",
  ];
  try {
    const args = ["rev-parse", ...markers.flatMap((m) => ["--git-path", m])];
    const resolved = gitOut(repoRoot, args).split(/\r?\n/).map((s) => s.trim());
    for (let i = 0; i < markers.length; i++) {
      const p = resolved[i];
      if (p && existsSync(isAbsolute(p) ? p : join(repoRoot, p))) return markers[i]!;
    }
  } catch {
    // not a git repo / git error — no signal
  }
  return null;
}

/** Why the auto-commit step did not commit (when `committed` is false). */
export type ArchiveCommitSkip =
  | "off" // autoRecord.archiveCommit disabled
  | "git-busy" // interrupted op in progress (merge/rebase/lock) — never commit into that
  | "detached-head" // a commit here would be orphaned; leave it to the user
  | "nothing-to-commit"
  | "not-a-git-repo"
  | "git-error";

/** Why the opt-in push did not push (when `pushed` is false). */
export type ArchivePushSkip =
  | "off" // sync.autoPush not enabled (the default)
  | "no-commit" // nothing was committed this run and nothing was ahead
  | "no-remote"
  | "no-upstream"
  | "diverged" // behind upstream and not fast-forwardable — user must reconcile
  | "git-error";

export interface ArchiveSyncResult {
  /** False when the run was skipped wholesale (lock held by a concurrent run). */
  readonly ran: boolean;
  readonly lockSkipped: boolean;
  /** Ingest outcome; null when the add-on is absent or the ingest failed. */
  readonly catchUp: CatchUpResult | null;
  /** Raw transcript copies deleted by the retention sweep this run. */
  readonly rawPruned: number;
  /** The retention window the sweep used (0 = sweep disabled). */
  readonly retentionDays: number;
  readonly committed: boolean;
  readonly commitSkipped?: ArchiveCommitSkip;
  readonly pushed: boolean;
  readonly pushSkipped?: ArchivePushSkip;
}

const NOTHING: ArchiveSyncResult = {
  ran: false,
  lockSkipped: false,
  catchUp: null,
  rawPruned: 0,
  retentionDays: 0,
  committed: false,
  pushed: false,
};

/**
 * A sync whose lock is older than this is treated as crashed and reclaimed.
 * Long enough for a worst-case backlog ingest; short enough that a killed hook
 * (Claude Code's 60s hook timeout) never blocks archiving for a whole day.
 */
const ARCHIVE_SYNC_LOCK_TTL_MS = 10 * 60 * 1000;

function lockPath(dataDir: string): string {
  return join(dataDir, "_session-archive", ".sync.lock");
}

/** Repo-relative POSIX path of `data/_session-archive` (for pathspecs / report). */
export function archiveRelPath(ctx: ModuleContext): string {
  return relative(ctx.repoRoot, join(ctx.dataDir, "_session-archive")).split(sep).join("/");
}

/**
 * Delete raw transcript copies older than `retentionDays` from
 * `<dataDir>/_session-archive/raw/`. Files only — directories stay, and the
 * normalized tree is never touched. Returns the number of files removed.
 * Exported for tests.
 */
export function sweepRawArchive(
  dataDir: string,
  retentionDays: number,
  nowMs: number = Date.now(),
): number {
  if (!(retentionDays > 0)) return 0;
  const rawDir = join(dataDir, "_session-archive", "raw");
  const cutoff = nowMs - retentionDays * 86_400_000;
  let pruned = 0;
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // raw/ absent or unreadable — nothing to sweep
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        walk(p);
      } else if (e.isFile()) {
        try {
          if (statSync(p).mtimeMs < cutoff) {
            rmSync(p, { force: true });
            pruned++;
          }
        } catch {
          // stat/rm race — skip this file
        }
      }
    }
  };
  walk(rawDir);
  return pruned;
}

/**
 * Clean up atomic-write temp files (`*.tmp-<pid>`). Two distinct sweeps:
 *
 * - **Committed subtrees (`raw/`, `normalized/`) — delete on sight, no age
 *   gate.** The archive store stages its temps in `.tmp/` (outside these
 *   subtrees) precisely so that NOTHING legitimate ever writes a temp here; a
 *   match can only be a stray, and removing it before `git add` guarantees a
 *   temp can never be committed under any crash timing.
 * - **The `.tmp/` staging dir — age-gated housekeeping.** A crash between
 *   write and rename strands the temp here, which is harmless (never
 *   committed); anything older than the lock TTL is clearly abandoned and is
 *   removed to keep the dir from accumulating.
 *
 * Exported for tests.
 */
export function sweepOrphanTempFiles(dataDir: string, nowMs: number = Date.now()): number {
  let removed = 0;
  const sweep = (dir: string, recurse: boolean, minAgeMs: number): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (recurse) sweep(p, recurse, minAgeMs);
      } else if (e.isFile() && /\.tmp-\d+$/.test(e.name)) {
        try {
          if (minAgeMs === 0 || nowMs - statSync(p).mtimeMs >= minAgeMs) {
            rmSync(p, { force: true });
            removed++;
          }
        } catch {
          // stat/rm race — skip
        }
      }
    }
  };
  sweep(join(dataDir, "_session-archive", "raw"), true, 0);
  sweep(join(dataDir, "_session-archive", "normalized"), true, 0);
  sweep(join(dataDir, "_session-archive", ".tmp"), false, ARCHIVE_SYNC_LOCK_TTL_MS);
  return removed;
}

/** True when HEAD is detached (committing would orphan the commit). */
function isDetachedHead(repoRoot: string): boolean {
  try {
    gitOut(repoRoot, ["symbolic-ref", "-q", "HEAD"]);
    return false;
  } catch {
    return true;
  }
}

/**
 * The opt-in push step: fast-forward pull when behind, then push when ahead.
 * Never throws; returns why it did not push. A diverged branch is reported and
 * left for the user — exactly like the session-start pull.
 */
function pushCurrentBranch(repoRoot: string): { pushed: boolean; skip?: ArchivePushSkip } {
  try {
    if (!gitOut(repoRoot, ["remote"]).trim()) return { pushed: false, skip: "no-remote" };
  } catch {
    return { pushed: false, skip: "git-error" };
  }
  try {
    gitOut(repoRoot, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  } catch {
    return { pushed: false, skip: "no-upstream" };
  }
  const counts = (): { ahead: number; behind: number } => {
    const [a, b] = gitOut(repoRoot, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"])
      .trim()
      .split(/\s+/);
    return { ahead: Number(a ?? 0) || 0, behind: Number(b ?? 0) || 0 };
  };
  try {
    let { ahead, behind } = counts();
    if (behind > 0) {
      try {
        gitOut(repoRoot, ["pull", "--ff-only"]);
      } catch {
        return { pushed: false, skip: "diverged" };
      }
      ({ ahead, behind } = counts());
    }
    if (ahead === 0) return { pushed: false, skip: "no-commit" };
    gitOut(repoRoot, ["push"]);
    return { pushed: true };
  } catch {
    return { pushed: false, skip: "git-error" };
  }
}

/**
 * Run the archive sync (ingest → sweep → commit → optional push) under the
 * repo-level lock. `phase` only affects which config gates the CALLER applies
 * (start/end honor `autoRecord.archive` / `archiveAtEnd`; "manual" = the
 * explicit `vortex catch-up`, which always ingests) — the steps themselves
 * behave identically.
 */
export async function runArchiveSync(
  ctx: ModuleContext,
  config: VortexConfig,
  _phase: "start" | "end" | "manual",
  opts?: {
    /** Catch-up overrides — tests inject a sandbox home/fake adapters here. */
    readonly catchUp?: CatchUpOptions;
  },
): Promise<ArchiveSyncResult> {
  // ---- lock (skip-don't-wait; a skipped run is repeated at the next start) ----
  const lock = lockPath(ctx.dataDir);
  const token = `${process.pid}-${process.hrtime.bigint()}`;
  let lockFd: number;
  try {
    mkdirSync(join(ctx.dataDir, "_session-archive"), { recursive: true });
    lockFd = openSync(lock, "wx");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
      return { ...NOTHING, lockSkipped: true };
    }
    let stale = true;
    try {
      stale = Date.now() - statSync(lock).mtimeMs >= ARCHIVE_SYNC_LOCK_TTL_MS;
    } catch {
      stale = true; // unreadable lock → treat as stale
    }
    if (!stale) return { ...NOTHING, lockSkipped: true };
    // Reclaim the stale lock via RENAME, not delete: between a stat and an
    // unlink another process could have reclaimed and re-created the lock, and
    // a blind delete would destroy that ACTIVE lock (two syncs would then run
    // at once — the race this lock exists to prevent). Rename is atomic and
    // exactly one reclaimer wins; the losers see ENOENT and skip. The winner
    // still acquires through `open("wx")` below, so even a third process that
    // slips in with a fresh lock first simply wins instead of us.
    const claimed = `${lock}.stale-${process.pid}`;
    try {
      renameSync(lock, claimed);
      rmSync(claimed, { force: true });
    } catch {
      return { ...NOTHING, lockSkipped: true }; // lost the reclaim race
    }
    try {
      lockFd = openSync(lock, "wx");
    } catch {
      return { ...NOTHING, lockSkipped: true }; // lost the re-acquire race
    }
  }
  let tokenWritten = false;
  const releaseLock = (): void => {
    try {
      const cur = existsSync(lock) ? readFileSync(lock, "utf8").trim() : "";
      if (cur === token || (cur === "" && !tokenWritten)) rmSync(lock, { force: true });
    } catch {
      /* best effort — a stuck lock is reclaimed after the TTL */
    }
  };

  try {
    try {
      writeSync(lockFd, token + "\n");
      tokenWritten = true;
    } finally {
      closeSync(lockFd); // close so the lock file can be deleted later (Windows)
    }

    // ---- 1. ingest (best-effort; lean install without the add-on → null) ----
    let catchUp: CatchUpResult | null = null;
    try {
      const { catchUpSessions } = await import("./catch-up.js");
      catchUp = await catchUpSessions(ctx, opts?.catchUp);
    } catch {
      // archive backend unavailable (add-on absent or sqlite not built) — skip
    }

    // ---- 2. raw retention sweep (local-only duplicates) ----
    const retentionDays = config.autoRecord.archiveRawRetentionDays;
    let rawPruned = 0;
    try {
      rawPruned = sweepRawArchive(ctx.dataDir, retentionDays);
    } catch {
      // best-effort tidy — ignore
    }

    // ---- 3. pathspec auto-commit (raw/ + normalized/ ONLY — see header) ----
    // First clear crash orphans (`*.tmp-<pid>`) out of the committed subtrees
    // so `git add` can never stage one. See sweepOrphanTempFiles for why the
    // TTL age gate makes this safe against any legitimate in-flight write.
    try {
      sweepOrphanTempFiles(ctx.dataDir);
    } catch {
      // best-effort tidy — ignore
    }
    let committed = false;
    let commitSkipped: ArchiveCommitSkip | undefined;
    if (!config.autoRecord.archiveCommit) {
      commitSkipped = "off";
    } else if (detectInterruptedGitOp(ctx.repoRoot)) {
      commitSkipped = "git-busy";
    } else if (isDetachedHead(ctx.repoRoot)) {
      commitSkipped = "detached-head";
    } else {
      const rel = archiveRelPath(ctx);
      // Only pass subtrees that actually have a visible change. Two `git add`
      // failure modes hide here: a pathspec matching NOTHING (fresh instance,
      // raw/ or normalized/ not created yet) is a fatal error, and a pathspec
      // naming only IGNORED files errors too — a user who gitignores raw/
      // (local-only copies) must not break the commit of normalized/. An
      // ignored or unchanged subtree shows nothing in `git status --porcelain`,
      // so filtering on that covers both.
      const paths = [`${rel}/raw`, `${rel}/normalized`].filter((p) => {
        if (!existsSync(join(ctx.repoRoot, ...p.split("/")))) return false;
        try {
          return gitOut(ctx.repoRoot, ["status", "--porcelain", "--", p]).trim().length > 0;
        } catch {
          return false;
        }
      });
      const ingested = catchUp?.ingestedLocal ?? 0;
      const result = commitFrameworkPaths(
        ctx.repoRoot,
        paths,
        `chore(vortex): session archive sync (${ingested} ingested, ${rawPruned} raw pruned)`,
      );
      committed = result.committed;
      if (!result.committed) {
        commitSkipped =
          result.reason === "nothing-to-commit" || result.reason === "no-paths"
            ? "nothing-to-commit"
            : result.reason === "not-a-git-repo"
              ? "not-a-git-repo"
              : "git-error";
      }
    }

    // ---- 4. opt-in push ----
    let pushed = false;
    let pushSkipped: ArchivePushSkip | undefined;
    if (!config.sync.autoPush) {
      pushSkipped = "off";
    } else {
      ({ pushed, skip: pushSkipped } = pushCurrentBranch(ctx.repoRoot));
    }

    return {
      ran: true,
      lockSkipped: false,
      catchUp,
      rawPruned,
      retentionDays,
      committed,
      ...(commitSkipped !== undefined ? { commitSkipped } : {}),
      pushed,
      ...(pushSkipped !== undefined ? { pushSkipped } : {}),
    };
  } finally {
    releaseLock();
  }
}
