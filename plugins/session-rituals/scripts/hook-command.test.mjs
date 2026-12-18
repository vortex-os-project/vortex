// Hook command shape (src/hook-command.ts) and the in-place migration of older
// spellings (ensure-hooks.ts migrateLegacyHookCommands). The shell tests run the
// real command string in the shells Claude Code uses for hooks: bash (Git Bash on
// Windows, sh/bash elsewhere) and, when available, PowerShell 7.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vortexHookCommand, legacyHookCommands, BASE_BIN } from "../dist/hook-command.js";
import { ensureVortexHooks, migrateVortexHookCommands, migrateLegacyHookCommands, SESSION_START_COMMAND } from "../dist/ensure-hooks.js";
import { GUARD_WRITE_COMMAND, GUARD_FAILURE_ADMISSION_COMMAND } from "../dist/guard.js";

test("the command leads with the CLAUDE_PROJECT_DIR leg and uses no bash-only syntax", () => {
  const c = vortexHookCommand("session-start");
  assert.ok(c.startsWith('node "${CLAUDE_PROJECT_DIR}/node_modules/@vortex-os/base/bin/vortex.mjs" session-start || '));
  assert.ok(c.includes(' || node "node_modules/@vortex-os/base/bin/vortex.mjs" session-start || npx --no-install vortex session-start || $(exit 0)'));
  assert.ok(!c.includes(":-") && !c.includes("(cd") && !c.includes("&&"), c);
  assert.equal(SESSION_START_COMMAND, c);
  assert.equal(GUARD_WRITE_COMMAND, vortexHookCommand("guard write"));
});

const old = (sub) => legacyHookCommands(sub);

test("an upgraded settings file gets every old spelling rewritten in place, once per event, user hooks kept", () => {
  const settings = {
    model: "x",
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: old("session-start")[0] }] }],
      SessionEnd: [{ hooks: [{ type: "command", command: old("session-end")[0] }] }],
      PreToolUse: [
        { matcher: "Write|Edit", hooks: [{ type: "command", command: old("guard write")[1] }] },
        { matcher: "Bash", hooks: [{ type: "command", command: "my-own-check" }, { type: "command", command: old("guard risky-action")[3] }] },
      ],
      Stop: [
        { hooks: [{ type: "command", command: old("guard failure-admission")[2] }] },
        { hooks: [{ type: "command", command: old("guard failure-admission")[0] }] }, // two spellings of one hook
      ],
    },
  };
  const r = ensureVortexHooks(settings, { guard: true });
  const h = r.settings.hooks;
  const count = (ev, cmd) => (h[ev] ?? []).flatMap((g) => g.hooks).filter((x) => x.command === cmd).length;
  assert.equal(count("SessionStart", SESSION_START_COMMAND), 1);
  assert.equal(count("PreToolUse", GUARD_WRITE_COMMAND), 1);
  assert.equal(count("PreToolUse", vortexHookCommand("guard risky-action")), 1);
  assert.equal(count("Stop", GUARD_FAILURE_ADMISSION_COMMAND), 1);
  assert.equal(h.PreToolUse.find((g) => g.hooks.some((x) => x.command === GUARD_WRITE_COMMAND)).matcher, "Write|Edit", "matcher kept");
  assert.ok(h.PreToolUse.some((g) => g.matcher === "Bash" && g.hooks.some((x) => x.command === "my-own-check")), "user hook kept");
  const commands = Object.values(h).flat().flatMap((g) => g.hooks).map((x) => x.command);
  for (const sub of ["session-start", "guard write", "guard risky-action", "guard failure-admission"]) {
    for (const o of old(sub)) assert.ok(!commands.includes(o), `old spelling left: ${o}`);
  }
  assert.equal(r.settings.model, "x");
  const again = ensureVortexHooks(r.settings, { guard: true });
  assert.equal(again.alreadyWired, true, "idempotent after migration");
});

test("global-setup's migrate-only pass rewrites old spellings but adds nothing new", () => {
  const g = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: old("session-start")[0] }] }] } };
  const r = migrateVortexHookCommands(g);
  assert.equal(r.changed, true);
  assert.equal(r.settings.hooks.SessionStart[0].hooks[0].command, SESSION_START_COMMAND);
  assert.equal(r.settings.hooks.PreToolUse, undefined);
  assert.equal(migrateVortexHookCommands({}).changed, false);
});

test("the same hook under different matchers is not a duplicate; the old now-record shape migrates", () => {
  const g = { hooks: {
    PreToolUse: [
      { matcher: "Write", hooks: [{ type: "command", command: old("guard write")[1] }] },
      { matcher: "Edit", hooks: [{ type: "command", command: old("guard write")[1] }] },
      { matcher: "Edit", hooks: [{ type: "command", command: vortexHookCommand("guard write") }] }, // true duplicate under Edit
    ],
    Stop: [
      { hooks: [{ type: "command", command: old("now-record")[4], async: true }] },
      { hooks: [{ type: "command", command: vortexHookCommand("now-record"), async: true }] },
    ],
  } };
  const r = migrateVortexHookCommands(g);
  const pre = r.settings.hooks.PreToolUse;
  assert.deepEqual(pre.map((x) => x.matcher), ["Write", "Edit"]);
  assert.ok(pre.every((x) => x.hooks.length === 1 && x.hooks[0].command === GUARD_WRITE_COMMAND));
  const stop = r.settings.hooks.Stop.flatMap((x) => x.hooks);
  assert.equal(stop.length, 1);
  assert.equal(stop[0].command, vortexHookCommand("now-record"));
  assert.equal(stop[0].async, true);
});

test("round 1: entries with a different `if` / timeout are not duplicates; malformed groups never stop the migration", () => {
  const cmd = vortexHookCommand("guard risky-action");
  const r = migrateLegacyHookCommands({
    PreToolUse: [
      { matcher: "Bash", hooks: [{ type: "command", command: cmd, if: "Bash(git push *)" }] },
      { matcher: "Bash", hooks: [{ type: "command", command: cmd, if: "Bash(npm publish *)" }] },
      { matcher: "Bash", hooks: [{ type: "command", command: cmd, if: "Bash(npm publish *)" }] }, // the only true duplicate
    ],
    Notification: [null, { hooks: "not-an-array" }],
    SessionStart: [{ hooks: [null, { type: "command", command: old("session-start")[0] }] }],
  });
  assert.deepEqual(r.hooks.PreToolUse.map((g) => g.hooks[0].if), ["Bash(git push *)", "Bash(npm publish *)"]);
  assert.deepEqual(r.hooks.Notification, [null, { hooks: "not-an-array" }]);
  assert.equal(r.hooks.SessionStart[0].hooks[0], null);
  assert.equal(r.hooks.SessionStart[0].hooks[1].command, SESSION_START_COMMAND);
});

test("round 1: the CLI's target instance is CLAUDE_PROJECT_DIR when that is an instance, never the folder the session moved to", async () => {
  const { resolveRepoRoot, isHookInvocation } = await import("../dist/cli-dispatch.js");
  const { resolveInstanceDataDir } = await import("../../../modules/ontos/scripts/instance-root.mjs");
  // realpath: a symlinked temp dir (macOS /var → /private/var) must not break the comparisons
  const a = realpathSync(await mkdtemp(join(tmpdir(), "vx-proj-a-")));
  const b = realpathSync(await mkdtemp(join(tmpdir(), "vx-proj-b-")));
  const plain = realpathSync(await mkdtemp(join(tmpdir(), "vx-proj-plain-")));
  const saved = { cwd: process.cwd(), repo: process.env.VORTEX_REPO_ROOT, proj: process.env.CLAUDE_PROJECT_DIR };
  try {
    for (const d of [a, b]) {
      await mkdir(join(d, ".agent"), { recursive: true });
      await writeFile(join(d, ".agent", "vortex.json"), "{}");
    }
    delete process.env.VORTEX_REPO_ROOT;
    process.chdir(b);
    process.env.CLAUDE_PROJECT_DIR = a;
    assert.equal(resolveRepoRoot({ preferProjectDir: true }), a, "a hook targets the instance the session started in");
    assert.equal(resolveRepoRoot(), b, "a command run directly (vortex update, init) targets the instance it is run in");
    assert.ok(isHookInvocation(["session-start"]) && isHookInvocation(["guard", "write"]) && isHookInvocation(["now-record"]));
    assert.ok(!isHookInvocation(["update"]) && !isHookInvocation(["init"]) && !isHookInvocation(["dashboard"]));
    assert.equal(resolveInstanceDataDir("fallback", { preferProjectDir: true }), join(a, "data"), "the ontos hook (prompt-context) reads that instance too");
    assert.equal(resolveInstanceDataDir("fallback"), join(b, "data"), "ontos scripts run directly (rebuild-ontos …) read the instance they are run in");
    process.env.CLAUDE_PROJECT_DIR = plain; // session started outside any instance
    assert.equal(resolveRepoRoot({ preferProjectDir: true }), b, "a non-instance project dir falls back to the old lookup");
    assert.equal(resolveInstanceDataDir("fallback", { preferProjectDir: true }), join(b, "data"));
  } finally {
    process.chdir(saved.cwd);
    if (saved.repo === undefined) delete process.env.VORTEX_REPO_ROOT; else process.env.VORTEX_REPO_ROOT = saved.repo;
    if (saved.proj === undefined) delete process.env.CLAUDE_PROJECT_DIR; else process.env.CLAUDE_PROJECT_DIR = saved.proj;
    for (const d of [a, b, plain]) await rm(d, { recursive: true, force: true });
  }
});

test("migrateLegacyHookCommands leaves unknown events and non-VortEX commands untouched", () => {
  const src = { Notification: [{ hooks: [{ type: "command", command: "echo hi" }] }] };
  const r = migrateLegacyHookCommands(src);
  assert.deepEqual(r.changedEvents, []);
  assert.equal(r.hooks.Notification[0], src.Notification[0]);
});

// ── real shells ──────────────────────────────────────────────────────────────
async function fakeInstance() {
  const root = await mkdtemp(join(tmpdir(), "vx-hookcmd-"));
  const bin = join(root, ...BASE_BIN.split("/"));
  await mkdir(join(bin, ".."), { recursive: true });
  // the fake CLI records which copy ran and with what argument
  await writeFile(bin, `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(join(root, "ran.txt"))}, process.argv.slice(2).join(" "));\n`);
  const elsewhere = await mkdtemp(join(tmpdir(), "vx-hookcmd-cwd-"));
  return { root, elsewhere };
}
const PWSH = (spawnSync(process.platform === "win32" ? "where" : "which", ["pwsh"], { encoding: "utf8" }).stdout || "").split(/\r?\n/)[0].trim() || "pwsh";
const hasShell = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8" }).status === 0;
const bash = process.platform === "win32" ? "bash" : "sh";

test("bash/sh: the instance's hook runs even when the session moved to another folder", { skip: !hasShell(bash, ["-c", "exit 0"]) }, async () => {
  const { root, elsewhere } = await fakeInstance();
  try {
    const r = spawnSync(bash, ["-c", vortexHookCommand("session-start")], { cwd: elsewhere, env: { ...process.env, CLAUDE_PROJECT_DIR: root }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(await readFile(join(root, "ran.txt"), "utf8"), "session-start");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  }
});

test("bash/sh: without CLAUDE_PROJECT_DIR the cwd-relative leg still works (old behaviour)", { skip: !hasShell(bash, ["-c", "exit 0"]) }, async () => {
  const { root, elsewhere } = await fakeInstance();
  try {
    const env = { ...process.env };
    delete env.CLAUDE_PROJECT_DIR;
    const r = spawnSync(bash, ["-c", vortexHookCommand("guard write")], { cwd: root, env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(await readFile(join(root, "ran.txt"), "utf8"), "guard write");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  }
});

test("PowerShell 7: behaves as before (cwd-relative leg) and never errors out of the hook", { skip: !hasShell(PWSH, ["-NoProfile", "-Command", "exit 0"]) }, async () => {
  const { root, elsewhere } = await fakeInstance();
  try {
    const r = spawnSync(PWSH, ["-NoProfile", "-Command", vortexHookCommand("session-end")], { cwd: root, env: { ...process.env, CLAUDE_PROJECT_DIR: root }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(await readFile(join(root, "ran.txt"), "utf8"), "session-end");
    // node present but no VortEX anywhere (only node's own folder on PATH): still exit 0, no hook error
    const nodeOnlyPath = join(process.execPath, "..");
    const none = spawnSync(PWSH, ["-NoProfile", "-Command", vortexHookCommand("session-end")], { cwd: elsewhere, env: { ...process.env, CLAUDE_PROJECT_DIR: elsewhere, PATH: nodeOnlyPath, Path: nodeOnlyPath }, encoding: "utf8" });
    assert.equal(none.status, 0, none.stderr);
    assert.ok(!existsSync(join(elsewhere, "ran.txt")));
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  }
});

// The self-silencing tail on its own, behind a leg that always fails, so the
// test reaches it on every machine (the full command above stops at the npx leg
// wherever a global vortex is installed). PowerShell 7 reads a bare `exit 0`
// after `||` as a command named "exit" and exits 1; the tail must not.
const TAIL = (() => { const c = vortexHookCommand("session-end"); return c.slice(c.lastIndexOf(" || ") + 4); })();
const failingThenTail = `node -e "process.exit(3)" || ${TAIL}`;

test("bash/sh: the tail ends a fully failed chain with status 0 and no output", { skip: !hasShell(bash, ["-c", "exit 0"]) }, () => {
  const r = spawnSync(bash, ["-c", failingThenTail], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "");
});

test("PowerShell 7: the tail ends a fully failed chain with status 0 and no output", { skip: !hasShell(PWSH, ["-NoProfile", "-Command", "exit 0"]) }, () => {
  const r = spawnSync(PWSH, ["-NoProfile", "-Command", failingThenTail], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "");
});

test("the shape with a bare exit 0 tail migrates to the current command", () => {
  const broken = `node "\${CLAUDE_PROJECT_DIR}/${BASE_BIN}" guard write || node "${BASE_BIN}" guard write || npx --no-install vortex guard write || exit 0`;
  assert.ok(legacyHookCommands("guard write").includes(broken));
  const r = migrateLegacyHookCommands({ PreToolUse: [{ matcher: "Write|Edit", hooks: [{ type: "command", command: broken }] }] });
  assert.deepEqual(r.changedEvents, ["PreToolUse"]);
  assert.equal(r.hooks.PreToolUse[0].hooks[0].command, GUARD_WRITE_COMMAND);
  assert.equal(r.hooks.PreToolUse[0].matcher, "Write|Edit");
  // old and current side by side (a half-applied upgrade): exactly one survives, and a second pass changes nothing
  const both = migrateLegacyHookCommands({ PreToolUse: [{ matcher: "Write|Edit", hooks: [{ type: "command", command: broken }, { type: "command", command: GUARD_WRITE_COMMAND }] }] });
  assert.deepEqual(both.hooks.PreToolUse.flatMap((g) => g.hooks.map((h) => h.command)), [GUARD_WRITE_COMMAND]);
  assert.deepEqual(migrateLegacyHookCommands(both.hooks).changedEvents, []);
});
