// Pull-request gate: a change to code that a shipped dashboard page explains must
// change that page in the same pull request.
//
// Why at merge time: the release gate (require-dashboard-docs-current.mjs) refuses a
// publish when a page is older than its sources, but by then the code change has long
// been merged by someone else, and the page gets bumped in a hurry at release time
// (0.18.60 shipped that way). Asking the pull request that changed the code to touch
// the page puts the question to the person who knows the change, and the page edit
// gets the same review as the code.
//
// Usage:  node require-docs-pages-pr.mjs --base <commit> --head <commit> [--repo <path>]
//
// What is compared: the final TREE difference between the two commits
// (`git diff --name-only --no-renames base head`), not the list of commits — a page
// edited and then reverted inside the range is not an update. A rename counts as a
// delete plus an add, so moving a mapped source away still needs the page. The working
// tree is never read: only committed trees are compared.
//
// The page-to-sources mapping (dashboard-page-sources.json) is read as DATA from both
// commits with `git show` and the two are merged, so a pull request can add obligations
// but cannot remove one it is subject to. Nothing from the head side is executed. When
// the base commit has no mapping yet (the first pull request that introduces it) only
// the head mapping applies. A missing or malformed head mapping fails closed.
//
// This checks that the page was touched, not that it is right. When a page is still
// accurate, updating its `<!-- reviewed: ... -->` comment with a one-line reason is
// enough to pass; that reason is a review claim for the reviewer to compare with the
// code diff, not a proof. Version stamps and vocabulary are the release gate's job.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAPPING_PATH = "_publish/scripts/dashboard-page-sources.json";
const TAG = "[docs-pages]";

// A repository-relative git path: "/" separators, no leading "/", no "." or ".."
// segments, no backslash, no control characters. A trailing "/" marks a folder.
const SAFE_PATH = /^(?!\/)(?!.*\/\/)(?!.*\\)(?!(?:.*\/)?\.\.?(?:\/|$))[^\x00-\x1f\x7f]+$/;

/** Validate parsed mapping JSON; returns { page: [sources] } or throws with a reason. */
export function parseMapping(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("the top level is not an object");
  const pages = data.pages;
  if (!pages || typeof pages !== "object" || Array.isArray(pages)) throw new Error('"pages" is missing or not an object');
  const out = {};
  const entries = Object.entries(pages);
  if (!entries.length) throw new Error('"pages" is empty');
  for (const [page, sources] of entries) {
    if (!SAFE_PATH.test(page) || page.endsWith("/")) throw new Error("bad page path " + JSON.stringify(page));
    if (!Array.isArray(sources) || !sources.length) throw new Error("sources of " + page + " are not a non-empty list");
    for (const s of sources) {
      if (typeof s !== "string" || !SAFE_PATH.test(s)) throw new Error("bad source path " + JSON.stringify(s) + " for " + page);
    }
    out[page] = [...sources];
  }
  return out;
}

// The mapping as checked in next to this script. The release gate imports this.
export const PAGE_SOURCES = parseMapping(
  JSON.parse(readFileSync(fileURLToPath(new URL("./dashboard-page-sources.json", import.meta.url)), "utf8")),
);

/** Does a changed path fall under a mapping entry? Folders match on a "/" boundary. */
export function covers(entry, path) {
  return entry.endsWith("/") ? path.startsWith(entry) : path === entry;
}

// Commit subjects and paths are printed: strip control characters (C0, DEL, C1) so
// crafted text cannot carry terminal escape sequences into a console or CI log.
const clean = (s) => String(s).replace(/[\x00-\x1f\x7f-\x9f]/g, "?");

class GateError extends Error {}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k !== "--base" && k !== "--head" && k !== "--repo") throw new GateError("unknown argument " + JSON.stringify(clean(k)));
    const v = argv[++i];
    if (v === undefined || v === "") throw new GateError(k + " needs a value");
    if (opts[k.slice(2)] !== undefined) throw new GateError(k + " given twice");
    opts[k.slice(2)] = v;
  }
  if (!opts.base || !opts.head) throw new GateError("usage: --base <commit> --head <commit> [--repo <path>]");
  return opts;
}

/** Run the check. Returns { ok, lines } — never throws for a git problem (fails closed instead). */
export function check({ base, head, repo }) {
  const lines = [];
  // Pin the settings that change what these commands print (see the release gate):
  // signatures in log output, quoted non-ASCII paths, mode-only changes.
  const git = (args) =>
    execFileSync(
      "git",
      ["-C", repo, "--literal-pathspecs", "-c", "log.showSignature=false", "-c", "core.quotepath=false", "-c", "core.fileMode=false", ...args],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 },
    );
  const fail = (msg) => ({ ok: false, lines: [...lines, TAG + " " + msg] });

  try {
    if (git(["rev-parse", "--is-shallow-repository"]).trim() === "true") {
      return fail("this is a shallow clone (history cut off), so the range cannot be checked — fetch full history (fetch-depth: 0).");
    }
  } catch {
    return fail("cannot read the git repository at " + clean(repo) + ".");
  }

  const resolveCommit = (name, label) => {
    // Refuse anything that git could read as an option.
    if (name.startsWith("-")) throw new GateError(label + " must be a commit, not an option.");
    try {
      return git(["rev-parse", "--verify", "--quiet", "--end-of-options", name + "^{commit}"]).trim();
    } catch {
      throw new GateError("cannot resolve " + label + " " + JSON.stringify(clean(name)) + " to a commit.");
    }
  };

  let baseId, headId;
  try {
    baseId = resolveCommit(base, "--base");
    headId = resolveCommit(head, "--head");
  } catch (e) {
    return fail(e instanceof GateError ? e.message : "git error while resolving the commits.");
  }

  // ── the mapping from both sides, as data ──────────────────────────────────
  const readMapping = (commit) => {
    const listed = git(["ls-tree", "-z", "--name-only", commit, "--", MAPPING_PATH]);
    if (!listed.split("\0").includes(MAPPING_PATH)) return null;
    const text = git(["cat-file", "blob", commit + ":" + MAPPING_PATH]);
    return parseMapping(JSON.parse(text));
  };
  let baseMap, headMap;
  try {
    headMap = readMapping(headId);
  } catch (e) {
    return fail("the head commit's " + MAPPING_PATH + " is not valid (" + clean(e.message) + ") — fix it; the check cannot run without it.");
  }
  if (!headMap) return fail("the head commit has no " + MAPPING_PATH + " — the check cannot run without it.");
  try {
    baseMap = readMapping(baseId);
  } catch (e) {
    return fail("the base commit's " + MAPPING_PATH + " is not valid (" + clean(e.message) + ").");
  }
  const union = new Map();
  for (const m of [baseMap, headMap]) {
    if (!m) continue;
    for (const [page, sources] of Object.entries(m)) {
      const set = union.get(page) ?? new Set();
      for (const s of sources) set.add(s);
      union.set(page, set);
    }
  }
  if (!baseMap) lines.push(TAG + " the base commit has no mapping yet; using the head mapping only.");

  // ── what changed between the two trees ────────────────────────────────────
  let changed, headPages;
  try {
    changed = new Set(git(["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", baseId, headId]).split("\0").filter(Boolean));
    headPages = new Set(git(["ls-tree", "-r", "-z", "--name-only", headId, "--", ...union.keys()]).split("\0").filter(Boolean));
  } catch {
    return fail("git error while comparing the two commits.");
  }

  const problems = [];
  const updated = [];
  for (const [page, sources] of union) {
    if (!headPages.has(page)) {
      problems.push(page + (changed.has(page) ? " was deleted" : " does not exist in the head commit") +
        " — it is a shipped page; remove it from " + MAPPING_PATH + " in a separate, deliberate change instead.");
      continue;
    }
    const hits = [...changed].filter((p) => [...sources].some((s) => covers(s, p))).sort();
    if (!hits.length) continue;
    if (changed.has(page)) {
      updated.push(page);
      continue;
    }
    let commits;
    try {
      commits = git(["log", "--no-show-signature", "--format=%h %s", baseId + ".." + headId, "--", ...hits.slice(0, 200)])
        .split("\n").filter(Boolean);
    } catch {
      commits = ["(could not list the commits)"];
    }
    const shown = hits.slice(0, 20).map((p) => "        " + clean(p));
    if (hits.length > 20) shown.push("        … and " + (hits.length - 20) + " more");
    const shownCommits = commits.slice(0, 10).map((c) => "        " + clean(c));
    if (commits.length > 10) shownCommits.push("        … and " + (commits.length - 10) + " more");
    problems.push(
      page + " explains code this pull request changes, but the page itself is unchanged.\n" +
        "      Changed sources:\n" + shown.join("\n") +
        (shownCommits.length ? "\n      Commits touching them:\n" + shownCommits.join("\n") : "") +
        "\n      Update the page to match. If it is still accurate, update its <!-- reviewed: ... --> comment\n" +
        "      with a one-line reason (what you compared); reviewers check that reason against the diff.",
    );
  }

  if (problems.length) {
    lines.push(TAG + " " + problems.length + " dashboard page(s) not updated with the code they explain:");
    for (const p of problems) lines.push("    - " + p);
    return { ok: false, lines };
  }
  lines.push(
    TAG + " " + changed.size + " changed file(s), " + union.size + " mapped page(s); " +
      (updated.length ? "updated with their code: " + updated.join(", ") : "no mapped source changed") + ".",
  );
  return { ok: true, lines };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    const a = realpathSync(resolve(process.argv[1]));
    const b = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
})();

if (isMain) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(TAG + " " + (e instanceof GateError ? e.message : "bad arguments"));
    process.exit(2);
  }
  const repo = resolve(opts.repo ?? fileURLToPath(new URL("../..", import.meta.url)));
  const { ok, lines } = check({ base: opts.base, head: opts.head, repo });
  for (const l of lines) (ok ? console.log : console.error)(l);
  process.exit(ok ? 0 : 1);
}
