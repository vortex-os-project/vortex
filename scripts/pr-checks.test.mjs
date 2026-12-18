import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readPackages, select, summarize } from "./pr-checks.mjs";

const plugin = "plugins/session-rituals/";
const pass = { result: "success", outputs: { test: "success" } };
const skip = { result: "skipped" };
const none = { plan: { result: "success" }, dashboard: skip, packages: skip, macos: skip };
// A small workspace graph shaped like the real one. The indirect dependent comes first, and
// session-rituals declares no edge to ontos or the chain, as in the repository.
const pkgs = [
  { dir: "modules/c-top", name: "@v/c", deps: ["@v/b"] },
  { dir: "core", name: "@v/core", deps: [] },
  { dir: "modules/b-mid", name: "@v/b", deps: ["@v/a"] },
  { dir: "modules/a-base", name: "@v/a", deps: [] },
  { dir: "modules/worklog", name: "@v/worklog", deps: ["@v/core"] },
  { dir: "modules/ontos", name: "@v/ontos", deps: [] },
  { dir: "plugins/session-rituals", name: "@v/rituals", deps: ["@v/core", "@v/worklog"] },
];
const rituals = "plugins/session-rituals";

test("a package change verifies that package, its dependents at any depth and session-rituals", () => {
  // session-rituals loads ontos without declaring it, so it is always verified with a workspace change.
  assert.deepEqual(select(["modules/ontos/src/a.ts"], pkgs).verify, ["modules/ontos", rituals]);
  assert.deepEqual(select(["modules/a-base/src/a.ts"], pkgs).verify, ["modules/c-top", "modules/b-mid", "modules/a-base", rituals]);
  assert.deepEqual(select(["core/src/a.ts"], pkgs).verify, ["core", "modules/worklog", rituals]);
  // Shipped templates are product content even though they are Markdown; nested docs are too.
  assert.deepEqual(select([plugin + "templates/guides/adopt-rules.md"], pkgs).verify, [rituals]);
  assert.deepEqual(select(["modules/ontos/docs/examples/input.md"], pkgs).verify, ["modules/ontos", rituals]);
});

test("shared inputs, the pilot itself and removed workspaces verify every package", () => {
  const every = pkgs.map(p => p.dir);
  for (const file of ["package-lock.json", "tsconfig.base.json", "package.json", "scripts/pr-checks.mjs",
    "modules/removed/src/a.ts"]) {
    const plan = select([file], pkgs);
    assert.deepEqual(plan.verify, every, file);
    assert.equal(plan.selected.packages, file);
    assert.deepEqual(plan.manual, []);
  }
});

test("documentation alone runs nothing; any other change builds even without a package", () => {
  const docs = select(["README.md", "docs/a.md", "modules/ontos/README.md", "modules/ontos/docs/design.md",
    "dashboard/pages/example.html"], pkgs);
  assert.deepEqual(docs, { selected: {}, manual: [], verify: [] });
  assert.equal(summarize(docs, none).ok, true);
  const other = select(["dashboard/collector.mjs"], pkgs);
  assert.deepEqual(other, { selected: { packages: "dashboard/collector.mjs" }, manual: ["dashboard/collector.mjs"], verify: [] });
  assert.equal(summarize(other, none).ok, false);
  const { ok, text } = summarize(other, { ...none, packages: pass });
  assert.equal(ok, true);
  assert.match(text, /selected for verification after the build: none \(build and type check only\)/);
});

test("select the dashboard and macOS status line areas from their files", () => {
  assert.equal(select(["dashboard/server.mjs"], pkgs).selected.dashboard, "dashboard/server.mjs");
  const statusline = select([plugin + "src/codex-statusline.ts"], pkgs);
  assert.deepEqual(Object.keys(statusline.selected).sort(), ["packages", "statusline"]);
  assert.deepEqual(statusline.verify, [rituals]);
  const pilot = select([".github/workflows/pr-checks.yml"], pkgs);
  assert.deepEqual(Object.keys(pilot.selected).sort(), ["dashboard", "packages", "statusline"]);
  const all = { ...none, dashboard: pass, packages: pass, macos: pass };
  assert.equal(summarize(pilot, all).ok, true);
});

test("explain intentional skips and flag unclassified files without interpreting their names", () => {
  const odd = select(["modules/ontos/src/a|\n`::error::b.ts"], pkgs);
  const row = summarize(odd, { ...none, packages: pass }).text.split("\n").find(line => line.startsWith("| packages |"));
  assert.equal(row, "| packages | passed | Changed `modules/ontos/src/a%7C%0A%60%3A%3Aerror%3A%3Ab.ts` |");
  const plan = select(["README.md", "dashboard/pages/example.html", "other/\n`::error::x"], pkgs);
  const { ok, text } = summarize(plan, { ...none, packages: pass });
  assert.equal(ok, true);
  assert.match(text, /skipped .*No matching dashboard changes/);
  assert.match(text, /Manual review/);
  assert.doesNotMatch(text, /::error/);
  assert.equal(summarize(plan, { ...none, plan: { result: "failure" } }).ok, false);
});

test("fail on missing job, skipped test, cancellation and failure", () => {
  const plan = select([plugin + "src/codex-statusline.ts"], pkgs);
  const results = { ...none, packages: pass, macos: pass };
  assert.equal(summarize(plan, results).ok, true);
  for (const macos of [undefined, skip, { result: "success" }, { result: "success", outputs: { test: "skipped" } }]) {
    const { ok, text } = summarize(plan, { ...results, macos });
    assert.equal(ok, false);
    assert.match(text, /macos \| missing/);
  }
  // No runner or the time limit: shown apart from a test failure, still not a pass.
  for (const outputs of [{}, { test: "skipped" }]) {
    const cancelled = summarize(plan, { ...results, macos: { result: "cancelled", outputs } });
    assert.equal(cancelled.ok, false);
    assert.match(cancelled.text, /macos \| cancelled before testing/);
  }
  for (const packages of [{ result: "failure" }, { result: "cancelled", outputs: { test: "failure" } }]) {
    const { ok, text } = summarize(plan, { ...results, packages });
    assert.equal(ok, false);
    assert.match(text, /packages \| failed/);
  }
  const setup = summarize(plan, { ...results, packages: { result: "failure", outputs: { test: "skipped" } } });
  assert.equal(setup.ok, false);
  assert.match(setup.text, /failed before testing/);
});

test("read the real workspaces and their internal dependencies", () => {
  const real = readPackages(fileURLToPath(new URL("..", import.meta.url)));
  assert.ok(real.find(p => p.dir === rituals)?.deps.includes("@vortex-os/core"));
  assert.ok(real.every(p => p.deps.every(dep => real.some(q => q.name === dep))));
  // ontos builds against the published base package, not the workspace core.
  const core = select(["core/src/index.ts"], real).verify;
  assert.ok(core.includes("plugins/session-rituals") && !core.includes("modules/ontos"));
});
