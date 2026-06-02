#!/usr/bin/env node
// VortEX SessionStart hook — read-only start-of-session report.
//
// Register it from an instance's `.claude/settings.json` (see
// `.claude/settings.example.json` at the framework root). At session start it:
//   1. honors `autoRecord.sessionStart` in `<agentDir>/vortex.json` (skips if off),
//   2. resolves an environment label (config signal rules > VORTEX_ENV > .agent/environment),
//   3. fast-forward pulls when a remote exists (conflicts reported, NEVER
//      resolved; `git push` is never run here),
//   4. emits a read-only report (data counts + most recent worklog) to stdout
//      so the host injects it as session context.
//
// Operational session ritual (auto, not proposed — AI-RULES.md "Default
// behaviors"). Auto *writes* are the SessionEnd hook's job, not this one.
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
  catchUpSessions,
} from "@vortex-os/session-rituals";

const repoRoot = process.cwd();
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

const report = await collectSessionStartReport(ctx, { environment });

// Backfill detection: days with commits but no worklog (git-based; no LLM).
// The agent backfills the flagged days (AI-RULES.md "Default behaviors").
let missingWorklogDays = [];
try {
  const out = execFileSync(
    "git",
    ["log", "--since=7 days ago", "--pretty=%cd", "--date=short"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  const commitDays = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  missingWorklogDays = detectWorklogGaps(commitDays, report.recentWorklogDates);
} catch {
  // no git / no history — skip gap detection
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

process.stdout.write(renderSessionStartReport(report, { git, missingWorklogDays, catchUp }));
