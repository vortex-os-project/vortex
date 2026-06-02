#!/usr/bin/env node
// VortEX SessionEnd hook — ensure the working day has a worklog (safety net).
//
// The in-session agent writes the rich worklog at wind-down (AI-RULES.md
// "Default behaviors") — it has the conversation and can summarize. This
// hook is only the net: if the agent didn't, and the session did persistent
// work, make sure the day isn't structurally lost.
//
// Honors `autoRecord.worklog` in `<agentDir>/vortex.json` (skips if off).
// At most one entry per day (ensureWorklogEntry is idempotent). Gated on git
// activity so trivial chat-only sessions don't create empty stubs:
//   - uncommitted changes, or
//   - at least one commit dated today.
// Not a git repo → skip (the agent remains the primary path). A later slice
// adds session-archive-based backfill + signal-based gating for non-git use.

import { execFileSync } from "node:child_process";
import { makeContext, loadVortexConfig } from "@vortex-os/core";
import { ensureWorklogEntry } from "@vortex-os/session-rituals";

const repoRoot = process.cwd();
const ctx = makeContext(repoRoot);
const config = loadVortexConfig(ctx);

function hadActivityToday() {
  try {
    const dirty = execFileSync("git", ["status", "--porcelain"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim();
    if (dirty) return true;
    const since = new Date();
    since.setHours(0, 0, 0, 0);
    const commits = execFileSync(
      "git",
      ["log", "--oneline", `--since=${since.toISOString()}`],
      { cwd: repoRoot, encoding: "utf8" },
    ).trim();
    return commits.length > 0;
  } catch {
    return false; // not a git repo (or git unavailable) — skip the net
  }
}

if (config.autoRecord.worklog && hadActivityToday()) {
  const res = await ensureWorklogEntry(ctx, {
    body:
      "_Auto-created at session end (work detected but no worklog written). " +
      "Enrich with the session's work, or remove if there is nothing to log._",
  });
  if (res.created) {
    process.stdout.write(`VortEX: created worklog ${res.path}\n`);
  }
}
