#!/usr/bin/env node
// VortEX SessionStart hook — read-only start-of-session report.
//
// Register it from an instance's `.claude/settings.json` (see
// `.claude/settings.example.json` at the framework root). At session start it:
//   1. fast-forward pulls when a remote exists (conflicts reported, NEVER
//      resolved; `git push` is never run here),
//   2. resolves an optional environment label,
//   3. emits a read-only report (data counts + most recent worklog) to stdout
//      so the host injects it as session context.
//
// This is the operational session ritual (auto, not proposed — AGENT.md
// "Default behaviors"). Auto *writes* (worklog backfill / session-end flush)
// are a later slice and intentionally not here.
//
// Requires the workspace to be built (`npm run build`) so `@vortex-os/*`
// resolve. Runs from the instance/repo root (the hook's cwd).

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeContext } from "@vortex-os/core";
import {
  collectSessionStartReport,
  renderSessionStartReport,
} from "@vortex-os/session-rituals";

const repoRoot = process.cwd();
const ctx = makeContext(repoRoot);

// Environment label (this slice: explicit). VORTEX_ENV wins; else the first
// line of `.agent/environment`. Signal-based auto-detection is a later slice.
let environment = process.env.VORTEX_ENV?.trim() || null;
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
process.stdout.write(renderSessionStartReport(report, { git }));
