import assert from "node:assert/strict";
import test from "node:test";
import { select, summarize } from "./pr-checks.mjs";

const plugin = "plugins/session-rituals/";
const pass = { result: "success", outputs: { test: "success" } };
const skip = { result: "skipped" };
const none = { plan: { result: "success" }, dashboard: skip, rules: skip, windows: skip, macos: skip };

test("select the changed areas once, including both status line platforms", () => {
  // Representative paths from #66, #69 and #70. Shared files stay visible for review.
  const dashboard = ["dashboard/server.mjs", "dashboard/now-codex.mjs", "scripts/dashboard-now-api.test.mjs"];
  const rules = ["src/rule-check.ts", "src/commands/reindex.ts", "scripts/rule-check.test.mjs"];
  const statusline = ["src/codex-statusline.ts", "src/codex-statusline-install.ts", "scripts/codex-statusline.test.mjs"];
  for (const [area, paths] of Object.entries({ dashboard, rules, statusline })) {
    for (const path of paths) {
      const file = area === "dashboard" ? path : plugin + path;
      assert.deepEqual(select([file]).selected, { [area]: file });
    }
  }
  const files = [...dashboard, ...[...rules, ...statusline].map(path => plugin + path), "package-lock.json"];
  const mixed = select(files);
  assert.deepEqual(Object.keys(mixed.selected), ["dashboard", "rules", "statusline"]);
  assert.deepEqual(mixed.manual, ["package-lock.json"]);
  const all = { ...none, dashboard: pass, rules: pass, windows: pass, macos: pass };
  assert.equal(summarize(mixed, all).ok, true);
  const pilot = select([".github/workflows/pr-checks.yml"]);
  assert.deepEqual(Object.keys(pilot.selected), ["dashboard", "rules", "statusline"]);
  assert.equal(summarize(pilot, all).ok, true);
});

test("index generator changes alone require the reindex test", () => {
  for (const source of ["scan.ts", "render.ts", "nested.ts", "index.ts"]) {
    const path = "modules/index-generator/src/" + source;
    const plan = select([path]);
    assert.deepEqual(plan, { selected: { rules: path }, manual: [] });
    assert.equal(summarize(plan, none).ok, false);
    assert.equal(summarize(plan, { ...none, rules: pass }).ok, true);
  }
});

test("explain intentional skips and flag unclassified files without interpreting their names", () => {
  const odd = select(["modules/index-generator/src/a|\n`::error::b.ts"]);
  const row = summarize(odd, { ...none, rules: pass }).text.split("\n").find(line => line.startsWith("| rules |"));
  assert.equal(row, "| rules | passed | Changed `modules/index-generator/src/a%7C%0A%60%3A%3Aerror%3A%3Ab.ts` |");
  const plan = select(["README.md", "dashboard/pages/example.html", "other/\n`::error::x"]);
  const { ok, text } = summarize(plan, none);
  assert.equal(ok, true);
  assert.match(text, /skipped .*No matching dashboard changes/);
  assert.match(text, /Manual review/);
  assert.doesNotMatch(text, /::error/);
  assert.equal(summarize(plan, { ...none, plan: { result: "failure" } }).ok, false);
});

test("fail on missing job, skipped test, cancellation and failure even if the other platform passed", () => {
  const plan = select([plugin + "src/codex-statusline.ts"]);
  const results = { ...none, windows: pass, macos: pass };
  assert.equal(summarize(plan, results).ok, true);
  for (const macos of [undefined, skip, { result: "cancelled" }, { result: "success" },
    { result: "success", outputs: { test: "skipped" } }]) {
    const { ok, text } = summarize(plan, { ...results, macos });
    assert.equal(ok, false);
    assert.match(text, /macos \| missing/);
  }
  for (const macos of [{ result: "failure" }, { result: "success", outputs: { test: "failure" } }]) {
    const { ok, text } = summarize(plan, { ...results, macos });
    assert.equal(ok, false);
    assert.match(text, /macos \| failed/);
  }
  const setup = summarize(plan, { ...results, macos: { result: "failure", outputs: { test: "skipped" } } });
  assert.equal(setup.ok, false);
  assert.match(setup.text, /failed before testing/);
});
