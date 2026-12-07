#!/usr/bin/env node
// VortEX SessionStart hook — start-of-session report (+ idempotent memory-index reindex).
//
// Register it from an instance's `.claude/settings.json` (see
// `.claude/settings.example.json` at the framework root). At session start it:
//   1. honors `autoRecord.sessionStart` in `<agentDir>/vortex.json` (skips if off),
//   2. resolves an environment label (config signal rules > VORTEX_ENV > .agent/environment),
//   3. fast-forward pulls when a remote exists (conflicts reported, NEVER
//      resolved; `git push` is never run here),
//   4. auto-reindexes a stale memory index (idempotent, gated by
//      `autoRecord.reindex`, skipped on a diverged pull),
//   5. rebuilds the always-on bundle (`data/_indexes/always-on.md` — the user's
//      `scope: always` rules, imported by the host file; machine-local),
//   5b. folds not-yet-archived transcripts into the local search archive
//      (catch-up; gated by `autoRecord.archive`),
//   6. emits the start-of-session report (data counts + most recent worklog) to
//      stdout so the host injects it as session context.
//
// Operational session ritual (auto, not proposed — AI-RULES.md "Default
// behaviors"). Writes here are operational plumbing only — the idempotent
// memory-index reindex and session catch-up/archive (both gated by config);
// worklog backfill is left to the in-session agent (it has the context).
// Requires the workspace built (`npm run build`) so `@vortex-os/*` resolve.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { makeContext, loadVortexConfig, resolveEnvironment } from "@vortex-os/core";
import {
  collectSessionStartReport,
  renderSessionStartReport,
  detectWorklogGaps,
  gapWindowSinceArg,
  autoReindexMemory,
  generateAlwaysOnBundle,
  alwaysOnReadNowReasons,
  detectImportingHost,
  measureRuleCost,
  catchUpSessions,
  resolveRepoRoot,
} from "@vortex-os/session-rituals";

// Same resolution the CLI uses — env override, then cwd, then the nearest
// ENCLOSING instance, then the global pointer. Raw `process.cwd()` here used to
// make a session opened in a subdirectory of an instance write a nested `data/`
// tree into that subdirectory instead of into the instance.
const repoRoot = resolveRepoRoot();
const ctx = makeContext(repoRoot);
const config = loadVortexConfig(ctx);
if (!config.autoRecord.sessionStart) process.exit(0); // disabled via vortex.json

// Environment label: config signal rules first, then VORTEX_ENV, then a
// `.agent/environment` file's first line.
let environment = resolveEnvironment(config, {
  hostname: hostname(),
  env: process.env,
  pathExists: existsSync,
});
if (!environment) environment = process.env.VORTEX_ENV?.trim() || null;
if (!environment) {
  const envFile = join(repoRoot, ".agent", "environment");
  if (existsSync(envFile)) {
    environment = readFileSync(envFile, "utf8").split(/\r?\n/)[0]?.trim() || null;
  }
}

// Fast-forward pull when a remote exists. Conflicts are reported, never
// resolved; push is never run.
let git = null;
try {
  const remotes = execFileSync("git", ["remote"], { cwd: repoRoot, encoding: "utf8" }).trim();
  if (remotes) {
    try {
      const out = execFileSync("git", ["pull", "--ff-only"], { cwd: repoRoot, encoding: "utf8" });
      const lastLine = out.trim().split(/\r?\n/).pop() || "up to date";
      git = { ran: true, summary: lastLine, conflict: false };
    } catch {
      git = { ran: true, summary: "fast-forward pull failed (diverged or dirty tree)", conflict: true };
    }
  }
} catch {
  // not a git repo — skip silently
}

// Auto-reindex the on-demand memory index when stale (mechanical, idempotent;
// gated by autoRecord.reindex). After pull, before the report (staleness is
// computed during collection). Skipped when the pull diverged.
if (config.autoRecord.reindex && !git?.conflict) {
  await autoReindexMemory(ctx);
}

// The user's always-on rules travel in the generated bundle, not in the report.
let alwaysOn;
try {
  const bundle = await generateAlwaysOnBundle(ctx);
  if (bundle) {
    const readNow = alwaysOnReadNowReasons({
      ctx,
      bundle,
      sessionCwd: process.env.CLAUDE_PROJECT_DIR?.trim() || process.cwd(),
      host: detectImportingHost(),
    });
    alwaysOn = { ...bundle, readNow };
  }
} catch {
  // best-effort — the report still renders
}

const report = await collectSessionStartReport(ctx, { environment });

// Backfill detection: days with commits but no worklog (git-based; no LLM).
// The agent reconstructs those worklogs (AI-RULES.md "Default behaviors").
// Gated on worklog + backfill being on and a clean pull.
let missingWorklogDays = [];
if (config.autoRecord.worklog && config.autoRecord.backfill && !git?.conflict) {
  try {
    const out = execFileSync(
      "git",
      ["log", `--since=${gapWindowSinceArg()}`, "--pretty=%cd", "--date=short"],
      { cwd: repoRoot, encoding: "utf8" },
    );
    const commitDays = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    missingWorklogDays = detectWorklogGaps(commitDays, report.recentWorklogDates);
  } catch {
    // no git / no history — skip gap detection
  }
}

// Catch-up: archive this machine's not-yet-archived transcripts and index any
// normalized transcripts pulled from another machine (AI-RULES.md "Default
// behaviors"). Text-only — vectorization is deferred so start stays fast. Gated
// by autoRecord.archive; best-effort so a missing archive backend never blocks
// session start.
let catchUp = null;
if (config.autoRecord.archive) {
  try {
    catchUp = await catchUpSessions(ctx);
  } catch {
    // archive backend unavailable (e.g. better-sqlite3 not built) — skip
  }
}

process.stdout.write(
  renderSessionStartReport(report, { git, missingWorklogDays, catchUp, alwaysOn, ruleCost: measureRuleCost(ctx) }),
);
