// Tarball verification — build the REAL publish artifact, install it in a
// clean temp dir, and smoke-run it end-to-end; only then write the stamp that
// the publish paths demand. The tarball is KEPT so `publish-verified.mjs` can
// upload the exact verified bytes.
//
// Why this exists: 0.18.28 shipped with `vortex source-map` broken on every
// runtime (tsup stripped the `node:sqlite` import in the PUBLISHED bundle)
// while the repo-side plugin dist — what the verify suite exercises — was
// correct. The artifact verified was not the artifact shipped
// (failure-ledger `verified-against-wrong-directory` ×6 → PROMOTE;
// owner-approved deterministic guard, 2026-07-15).
//
// Flow (any failure removes the stamp and cleans up):
//   1. remove any previous stamp + stale tarballs (a failed run must never
//      leave a valid-looking old stamp — Codex round-1 must-fix)
//   2. `npm run build` && `npm pack` — the real artifact; sha256 recorded
//   3. clean temp dir: `npm i <tgz>` + a tiny fixture repo
//   4. smoke: CLI boots; `source-map index` reports >= 1 symbol (exercises
//      the bundled node:sqlite path — the exact 0.18.28 break); `find`
//      returns the fixture symbol WITH a file:line pointer
//   5. write `.tarball-verified` (gitignored; excluded from the package by
//      the `files` whitelist) and KEEP the tgz beside it
//
// npm runs via the shared no-shell helper (scripts/npm-exec.mjs); the
// smoke-tested CLI runs as `node <bin js>` directly — no shims, no shell.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runNpm as runNpmShared } from "./npm-exec.mjs";

const publishRoot = fileURLToPath(new URL("..", import.meta.url));
const scriptsDir = fileURLToPath(new URL(".", import.meta.url));
const pkg = JSON.parse(readFileSync(join(publishRoot, "package.json"), "utf8"));
const version = pkg.version;
const stampPath = join(publishRoot, ".tarball-verified");

// The commit this tarball is built from, recorded in the stamp so `npm run release` can tag the GitHub release on it.
// Only a clean tree names a commit: with uncommitted changes the tarball is not that commit, so the stamp carries
// commit null and the GitHub release step refuses (re-run from a clean checkout of merged main).
function gitState() {
  const git = (...args) => spawnSync("git", ["-C", publishRoot, ...args], { encoding: "utf8" });
  const head = git("rev-parse", "HEAD");
  const status = git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none");
  if (head.status !== 0 || status.status !== 0) return { commit: null, why: "not a git checkout" };
  const sha = head.stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) return { commit: null, why: "HEAD is not a commit" };
  if (status.stdout.trim()) return { commit: null, why: "uncommitted changes in the working tree" };
  return { commit: sha };
}
const gitAtStart = gitState();

const runNpm = (args, opts = {}) => runNpmShared(args, { cwd: publishRoot, ...opts });

/** Run a node script (no shell at all). */
const runNode = (scriptPath, args, opts = {}) =>
  spawnSync(process.execPath, [scriptPath, ...args], { encoding: "utf8", ...opts });

const merged = (r) => `${r.stdout ?? ""}${r.stderr ?? ""}`;
const ok = (r) => r && r.status === 0;

class SmokeFailure extends Error {}
const fail = (why) => {
  throw new SmokeFailure(why);
};

// 1) A previous stamp/tarball must not survive into a failed run.
rmSync(stampPath, { force: true });
for (const f of readdirSync(publishRoot)) {
  if (/^vortex-os-base-.*\.tgz$/.test(f)) rmSync(join(publishRoot, f), { force: true });
}

let tempRoot = null;
let succeeded = false;
try {
  // The bundle inlines every workspace through its built `dist/` (tsup resolves
  // the workspace packages' entry points). A stale workspace dist ships stale
  // code even when the source is current: 0.18.56 went out without the
  // `dashboard feeds` / `runtimes` CLI because plugins/session-rituals/dist was
  // a day older than its src. So rebuild every workspace first.
  console.log("[verify-tarball] building all workspaces …");
  const wsBuild = runNpmShared(["run", "build", "--workspaces", "--if-present"], { cwd: join(publishRoot, ".."), stdio: ["ignore", "inherit", "inherit"], encoding: undefined });
  if (!ok(wsBuild)) fail(`workspace build exited ${wsBuild.status}`);
  console.log(`[verify-tarball] building ${pkg.name}@${version} …`);
  const build = runNpm(["run", "build"], { stdio: ["ignore", "inherit", "inherit"], encoding: undefined });
  if (!ok(build)) fail(`\`npm run build\` exited ${build.status}`);

  // No lifecycle script may run between the scan below and the pack: with
  // prepack/prepare/postpack absent, `npm pack` archives the tree as-is, so
  // scan-then-pack in one synchronous run binds scanned content to the tgz.
  // (Residual, documented: a concurrent external edit in the ms between scan
  // and pack — solo-machine trade-off; scanning inside the extracted tgz is
  // the future hardening if this ever matters.)
  for (const s of ["prepack", "prepare", "postpack"]) {
    if (pkg.scripts && Object.prototype.hasOwnProperty.call(pkg.scripts, s)) {
      fail(`package.json defines \`${s}\` — it would run at pack time and could mutate content after the leak scan; remove it`);
    }
  }

  // Leak-scan the ship-set IMMEDIATELY before packing, so the byte-checked
  // tarball is guaranteed to be the leak-scanned content (Codex round-2: a
  // tree-based scan at publish time can diverge from the uploaded tgz).
  console.log(`[verify-tarball] leak-scanning the ship-set …`);
  const leak = spawnSync(process.execPath, [join(scriptsDir, "scan-leaks.mjs")], { cwd: publishRoot, stdio: ["ignore", "inherit", "inherit"] });
  if (!ok(leak)) fail(`scan-leaks refused (exit ${leak.status}) — fix the leak before packing`);

  console.log(`[verify-tarball] packing the real artifact …`);
  const pack = runNpm(["pack", "--json"]);
  if (!ok(pack)) fail(`\`npm pack\` exited ${pack.status}\n${merged(pack)}`);
  let packInfo;
  try {
    const arr = JSON.parse(pack.stdout);
    packInfo = Array.isArray(arr) ? arr[0] : null;
  } catch {
    packInfo = null;
  }
  if (!packInfo || typeof packInfo.filename !== "string" || typeof packInfo.integrity !== "string") {
    fail("`npm pack --json` output missing filename/integrity — cannot bind the artifact");
  }
  const tgzName = packInfo.filename;
  const tgzPath = join(publishRoot, tgzName);
  if (!existsSync(tgzPath)) fail(`packed file not found at ${tgzPath}`);
  const tarballSha256 = createHash("sha256").update(readFileSync(tgzPath)).digest("hex");

  const checks = [];
  tempRoot = mkdtempSync(join(tmpdir(), "vortex-tarball-verify-"));

  // Fixture: a tiny instance whose zero-config source-map scan (tools/) will
  // find one known symbol — index+find then prove the whole bundled path:
  // CLI entry → source-map module → node:sqlite open → scan → insert → query.
  const fixture = join(tempRoot, "instance");
  mkdirSync(join(fixture, "tools"), { recursive: true });
  writeFileSync(
    join(fixture, "tools", "sample.mjs"),
    "// fixture symbol for the tarball smoke test\nexport function vortexTarballSmokeSample() { return 1; }\n",
  );
  writeFileSync(join(fixture, "package.json"), JSON.stringify({ name: "tarball-fixture", type: "module" }, null, 2));

  // Pin the CLI to THIS fixture as the instance. Without it, resolveRepoRoot on a
  // machine where `vortex global-setup` ran falls through to the global pointer
  // (~/.claude/vortex-global.json) and the smoke queries the maintainer's REAL
  // instance instead of the fixture — `source-map index` still reports >=1 but
  // `find` never sees the fixture symbol, so the smoke fails on an unrelated host
  // condition. VORTEX_REPO_ROOT is resolveRepoRoot's highest-precedence input, so
  // this keeps the tarball smoke hermetic regardless of the host's global setup.
  const smokeEnv = { ...process.env, VORTEX_REPO_ROOT: fixture };

  console.log(`[verify-tarball] clean install into ${fixture} …`);
  const inst = runNpm(["i", tgzPath, "--no-fund", "--no-audit", "--loglevel=error"], { cwd: fixture });
  if (!ok(inst)) fail(`clean install failed (${inst.status})\n${merged(inst)}`);
  checks.push(`clean temp-dir install of ${tgzName} (sha256 ${tarballSha256.slice(0, 12)}…)`);

  // Run the installed CLI via its JS entry directly — no .cmd shim, no shell.
  const installedPkg = JSON.parse(readFileSync(join(fixture, "node_modules", "@vortex-os", "base", "package.json"), "utf8"));
  const binRel = typeof installedPkg.bin === "string" ? installedPkg.bin : installedPkg.bin?.vortex;
  if (!binRel) fail("installed package declares no `vortex` bin");
  const cliJs = join(fixture, "node_modules", "@vortex-os", "base", binRel);

  const list = runNode(cliJs, ["--list"], { cwd: fixture, env: smokeEnv });
  if (!ok(list) || !/source-map/.test(merged(list))) {
    fail(`\`vortex --list\` (${list.status}) does not mention source-map — CLI or bundle broken\n${merged(list)}`);
  }
  checks.push("CLI boots: `vortex --list` includes source-map");

  // The bundled CLI must be built from the current workspace source: the
  // dashboard subcommand list names `feeds` (added in 0.18.56; a stale
  // session-rituals dist shipped without it).
  const dashSub = runNode(cliJs, ["dashboard", "no-such-subcommand"], { cwd: fixture, env: smokeEnv });
  if (!/\bfeeds\b/.test(merged(dashSub))) {
    fail(`\`vortex dashboard\` does not know the \`feeds\` subcommand — bundled CLI is stale\n${merged(dashSub)}`);
  }
  checks.push("bundled CLI is current: `vortex dashboard` lists the `feeds` subcommand");

  const index = runNode(cliJs, ["source-map", "index"], { cwd: fixture, env: smokeEnv });
  const idxOut = merged(index);
  const m = idxOut.match(/total\s+(\d+)\s+symbols/);
  if (!ok(index) || !m || Number(m[1]) < 1) {
    fail(`\`source-map index\` (${index.status}) did not report >=1 symbols — bundled sqlite path broken?\n${idxOut}`);
  }
  checks.push(`\`source-map index\` indexed ${m[1]} symbol(s) (bundled node:sqlite path exercised)`);

  const find = runNode(cliJs, ["source-map", "find", "vortexTarballSmokeSample"], { cwd: fixture, env: smokeEnv });
  const findOut = merged(find);
  if (!ok(find) || !/vortexTarballSmokeSample/.test(findOut) || !/sample\.mjs:\d+/.test(findOut)) {
    fail(`\`source-map find\` (${find.status}) did not return the fixture symbol with file:line\n${findOut}`);
  }
  checks.push("`source-map find` returns the fixture symbol with a file:line pointer");

  // Templates: `update` works from the template INDEX, not from the folder — a
  // template missing from the index (or from the tarball) is never installed
  // into an instance, and the rules that point at it would be pointing at
  // nothing. So the INSTALLED package must hold every source template, list
  // each one in its index with the right hash, and ship the version history
  // with every current hash in it.
  const normHash = (buf) => createHash("sha256").update(buf.toString("utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n")).digest("hex");
  const walk = (dir, rel = "") => {
    const out = [];
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) out.push(...walk(join(dir, e.name), r));
      else if (e.isFile()) out.push(r);
    }
    return out;
  };
  const NOT_TEMPLATES = new Set(["manifest.json", "history.json"]);
  const installedTemplates = join(fixture, "node_modules", "@vortex-os", "base", "templates");
  const sourceTemplates = join(publishRoot, "..", "plugins", "session-rituals", "templates");
  const tIndex = JSON.parse(readFileSync(join(installedTemplates, "manifest.json"), "utf8"));
  const tHistory = JSON.parse(readFileSync(join(installedTemplates, "history.json"), "utf8"));
  const indexed = new Map(tIndex.files.map((f) => [f.path, f.sha256]));
  const shipped = walk(installedTemplates).filter((r) => !NOT_TEMPLATES.has(r));
  const expected = walk(sourceTemplates).filter((r) => !NOT_TEMPLATES.has(r));
  const problems = [];
  for (const r of expected) if (!shipped.includes(r)) problems.push(`source template not in the tarball: ${r}`);
  for (const r of shipped) {
    const h = normHash(readFileSync(join(installedTemplates, ...r.split("/"))));
    if (!indexed.has(r)) problems.push(`shipped template not in the index: ${r}`);
    else if (indexed.get(r) !== h) problems.push(`index hash differs from the shipped file: ${r}`);
    if (!r.startsWith("config/") && !(Array.isArray(tHistory.files?.[r]) && tHistory.files[r].includes(h))) {
      problems.push(`history.json does not list the current version of ${r} — run \`node _publish/scripts/update-template-history.mjs\``);
    }
  }
  for (const r of indexed.keys()) if (!shipped.includes(r)) problems.push(`index lists a file that is not shipped: ${r}`);
  if (tIndex.baseVersion !== version) problems.push(`template index is for base ${tIndex.baseVersion}, the package is ${version}`);
  // The rules files are read on every turn: the shipped ones must be within
  // budget (the plugin verify checks the source; this checks the artifact).
  const shippedChars = (rel) => readFileSync(join(installedTemplates, ...rel.split("/")), "utf8").replace(/\r\n/g, "\n").length;
  for (const [rel, budget] of [["routers/AI-RULES.md", 16_000], ["routers/CLAUDE.md", 3_000]]) {
    const n = shippedChars(rel);
    if (n > budget) problems.push(`${rel} is ${n} chars, over its budget of ${budget}`);
  }
  if (problems.length > 0) fail(`template set is not consistent:\n  - ${problems.join("\n  - ")}`);
  checks.push(`templates: ${shipped.length} file(s) shipped, each in the index with the right hash and in history.json`);

  const gitAtEnd = gitState();
  const stampCommit = gitAtStart.commit && gitAtEnd.commit === gitAtStart.commit ? gitAtStart.commit : null;
  writeFileSync(
    stampPath,
    JSON.stringify(
      {
        schema: "vortex-tarball-verification/1",
        version,
        tgzName,
        tarballSha256,
        integrity: packInfo.integrity,
        // Same clean commit before the build and after the smoke run, or null.
        commit: stampCommit,
        at: new Date().toISOString(),
        host: hostname(),
        platform: `${process.platform} ${process.arch}`,
        node: process.version,
        checks,
      },
      null,
      2,
    ) + "\n",
  );
  succeeded = true;
  console.log(`[verify-tarball] stamped ${version} — tarball sha256 ${tarballSha256.slice(0, 16)}… (tgz kept for publish-verified.mjs)`);
  for (const c of checks) console.log(`[verify-tarball]   ✓ ${c}`);
  if (!stampCommit) console.warn(`[verify-tarball] note: no clean commit recorded (${gitAtStart.why || gitAtEnd.why || "the tree changed during the run"}) — npm run release will refuse, because the GitHub release needs the commit this tarball was built from`);
} catch (e) {
  rmSync(stampPath, { force: true });
  console.error(`\n[verify-tarball] FAILED — no stamp written: ${e instanceof SmokeFailure ? e.message : e}`);
} finally {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
}
if (!succeeded) process.exit(1);
