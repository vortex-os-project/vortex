import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdir, mkdtemp, writeFile, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeContext } from "@vortex-os/core";
import { checkRules } from "../dist/rule-check-cli.js";
import { generateAlwaysOnBundle } from "../dist/always-on-bundle.js";
import { reindexCommand } from "../dist/commands/reindex.js";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "vortex-rules-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ctx = makeContext(root);
  for (const d of ["data/_memory", "data/_guides/work", ".agent/guides"]) {
    await mkdir(join(root, d), { recursive: true });
  }
  const put = (path, str) => writeFile(join(root, path), str);
  await put("AI-RULES.md", "Always check the repository before editing files.");
  await put(".agent/guides/share.md", "Always check the sharing policy before publication.");
  return { root, ctx, put };
}
const rule = (body, extra = "") => "---\ntype: feedback\nscope: always\n" + extra + "---\n" + body;
const draft = (content) => ({ path: "data/_memory/draft.md", content });

test("reindex refreshes both the memory index and the rules a session reads", async t => {
  const { ctx, put, root } = await fixture(t);
  const reindex = () => reindexCommand.handler({ context: ctx, args: { dir: "_memory" } });
  await reindex();
  await put("data/_memory/added.md", rule("Check the selected branch before editing."));
  const [index, bundle] = await reindex();
  assert.equal(index.status, "written");
  assert.equal(bundle.status, "written");
  assert.match(await readFile(join(root, "data/_memory/_INDEX.md"), "utf8"), /\[\[added\]\]/);
  assert.match(await readFile(join(root, bundle.dir), "utf8"), /Check the selected branch/);
});

test("find opposite instructions and malformed files without changing the live bundle", async t => {
  const { ctx, put } = await fixture(t);
  await put("data/_memory/live.md", rule("Always merge settings changes immediately."));
  const before = await generateAlwaysOnBundle(ctx);
  const result = await checkRules(ctx, draft(rule("Never merge settings changes immediately.")));
  assert.equal(result.framework, 2);
  assert.equal(result.candidate.placement, "full");
  assert(result.findings.some(f => f.reason === "compare-clause" && f.other.endsWith("live.md")));
  assert.equal((await generateAlwaysOnBundle(ctx)).changed, false);
  assert.equal((await checkRules(ctx)).personal, 1);
  assert(!(await readFile(before.path, "utf8")).includes("Never merge"));
  for (const content of ["---\nmetadata:\n  type: feedback\n---\nText", "---\ntype: feedback\ndescription: syntax: error\n---\ntext", ""]) {
    assert.equal((await checkRules(ctx, draft(content))).blocked, true);
  }
  await put("data/_memory/bad.md", "legacy");
  assert.equal((await checkRules(ctx)).blocked, true);
  assert.equal((await checkRules(ctx, draft(rule("A different rule")))).blocked, false);
  assert((await generateAlwaysOnBundle(ctx)).warnings.some(w => w.includes("Rule check")));
  await assert.rejects(checkRules(ctx, { path: "data/_memory/../escape.md", content: "bad" }));
});

test("check the edited version against both tiers, honor only the named override", async t => {
  const { ctx, put } = await fixture(t);
  const policy = "rule_key: publish\nrule_value: manual\n";
  const personal = "data/_guides/work/publish.md";
  await put(".agent/guides/share.md", rule("Check sharing before publishing.", policy));
  await put(personal, "# My guide");
  await put("data/_memory/live.md", rule("Ask before publishing.", policy));
  const content = "---\noverrides: share.md\nrule_key: publish\nrule_value: automatic\n---\nPublish immediately.";
  const check = await checkRules(ctx, { path: personal, content });
  assert.equal(check.personal, 2);
  assert.equal(check.candidate.placement, "listed");
  assert.deepEqual(check.findings.filter(f => f.file === personal && f.reason === "different-setting").map(f => f.other), ["data/_memory/live.md"]);
  const result = await checkRules(ctx, draft(rule("Never check the repository before editing files.")));
  assert(result.findings.some(f => f.other === "AI-RULES.md"));
  assert(!result.blocked);
  const duplicate = await checkRules(ctx, draft(rule("Ask before publishing.")));
  assert(duplicate.findings.some(f => f.reason === "same-body"));
});

test("surface omitted overrides and displaced rules, excluding intentional topics", async t => {
  const { ctx, put } = await fixture(t);
  await put(".agent/vortex.json", JSON.stringify({ memory: { alwaysOnBudgetChars: 16000 } }));
  await put("data/_memory/topic.md", "---\ntype: reference\nload_policy: topic\nwhen: none\n---\ntext");
  for (let i = 0; i < 112; i++) {
    await put("data/_memory/a" + i + ".md", "---\ntype: feedback\nwhen: " + "trigger ".repeat(16) + "\n---\nExample number " + i);
  }
  const result = await checkRules(ctx, { path: "data/_guides/zz/rule.md", content: "---\noverrides: share.md\n---\n# Policy" });
  assert.equal(result.placement["data/_memory/topic.md"], "index-only");
  assert.equal(result.candidate.placement, "omitted");
  assert(result.findings.some(f => f.reason === "override-not-listed"));
  const extra = await checkRules(ctx, draft(rule("x".repeat(6000))));
  assert(extra.displaced.length > 0);
  assert.equal(extra.candidate.placement, "truncated");
  assert(extra.characters <= extra.budget);
});

test("rule paths only, no private text in the report", async t => {
  const { ctx } = await fixture(t);
  const result = await checkRules(ctx, draft(rule("PRIVATE_BODY [[_memory/missing]]")));
  assert(result.findings.some(f => f.reason === "unresolved-rule-link"));
  assert(!JSON.stringify(result).includes("PRIVATE_BODY"));
});

test("review a sync with a long document and multiple defaults for one setting", async t => {
  const { ctx, put } = await fixture(t);
  const key = "rule_key: publish\nrule_value: manual\n";
  await put("AI-RULES.md", rule("# Core\nAlways check the repository before editing files.", key));
  await put(".agent/guides/share.md", rule("Ask before sharing.", key));
  await put("data/_guides/work/release.md", rule("# A title\n" + "Notes ".repeat(60) +
    "\nNever check the repository before editing files.", "overrides: share.md\nrule_key: publish\nrule_value: auto\n"));
  const result = await checkRules(ctx);
  for (const reason of ["different-setting", "compare-clause"]) {
    assert.deepEqual(result.findings.filter(f => f.reason === reason).map(f => f.other), ["AI-RULES.md"]);
  }
  const bad = await checkRules(ctx, { path: "data/_guides/work/draft.md", content: "---\noverrides: [\n---\nBody" });
  assert(bad.blocked);
});

test("preview the actual role, including packs with no existing folder", async t => {
  const { ctx, root, put } = await fixture(t);
  const bot = await checkRules(ctx, draft(rule("Use the local copy.", "roles: [main]\n")), { VORTEX_ROLE: "bot" });
  assert.equal(bot.role, "bot");
  assert.equal(bot.candidate.placement, "role-excluded");
  const path = "data/_guides/coding/default/ui.md";
  const content = "Always use accessible controls.";
  assert.equal((await checkRules(ctx, { path, content })).candidate.placement, "coding");
  assert.equal((await checkRules(ctx, { path: path.replace("default", "custom"), content })).candidate.placement, "inactive-pack");
  await mkdir(join(root, "data/_guides/coding/default"), { recursive: true });
  await put(path, content);
  const result = await checkRules(ctx, draft(rule("Never use accessible controls.")));
  assert(result.findings.some(f => f.reason === "compare-clause" && f.other === path));
});

test("distinguish an absent name from a demoted rule and count both kinds of displacement", async t => {
  const { ctx, put, root } = await fixture(t);
  const large = "x".repeat(5000);
  await put(".agent/vortex.json", JSON.stringify({ memory: { alwaysOnBudgetChars: 2000 } }));
  for (let i = 0; i < 20; i++) await put("data/_memory/item" + i + ".md",
    rule(large + i, "description: " + "h".repeat(120) + "\n"));
  const small = await checkRules(ctx);
  assert(Object.values(small.placement).includes("demoted"));
  assert(Object.values(small.placement).includes("omitted"));
  const built = await generateAlwaysOnBundle(ctx);
  assert.equal(built.nameOnly, Object.values(small.placement).filter(v => v === "demoted").length);
  await put(".agent/vortex.json", JSON.stringify({ memory: { alwaysOnBudgetChars: 10000 }, guides: { coding: { pack: "mine" } } }));
  const before = await checkRules(ctx);
  const shifted = await checkRules(ctx, draft(rule(large, "priority: 1\n")));
  assert(shifted.displaced.some(p => before.placement[p] === "truncated"));
  await mkdir(join(root, "data/_guides/coding/default"), { recursive: true });
  const fallback = "data/_guides/coding/default/ui.md";
  await put(fallback, "---\nrule_key: contrast\nrule_value: mandatory\n---\nCheck contrast.");
  const preview = await checkRules(ctx, { path: "data/_guides/coding/mine/ui.md",
    content: "---\nrule_key: contrast\nrule_value: optional\n---\nRead labels." });
  assert(preview.displaced.includes(fallback));
  assert(preview.findings.some(f => f.reason === "different-setting" && f.other === fallback));
  assert.equal(preview.placement[fallback], "inactive-pack");
  assert.equal((await checkRules(ctx)).placement[fallback], "coding");
  assert(!preview.findings.some(f => f.reason === "unreadable"));
});

test("invalid roles fail in main and bot previews, and replacing a shipped recipe is visible", async t => {
  const { root, ctx, put } = await fixture(t);
  const shipped = ".agent/guides/coding/default/ui.md";
  await mkdir(join(root, ".agent/guides/coding/default"), { recursive: true });
  await put(shipped, "Check the colors.");
  const res = await checkRules(ctx, { path: "data/_guides/coding/default/ui.md", content: "Check the labels." });
  assert(res.displaced.includes(shipped));
  for (const role of ["main", "bot"]) {
    for (const roles of ["main", "[]", "[main, OTHER]", "null"]) {
      const bad = await checkRules(ctx, draft(rule("Write notes.", "roles: " + roles + "\n")), { VORTEX_ROLE: role });
      assert(bad.blocked && bad.findings.some(f => f.reason === "invalid-roles"));
    }
  }
});

test("scope and priority must have the types the loader actually uses", async t => {
  const { ctx } = await fixture(t);
  for (const value of ["[always]", "null", "alwys", "false"]) {
    const res = await checkRules(ctx, draft(rule("Example").replace("scope: always", "scope: " + value)));
    assert(res.blocked && res.findings.some(f => f.reason === "invalid-scope"));
  }
  for (const value of ["high", "[1]", "3.5", "true", "null", "9007199254740992"]) {
    const result = await checkRules(ctx, draft(rule("Example", "priority: " + value + "\n")));
    assert(result.blocked && result.findings.some(f => f.reason === "invalid-priority"));
  }
  const accepted = await checkRules(ctx, draft(rule("Example", 'priority: " -5 "\n')));
  assert(!accepted.blocked);
  assert.equal(accepted.candidate.placement, "full");
});

test("preview a case-only edit as the filesystem would save it", async t => {
  const { ctx, root, put } = await fixture(t);
  await put("data/_memory/Draft.md", rule("First"));
  const alias = await stat(join(root, "data/_memory/draft.md")).then(() => true, () => false);
  const change = draft(rule("Second version"));
  const preview = await checkRules(ctx, change);
  assert.equal(preview.personal, alias ? 1 : 2);
  await put(change.path, change.content);
  const saved = await checkRules(ctx);
  assert.deepEqual(preview.placement, saved.placement);
  assert.equal(preview.characters, saved.characters);
});

test("reject invalid load policies before an action disappears from the table", async t => {
  const { ctx } = await fixture(t);
  const make = policy => draft("---\ntype: reference\ndescription: test\nload_policy: " + policy + "\n---\nCheck the guide.");
  for (const bad of ["[action-trigger]", "false", "null", "action", ""]) {
    const result = await checkRules(ctx, make(bad));
    assert(result.blocked && result.findings.some(f => f.reason === "invalid-load-policy"));
  }
  assert.equal((await checkRules(ctx, make("action-trigger"))).candidate.placement, "listed");
  assert.equal((await checkRules(ctx, make("topic"))).candidate.placement, "index-only");
});

for (const existing of [true, false]) test(`preview an alias of a ${existing ? "present" : "new"} coding pack`, async t => {
  const { root, ctx, put } = await fixture(t);
  await put(".agent/vortex.json", JSON.stringify({ guides: { coding: { pack: "mine" } } }));
  if (existing) await mkdir(join(root, "data/_guides/coding/Mine"), { recursive: true });
  await mkdir(join(root, ".agent/guides/coding/default"), { recursive: true });
  const shipped = ".agent/guides/coding/default/ui.md";
  await put(shipped, "Stock UI recipe.");
  const path = "data/_guides/coding/Mine/ui.md";
  const active = await stat(join(root, "data/_guides/WORK")).then(() => true, () => false);
  const created = await checkRules(ctx, { path, content: "Custom UI recipe." });
  assert.equal(created.candidate.placement, active ? "coding" : "inactive-pack");
  assert.equal(created.displaced.includes(shipped), active);
  if (!existing) await mkdir(join(root, "data/_guides/coding/Mine"), { recursive: true });
  await put(path, "Custom UI recipe.");
  const saved = await checkRules(ctx);
  // Inactive recipes appear in a draft preview only. Compare the selected
  // recipe paths in both cases, including the shipped fallback.
  const selected = result => Object.keys(result.placement).filter(k => result.placement[k] === "coding");
  assert.deepEqual(selected(created), selected(saved));
  assert.deepEqual(selected(saved), [active ? path : shipped]);
  assert.equal(created.characters, saved.characters);
  const edit = await checkRules(ctx, { path, content: "Edited UI recipe." });
  assert.equal(edit.candidate.placement, created.candidate.placement);
  assert(!edit.displaced.includes(path));
  assert.equal(edit.personal, 1);
});

test("descriptions cannot silently drop action hints", async t => {
  const { ctx } = await fixture(t);
  const doc = "---\ntype: reference\nload_policy: action-trigger\ndescription: [text]\n---\nBody";
  const res = await checkRules(ctx, draft(doc));
  assert(res.blocked && res.findings.some(f => f.reason === "invalid-description"));
  assert.equal((await checkRules(ctx, draft(doc.replace("[text]", "text")))).candidate.placement, "listed");
});

test("a named override cannot hide the same wording in the core", async t => {
  const { ctx, put } = await fixture(t);
  await put(".agent/guides/share.md", "Always check the repository before editing files.");
  const res = await checkRules(ctx, { path: "data/_guides/work/x.md", content:
    "---\noverrides: share.md\n---\nNever check the repository before editing files." });
  assert.deepEqual(res.findings.filter(f => f.reason === "compare-clause").map(f => f.other), ["AI-RULES.md"]);
});

test("the CLI respects the selected instance and reports incomplete reads separately", async t => {
  const { root, put } = await fixture(t);
  const other = await fixture(t);
  await other.put(".agent/vortex.json", "{}");
  await put("data/_memory/here.md", rule("Only here."));
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL("./vortex-cli.mjs", import.meta.url)), "check-rules", ...args], {
    cwd: other.root, env: { ...process.env, VORTEX_REPO_ROOT: root, CLAUDE_PROJECT_DIR: other.root },
    encoding: "utf8", input: rule("Another rule"), timeout: 10000,
  });
  assert.equal(JSON.parse(run().stdout).personal, 1);
  await rm(join(root, "AI-RULES.md"));
  for (const args of [[], ["--candidate", "data/_memory/draft.md"]]) {
    const result = run(...args);
    assert.equal(result.status, 2);
    assert(JSON.parse(result.stdout).incomplete);
  }
});
