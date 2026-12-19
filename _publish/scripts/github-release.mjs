// Create the GitHub release for a published @vortex-os/* version: tag `<pkg>-v<version>` on the FULL SHA of the
// commit the published tarball was built from, notes = that version's CHANGELOG.md section plus an npm install line,
// `--latest` only on base.
//
// Why this exists: the GitHub release used to be a manual step after `npm publish` (owner decision 2026-12-18), and
// no gate can see it — every prepublishOnly gate runs BEFORE the upload. `npm run release` (publish-verified.mjs)
// now calls `preflightRelease` before publishing (so a missing `gh`, a missing login or an unpushed commit stops the
// release while nothing is public yet) and `createRelease` right after a successful publish, failing loudly with the
// exact retry command if GitHub refuses.
//
// Standalone, for the add-ons (published with `npm publish` from their folders), a staged base release after its
// approval, or a retry:
//   node _publish/scripts/github-release.mjs --package <name> --version <x.y.z> --target <full sha> [--latest]
//   (--check runs only the preflight)
//
// `gh` is called without a shell (argument array), notes go through a temp file, never the command line.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO = "vortex-os-project/vortex";
const PACKAGES = new Set(["base", "ontos", "memory-extended", "code-map", "computer-use"]);
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

/** `gh` runner: returns { status, stdout, stderr }. Injectable for tests. */
export function runGh(args) {
  const r = spawnSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  if (r.error) return { status: -1, stdout: "", stderr: String(r.error.message || r.error) };
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

/** The body of `## [@vortex-os/<pkg> <version>]` in CHANGELOG.md, without its heading; null when absent or empty. */
export function changelogSection(changelog, pkg, version) {
  const lines = changelog.split(/\r?\n/);
  const head = `## [@vortex-os/${pkg} ${version}]`;
  const start = lines.findIndex((l) => l.startsWith(head));
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && /^## \[/.test(l));
  if (end < 0) end = lines.length;
  const body = lines.slice(start + 1, end).join("\n").trim();
  return body || null;
}

export function releasePlan({ pkg, version, target, changelog }) {
  if (!PACKAGES.has(pkg)) throw new Error(`unknown package "${pkg}"`);
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`version must be a stable x.y.z (got "${version}")`);
  if (!/^[0-9a-f]{40}$/.test(target || "")) throw new Error("target must be a full 40-character commit SHA");
  const section = changelogSection(changelog, pkg, version);
  if (!section) throw new Error(`CHANGELOG.md has no "## [@vortex-os/${pkg} ${version}]" section with content`);
  const name = `@vortex-os/${pkg}`;
  const notes = `${section}\n\n---\n\nInstall: \`npm i ${name}@${version}\`  \nnpm: https://www.npmjs.com/package/${name}/v/${version}\n`;
  return { pkg, version, target, tag: `${pkg}-v${version}`, title: `${name} ${version}`, notes, latest: pkg === "base" };
}

export function retryCommand(plan) {
  // Absolute path: `npm run release` runs in _publish/, the maintainer may paste it anywhere.
  return `node "${fileURLToPath(import.meta.url)}" --package ${plan.pkg} --version ${plan.version} --target ${plan.target}${plan.latest ? " --latest" : ""}`;
}

// gh reports a missing object as "HTTP 404" (api) or "release not found" (release view). Anything else — a 5xx, a
// rate limit, no network — is "could not check", never "absent".
const isNotFound = (r) => r.status !== 0 && r.status !== -1 && /HTTP 404|release not found/i.test(r.stderr + r.stdout);

/** The commit a tag points at (annotated tags resolved): { sha } | { absent: true } | { error }. */
export function tagCommit(tag, gh = runGh) {
  const ref = gh(["api", `repos/${REPO}/git/ref/tags/${tag}`, "--jq", '.object.type + " " + .object.sha']);
  if (isNotFound(ref)) return { absent: true };
  const [type, sha] = ref.stdout.trim().split(" ");
  if (ref.status !== 0 || !/^[0-9a-f]{40}$/.test(sha || "")) return { error: `could not read tag ${tag}` };
  if (type === "commit") return { sha };
  if (type !== "tag") return { error: `tag ${tag} points at a ${type}` };
  const obj = gh(["api", `repos/${REPO}/git/tags/${sha}`, "--jq", '.object.type + " " + .object.sha']);
  const [t2, s2] = obj.stdout.trim().split(" ");
  if (obj.status !== 0 || t2 !== "commit" || !/^[0-9a-f]{40}$/.test(s2 || "")) return { error: `could not resolve annotated tag ${tag}` };
  return { sha: s2 };
}

/**
 * Read-only checks. Returns { problems, existing }: problems empty = createRelease can run; existing = the release
 * is already there with its tag on the target (a finished earlier run — the standalone CLI treats it as done).
 */
export function preflightRelease(plan, gh = runGh) {
  const problems = [];
  const auth = gh(["auth", "status", "--hostname", "github.com"]);
  if (auth.status !== 0) {
    problems.push(auth.status === -1 ? "the GitHub CLI (gh) is not installed or not on PATH" : "gh is not logged in to github.com (run: gh auth login)");
    return { problems, existing: false };
  }
  const perm = gh(["api", `repos/${REPO}`, "--jq", ".permissions.push"]);
  if (perm.status !== 0 || perm.stdout.trim() !== "true") problems.push(`the gh login cannot write to ${REPO} (releases need write access)`);
  const commit = gh(["api", `repos/${REPO}/commits/${plan.target}`, "--jq", ".sha"]);
  if (commit.status !== 0 || commit.stdout.trim() !== plan.target) {
    // An unknown SHA is HTTP 422 "No commit found for SHA" on this endpoint, not 404.
    const unknownCommit = isNotFound(commit) || /No commit found for SHA/i.test(commit.stderr + commit.stdout);
    problems.push(unknownCommit || commit.status === 0 ? `commit ${plan.target} is not on GitHub (${REPO}) — push or merge it first` : `could not check commit ${plan.target} on GitHub`);
  } else {
    const cmp = gh(["api", `repos/${REPO}/compare/main...${plan.target}`, "--jq", ".status"]);
    const status = cmp.stdout.trim();
    if (cmp.status !== 0 || !(status === "behind" || status === "identical")) {
      problems.push(`commit ${plan.target} is not on main (compare says "${status || "?"}") — release from merged main only`);
    }
  }
  const tag = tagCommit(plan.tag, gh);
  if (tag.error) problems.push(tag.error);
  else if (tag.sha && tag.sha !== plan.target) problems.push(`tag ${plan.tag} already exists on another commit (${tag.sha.slice(0, 12)})`);
  let existing = false;
  const rel = gh(["release", "view", plan.tag, "-R", REPO, "--json", "tagName"]);
  if (rel.status === 0) {
    if (tag.sha === plan.target) existing = true;
    else problems.push(`a GitHub release ${plan.tag} already exists`);
  } else if (!isNotFound(rel)) problems.push(`could not check whether release ${plan.tag} exists`);
  return { problems, existing };
}

/** Create the release and confirm the tag landed on the target. Returns { ok, url?, error? }. */
export function createRelease(plan, gh = runGh) {
  let dir;
  try {
    dir = mkdtempSync(join(tmpdir(), "vortex-release-notes-"));
    const notesFile = join(dir, "notes.md");
    writeFileSync(notesFile, plan.notes, "utf8");
    const args = ["release", "create", plan.tag, "-R", REPO, "--target", plan.target, "--title", plan.title, "--notes-file", notesFile];
    args.push(plan.latest ? "--latest" : "--latest=false");
    const r = gh(args);
    if (r.status !== 0) return { ok: false, error: `gh release create exited ${r.status}: ${r.stderr.trim().split("\n").slice(-1)[0] || "no message"}` };
    const tag = tagCommit(plan.tag, gh);
    if (tag.sha !== plan.target) {
      return { ok: false, error: `release created but tag ${plan.tag} could not be confirmed on ${plan.target} (${tag.error || (tag.sha ? "it is on " + tag.sha.slice(0, 12) : "tag not found")}) — check it on GitHub` };
    }
    return { ok: true, url: r.stdout.trim() };
  } catch (e) {
    return { ok: false, error: `could not run gh release create: ${e && e.message ? e.message : e}` };
  } finally {
    if (dir) try { rmSync(dir, { recursive: true, force: true }); } catch { /* a leftover temp notes file is harmless */ }
  }
}

/** CHANGELOG.md as of `commit` (so the notes match what was published, whatever the checkout holds now). */
export function readChangelog(commit) {
  const r = spawnSync("git", ["-C", repoRoot, "show", `${commit}:CHANGELOG.md`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`cannot read CHANGELOG.md at ${commit.slice(0, 12)} (git fetch first?)`);
  return r.stdout;
}

function parseArgs(argv) {
  const out = { latest: false, check: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--latest") out.latest = true;
    else if (a === "--check") out.check = true;
    else if (a === "--package" || a === "--version" || a === "--target") {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      out[a.slice(2)] = argv[++i];
    } else throw new Error("unknown argument (only --package, --version, --target, --latest, --check)");
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let plan;
  let check = false;
  try {
    const a = parseArgs(process.argv.slice(2));
    check = a.check;
    if (!/^[0-9a-f]{40}$/.test(a.target || "")) throw new Error("--target must be a full 40-character commit SHA");
    plan = releasePlan({ pkg: a.package, version: a.version, target: a.target, changelog: readChangelog(a.target) });
    if (a.latest !== plan.latest) throw new Error(plan.latest ? "base releases are always marked latest — pass --latest" : "only base is marked latest — drop --latest");
  } catch (e) {
    console.error(`[github-release] ${e.message}`);
    process.exit(1);
  }
  const { problems, existing } = preflightRelease(plan);
  if (existing && !problems.length) {
    console.log(`[github-release] ${plan.tag} already exists on ${plan.target} — nothing to do`);
    process.exit(0);
  }
  if (problems.length) {
    for (const p of problems) console.error(`[github-release] ✗ ${p}`);
    process.exit(1);
  }
  if (check) {
    console.log(`[github-release] ready: ${plan.tag} on ${plan.target}`);
    process.exit(0);
  }
  const r = createRelease(plan);
  if (!r.ok) {
    console.error(`[github-release] FAILED: ${r.error}`);
    process.exit(1);
  }
  console.log(`[github-release] created ${plan.tag}: ${r.url}`);
}
