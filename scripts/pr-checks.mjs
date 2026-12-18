// Run from the repository root against the PR merge and its first parent.
// Local replay: node scripts/pr-checks.mjs plan <base> <head>
// selector-api: 2 (the workflow uses the target branch copy only when it carries the same marker)
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const areas = {
  dashboard: {
    jobs: ["dashboard"],
    paths: ["dashboard/now-codex.mjs", "dashboard/server.mjs", "dashboard/now-normalize.mjs",
      "scripts/dashboard-now-api.test.mjs", "scripts/lib/free-port.mjs"],
  },
  // Windows runs the same test inside the session-rituals package check.
  statusline: {
    jobs: ["macos"],
    paths: ["src/codex-statusline.ts", "src/codex-statusline-install.ts", "src/statusline.ts",
      "src/mcp-autowire.ts", "scripts/codex-statusline.test.mjs"].map(path => "plugins/session-rituals/" + path),
  },
  // Build and type-check every workspace, then verify the changed packages and their dependents.
  packages: { jobs: ["packages"] },
};

const pilot = [".github/workflows/pr-checks.yml", "scripts/pr-checks.mjs", "scripts/pr-checks.test.mjs"];
// Inputs of every workspace: a change here verifies all packages.
const shared = ["package.json", "package-lock.json", "tsconfig.base.json"];
// It loads other workspaces without declaring them (ontos at run time), so any workspace change verifies it too.
const integration = "plugins/session-rituals";
const workspaceDir = /^(core|(?:modules|plugins)\/[^/]+)\//;
const safeDir = /^(core|(?:modules|plugins)\/[a-z0-9][a-z0-9._-]*)$/;

// Package READMEs and design notes are documentation; shipped templates are product content.
function documentation(file) {
  const inside = workspaceDir.exec(file);
  if (inside) {
    const rest = file.slice(inside[0].length);
    return rest === "README.md" || /^docs\/[^/]+\.md$/.test(rest);
  }
  return file.endsWith(".md") || /^dashboard\/pages\/[^/]+\.html$/.test(file);
}

// Workspaces and the workspaces each one declares as a dependency.
export function readPackages(root = ".") {
  const dirs = ["core"];
  for (const parent of ["modules", "plugins"]) {
    if (!existsSync(join(root, parent))) continue;
    for (const entry of readdirSync(join(root, parent), { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(parent + "/" + entry.name);
    }
  }
  const found = [];
  for (const dir of dirs) {
    const file = join(root, dir, "package.json");
    if (!existsSync(file)) continue;
    const { name, ...manifest } = JSON.parse(readFileSync(file, "utf8"));
    const deps = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]
      .flatMap(field => Object.keys(manifest[field] ?? {}));
    found.push({ dir, name, deps });
  }
  const names = new Set(found.map(p => p.name));
  for (const p of found) p.deps = p.deps.filter(dep => names.has(dep));
  return found;
}

export function select(files, packages = []) {
  const selected = {};
  const manual = [];
  const changed = new Set();
  let all = false;
  for (const file of files) {
    if (documentation(file)) continue;
    selected.packages ??= file;
    let matched = false;
    for (const [area, { paths = [] }] of Object.entries(areas)) {
      if (pilot.includes(file) || paths.includes(file)) {
        selected[area] ??= file;
        matched = true;
      }
    }
    const dir = workspaceDir.exec(file)?.[1];
    if (pilot.includes(file) || shared.includes(file)) all = true;
    else if (dir && packages.some(p => p.dir === dir)) changed.add(dir);
    // A removed or unreadable workspace: its dependents are unknown, so check everything.
    else if (dir) all = true;
    else if (!matched) manual.push(file);
  }
  // Add every package that depends, directly or not, on a changed one.
  const byName = new Map(packages.map(p => [p.name, p.dir]));
  for (let grew = true; grew;) {
    grew = false;
    for (const p of packages) {
      if (!changed.has(p.dir) && p.deps.some(dep => changed.has(byName.get(dep)))) {
        changed.add(p.dir);
        grew = true;
      }
    }
  }
  if (changed.size && packages.some(p => p.dir === integration)) changed.add(integration);
  // Every selected workspace must verify: a missing verify script fails the job instead of skipping it.
  const verify = packages.filter(p => all || changed.has(p.dir)).map(p => p.dir);
  return { selected, manual, verify };
}

// Render arbitrary Git paths as single Markdown cells and log lines.
const displayPath = path => encodeURIComponent(path).replaceAll("%2F", "/");

export function summarize({ selected, manual, verify = [] }, results) {
  let ok = results.plan?.result === "success";
  const lines = ["## PR check pilot", ""];
  if (!ok) lines.push("Selection failed or did not run.", "");
  lines.push("| Test | Result | Reason |", "| --- | --- | --- |");
  for (const [area, { jobs }] of Object.entries(areas)) {
    for (const job of jobs) {
      const { result, outputs } = results[job] ?? {};
      let status;
      if (result === "failure" && outputs?.test === "skipped") status = "failed before testing";
      else if (result === "failure" || outputs?.test === "failure") status = "failed";
      else if (!selected[area] && result === "skipped") status = "skipped";
      else if (result === "success" && outputs?.test === "success") status = "passed";
      // Cancelled before a test outcome: usually no runner was assigned or the time limit ran out.
      else if (result === "cancelled" && (!outputs?.test || outputs.test === "skipped")) status = "cancelled before testing";
      else status = "missing";
      if (status !== "passed" && status !== "skipped") ok = false;
      const reason = selected[area] ? "Changed `" + displayPath(selected[area]) + "`" : "No matching " + area + " changes";
      lines.push("| " + job + " | " + status + " | " + reason + " |");
    }
  }
  if (selected.packages) {
    lines.push("", "Packages selected for verification after the build: " +
      (verify.length ? verify.map(dir => "`" + dir + "`").join(", ") : "none (build and type check only)"));
  }
  if (manual.length) {
    lines.push("", "Manual review needed for unclassified paths (up to 20 shown)", "");
    for (const path of manual.slice(0, 20)) lines.push("- `" + displayPath(path) + "`");
  }
  lines.push("", "See the separate docs-pages check for dashboard documentation.", "");
  return { ok, text: lines.join("\n") };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , command, base = "HEAD^1", head = "HEAD"] = process.argv;
  const paths = execFileSync("git", ["diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv",
    "-z", "--end-of-options", base, head, "--"],
    { encoding: "utf8", timeout: 30_000 });
  const plan = select(paths.split("\0").filter(Boolean), readPackages());
  // The list reaches a shell through an output, so accept only plain workspace paths.
  for (const dir of plan.verify) if (!safeDir.test(dir)) throw new Error("Unexpected workspace path: " + JSON.stringify(dir));
  if (command === "plan") {
    console.log(JSON.stringify({ selected: plan.selected, verify: plan.verify, manualReviewCount: plan.manual.length }, null, 2));
    if (process.env.GITHUB_OUTPUT) {
      for (const area of Object.keys(areas)) appendFileSync(process.env.GITHUB_OUTPUT, area + "=" + Boolean(plan.selected[area]) + "\n");
      appendFileSync(process.env.GITHUB_OUTPUT, "verify=" + plan.verify.join(" ") + "\n");
    }
  } else if (command === "summary") {
    const { ok, text } = summarize(plan, JSON.parse(process.env.RESULTS));
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
    if (!ok) process.exitCode = 1;
  } else {
    throw new Error("Expected plan or summary.");
  }
}
