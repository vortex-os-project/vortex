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
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  return `node _publish/scripts/github-release.mjs --package ${plan.pkg} --version ${plan.version} --target ${plan.target}${plan.latest ? " --latest" : ""}`;
}

/** Problems that would make createRelease fail. Empty array = ready. Read-only. */
export function preflightRelease(plan, gh = runGh) {
  const problems = [];
  const auth = gh(["auth", "status", "--hostname", "github.com"]);
  if (auth.status !== 0) {
    problems.push(auth.status === -1 ? "the GitHub CLI (gh) is not installed or not on PATH" : "gh is not logged in to github.com (run: gh auth login)");
    return problems;
  }
  const commit = gh(["api", `repos/${REPO}/commits/${plan.target}`, "--jq", ".sha"]);
  if (commit.status !== 0 || commit.stdout.trim() !== plan.target) {
    problems.push(`commit ${plan.target} is not on GitHub (${REPO}) — push or merge it first`);
  } else {
    const cmp = gh(["api", `repos/${REPO}/compare/main...${plan.target}`, "--jq", ".status"]);
    const status = cmp.stdout.trim();
    if (cmp.status !== 0 || !(status === "behind" || status === "identical")) {
      problems.push(`commit ${plan.target} is not on main (compare says "${status || "?"}") — release from merged main only`);
    }
  }
  const rel = gh(["release", "view", plan.tag, "-R", REPO, "--json", "tagName"]);
  if (rel.status === 0) problems.push(`a GitHub release ${plan.tag} already exists`);
  const ref = gh(["api", `repos/${REPO}/git/ref/tags/${plan.tag}`, "--jq", ".object.sha"]);
  if (ref.status === 0 && ref.stdout.trim() && ref.stdout.trim() !== plan.target) {
    problems.push(`tag ${plan.tag} already exists on another commit (${ref.stdout.trim().slice(0, 12)})`);
  }
  return problems;
}

/** Create the release and confirm the tag landed on the target. Returns { ok, url?, error? }. */
export function createRelease(plan, gh = runGh) {
  const dir = mkdtempSync(join(tmpdir(), "vortex-release-notes-"));
  try {
    const notesFile = join(dir, "notes.md");
    writeFileSync(notesFile, plan.notes, "utf8");
    const args = ["release", "create", plan.tag, "-R", REPO, "--target", plan.target, "--title", plan.title, "--notes-file", notesFile];
    args.push(plan.latest ? "--latest" : "--latest=false");
    const r = gh(args);
    if (r.status !== 0) return { ok: false, error: `gh release create exited ${r.status}: ${r.stderr.trim().split("\n").slice(-1)[0] || "no message"}` };
    const ref = gh(["api", `repos/${REPO}/git/ref/tags/${plan.tag}`, "--jq", ".object.sha"]);
    if (ref.status !== 0 || ref.stdout.trim() !== plan.target) {
      return { ok: false, error: `release created but tag ${plan.tag} does not point at ${plan.target} (got "${ref.stdout.trim() || "?"}") — check it on GitHub` };
    }
    return { ok: true, url: r.stdout.trim() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function readChangelog() {
  return readFileSync(join(repoRoot, "CHANGELOG.md"), "utf8");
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
    plan = releasePlan({ pkg: a.package, version: a.version, target: a.target, changelog: readChangelog() });
    if (a.latest !== plan.latest) throw new Error(plan.latest ? "base releases are always marked latest — pass --latest" : "only base is marked latest — drop --latest");
  } catch (e) {
    console.error(`[github-release] ${e.message}`);
    process.exit(1);
  }
  const problems = preflightRelease(plan);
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
