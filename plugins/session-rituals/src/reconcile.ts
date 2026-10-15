// Cross-machine reconcile for an instance repo whose branch diverged only by
// framework-made commits — the "it says diverged every session" class.
//
// Two kinds of LOCAL (unpushed) commit are safe to reconcile without asking:
//   - archive-only commits (conversation archive / ontos sync files — unique
//     per-session paths): REPLAYED onto the remote tip;
//   - REDUNDANT commits: every path the commit touches already has identical
//     content on the remote tip (typically the same `vortex update` applied on
//     both machines). They carry nothing the remote lacks, so they are DROPPED.
// Anything else on our side is the user's own work and is left for them.
//
// Moved here from cli-dispatch.ts so `vortex update` (commands/vortex.ts, which
// cli-dispatch imports) can run the same reconcile right after its own commit.

import { lstatSync } from "node:fs";
import { join } from "node:path";
import { gitOut, gitNet, detectInterruptedGitOp, isArchiveOnlyCommit } from "./archive-sync.js";

/**
 * Compare two ownership-manifest texts ignoring the legacy per-machine
 * `generatedAt` stamp — the one field that made two machines' identical
 * updates differ. Anything unparseable compares unequal (conservative).
 */
export function ownershipManifestsEquivalent(a: string, b: string): boolean {
  try {
    const pa = JSON.parse(a) as Record<string, unknown>;
    const pb = JSON.parse(b) as Record<string, unknown>;
    if (!pa || !pb || typeof pa !== "object" || typeof pb !== "object") return false;
    delete pa.generatedAt;
    delete pb.generatedAt;
    return stableJson(pa) === stableJson(pb);
  } catch {
    return false;
  }
}

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/**
 * The tree entry of `path` in `rev` as `"<mode> <type> <oid>"` (so a mode change
 * or a submodule gitlink compares as different), or null when the path does not
 * exist there. The path is matched LITERALLY (`--literal-pathspecs`), never as a
 * glob. Throws on a git error so callers stay conservative.
 */
function entryAt(repoRoot: string, rev: string, path: string): string | null {
  const out = gitOut(repoRoot, ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", rev, "--", path]);
  for (const rec of out.split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    if (rec.slice(tab + 1) === path) return rec.slice(0, tab);
  }
  return null;
}

/**
 * True when commit `sha` carries nothing the remote tip `upstream` lacks: a
 * single-parent, non-empty commit where EVERY path it touches has the same
 * content in `sha` as in `upstream` (a deletion counts when the path is also
 * absent upstream). The ownership manifest is compared modulo the legacy
 * `generatedAt` stamp. Content-based, never message-based. Conservative on
 * anything unusual (merge, empty, unreadable → false).
 */
export function isRedundantCommit(
  repoRoot: string,
  sha: string,
  upstream: string,
  ownershipRel: string,
): boolean {
  try {
    const parents = gitOut(repoRoot, ["rev-list", "--parents", "-n", "1", sha]).trim().split(/\s+/);
    if (parents.length !== 2) return false;
    const paths = gitOut(repoRoot, ["diff-tree", "--no-renames", "--no-commit-id", "--name-only", "-r", "-z", sha])
      .split("\0")
      .filter(Boolean);
    if (paths.length === 0) return false;
    for (const p of paths) {
      const mine = entryAt(repoRoot, sha, p);
      const theirs = entryAt(repoRoot, upstream, p);
      if (mine === theirs) continue; // same mode+type+object, or absent on both sides
      if (p !== ownershipRel || mine === null || theirs === null) return false;
      const [mMode, mType, mOid] = mine.split(" ");
      const [tMode, tType, tOid] = theirs.split(" ");
      if (mType !== "blob" || tType !== "blob" || mMode !== tMode) return false;
      const a = gitOut(repoRoot, ["cat-file", "blob", mOid!]);
      const b = gitOut(repoRoot, ["cat-file", "blob", tOid!]);
      if (!ownershipManifestsEquivalent(a, b)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Layer-1 invisible-sync auto-seal. When the session-start ff-pull fails because
 * the branch DIVERGED (both machines committed) AND every LOCAL (unpushed)
 * diverged commit is an archive-only commit, the local side is cosmetic churn:
 * archive files carry a unique per-session UUID, so replaying them onto the
 * remote tip touches files no human edits, and in practice never conflicts.
 * Replay the local commits onto the remote with a rebase so the user is never
 * asked to reconcile churn they did not create. Returns the calm summary on a
 * successful seal, or null when not applicable (the caller then reports a
 * conflict).
 *
 * Redundant local commits (see {@link isRedundantCommit}) are also accepted when
 * `ownershipRel` is given: the same framework update applied on both machines
 * made two different commits for the same result, and a rebase would conflict on
 * the legacy `generatedAt` stamp. In that case a backup branch is created first,
 * HEAD is moved to the remote tip, and only the archive-only commits are
 * re-applied (cherry-pick) — the redundant ones are dropped. Any failure restores
 * the pre-seal HEAD.
 *
 * Only the LOCAL side must be archive-only (broadened 2026-06-18). The common
 * cross-machine case is one machine accruing only conversation archives while the
 * OTHER ships real work (docs, a release); the remote then carries human commits,
 * which the original "both sides archive-only" gate refused — leaving a "diverged"
 * report every session. Replaying our archive commits onto that remote is exactly
 * the manual pull the user would otherwise run by hand, so it is safe to automate.
 * A NON-archive, non-redundant commit on OUR side still defers to the user: that
 * is their own work, and only they decide how to reconcile it.
 *
 * The classifier is path-only, so "conflict-free" is a strong-in-practice
 * property, not a proof: a remote commit COULD in principle touch the same
 * archive path our local commit does (UUID filenames make this near-impossible,
 * but it is not structurally prevented). That case is safe by the abort path
 * below, not by the no-conflict claim — a conflicting rebase is caught, aborted
 * (HEAD restored on the clean tree), and we return null, falling back to the same
 * "diverged" report the old gate produced. So the worst case of the broadened
 * gate is a rare wasted rebase attempt that self-heals — never data loss or an
 * auto-resolved conflict (Codex review, 2026-06-18).
 *
 * Conservative by construction — every concern from the 2026-06-17 Codex review
 * is closed here:
 *   - **Pre-existing interrupted op → never touch.** If the repo is already
 *     mid-rebase/-merge/-cherry-pick, return null up front: that state is the
 *     user's (or another tool's) to finish, and our cleanup below must only ever
 *     undo state WE created.
 *   - **Frozen target (no TOCTOU).** Fetch ONCE, resolve `@{upstream}` to a
 *     concrete OID, classify against that OID, and rebase onto that SAME OID —
 *     never `git pull` (which would re-fetch and could splice in newer,
 *     unvalidated, possibly-human commits between the check and the rebase).
 *   - **Clean tree only (no autostash).** Auto-seal only when there are no
 *     uncommitted changes to tracked files (untracked files such as not-yet-
 *     committed transcripts are fine — rebase tolerates them, and at session
 *     start the tracked tree is normally clean). A dirty tree is handed to the
 *     user instead of being autostashed across a rebase — which removes the
 *     "stash fails to re-apply after history was already rewritten" failure mode
 *     entirely.
 *   - **State-aware rollback.** On rebase trouble, abort ONLY if a rebase is
 *     actually in progress (one we just started); with a clean tree that fully
 *     restores the pre-rebase HEAD.
 * A process kill mid-rebase can still leave rebase state — the existing
 * interrupted-op carryover signal surfaces that next session; the mutation
 * window is minimized (clean tree + unique files = a fast, conflict-free rebase).
 */
export function attemptArchiveOnlyAutoseal(
  repoRoot: string,
  archiveRel: string,
  ownershipRel?: string,
): { summary: string; backupBranch?: string } | null {
  try {
    // A pre-existing interrupted op is not ours to clean up.
    if (detectInterruptedGitOp(repoRoot)) return null;

    // Freeze the target: fetch once, pin the exact upstream OID, and use it for
    // BOTH the classification and the rebase — no `git pull` re-fetch in between.
    gitNet(repoRoot, ["fetch"], 30_000);
    const upstream = gitOut(repoRoot, ["rev-parse", "@{upstream}"]).trim();
    if (!upstream) return null;
    // Pin the local side too, so a concurrent op moving HEAD between this
    // classification and the rebase below cannot make us replay unvalidated
    // local commits (Codex round 2, 2026-06-17).
    const headAtCheck = gitOut(repoRoot, ["rev-parse", "HEAD"]).trim();

    const [a, b] = gitOut(repoRoot, ["rev-list", "--left-right", "--count", `HEAD...${upstream}`])
      .trim()
      .split(/\s+/);
    const ahead = Number(a ?? 0) || 0;
    const behind = Number(b ?? 0) || 0;
    if (ahead === 0 || behind === 0) return null; // not a true divergence

    // Classify only OUR side, oldest first. Archive-only commits are replayed;
    // redundant commits are dropped; anything else defers to the user.
    const localDiverged = gitOut(repoRoot, ["rev-list", "--reverse", `${upstream}..HEAD`])
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (localDiverged.length === 0) return null;
    const replay: string[] = [];
    const drop: string[] = [];
    for (const sha of localDiverged) {
      if (isArchiveOnlyCommit(repoRoot, sha, archiveRel)) replay.push(sha);
      else if (ownershipRel && isRedundantCommit(repoRoot, sha, upstream, ownershipRel)) drop.push(sha);
      else return null; // human work on our side — the user decides how to reconcile
    }

    // Clean tree only: refuse if any TRACKED file has uncommitted changes
    // (`--untracked-files=no` ignores pending transcripts, which rebase tolerates).
    if (gitOut(repoRoot, ["status", "--porcelain", "--untracked-files=no"]).trim()) {
      return null;
    }

    // Both rebase and `checkout -B` refuse to overwrite local edits and
    // untracked files — but silently overwrite IGNORED ones (git treats them as
    // expendable; they were never in git, so nothing could restore them). So
    // refuse when any path the remote has and our HEAD lacks (an add, or the
    // new side of a rename — renames are disabled so both show) already exists
    // on disk.
    const changed = gitOut(repoRoot, ["diff", "--name-only", "--no-renames", "-z", headAtCheck, upstream])
      .split("\0")
      .filter(Boolean);
    for (const p of changed) {
      if (entryAt(repoRoot, headAtCheck, p) === null && onDisk(join(repoRoot, p))) return null;
    }

    let branch = "";
    if (drop.length > 0) {
      try {
        branch = gitOut(repoRoot, ["symbolic-ref", "-q", "--short", "HEAD"]).trim();
      } catch {
        return null; // detached HEAD — not a branch we should move
      }
      if (!branch) return null;
    }

    // Final pre-mutation re-check, immediately before the one mutating call: bail
    // if HEAD moved or any git op appeared since we classified. This shrinks the
    // concurrency window to near-zero; it does not erase the inherent TOCTOU (a
    // git-level lock would), but the rest of the session-start git path accepts
    // the same sub-second race. (Codex round 2, 2026-06-17.)
    if (gitOut(repoRoot, ["rev-parse", "HEAD"]).trim() !== headAtCheck) return null;
    if (detectInterruptedGitOp(repoRoot)) return null;

    if (drop.length === 0) {
      try {
        gitNet(repoRoot, ["rebase", upstream], 30_000); // onto the exact validated OID
        return {
          summary: `synced across machines — replayed ${ahead} local archive commit(s) onto ${behind} remote commit(s) (clean rebase)`,
        };
      } catch {
        // Roll back ONLY a rebase we actually started; with a clean tree this fully
        // restores HEAD. If none is in progress (rebase refused to start), there is
        // nothing to abort — fall through to the conflict report.
        if (detectInterruptedGitOp(repoRoot)) {
          try {
            gitOut(repoRoot, ["rebase", "--abort"]);
          } catch {
            // best-effort
          }
        }
        return null;
      }
    }

    // Drop path: backup branch → move the branch to the remote tip → re-apply
    // the archive commits. The backup keeps every dropped commit reachable.
    // `checkout -B` (not `reset --hard`): if a concurrent process edited a
    // tracked file after the clean check, git carries the edit along or refuses
    // — it never discards it.
    let backupBranch = `backup/vortex-reconcile-${stamp()}`;
    try {
      gitOut(repoRoot, ["branch", backupBranch, headAtCheck]);
    } catch {
      backupBranch = `${backupBranch}-${headAtCheck.slice(0, 8)}`; // same-second collision
      gitOut(repoRoot, ["branch", backupBranch, headAtCheck]);
    }
    try {
      gitOut(repoRoot, ["checkout", "-q", "-B", branch, upstream]);
      for (const sha of replay) {
        try {
          gitOut(repoRoot, ["cherry-pick", sha]);
        } catch (e) {
          // An archive commit whose content the remote already has becomes
          // empty — skip it; any other stop (a real conflict) rolls back below.
          const clean = !gitOut(repoRoot, ["status", "--porcelain", "--untracked-files=no"]).trim();
          if (detectInterruptedGitOp(repoRoot) === "CHERRY_PICK_HEAD" && clean) {
            gitOut(repoRoot, ["cherry-pick", "--skip"]);
          } else {
            throw e;
          }
        }
      }
    } catch {
      try {
        if (detectInterruptedGitOp(repoRoot)) gitOut(repoRoot, ["cherry-pick", "--abort"]);
      } catch {
        // best-effort
      }
      try {
        gitOut(repoRoot, ["checkout", "-q", "-B", branch, headAtCheck]);
        gitOut(repoRoot, ["branch", "-q", "-D", backupBranch]); // fully restored — no backup needed
      } catch {
        // best-effort — the backup branch still holds the pre-seal state
      }
      return null;
    }
    const replayed = replay.length > 0 ? `, replayed ${replay.length} local archive commit(s)` : "";
    return {
      summary: `synced across machines — dropped ${drop.length} local commit(s) the remote already had (same framework update made on both machines)${replayed}; backup kept on branch ${backupBranch}`,
      backupBranch,
    };
  } catch {
    return null;
  }
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** True when anything — including a dangling symlink — occupies `abs`. */
function onDisk(abs: string): boolean {
  try {
    lstatSync(abs);
    return true;
  } catch {
    return false;
  }
}
