// Run from the repository root against the PR merge and its first parent.
// Local replay: node scripts/pr-checks.mjs plan <base> <head>
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const plugin = "plugins/session-rituals/";
const areas = {
  dashboard: {
    jobs: ["dashboard"],
    paths: ["dashboard/now-codex.mjs", "dashboard/server.mjs", "dashboard/now-normalize.mjs",
      "scripts/dashboard-now-api.test.mjs", "scripts/lib/free-port.mjs"],
  },
  rules: {
    jobs: ["rules"],
    paths: ["src/rule-check.ts", "src/rule-check-cli.ts", "src/always-on-bundle.ts",
      "src/commands/reindex.ts", "src/session-start-report.ts", "scripts/rule-check.test.mjs",
      "templates/guides/adopt-rules.md"].map(path => plugin + path),
  },
  statusline: {
    jobs: ["windows", "macos"],
    paths: ["src/codex-statusline.ts", "src/codex-statusline-install.ts", "src/statusline.ts",
      "src/mcp-autowire.ts", "scripts/codex-statusline.test.mjs"].map(path => plugin + path),
  },
};

const pilot = [".github/workflows/pr-checks.yml", "scripts/pr-checks.mjs", "scripts/pr-checks.test.mjs"];

export function select(files) {
  const selected = {};
  const manual = [];
  for (const file of files) {
    let matched = false;
    for (const [area, { paths }] of Object.entries(areas)) {
      const indexSource = area === "rules" && file.startsWith("modules/index-generator/src/");
      if (pilot.includes(file) || paths.includes(file) || indexSource) {
        selected[area] ??= file;
        matched = true;
      }
    }
    if (!matched && !file.endsWith(".md") && !/^dashboard\/pages\/[^/]+\.html$/.test(file)) manual.push(file);
  }
  return { selected, manual };
}

// Render arbitrary Git paths as single Markdown cells and log lines.
const displayPath = path => encodeURIComponent(path).replaceAll("%2F", "/");

export function summarize({ selected, manual }, results) {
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
      else status = "missing";
      if (status !== "passed" && status !== "skipped") ok = false;
      const reason = selected[area] ? "Changed `" + displayPath(selected[area]) + "`" : "No matching " + area + " changes";
      lines.push("| " + job + " | " + status + " | " + reason + " |");
    }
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
  const plan = select(paths.split("\0").filter(Boolean));
  if (command === "plan") {
    console.log(JSON.stringify({ selected: plan.selected, manualReviewCount: plan.manual.length }, null, 2));
    if (process.env.GITHUB_OUTPUT) {
      for (const area of Object.keys(areas)) appendFileSync(process.env.GITHUB_OUTPUT, area + "=" + Boolean(plan.selected[area]) + "\n");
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
