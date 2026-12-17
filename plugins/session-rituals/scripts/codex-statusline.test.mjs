import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseTOML } from "confbox/toml";
import { renderCodexStatusline, codexResponder } from "../dist/codex-statusline.js";
import { planCodexStatusline } from "../dist/codex-statusline-install.js";

const flatten = (node) => typeof node === "string" ? node : node.children.map(flatten).join(node.type === "col" ? "\n" : "");
const weekly = { window_minutes: 10080, used_percent: 5, resets_at: 172800 };
const five = { window_minutes: 300, used_percent: 99.9, resets_at: 3660 };
const state = (usage, primary_limit, secondary_limit) => ({
  thread: { model: { display_name: "Example", reasoning_level: "medium" }, usage },
  account: { rate_limits: [{ limit_id: "other", primary_limit: five }, { limit_id: "codex", primary_limit, secondary_limit }] },
});
const render = (data, local = { project: "notes" }) => renderCodexStatusline(data, local, new Date(0));

test("context used, both allowances left, cache, cost and project details", () => {
  const value = render(state({
    context: { used_tokens: 42000, context_window_size: 100000 },
    total: { cache_read_input_tokens: 81, total_input_tokens: 100 },
    cost: { total_cost_usd: 1 },
  }, weekly, five), {
    project: "notes", branch: "main", hash: "12345678",
    instance: { version: "1.2.3", addons: "mx 2.0.0", last: "today.md" },
  });
  const lines = flatten(value).split("\n");
  assert.equal(lines.length, 4);
  assert.match(lines[0], /Example │ ▄ medium │ ████░░░░░░ 42% · 42K\/100K .* \$1.00/);
  // With add-ons and both allowances, the five-hour allowance moves to row one.
  assert.match(lines[0], /\$1\.00 │ 5h .*<1% \(1h1m\)$/);
  assert.match(lines[1], /^7d .*95% \(2d0h\) │ 🌀 VortEX v1\.2\.3 │ 🧩 mx 2\.0\.0 │ 📦 cache 81%$/);
  assert.equal(lines[2], "📁 notes │ ⎇ main 12345678");
  assert.equal(lines[3], "last: today.md");
  assert.ok(value.children.every((row) => row.props.maxLines === 1));
});

test("keyboard hints may cover row four without hiding the package versions", () => {
  const usage = { total: { cache_read_input_tokens: 99, total_input_tokens: 100 } };
  for (const [primary, addons, last] of [[five, "", "log.md"], [undefined, "mx 2.0.0", null], [five, "mx 2.0.0", "log.md"]]) {
    const value = render(state(usage, weekly, primary), { project: "notes", instance: { version: "1.2.3", addons, last } });
    const lines = flatten(value).split("\n");
    assert.match(lines[1], /🌀 VortEX v1\.2\.3/);
    assert.equal(lines.join("\n").match(/cache 99%/g).length, 1);
    assert.equal(lines.join("\n").match(/5h /g)?.length ?? 0, primary ? 1 : 0);
    assert.equal(lines.length, last ? 4 : 3);
    if (last) assert.equal(lines[3], "last: log.md");
  }
  // An instance with no allowance data shows its version instead of a dash.
  assert.equal(flatten(render({}, { project: "notes", instance: { version: "1.2.3", addons: "", last: null } })).split("\n")[1],
    "🌀 VortEX v1.2.3");
});

test("a weekly-only account has no invented five-hour limit, unknown usage or cost", () => {
  const lines = flatten(render(state({}, weekly))).split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[1], /^7d .*95%/);
  assert.doesNotMatch(lines.join(""), /5h|cache|\$|VortEX/);
  assert.equal(flatten(render({})).split("\n")[1], "—");
});

test("a fractional million context window retains the same precision as token usage", () => {
  const usage = { context: { used_tokens: 1200000, context_window_size: 1500000 } };
  assert.match(flatten(render(state(usage))), /80% · 1\.2M\/1\.5M/);
});

test("context and allowance meters have opposite warning directions", () => {
  for (const [used, ctx, quota] of [[0, "green", "green"], [40, "green", "yellow"], [50, "yellow", "yellow"],
    [70, "yellow", "red"], [80, "red", "red"], [120, "red", "red"]]) {
    const { children } = render(state({ context: { used_percentage: used } }, { ...weekly, used_percent: used }));
    const bars = children.slice(0, 2).map((r) => r.children.find((s) => /^[█░]/.test(flatten(s))));
    assert.deepEqual(bars.map((b) => b.props.color), [ctx, quota]);
    assert.deepEqual(bars.map((b) => flatten(b).split("█").length - 1),
      [Math.min(10, Math.floor(used / 10)), Math.max(0, Math.floor((100 - used) * 8 / 100))]);
  }
});

test("malformed values and terminal controls stay out of the footer", () => {
  for (const bad of ["", -1, Infinity, NaN, Number.MAX_VALUE]) {
    const input = state({ cost: { total_cost_usd: bad }, context: { used_percentage: bad, context_window_size: 0 },
      total: { total_input_tokens: bad, cache_read_input_tokens: 1 } }, { ...weekly, used_percent: bad });
    input.thread.model.display_name = "model\u001b[31m\u202e\nname";
    const value = flatten(render(input));
    assert.doesNotMatch(value, /cache|\$|%|NaN|Infinity|\u001b|\u202e/);
    assert.equal(value.split("\n").length, 3);
  }
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "vortex-codex-footer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "notes app"), home = join(dir, "codex home");
  const base = join(root, "node_modules", "@vortex-os", "base");
  mkdirSync(home);
  mkdirSync(join(base, "bin"), { recursive: true });
  writeFileSync(join(base, "package.json"), '{"version":"1.2.3"}');
  const bin = join(base, "bin", "vortex.mjs");
  writeFileSync(bin, "");
  const cli = fileURLToPath(new URL("./vortex-cli.mjs", import.meta.url));
  const run = (args, input = "") => spawnSync(process.execPath, [cli, "statusline", ...args], {
    encoding: "utf8", timeout: 8000, input, cwd: root,
    env: { ...process.env, CODEX_HOME: home, VORTEX_REPO_ROOT: root },
  });
  return { root, home, bin, run, config: join(home, "config.toml") };
}

test("opt-in installs once into CODEX_HOME, keeping CRLF, comments and other settings", (t) => {
  const { root, home, bin, run, config } = fixture(t);
  const original = '# custom\r\n[tui] # header\r\nstatus_line = ["git-branch"]\r\n[features]\r\nother = true\r\n';
  writeFileSync(config, original);
  for (const status of ["installed", "unchanged"]) {
    const result = run(["install", "--codex"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, status);
    assert.ok(!result.stdout.includes(root));
  }
  const contents = readFileSync(config, "utf8");
  assert.ok(contents.includes("# custom\r\n[tui] # header\r\n"));
  assert.doesNotMatch(contents, /(?<!\r)\n/);
  const parsed = parseTOML(contents);
  assert.deepEqual(parsed.features, { other: true, tui_extensions_statusline: true });
  assert.deepEqual(parsed.tui.status_line, ["git-branch"]);
  assert.equal(parsed.tui.status_line_provider.tool, "statusline");
  assert.deepEqual(parsed.mcp_servers[parsed.tui.status_line_provider.server],
    { command: process.execPath, args: [bin, "statusline", "codex"], cwd: root });
  assert.deepEqual(readdirSync(home), ["config.toml"]);
  assert.deepEqual(readdirSync(root), ["node_modules"]);
});

test("pre-existing providers, servers, disabled flags and ambiguous headers are kept", () => {
  for (const config of [
    '[tui]\nstatus_line_provider = {server="other", tool="custom"}',
    '[mcp_servers."vortex-codex-footer"]\ncommand = "other"',
    "features.tui_extensions_statusline = false",
    'value = """\n[tui]\n"""\n[tui]\nother = true',
  ]) assert.equal(planCodexStatusline(config, "."), null);
  assert.ok(planCodexStatusline("", "."));
});

test("a parse failure never echoes settings or silently falls back to Claude installation", (t) => {
  const { run, config, root } = fixture(t);
  const broken = 'private = "never-echo-this';
  writeFileSync(config, broken);
  for (const args of [["install", "--codex"], ["install", "--codex", "--force"]]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /never-echo-this/);
    assert.equal(readFileSync(config, "utf8"), broken);
    assert.deepEqual(readdirSync(root), ["node_modules"]);
  }
});

test("stdio responds to requests only and recovers from malformed lines", (t) => {
  const { run } = fixture(t);
  const result = run(["codex"], [
    '{"id":1,"method":"initialize"}', '{"method":"notifications/initialized"}',
    '{"id":2,"method":"tools/list"}', '{"id":3,"method":"resources/read","params":{"uri":"other"}}',
    "invalid", '{"id":4,"method":"ping"}', "",
  ].join("\n"));
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split("\n").map((s) => JSON.parse(s));
  assert.deepEqual(replies.map((r) => r.id), [1, 2, 3, null, 4]);
  assert.equal(replies[1].result.tools[0]._meta["openai/ui"].entrypoints[0].type, "statusline");
  assert.equal(replies[2].error.code, -32602);
  assert.equal(replies[3].error.code, -32700);
  assert.deepEqual(replies[4].result, {});
});

test("resource reads stay inside the installed root and never replay another thread", (t) => {
  const { root } = fixture(t);
  mkdirSync(join(root, ".agent"));
  writeFileSync(join(root, ".agent", "vortex.json"), "{}");
  const dir = join(root, "data", "worklog", "2026", "11");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, "data", "worklog", "README.md"), "private-body");
  writeFileSync(join(dir, "note.md"), "private-body");
  writeFileSync(join(dir, "2026-11-15-legacy.md"), "");
  writeFileSync(join(dir, "2026-11-15_1045-log.md"), "");
  mkdirSync(join(dir, "2026-11-16-directory.md"));
  writeFileSync(join(dir, "z_INDEX.md"), "");
  const respond = codexResponder(root);
  const uri = respond("resources/list", {}).resources[0].uri;
  for (const [cwd, name, expected] of [[root, "home", true], [dir, "first", true], [root + "-other", "second", false]]) {
    const snapshot = { account: { email: "private-address" }, thread: {
      model: { display_name: name }, name: "private-title", workspace: { cwd },
    } };
    const result = respond("resources/read", { uri, _meta: { "com.openai/codex-statusline-state": snapshot } });
    const value = flatten(JSON.parse(result.contents[0].text));
    const lines = value.split("\n");
    assert.equal(lines[1] === "🌀 VortEX v1.2.3" && lines[3] === "last: 2026-11-15_1045-log.md", expected);
    const folder = value.split("\n").find(line => line.startsWith("📁 "));
    assert.equal(folder.split(" │ ")[0], expected ? "📁 notes app" : "📁 notes app-other");
    assert.ok(value.includes(name));
    assert.ok(!value.includes(root));
    assert.doesNotMatch(value, /private-|_INDEX/);
    if (!expected) assert.doesNotMatch(value, /first|1045-log\.md/);
  }
});
