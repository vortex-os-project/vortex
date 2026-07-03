// SessionEnd self-detach — run the archive sync in a child that survives the
// host's teardown, and return the hook itself immediately.
//
// WHY: Claude Code cancels a still-running SessionEnd hook when the user quits
// (Ctrl+D / Ctrl+C tear the process tree down before the hook finishes), so an
// inline `vortex session-end` dies mid-archive on the most common exit path and
// the terminal shows a noisy "SessionEnd hook … failed: Hook cancelled" every
// time. Detaching flips that: the hook process exits within milliseconds (so
// there is nothing left to cancel — no error line) while a fully detached child
// finishes the archive/commit/push after the host is gone.
//
// EVIDENCE, both ways (keep honest — the two measurements disagree and both are
// real):
//   - 2026-06-11 (finalize.ts): a detached child spawned from the STATUSLINE
//     died with its Claude Code host — that measurement is why session-end was
//     "deliberately not detached" until now.
//   - 2026-06-28 → 2026-07-03 (maintainer's instance, Windows): the same spawn
//     shape used HERE — the hook command itself spawns the detached child and
//     exits at once — survived host teardown on every session end for five
//     days, each run logging a completed "archived, committed, pushed" line to
//     data/_indexes/.session-end.log. The plausible difference: the hook parent
//     is already gone when the host reaps its process tree, so the orphaned
//     child is no longer reachable through it.
//   Worst case on a machine where the child IS killed: the sync simply did not
//   run — exactly the pre-0.14.2 behavior, and the standing self-heal covers it
//   (session-start / catch-up re-ingests everything). The inline variant loses
//   the same work anyway whenever the host cancels it, and noisily.
//
// Escape hatches: a TTY stdin (a human running `vortex session-end` in a
// terminal) and the VORTEX_SESSION_END_INLINE env (set for the child itself,
// settable by hand for debugging) both run the original inline path.

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";

/** Env marker: set on the detached child (and available as a manual opt-out). */
export const SESSION_END_INLINE_ENV = "VORTEX_SESSION_END_INLINE";

/** Machine-local log (data/_indexes/ is gitignored): failures stay visible. */
function logPath(repoRoot: string): string {
  return join(repoRoot, "data", "_indexes", ".session-end.log");
}

/** Keep the log bounded: trim to the last ~32KB once it exceeds ~64KB. */
function trimLog(file: string): void {
  try {
    if (existsSync(file) && statSync(file).size > 64 * 1024) {
      writeFileSync(file, readFileSync(file, "utf8").slice(-32 * 1024));
    }
  } catch {
    /* best-effort */
  }
}

/** Read the hook's stdin payload without ever blocking shutdown: resolve at
 * EOF, on error, after a 1s safety timer (the host closes stdin right after
 * writing the small JSON, so the timer is the never-closed edge case), or at a
 * 256K-CHARACTER cap (the payload is a few hundred ASCII chars, so chars ≈
 * bytes here; the cap exists to make the bound real, not to be byte-exact).
 * Every finish path detaches the listeners and pauses the stream so a
 * still-open stdin can never keep the parent's event loop — and therefore the
 * hook — alive. The caller keeps the returned payload and passes it BOTH to
 * the detached child and to the inline fallback, so no path loses it. */
export function readStdinBounded(timeoutMs = 1000, maxChars = 256 * 1024): Promise<string> {
  return new Promise((resolve) => {
    let payload = "";
    let done = false;
    const onData = (c: string) => {
      payload += c;
      if (payload.length >= maxChars) finish();
    };
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        process.stdin.off("data", onData);
        process.stdin.off("end", finish);
        process.stdin.off("error", finish);
        process.stdin.pause();
      } catch {
        /* best-effort */
      }
      resolve(payload.slice(0, maxChars));
    };
    const timer = setTimeout(finish, timeoutMs);
    try {
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", onData);
      process.stdin.on("end", finish);
      process.stdin.on("error", finish);
    } catch {
      finish();
    }
  });
}

/**
 * Decide whether this invocation should hand off to a detached child.
 * Inline when: the child marker/opt-out env is set, or stdin is a TTY (a human
 * at a terminal — the host-teardown problem does not exist there, and inline
 * keeps the output visible).
 */
export function sessionEndShouldDetach(): boolean {
  if (process.env[SESSION_END_INLINE_ENV]) return false;
  if (process.stdin.isTTY) return false;
  return true;
}

/**
 * Spawn `session-end` fully detached, forward the already-captured hook
 * payload to it (finalize needs `transcript_path`), and resolve once it is
 * safe for the parent to exit — after the payload write has FLUSHED to the
 * pipe (the flush boundary is the child stdin's 'finish'/'error' event,
 * guarded at 3s so the hook can never hang). The caller reads stdin FIRST
 * (readStdinBounded) and passes the payload here; on a `false` return it runs
 * the inline path with the SAME payload, so no fallback loses the finalize
 * signal (Codex round 2, finding 1). `false` = fail-open: CLI entry not
 * resolvable, spawn failed, or launch state unknown at the guard.
 */
export async function relaunchSessionEndDetached(repoRoot: string, payload: string): Promise<boolean> {
  // Absolute path: the child spawns with cwd=repoRoot, so a relative argv[1]
  // (direct `node ./bin/vortex.mjs` from elsewhere) would resolve against the
  // wrong base there even though existsSync passed here.
  const cliEntry = process.argv[1] ? resolvePath(process.argv[1]) : "";
  if (!cliEntry || !existsSync(cliEntry)) return false;

  const file = logPath(repoRoot);
  trimLog(file);
  let logFd: number | "ignore" = "ignore";
  try {
    mkdirSync(dirname(file), { recursive: true });
    logFd = openSync(file, "a");
    writeSync(logFd, `\n===== ${new Date().toISOString()} · vortex session-end (detached) =====\n`);
  } catch {
    logFd = "ignore"; // no log → still spawn, discard child output
  }
  const note = (m: string) => {
    try {
      if (typeof logFd === "number") writeSync(logFd, m + "\n");
    } catch {
      /* best-effort */
    }
  };
  const childOut = logFd === "ignore" ? "ignore" : logFd;

  return await new Promise<boolean>((resolve) => {
    let settled = false;
    let guard: NodeJS.Timeout | null = null;
    let child: ReturnType<typeof spawn> | null = null;
    // Single settle point: close the parent's copy of the log fd (the child
    // inherited its own at spawn), release the guard, unref the child so the
    // parent can exit either way. `false` sends the caller down the inline
    // path — a possibly-still-running child is harmless there, because the
    // whole archive sync serializes on data/_session-archive/.sync.lock and
    // the second runner skips ("archive sync skipped").
    const settle = (handedOff: boolean) => {
      if (settled) return;
      settled = true;
      if (guard) clearTimeout(guard);
      if (!handedOff) {
        // Not handing off: sever our end of the child's stdin pipe so a
        // half-launched child can never keep this process — the hook — alive
        // (on the handed-off path the pipe has already flushed and ended).
        try {
          child?.stdin?.destroy();
        } catch {
          /* */
        }
      }
      try {
        child?.unref();
      } catch {
        /* */
      }
      try {
        // Invalidate BEFORE closing so a late note() can never write to a
        // reused fd number; the child holds its own inherited copy.
        const fd = logFd;
        logFd = "ignore";
        if (typeof fd === "number") closeSync(fd);
      } catch {
        /* */
      }
      resolve(handedOff);
    };

    try {
      child = spawn(process.execPath, [cliEntry, "session-end"], {
        cwd: repoRoot,
        detached: true,
        windowsHide: true,
        env: { ...process.env, [SESSION_END_INLINE_ENV]: "1" },
        // stdin = pipe (payload forwarded); stdout/stderr → the log fd, which
        // the child keeps writing to after this parent exits.
        stdio: ["pipe", childOut, childOut],
      });
    } catch (e) {
      note(`spawn threw: ${(e as Error)?.message ?? e}`);
      settle(false); // caller falls back to inline
      return;
    }

    child.once("error", (e) => {
      note(`spawn failed: ${(e as Error)?.message ?? e}`);
      settle(false); // spawn never happened → inline fallback
    });
    // Ambiguity guard: neither 'spawn' nor the stdin flush fired in 3s. Treat
    // as NOT handed off — the inline fallback guarantees the work is at least
    // attempted, and the sync lock de-duplicates if the child is in fact alive
    // (Codex round 1, finding 4: don't classify an unknown launch as success).
    guard = setTimeout(() => {
      note("(exit guard 3s — launch state unknown, falling back inline; sync lock dedupes)");
      settle(false);
    }, 3000);

    child.once("spawn", () => {
      note(`launched pid=${child?.pid} (payloadChars=${payload.length})`);
      const sin = child?.stdin;
      if (!sin) {
        settle(true);
        return;
      }
      // Exit only after 'finish' — the documented boundary at which end()ed
      // data has been flushed to the underlying pipe, so the payload survives
      // the parent's exit. The child closing its stdin early (EPIPE) is
      // harmless — the inline run falls back to a filesystem scan.
      sin.on("error", (e: NodeJS.ErrnoException) => {
        note(`stdin forward error (child will scan-fallback): ${e?.code ?? e?.message ?? e}`);
        settle(true);
      });
      sin.once("finish", () => settle(true));
      try {
        sin.write(payload);
        sin.end();
      } catch (e) {
        note(`stdin write threw (child will scan-fallback): ${(e as Error)?.message ?? e}`);
        settle(true);
      }
    });
  });
}
