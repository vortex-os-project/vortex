// `vortex upgrade` — bring a local npm instance fully up to date in ONE step.
//
// WHY (2026-12-05): updating meant several manual commands (install base, `vortex
// update`, then `npm update` per add-on — and in 0.x a caret pin silently blocks a
// new minor), it failed with EBUSY whenever the dashboard was running, and npm's raw
// warnings left non-specialist users unsure whether anything broke. So installs
// stayed old for weeks and later jumps got bigger and scarier. This command does the
// whole sequence, rolls back on failure, and ends with a short summary the agent can
// relay in the user's language.
//
// Sequence: plan (registry) → back up package.json + lockfile → stop this instance's
// dashboard if it runs → `npm install <pkg>@<exact latest> …` (pins become ^latest,
// so the 0.x caret trap is cleared) → `npm audit fix` (never --force) → the NEW
// base's `vortex update` (templates + its own framework commit) → restart the
// dashboard → summary (versions, CHANGELOG headings since the old version, remaining
// audit counts). A failed install restores both files and re-runs `npm install`.
//
// Scope: a LOCAL npm instance only. pnpm/yarn or a global base get the printed
// manual command instead (their lockfiles/locations are not ours to rewrite).

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ModuleContext } from "@vortex-os/core";
import { buildInstallCommand, cleanNpmEnv, compareSemver, queryNpmAudit, queryNpmLatest, type AuditSummary } from "./update-check.js";
import { checkAddonUpdates } from "./addon-check.js";

const BASE = "@vortex-os/base";
/** Only `@vortex-os/<name>@<x.y.z>` ever reaches the npm command line. */
const TARGET_RE = /^@vortex-os\/[a-z0-9][a-z0-9-]*@\d+\.\d+\.\d+$/;

export interface UpgradeTarget {
  readonly pkg: string;
  readonly from: string | null;
  readonly to: string;
}

export interface RunResult {
  readonly status: number;
  /** stdout + stderr (for messages). */
  readonly output: string;
  /** stdout only, when available — machine-readable results are read from here (round 4). */
  readonly stdout?: string;
}

/** Everything with side effects, injectable for tests. */
export interface UpgradeDeps {
  latest(pkg: string): string | null;
  addons(): { pkg: string; installed: string | null; latest: string | null; behind: boolean }[];
  audit(): AuditSummary | null;
  npm(args: readonly string[]): RunResult;
  /** Run the INSTALLED base CLI (after install: the new version) with args. */
  vortex(args: readonly string[]): RunResult;
  /** Stop this instance's dashboard; true when one was running and is now stopped. */
  stopDashboard(): Promise<boolean>;
  now(): Date;
}

export function readJsonVersion(path: string): string | null {
  try {
    const v = (JSON.parse(readFileSync(path, "utf8")) as { version?: unknown }).version;
    return typeof v === "string" ? v.trim() : null;
  } catch {
    return null;
  }
}

/** Which packages move, and to what. Pure. */
export function planTargets(
  base: { installed: string | null; latest: string | null },
  addons: readonly { pkg: string; installed: string | null; latest: string | null; behind: boolean }[],
): UpgradeTarget[] {
  const out: UpgradeTarget[] = [];
  if (base.latest && compareSemver(base.latest, base.installed ?? "0.0.0") === 1) {
    out.push({ pkg: BASE, from: base.installed, to: base.latest });
  }
  for (const a of addons) {
    if (a.behind && a.latest) out.push({ pkg: a.pkg, from: a.installed, to: a.latest });
  }
  return out.filter((t) => TARGET_RE.test(`${t.pkg}@${t.to}`));
}

/**
 * CHANGELOG headings (`## [<pkg> <ver>] — <date>`) for versions in (from, to], plus
 * each entry's bold lead (`- **…**`), newest first. Pure. The changelog ships inside
 * base, so this works offline right after the install.
 */
export function changelogDigest(changelog: string, targets: readonly UpgradeTarget[], maxLeads = 3): string[] {
  const lines = changelog.split(/\r?\n/);
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const m = /^## \[(@vortex-os\/[a-z0-9-]+) (\d+\.\d+\.\d+)\]\s*—?\s*(.*)$/.exec(lines[i]!);
    if (!m) continue;
    const t = targets.find((x) => x.pkg === m[1]);
    if (!t) continue;
    const ver = m[2]!;
    // A not-yet-released heading describes work that is not in the installed package.
    if (/unreleased/i.test(m[3] ?? "")) continue;
    if (compareSemver(ver, t.to) === 1) continue; // newer than what we installed
    if (t.from && compareSemver(ver, t.from) !== 1) continue; // already had it
    // One heading per package version, even if the changelog repeats it.
    if (seen.has(`${m[1]}@${ver}`)) continue;
    seen.add(`${m[1]}@${ver}`);
    out.push(`${m[1]} ${ver}${m[3] ? ` (${m[3].trim()})` : ""}`);
    let leads = 0;
    for (let j = i + 1; j < lines.length && !lines[j]!.startsWith("## "); j++) {
      const lead = /^- \*\*(.+?)\*\*/.exec(lines[j]!);
      if (lead && leads < maxLeads) {
        out.push(`  · ${lead[1]}`);
        leads++;
      }
    }
  }
  return out;
}

/** `vortex update`'s JSON result object (from stdout), or null when it cannot be read. Pure. */
export function updateResultOf(stdout: string): { status?: unknown; summary?: unknown; guidesNotReady?: unknown } | null {
  const a = stdout.indexOf("{"), b = stdout.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try {
    const j = JSON.parse(stdout.slice(a, b + 1)) as unknown;
    return j && typeof j === "object" && !Array.isArray(j) ? (j as { status?: unknown; summary?: unknown; guidesNotReady?: unknown }) : null;
  } catch {
    return null;
  }
}

function fmtAudit(a: AuditSummary | null): string {
  if (!a) return "unknown (npm audit unavailable)";
  if (a.total === 0) return "0";
  const parts = [
    a.critical ? `${a.critical} critical` : "",
    a.high ? `${a.high} high` : "",
    a.moderate ? `${a.moderate} moderate` : "",
    a.low ? `${a.low} low` : "",
  ].filter(Boolean);
  return `${a.total} (${parts.join(", ")})`;
}

/** The npm error lines worth showing (never the whole log). */
function npmErrorGist(output: string): string {
  const keep = output
    .split(/\r?\n/)
    .filter((l) => /npm (error|ERR!)/.test(l) && !/A complete log|For a full report|^npm error\s*$/.test(l))
    .slice(0, 6);
  return keep.join("\n");
}

export async function runUpgrade(
  ctx: ModuleContext,
  argv: readonly string[],
  deps: UpgradeDeps,
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const root = ctx.repoRoot;
  // Only known flags: a typo (`--dryrun`) or `--help` must never fall through to a real install.
  const KNOWN = new Set(["--dry-run", "--no-audit-fix", "--help", "-h"]);
  const unknown = argv.filter((a) => !KNOWN.has(a));
  if (argv.includes("--help") || argv.includes("-h") || unknown.length) {
    (unknown.length ? err : out)(
      (unknown.length ? `Unknown argument(s): ${unknown.join(" ")} — nothing was changed.\n` : "") +
        "Usage: vortex upgrade [--dry-run] [--no-audit-fix]\n" +
        "  Updates @vortex-os/base and every installed @vortex-os add-on to their latest versions in one step.\n" +
        "  --dry-run       print the plan only\n" +
        "  --no-audit-fix  skip `npm audit fix`\n",
    );
    return unknown.length ? 1 : 0;
  }
  const dryRun = argv.includes("--dry-run");
  const skipAuditFix = argv.includes("--no-audit-fix");

  const localBase = join(root, "node_modules", BASE, "package.json");
  if (!existsSync(localBase) || existsSync(join(root, "pnpm-lock.yaml")) || existsSync(join(root, "yarn.lock"))) {
    err(
      `vortex upgrade handles a local npm instance only. Run this instead:\n  ${buildInstallCommand(root)}\n`,
    );
    return 1;
  }

  const baseInstalled = readJsonVersion(localBase);
  const baseLatest = deps.latest(BASE);
  if (!baseLatest) {
    err("Could not reach the npm registry (offline?) — nothing was changed.\n");
    return 1;
  }
  const addons = deps.addons();
  // An add-on whose registry lookup failed is NOT "up to date" — say so instead of implying it.
  const unchecked = addons.filter((a) => a.installed && !a.latest).map((a) => a.pkg);
  const uncheckedNote = unchecked.length ? `Could not check: ${unchecked.join(", ")} (registry lookup failed) — left as is.\n` : "";
  const targets = planTargets({ installed: baseInstalled, latest: baseLatest }, addons);
  if (targets.length === 0) {
    out(
      unchecked.length
        ? `@vortex-os/base ${baseInstalled ?? "?"} is up to date; nothing to install.\n${uncheckedNote}`
        : `Already up to date (@vortex-os/base ${baseInstalled ?? "?"} and every installed add-on).\n`,
    );
    return 0;
  }
  out("Plan:\n" + targets.map((t) => `  ${t.pkg} ${t.from ?? "(not installed)"} → ${t.to}`).join("\n") + "\n" + uncheckedNote);
  if (dryRun) {
    out("Dry run — nothing was changed.\n");
    return 0;
  }

  // Backup first: the rollback path depends on it.
  const stamp = deps.now().toISOString().replace(/[:.]/g, "-");
  const backupDir = join(ctx.dataDir, ".vortex", "backups", `upgrade-${stamp}`);
  mkdirSync(backupDir, { recursive: true });
  const files = ["package.json", "package-lock.json"].filter((f) => existsSync(join(root, f)));
  for (const f of files) copyFileSync(join(root, f), join(backupDir, f));

  const auditBefore = deps.audit();
  const dashboardWasRunning = await deps.stopDashboard();

  const install = deps.npm(["install", "--no-fund", "--no-audit", ...targets.map((t) => `${t.pkg}@${t.to}`)]);
  if (install.status !== 0) {
    // Each restore step is independent: one failing (e.g. a read-only package.json) must not
    // skip the reinstall, the dashboard restart or the recovery message (PR #3 round 3).
    const notRestored: string[] = [];
    for (const f of files) {
      try {
        copyFileSync(join(backupDir, f), join(root, f));
      } catch (e) {
        notRestored.push(`${f} (${(e as NodeJS.ErrnoException).code ?? "error"})`);
      }
    }
    const restore = deps.npm(["install", "--no-fund", "--no-audit"]);
    const back = dashboardWasRunning ? deps.vortex(["dashboard", "start"]) : null;
    const locked = /EBUSY|EPERM|resource busy|operation not permitted/i.test(install.output);
    err(
      (notRestored.length
        ? `The install failed, and restoring from the backup ALSO failed for: ${notRestored.join(", ")}. ` +
          `Copy them back from the backup folder below by hand, then run \`npm install\`.\n`
        : "The install failed, so package.json and package-lock.json were restored from the backup" +
          (restore.status === 0 ? " and the previous versions reinstalled.\n" : " — but reinstalling them ALSO failed; run `npm install` once by hand.\n")) +
        (locked
          ? "Cause: a file was in use (Windows lock). Close other AI sessions or programs using this folder and run `npx vortex upgrade` again.\n"
          : "") +
        (back && back.status !== 0 ? "The dashboard was stopped for the install and could NOT be started again — run `npx vortex dashboard`.\n" : "") +
        `npm said:\n${npmErrorGist(install.output) || install.output.slice(-800)}\n` +
        `Backup: ${backupDir}\n`,
    );
    return 1;
  }

  let auditFix = "skipped (--no-audit-fix)";
  if (!skipAuditFix) {
    const fix = deps.npm(["audit", "fix", "--no-fund"]);
    auditFix = fix.status === 0 ? "applied (safe fixes only, never --force)" : "ran; some warnings remain (needs an upstream release)";
  }

  // The NEW base applies its own templates and commits the framework change.
  const upd = deps.vortex(["update"]);
  // Read the JSON result from stdout only (stderr diagnostics may contain braces), and treat an
  // unreadable result as NOT applied rather than success (round 4).
  const updJson = updateResultOf(upd.stdout ?? upd.output);
  const sum = (updJson?.summary ?? {}) as Record<string, unknown>;
  const n = (k: string) => (typeof sum[k] === "number" ? (sum[k] as number) : 0);
  const refreshed = n("replaced") + n("restored") + n("installed") + n("adopted");
  const updConflictCount = n("conflicts");
  // Exit code 0 is not enough: `no-manifest` / `no-templates` exit 0 but applied nothing (round 2);
  // `status: "ok"` can still carry per-file errors (round 3); an unreadable result is not success (round 4).
  const updStatus = typeof updJson?.status === "string" ? updJson.status : null;
  const updErrors = n("errors");
  const updOk = upd.status === 0 && updErrors === 0 && updStatus !== null && ["ok", "updated", "conflicts"].includes(updStatus);

  const restart = dashboardWasRunning ? deps.vortex(["dashboard", "start"]) : null;

  // Verify what actually landed (at least the target: audit fix may legitimately go higher).
  const landed = targets.map((t) => {
    const now = readJsonVersion(join(root, "node_modules", t.pkg, "package.json"));
    return { ...t, now, ok: now !== null && (compareSemver(now, t.to) ?? -1) >= 0 };
  });
  const auditAfter = deps.audit();

  const lines: string[] = ["", "Upgrade finished.", "Versions:"];
  for (const l of landed) lines.push(`  ${l.ok ? "✓" : "✗"} ${l.pkg} ${l.from ?? "-"} → ${l.now ?? "?"}${l.ok ? "" : ` (expected ${l.to})`}`);
  lines.push(
    updOk
      ? `Framework files: ${refreshed} refreshed` +
          (updConflictCount ? `, ${updConflictCount} kept as .new because you edited them` : "")
      : upd.status === 0
        ? updErrors > 0
          ? `Framework files: ${updErrors} could NOT be applied (\`vortex update\` reported errors) — run \`npx vortex update\` to see which.`
          : updStatus === null
            ? "Framework files: the result of `vortex update` could not be read, so it is NOT counted as applied — run `npx vortex update` once to check."
            : `Framework files: NOT applied (\`vortex update\` reported "${updStatus}") — run \`npx vortex update\` (or \`npx vortex init\` if this instance was never initialised).`
        : `Framework files: \`vortex update\` FAILED (exit ${upd.status}) — run \`npx vortex update\` once by hand.\n  ${upd.output.trim().split(/\r?\n/).slice(-3).join("\n  ")}`,
  );
  // The update keeps the rules files at their current version while any guide is
  // not the framework's own — say so here, with the reason and the way out, not
  // only in the next session's report.
  const held = n("held");
  const notReady = Array.isArray(updJson?.guidesNotReady)
    ? (updJson.guidesNotReady as unknown[])
        .map((g) => (g && typeof g === "object" ? (g as { path?: unknown; frameworkCopy?: unknown }) : {}))
        .filter((g) => typeof g.path === "string")
        .map((g) => ({ path: String(g.path), copy: typeof g.frameworkCopy === "string" ? g.frameworkCopy : null }))
    : [];
  // Not tied to `updOk`: a run with a per-file error can hold the rules files too,
  // and the error line alone would hide that (and the way out).
  if (upd.status === 0 && updStatus !== null && (held > 0 || notReady.length > 0)) {
    const shown = notReady.slice(0, 5).map((g) => (g.copy ? `${g.path} (framework version: ${g.copy})` : g.path));
    const more = notReady.length > 5 ? ` …(+${notReady.length - 5} more)` : "";
    lines.push(
      (held > 0
        ? `Rules files: ${held} kept at ${held === 1 ? "its" : "their"} current version (still complete), not refreshed — `
        : "Guides: ") +
        `${notReady.length} guide(s) under .agent/guides/ ${notReady.length === 1 ? "is" : "are"} not the framework's version` +
        (shown.length > 0 ? `: ${shown.join(", ")}${more}` : "") +
        ". Your files were left untouched. To finish: `npx vortex update --adopt <guide path>` for each (yours is backed up first), then `npx vortex update`.",
    );
  }
  lines.push(`Security warnings (npm audit): before ${fmtAudit(auditBefore)} → after ${fmtAudit(auditAfter)}; audit fix ${auditFix}.`);
  if (restart) {
    lines.push(
      restart.status === 0
        ? "Dashboard: stopped for the install and started again."
        : "Dashboard: stopped for the install, but starting it again FAILED — run `npx vortex dashboard`.",
    );
  }
  if (uncheckedNote) lines.push(uncheckedNote.trimEnd());
  const changelogPath = join(root, "node_modules", BASE, "CHANGELOG.md");
  if (existsSync(changelogPath)) {
    const digest = changelogDigest(readFileSync(changelogPath, "utf8"), targets);
    if (digest.length) lines.push("What changed:", ...digest.map((d) => `  ${d}`));
  }
  lines.push(`Backup of package.json / package-lock.json: ${backupDir}`);
  out(lines.join("\n") + "\n");
  return landed.every((l) => l.ok) && updOk && (!restart || restart.status === 0) ? 0 : 1;
}

// cleanNpmEnv lives in update-check.ts (the registry lookup needs it too) and is re-exported.
export { cleanNpmEnv };

/** Real side effects for the CLI. */
export function realUpgradeDeps(ctx: ModuleContext, stopDashboard: () => Promise<boolean>): UpgradeDeps {
  const root = ctx.repoRoot;
  const run = (cmd: string, args: readonly string[]): RunResult => {
    const opts = {
      cwd: root,
      encoding: "utf8" as const,
      windowsHide: true,
      timeout: 15 * 60 * 1000,
      env: cleanNpmEnv(process.env),
    };
    // npm is a .cmd shim on Windows, so it needs a shell. Every npm arg here is a
    // fixed literal or a TARGET_RE-validated `@vortex-os/<name>@x.y.z` (checked
    // again right here), so the shell never sees user text. One command string,
    // not args + shell:true, which Node now flags with a DEP0190 warning.
    const viaShell = process.platform === "win32" && cmd === "npm";
    if (viaShell && !args.every((a) => /^(--?[a-z-]+|install|audit|fix|@vortex-os\/[a-z0-9-]+@\d+\.\d+\.\d+)$/.test(a))) {
      return { status: 1, output: `refused to run npm with an unexpected argument: ${JSON.stringify(args)}` };
    }
    const r = viaShell ? spawnSync(`npm ${args.join(" ")}`, { ...opts, shell: true }) : spawnSync(cmd, args as string[], opts);
    return { status: r.status ?? 1, stdout: r.stdout ?? "", output: `${r.stdout ?? ""}\n${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}` };
  };
  return {
    latest: (pkg) => queryNpmLatest(root, pkg),
    addons: () => checkAddonUpdates(ctx),
    audit: () => queryNpmAudit(root),
    npm: (args) => run("npm", args),
    vortex: (args) => run(process.execPath, [join(root, "node_modules", BASE, "bin", "vortex.mjs"), ...args]),
    stopDashboard,
    now: () => new Date(),
  };
}
