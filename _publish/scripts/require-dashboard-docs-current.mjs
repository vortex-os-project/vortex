// Release gate: refuse to publish when the SHIPPED dashboard documentation has
// drifted from the code it describes.
//
// Born from a real miss found by the owner at publish time (2026-08-24): the concept
// guide had said "점(객체) 6종 / 선(관계) 11종" since ontos 0.4.0 added a 7th object
// type and three more relations — two releases shipped with a guide that contradicted
// the running system, and nothing noticed because the existing docs gate only checks
// the package README's version stamp. Seven dashboard doc files ship inside this
// package, so they are published documentation and get published-documentation rules.
//
// Two checks, deliberately different in kind:
//
//   1. VOCABULARY CONSISTENCY — mechanical, no judgement. The concept guide states
//      counts and lists every object type and relation by name; ontos exports the same
//      lists as the source of truth. A mismatch is a fact, so it is compared rather
//      than reviewed. This is the check that would have caught the real drift.
//
//   2. VERSION STAMP — forces a deliberate read of the guide each release, the same
//      reasoning as require-docs-current.mjs for the README: judging free-text prose
//      "fresh" is brittle, while a stamp is unambiguous. Only the concept guide is
//      stamped, not all seven pages — the others are pipeline diagrams that change
//      rarely, and demanding seven bumps per release would train the author to bump
//      without reading, which is the failure this gate exists to prevent.
//
// The vocabulary lists are read from ontos SOURCE, not its build output, so this gate
// never depends on a sibling package having been built first.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
const guidePath = repoRoot + "dashboard/concepts.html";
const vocabPath = repoRoot + "modules/ontos/src/enrich/domain-range.ts";

const version = JSON.parse(readFileSync(pkgPath, "utf8")).version;
const problems = [];

if (!existsSync(guidePath)) {
  console.error("[dashboard-docs-gate] dashboard/concepts.html is missing — it ships in this package.");
  process.exit(1);
}
const guide = readFileSync(guidePath, "utf8");

// ── 1. version stamp ────────────────────────────────────────────────────────
const stamp = guide.match(/<!--\s*docs-version:\s*([0-9][0-9A-Za-z.+-]*)\s*-->/);
if (!stamp) {
  problems.push(
    'concepts.html has no version stamp. Add one near the top:\n' +
      '      <!-- docs-version: ' + version + " -->",
  );
} else if (stamp[1] !== version) {
  problems.push(
    "concepts.html stamp says " + stamp[1] + " but this release is " + version +
      ".\n      Read the guide, fix what the release changed, then bump the stamp.",
  );
}

// ── 2. vocabulary consistency ───────────────────────────────────────────────
// Read the two exported arrays out of the ontos source. A missing file is a hard
// failure rather than a skip: silently skipping is how the drift returned.
if (!existsSync(vocabPath)) {
  problems.push("cannot read the vocabulary source (" + vocabPath + ") — the consistency check could not run.");
} else {
  const src = readFileSync(vocabPath, "utf8");
  const listOf = (name) => {
    const m = src.match(new RegExp("export const " + name + "\\b[^=]*=\\s*\\[([^\\]]*)\\]"));
    if (!m) return null;
    return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  };
  const objectTypes = listOf("OBJECT_TYPES");
  const relationTypes = listOf("RELATION_TYPES");

  if (!objectTypes || !relationTypes) {
    problems.push("could not parse OBJECT_TYPES / RELATION_TYPES out of the ontos source — the gate needs updating.");
  } else {
    // stated counts
    for (const [label, list, re] of [
      ["object", objectTypes, /점\(객체\)\s*(\d+)\s*종/],
      ["relation", relationTypes, /선\(관계\)\s*(\d+)\s*종/],
    ]) {
      const m = guide.match(re);
      if (!m) problems.push("concepts.html no longer states the " + label + " count (heading pattern changed?).");
      else if (Number(m[1]) !== list.length) {
        problems.push(
          "concepts.html says " + m[1] + " " + label + " types, the vocabulary has " + list.length + ".",
        );
      }
    }
    // every name present
    const missingObj = objectTypes.filter((t) => !guide.includes("<code>" + t + "</code>"));
    const missingRel = relationTypes.filter((t) => !guide.includes("<code>" + t + "</code>"));
    if (missingObj.length) problems.push("object types absent from concepts.html: " + missingObj.join(", "));
    if (missingRel.length) problems.push("relations absent from concepts.html: " + missingRel.join(", "));
  }
}

// ── 3. explainer pages vs the code they describe ────────────────────────────
// The six pipeline pages were left out of the stamp above on the theory that they
// "change rarely". They did not: between 2026-10 and 2026-12 they kept describing an
// old update command, an old cross-check rule and an ontos that did not read user
// documents, while every release passed this gate. So each page now names the source
// files it explains, and a release is refused when any of them changed AFTER the
// page's own last commit. Pages whose code did not move are not touched — no blanket
// per-release stamp to rubber-stamp. When a review finds nothing to change, bumping
// the page's `<!-- reviewed: X -->` comment is the deliberate "checked" commit.
// Ancestry (`rev-list page..HEAD -- sources`), not timestamps, so rebases and clock
// skew cannot fake freshness. Uncommitted edits count: a dirty source is "changed
// now"; a dirty page is "being reviewed now" and passes.
const PAGE_SOURCES = {
  "dashboard/pages/vortex-session-lifecycle.html": [
    "core/src/config.ts",
    "modules/computer-use/scripts/voice-schedule.mjs",
    ...[
      "cli-dispatch", "session-start-report", "always-on-bundle", "ensure-hooks", "guard", "guard-risky",
      "prompt-router", "update-check", "update-status", "upgrade", "dashboard",
      "archive-sync", "catch-up", "reconcile", "statusline", "vectorize", "session-end-detach",
    ].map((f) => "plugins/session-rituals/src/" + f + ".ts"),
  ],
  "dashboard/pages/vortex-overall-flow.html": [
    "plugins/session-rituals/templates/routers/AI-RULES.md",
    "plugins/session-rituals/templates/guides/", // the rules structure: the core points into these
    "plugins/session-rituals/src/always-on-bundle.ts",
    "_publish/scripts/verify-tarball.mjs",
    ...["require-changelog", "require-docs-current", "require-dashboard-docs-current",
      "require-release-verification", "require-tarball-verification", "scan-leaks", "stamp-release"]
      .map((f) => "_publish/scripts/" + f + ".mjs"),
    ...[
      "cli-dispatch", "session-start-report", "update", "upgrade", "update-check",
      "reconcile", "guard", "guard-risky", "prompt-router", "archive-sync",
    ].map((f) => "plugins/session-rituals/src/" + f + ".ts"),
  ],
  "dashboard/pages/vortex-transcript-flow.html": [
    "modules/memory-extended/src/sessionArchive/",
    "modules/memory-extended/src/vector/",
    "plugins/session-rituals/src/catch-up.ts",
    "plugins/session-rituals/src/archive-sync.ts",
    "plugins/session-rituals/src/vectorize.ts",
    "modules/ontos/scripts/enrich-conversation.mjs", // the conversation-mining chunking the page describes
  ],
  "dashboard/pages/vortex-coach-flow.html": [
    "plugins/session-rituals/templates/guides/onboarding.md",
    "plugins/session-rituals/templates/guides/roles/",
    "plugins/session-rituals/src/session-start-report.ts", // the coach decisions (goal check, deferral cap)
  ],
  "dashboard/pages/vortex-ontos-extraction-flow.html": ["modules/ontos/src/", "modules/ontos/scripts/"],
  "dashboard/pages/vortex-ontos-extraction-tiers.html": ["modules/ontos/src/", "modules/ontos/scripts/"],
};

// Pin the git settings that change what these commands print: a user's
// log.showSignature=true mixes signature text into `log --format=%H` (the hash would no
// longer parse), and status.showUntrackedFiles=no hides a brand-new source file.
// core.fileMode=false: `npm ci` flips executable bits on the ontos scripts (644 -> 755), and
// a mode-only change is not a content change — without it a clean install blocked the
// release (PR #7 round 2, #17).
const git = (args) =>
  execFileSync(
    "git",
    ["-C", repoRoot, "-c", "log.showSignature=false", "-c", "core.quotepath=false", "-c", "core.fileMode=false", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
// Commit subjects and paths are printed to the terminal: strip control characters so a
// crafted subject cannot carry terminal escape sequences into the publisher's console —
// C0, DEL and C1 (U+0080-U+009F: U+009B alone opens a CSI sequence on many terminals).
const clean = (s) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, "?");
const samePath = (a, b) => {
  const n = (p) => resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
};

let gitOk = true;
try {
  git(["rev-parse", "--verify", "HEAD"]);
  // A copy without its own .git would read an ENCLOSING repository's history (and see
  // every page as untracked, i.e. "being edited"), and a shallow clone has no history
  // behind the cut — either way the ancestry test below would pass without checking.
  if (!samePath(git(["rev-parse", "--show-toplevel"]), repoRoot)) {
    gitOk = false;
    problems.push("this folder is not the root of its own git repository, so the explainer pages could not be checked against their code.");
  } else if (git(["rev-parse", "--is-shallow-repository"]) === "true") {
    gitOk = false;
    problems.push("this is a shallow clone (history cut off), so the explainer pages could not be checked — run `git fetch --unshallow` first.");
  }
} catch {
  gitOk = false;
  // Fail closed: publishing happens from the repository, and skipping silently is
  // exactly how the drift went unnoticed.
  problems.push("cannot read git history, so the explainer pages could not be checked against their code.");
}

if (gitOk) {
  for (const [page, sources] of Object.entries(PAGE_SOURCES)) {
    if (!existsSync(repoRoot + page)) {
      problems.push(page + " is missing — it ships in this package.");
      continue;
    }
    const missing = sources.filter((s) => !existsSync(repoRoot + s));
    if (missing.length) {
      problems.push(page + ": source path(s) no longer exist, update PAGE_SOURCES in this gate: " + missing.join(", "));
      continue;
    }
    if (git(["status", "--porcelain", "--untracked-files=all", "--", page])) continue; // being edited now
    const pageCommit = git(["log", "-1", "--no-show-signature", "--format=%H", "--", page]);
    if (!pageCommit) {
      problems.push(page + " has never been committed.");
      continue;
    }
    const later = git(["log", "--no-show-signature", "--format=%h %s", pageCommit + "..HEAD", "--", ...sources])
      .split("\n")
      .filter(Boolean);
    const dirty = git(["status", "--porcelain", "--untracked-files=all", "--", ...sources]).split("\n").filter(Boolean);
    if (later.length || dirty.length) {
      const shown = later.slice(0, 5).map((l) => "        " + clean(l));
      if (later.length > 5) shown.push("        … and " + (later.length - 5) + " more");
      if (dirty.length) shown.push("        (plus uncommitted changes in " + dirty.length + " file(s))");
      const today = new Date().toLocaleDateString("sv-SE"); // local calendar date, like the page comments
      problems.push(
        page + " describes code that changed after the page was last updated:\n" +
          shown.join("\n") +
          "\n      Check the page against the code. Fix what changed; if nothing needs changing,\n" +
          "      update its <!-- reviewed: " + version + " " + today + " --> comment near the top (add it if missing;\n" +
          "      if it already reads exactly that, append a short note such as the commit you checked) and commit it.",
      );
    }
  }
}

if (problems.length) {
  console.error("[dashboard-docs-gate] the shipped dashboard docs are out of date:");
  for (const p of problems) console.error("    - " + p);
  console.error("[dashboard-docs-gate] these files ship inside the package, so they are published docs.");
  process.exit(1);
}

console.log(
  "[dashboard-docs-gate] concepts.html stamp matches " + version +
    "; vocabulary tables agree with ontos; " + Object.keys(PAGE_SOURCES).length +
    " explainer pages are newer than the code they describe.",
);
