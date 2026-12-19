// The preferred release path: publish the EXACT tarball that verify-tarball.mjs
// clean-installed and smoke-ran — zero repack window between verification and
// upload (Codex round-1 must-fix: `npm publish` on a folder re-packs after
// prepublishOnly, so a folder publish can never fully bind the uploaded bytes).
//
// Usage (from _publish/):   npm run release            (direct publish — needs a token that may publish)
//                           npm run release -- --stage (STAGED publish: uploads the same verified tarball as a
//                                                       staged version; a maintainer approves it with 2FA via
//                                                       `npm stage approve <id>` or the npm website)
// Staged mode exists because npm retires direct publishing with 2FA-bypass tokens in January 2027; a
// "Read and write (stage only)" token can only run `npm stage publish`. Mode can also come from
// VORTEX_PUBLISH_MODE=stage (flag wins).
//
// Publishing a .tgz runs NO lifecycle scripts, so this wrapper runs the same
// gates the prepublishOnly chain would, explicitly, in order:
//   require-changelog → require-docs-current → require-dashboard-docs-current
//   → require-release-verification
//   → scan-leaks → (stamp + tarball byte check) → GitHub release preflight → npm publish <tgz>
//   → GitHub release (tag base-v<version> on the stamped commit, notes from CHANGELOG.md, --latest)
// The GitHub release preflight runs BEFORE the upload, so a missing gh login or an unmerged commit stops the
// release while nothing is public yet; if GitHub still refuses after the publish, this exits 1 with the retry command.

import { existsSync, readFileSync, mkdtempSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runNpm } from "./npm-exec.mjs";
import { createRelease, preflightRelease, readChangelog, releasePlan, retryCommand } from "./github-release.mjs";

const publishRoot = fileURLToPath(new URL("..", import.meta.url));
const scriptsDir = fileURLToPath(new URL(".", import.meta.url));
const version = JSON.parse(readFileSync(join(publishRoot, "package.json"), "utf8")).version;
const stampPath = join(publishRoot, ".tarball-verified");
const argv = process.argv.slice(2);
const unknown = argv.filter((a) => a !== "--stage" && a !== "--publish");
if (unknown.length) {
  console.error(`[publish-verified] ${unknown.length} unknown argument(s) — only --stage or --publish are accepted (values not echoed)`);
  process.exit(1);
}
const envMode = process.env.VORTEX_PUBLISH_MODE;
if (envMode !== undefined && envMode !== "" && envMode !== "stage" && envMode !== "publish") {
  console.error(`[publish-verified] VORTEX_PUBLISH_MODE must be "stage" or "publish" (the given value is not echoed) — refusing rather than guessing`);
  process.exit(1);
}
if (argv.includes("--stage") && argv.includes("--publish")) {
  console.error("[publish-verified] pass either --stage or --publish, not both");
  process.exit(1);
}
const staged = argv.includes("--stage") || (!argv.includes("--publish") && envMode === "stage");

// Both modes: a dry run must never get as far as the GitHub release. `npm run release --dry-run` (or a dry-run setting
// in an npmrc) makes the child `npm publish` exit 0 without uploading, and the release step would then publish a GitHub
// release (marked latest) for a version npm does not have. Refuse up front; a dry run of this script is not supported.
{
  const inherited = Object.keys(process.env).filter((k) => /^npm_config_dry[_-]run$/i.test(k) && !/^(|false|0)$/i.test(process.env[k]));
  if (inherited.length) {
    console.error(`[publish-verified] refusing: a dry-run setting is active (${inherited.join(", ")}) — npm would upload nothing but the GitHub release would still be created. Run plain \`npm run release\`.`);
    process.exit(1);
  }
  const dr = runNpm(["config", "get", "dry-run"], { cwd: publishRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (dr.status !== 0 || String(dr.stdout || "").trim() !== "false") {
    console.error(`[publish-verified] npm dry-run is not definitely off (npm config get dry-run did not answer "false"; exit ${dr.status}; value not echoed) — fix the npm config first`);
    process.exit(1);
  }
}

// Staged mode preflight, BEFORE the gates: `npm stage` needs npm >= 11.15, and an inherited dry-run setting would
// make npm exit 0 without uploading — then we'd tell the maintainer to approve a stage that doesn't exist.
if (staged) {
  const v = runNpm(["--version"], { cwd: publishRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const m = /^(\d+)\.(\d+)/.exec(String(v.stdout || "").trim());
  if (!m || Number(m[1]) < 11 || (Number(m[1]) === 11 && Number(m[2]) < 15)) {
    console.error(`[publish-verified] staged publishing needs npm >= 11.15 (found ${String(v.stdout || "?").trim()}) — upgrade npm first`);
    process.exit(1);
  }
  // Any inherited setting that makes npm exit 0 WITHOUT uploading (dry-run, usage/help) or that can break the config
  // probe (workspaces) is refused outright, and the probe must positively answer "false" (codex r2).
  const risky = Object.keys(process.env).filter((k) => /^npm_config_(dry_run|dry-run|usage|workspaces?|help|userconfig|globalconfig)$/i.test(k) && /^npm_config_(userconfig|globalconfig)$/i.test(k) ? /^\/dev\//.test(process.env[k]) : (/^npm_config_(dry_run|dry-run|usage|workspaces?|help)$/i.test(k) && !/^(|false|0)$/i.test(process.env[k])));
  if (risky.length) {
    console.error(`[publish-verified] refusing staged run: inherited npm setting(s) ${risky.join(", ")} could make npm exit 0 without uploading — unset them first`);
    process.exit(1);
  }
  // A scoped registry for @vortex-os overrides --registry for our packages — it must be unset or the public registry.
  const sr = runNpm(["config", "get", "@vortex-os:registry"], { cwd: publishRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const srv = String(sr.stdout || "").trim();
  if (sr.status !== 0 || !(srv === "undefined" || srv === "" || /^https:\/\/registry\.npmjs\.org\/?$/.test(srv))) {
    console.error("[publish-verified] a non-public registry is configured for @vortex-os — refusing to stage there (check npm config @vortex-os:registry)");
    process.exit(1);
  }
  const dr = runNpm(["config", "get", "dry-run"], { cwd: publishRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (dr.status !== 0 || String(dr.stdout || "").trim() !== "false") {
    console.error(`[publish-verified] npm dry-run is not definitely off (npm config get dry-run did not answer "false"; exit ${dr.status}; value not echoed) — a staged run might upload nothing; fix the npm config first`);
    process.exit(1);
  }
}

const abort = (why) => {
  console.error(`\n[publish-verified] ABORTED: ${why}`);
  process.exit(1);
};

// 1) The same gates a folder publish would run — explicit, because a tarball
//    publish triggers no lifecycle scripts.
for (const gate of ["require-changelog.mjs", "require-docs-current.mjs", "require-dashboard-docs-current.mjs", "require-release-verification.mjs", "scan-leaks.mjs"]) {
  const r = spawnSync(process.execPath, [join(scriptsDir, gate)], { cwd: publishRoot, stdio: "inherit" });
  if (r.status !== 0) abort(`gate ${gate} refused (exit ${r.status})`);
}

// 2) The verified-tarball stamp, and the tarball itself, byte-checked.
if (!existsSync(stampPath)) abort("no .tarball-verified stamp — run: node scripts/verify-tarball.mjs");
let stamp;
try {
  stamp = JSON.parse(readFileSync(stampPath, "utf8"));
} catch {
  abort("stamp unreadable — re-run verify-tarball.mjs");
}
if (stamp.schema !== "vortex-tarball-verification/1") abort("unknown stamp schema — re-run verify-tarball.mjs");
if (stamp.version !== version) abort(`stamp is for ${stamp.version}, package.json says ${version} — re-run verify-tarball.mjs`);
if (typeof stamp.tgzName !== "string" || !/^[A-Za-z0-9@._-]+\.tgz$/.test(stamp.tgzName)) {
  abort("stamp carries no valid tgz filename — re-run verify-tarball.mjs");
}
// The GitHub release: plan and preflight now (before the tarball is hashed, so the slow network checks do not
// sit between the byte check and the upload), create after the publish.
if (typeof stamp.commit !== "string" || !/^[0-9a-f]{40}$/.test(stamp.commit)) {
  abort("the stamp names no clean commit — re-run verify-tarball.mjs from a clean checkout of merged main (the GitHub release is tagged on that commit)");
}
let ghPlan;
try {
  ghPlan = releasePlan({ pkg: "base", version, target: stamp.commit, changelog: readChangelog(stamp.commit) });
} catch (e) {
  abort(`GitHub release: ${e.message}`);
}
const { problems: ghProblems, existing: ghExisting } = preflightRelease(ghPlan);
if (ghExisting) ghProblems.push(`a GitHub release ${ghPlan.tag} already exists`);
if (ghProblems.length) abort(`GitHub release preflight failed — nothing was published:\n  - ${ghProblems.join("\n  - ")}`);
console.log(`[publish-verified] GitHub release ready: ${ghPlan.tag} on ${stamp.commit}`);

const tgzPath = join(publishRoot, stamp.tgzName);
if (!existsSync(tgzPath)) abort(`verified tarball ${stamp.tgzName} not found — re-run verify-tarball.mjs`);
const sha = createHash("sha256").update(readFileSync(tgzPath)).digest("hex");
if (sha !== stamp.tarballSha256) abort("tarball bytes differ from the verified stamp — re-run verify-tarball.mjs");

console.log(`[publish-verified] all gates green — publishing the verified bytes: ${stamp.tgzName} (sha256 ${sha.slice(0, 16)}…)`);
for (const c of stamp.checks ?? []) console.log(`[publish-verified]   ✓ ${c}`);

// 3) Publish the tarball itself (npm via the shared no-shell helper). Note:
//    scan-leaks also ran inside verify-tarball.mjs immediately before packing,
//    so the byte-checked tgz IS the leak-scanned content; the tree-based run
//    above is a belt on top of that.
if (staged) {
  // `--tag=latest` is explicit, which skips npm's own stale-release guard — so check eligibility ourselves: a stable
  // x.y.z strictly newer than the current public latest (codex security r3).
  if (!/^\d+\.\d+\.\d+$/.test(version)) abort(`staged mode tags "latest"; ${version} is not a stable x.y.z version`);
  // Compare against the HIGHEST published stable version, read straight from the public registry document with the
  // HTTP cache bypassed — not via `npm view` (whose output a manifest field can shadow, which honours an inherited tag,
  // and which can fall back to a stale cache) and never from a mirror (codex security r4/r5).
  let published = [];
  try {
    const res = await fetch("https://registry.npmjs.org/@vortex-os%2fbase", { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(20000) });
    if (res.ok) { const doc = await res.json(); published = Object.keys((doc && doc.versions) || {}); }
  } catch {}
  const stable = published.filter((v) => /^\d+\.\d+\.\d+$/.test(v));
  const num = (v) => v.split(".").map(Number);
  const newer = (a, b) => { const [x, y] = [num(a), num(b)]; for (let i = 0; i < 3; i++) { if (x[i] !== y[i]) return x[i] > y[i]; } return false; };
  if (!stable.length) abort("could not read the published versions of @vortex-os/base from registry.npmjs.org — refusing to tag latest blindly");
  const highest = stable.reduce((m, v) => (newer(v, m) ? v : m));
  if (!newer(version, highest)) abort(`${version} is not newer than the highest published stable version ${highest} — refusing to tag it latest`);
  // Stage a PRIVATE SNAPSHOT of the verified bytes (re-hashed after the copy), so a process that can write the
  // artifact directory can't swap the archive between our hash and npm's read; and pin the destination registry and
  // tag instead of inheriting them (codex security review).
  const snapDir = mkdtempSync(join(tmpdir(), "vortex-stage-"));
  const snap = join(snapDir, stamp.tgzName);
  copyFileSync(tgzPath, snap);
  if (createHash("sha256").update(readFileSync(snap)).digest("hex") !== stamp.tarballSha256) { rmSync(snapDir, { recursive: true, force: true }); abort("snapshot bytes differ from the verified stamp"); }
  // Manifest checks on the RE-HASHED SNAPSHOT (exactly what npm will send), not the mutable artifact path (codex final).
  // A manifest-level tag would override --tag=latest, and publishConfig transport options (proxy, strict-ssl, ca…)
  // would be applied by npm to the upload — staged releases allow only access/tag/registry, pinned.
  const tarPkg = spawnSync("tar", ["-xzOf", snap, "package/package.json"], { encoding: "utf8" });
  let manifest = null;
  try { manifest = JSON.parse(tarPkg.stdout); } catch {}
  const bail = (why) => { rmSync(snapDir, { recursive: true, force: true }); abort(why); };
  if (tarPkg.status !== 0 || !manifest) bail("could not read package.json from the verified tarball");
  if (manifest.version !== version) bail(`the verified tarball says version ${manifest.version}, package.json says ${version}`);
  if (manifest.tag !== undefined && manifest.tag !== "latest") bail("the tarball's package.json sets a tag other than latest");
  const pc = manifest.publishConfig || {};
  const extra = Object.keys(pc).filter((k) => !["access", "tag", "registry"].includes(k));
  if (extra.length) bail(`the tarball's publishConfig carries ${extra.length} setting(s) beyond access/tag/registry — refusing (npm would apply them to the upload)`);
  if (pc.tag !== undefined && pc.tag !== "latest") bail("the tarball's publishConfig.tag is not latest");
  if (pc.registry !== undefined && !(typeof pc.registry === "string" && /^https:\/\/registry\.npmjs\.org\/?$/.test(pc.registry))) bail("the tarball's publishConfig.registry is not the public registry");
  if (pc.access !== undefined && pc.access !== "public") bail("the tarball's publishConfig.access is not public");
  if (manifest.tag !== undefined && typeof manifest.tag !== "string") bail("the tarball's package.json tag is not a string");
  // stdin closed: the stage command must see exactly the config the preflight saw (no config read from stdin, codex r3).
  // --dry-run=false pinned on the upload itself: an npmrc array form (`dry-run[] = false`) reads "false" in
  // `npm config get` but is truthy at publish time (codex security r3).
  const pub = runNpm(["stage", "publish", snap, "--registry=https://registry.npmjs.org/", "--@vortex-os:registry=https://registry.npmjs.org/", "--tag=latest", "--dry-run=false"],
    { cwd: publishRoot, stdio: ["ignore", "inherit", "inherit"], encoding: undefined });
  rmSync(snapDir, { recursive: true, force: true });
  if (pub.status !== 0) abort(`npm stage publish exited ${pub.status}`);
  console.log(`[publish-verified] staged bytes sha256 ${sha.slice(0, 16)}… — approve ONLY the stage whose version is ${version}`);
  console.log(`[publish-verified] STAGED ${version} — not public yet. Next:`);
  console.log(`[publish-verified]   npm stage list @vortex-os/base --registry=https://registry.npmjs.org/      (find the stage id)`);
  console.log(`[publish-verified]   npm stage approve <stage-id> --registry=https://registry.npmjs.org/        (2FA prompt; or approve on npmjs.com)`);
  console.log(`[publish-verified]   then confirm with (fresh cache, so a failed fetch can't show a stale answer):`);
  console.log(`[publish-verified]     npm view @vortex-os/base@latest version --registry=https://registry.npmjs.org/ --@vortex-os:registry=https://registry.npmjs.org/ --cache "$(mktemp -d)" --prefer-online`);
  console.log(`[publish-verified]   after approving, create the GitHub release: ${retryCommand(ghPlan)}`);
  console.log(`[publish-verified]   NOTE: approving moves "latest" — if several versions are staged, approve them in ascending order (or reject the older ones), else latest can roll back.`);
} else {
  const pub = runNpm(["publish", tgzPath, "--dry-run=false"], { cwd: publishRoot, stdio: "inherit", encoding: undefined });
  if (pub.status !== 0) abort(`npm publish exited ${pub.status}`);
  console.log(`[publish-verified] published ${version} — confirm with: npm view @vortex-os/base version`);
  // 4) The GitHub release. The package is already public here, so a failure cannot undo anything: say so loudly.
  const gh = createRelease(ghPlan);
  if (!gh.ok) {
    console.error(`\n[publish-verified] PUBLISHED ${version} TO NPM, BUT THE GITHUB RELEASE FAILED: ${gh.error}`);
    console.error(`[publish-verified] create it now with: ${retryCommand(ghPlan)}`);
    process.exit(1);
  }
  console.log(`[publish-verified] GitHub release ${ghPlan.tag} created: ${gh.url}`);
}
