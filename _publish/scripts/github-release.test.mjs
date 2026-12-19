import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { changelogSection, createRelease, preflightRelease, releasePlan, retryCommand, tagCommit, REPO } from "./github-release.mjs";

const SHA = "069eb79b8514516597b7d699e09a0334d430f930";
const CHANGELOG = `# Changelog

## [Unreleased]

## [@vortex-os/base 0.18.65] — 2026-12-20

### Fixed

- A fix.

## [@vortex-os/ontos 0.4.7] — 2026-12-20

- Ontos fix.

## [@vortex-os/base 0.18.64] — 2026-12-18

- Older.
`;

// A fake gh: answers by the joined argument string; records every call.
function fakeGh(answers) {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    const key = args.join(" ");
    for (const [pattern, res] of answers) if (key.includes(pattern)) return typeof res === "function" ? res(args) : res;
    // Unmatched: what gh prints for a missing object.
    return { status: 1, stdout: "", stderr: args[0] === "release" ? "release not found" : "gh: Not Found (HTTP 404)" };
  };
  return { gh, calls };
}
const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });

test("changelogSection takes only the version's own section", () => {
  assert.equal(changelogSection(CHANGELOG, "base", "0.18.65"), "### Fixed\n\n- A fix.");
  assert.equal(changelogSection(CHANGELOG, "ontos", "0.4.7"), "- Ontos fix.");
  assert.equal(changelogSection(CHANGELOG, "base", "0.18.66"), null);
  assert.equal(changelogSection("## [@vortex-os/base 1.0.0]\n\n## [x]", "base", "1.0.0"), null, "an empty section is no section");
});

test("releasePlan builds tag, title, notes and latest only for base", () => {
  const p = releasePlan({ pkg: "base", version: "0.18.65", target: SHA, changelog: CHANGELOG });
  assert.equal(p.tag, "base-v0.18.65");
  assert.equal(p.title, "@vortex-os/base 0.18.65");
  assert.equal(p.latest, true);
  assert.match(p.notes, /^### Fixed\n\n- A fix\.\n\n---\n\nInstall: `npm i @vortex-os\/base@0\.18\.65`/);
  assert.match(p.notes, /npmjs\.com\/package\/@vortex-os\/base\/v\/0\.18\.65/);
  assert.equal(releasePlan({ pkg: "ontos", version: "0.4.7", target: SHA, changelog: CHANGELOG }).latest, false);
  assert.match(retryCommand(p), /--package base --version 0\.18\.65 --target 069eb79b\S+ --latest$/);
  assert.match(retryCommand(p), /^node "[^"]*github-release\.mjs" /, "absolute path, quoted, so it runs from _publish/ or anywhere");
});

test("releasePlan refuses bad input", () => {
  assert.throws(() => releasePlan({ pkg: "base", version: "0.18.65", target: "069eb79", changelog: CHANGELOG }), /full 40-character/);
  assert.throws(() => releasePlan({ pkg: "base", version: "0.18.65-rc.1", target: SHA, changelog: CHANGELOG }), /stable/);
  assert.throws(() => releasePlan({ pkg: "evil; rm", version: "0.18.65", target: SHA, changelog: CHANGELOG }), /unknown package/);
  assert.throws(() => releasePlan({ pkg: "base", version: "0.18.66", target: SHA, changelog: CHANGELOG }), /no "## \[@vortex-os\/base 0\.18\.66\]"/);
});

const plan = releasePlan({ pkg: "base", version: "0.18.65", target: SHA, changelog: CHANGELOG });
const healthy = [
  ["auth status", ok()],
  [`repos/${REPO} --jq .permissions.push`, ok("true\n")],
  [`commits/${SHA}`, ok(SHA + "\n")],
  [`compare/main...${SHA}`, ok("behind\n")],
];
const pre = (answers) => preflightRelease(plan, fakeGh(answers).gh);
const OTHER = "1111111111111111111111111111111111111111";
const TAGOBJ = "3333333333333333333333333333333333333333";

test("preflight passes on a merged, pushed commit with no release or tag yet", () => {
  assert.deepEqual(pre(healthy), { problems: [], existing: false });
  assert.deepEqual(pre([...healthy.slice(0, 3), ["compare/", ok("identical")]]).problems, [], "main's own head is fine");
});

test("preflight stops on missing gh, no login, no write access, unpushed or unmerged commit", () => {
  assert.match(pre([["auth status", { status: -1, stdout: "", stderr: "ENOENT" }]]).problems[0], /not installed/);
  assert.match(pre([["auth status", { status: 1, stdout: "", stderr: "" }]]).problems[0], /not logged in/);
  assert.match(pre([["permissions.push", ok("false")], ...healthy]).problems.join("\n"), /cannot write/);
  assert.match(pre([["auth status", ok()], ["permissions.push", ok("true")]]).problems.join("\n"), /not on GitHub/);
  assert.match(pre([["commits/", { status: 1, stdout: "", stderr: "HTTP 503" }], ...healthy]).problems.join("\n"), /could not check commit/);
  assert.match(pre([["commits/", { status: 1, stdout: "", stderr: "gh: No commit found for SHA: x (HTTP 422)" }], ...healthy]).problems.join("\n"), /not on GitHub/);
  assert.match(pre([["compare/", ok("diverged")], ...healthy]).problems.join("\n"), /not on main .*"diverged"/);
  assert.match(pre([["compare/", ok("ahead")], ...healthy]).problems.join("\n"), /not on main .*"ahead"/);
});

test("preflight treats only a confirmed 404 as absent", () => {
  assert.match(pre([...healthy, ["git/ref/tags/", { status: 1, stdout: "", stderr: "HTTP 503: Service Unavailable" }]]).problems.join("\n"), /could not read tag/);
  assert.match(pre([...healthy, ["release view", { status: 1, stdout: "", stderr: "HTTP 429: rate limit" }]]).problems.join("\n"), /could not check whether release/);
  assert.match(pre([...healthy, ["release view", { status: -1, stdout: "", stderr: "spawn failed" }]]).problems.join("\n"), /could not check whether release/);
});

test("preflight resolves tags and reports an existing release", () => {
  assert.match(pre([...healthy, ["git/ref/tags/base-v0.18.65", ok("commit " + OTHER)]]).problems.join("\n"), /another commit \(111111111111\)/);
  assert.deepEqual(pre([...healthy, ["git/ref/tags/base-v0.18.65", ok("commit " + SHA)]]).problems, [], "a tag already on the target is fine");
  const annotated = [["git/ref/tags/base-v0.18.65", ok("tag " + TAGOBJ)], [`git/tags/${TAGOBJ}`, ok("commit " + SHA)]];
  assert.deepEqual(pre([...healthy, ...annotated]).problems, [], "an annotated tag on the target is fine");
  assert.match(pre([...healthy, ["git/ref/tags/base-v0.18.65", ok("tag " + TAGOBJ)], [`git/tags/${TAGOBJ}`, ok("commit " + OTHER)]]).problems.join("\n"), /another commit/);
  assert.match(pre([...healthy, ["release view base-v0.18.65", ok("{}")]]).problems.join("\n"), /release base-v0.18.65 already exists/);
  assert.deepEqual(pre([...healthy, ["release view base-v0.18.65", ok("{}")], ["git/ref/tags/base-v0.18.65", ok("commit " + SHA)]]), { problems: [], existing: true }, "a finished earlier run");
});

test("tagCommit", () => {
  assert.deepEqual(tagCommit("x", fakeGh([]).gh), { absent: true });
  assert.ok(tagCommit("x", fakeGh([["git/ref/tags/x", ok("blob " + SHA)]]).gh).error);
});

test("createRelease passes the plan to gh as arguments and the notes as a file", () => {
  let notesSeen = null;
  const { gh, calls } = fakeGh([
    ["release create", (args) => { notesSeen = readFileSync(args[args.indexOf("--notes-file") + 1], "utf8"); return ok("https://github.com/x/releases/tag/base-v0.18.65\n"); }],
    ["git/ref/tags/base-v0.18.65", ok("commit " + SHA)],
  ]);
  const r = createRelease(plan, gh);
  assert.deepEqual(r, { ok: true, url: "https://github.com/x/releases/tag/base-v0.18.65" });
  const create = calls.find((a) => a[1] === "create");
  assert.deepEqual(create.slice(0, 9), ["release", "create", "base-v0.18.65", "-R", REPO, "--target", SHA, "--title", "@vortex-os/base 0.18.65"]);
  assert.equal(create.at(-1), "--latest");
  assert.equal(notesSeen, plan.notes);
  const addon = releasePlan({ pkg: "ontos", version: "0.4.7", target: SHA, changelog: CHANGELOG });
  const f = fakeGh([["release create", ok("u")], ["git/ref/tags/ontos-v0.4.7", ok("commit " + SHA)]]);
  createRelease(addon, f.gh);
  assert.equal(f.calls[0].at(-1), "--latest=false");
});

test("createRelease reports gh failure and a tag on the wrong commit", () => {
  assert.match(createRelease(plan, fakeGh([["release create", { status: 1, stdout: "", stderr: "HTTP 422: Validation Failed" }]]).gh).error, /exited 1: HTTP 422/);
  assert.match(createRelease(plan, fakeGh([["release create", ok("u")], ["git/ref/tags", ok("commit 2222222222222222222222222222222222222222")]]).gh).error, /could not be confirmed .*on 222222222222/);
  assert.match(createRelease(plan, fakeGh([["release create", ok("u")], ["git/ref/tags", { status: 1, stdout: "", stderr: "HTTP 502" }]]).gh).error, /could not be confirmed/);
  assert.match(createRelease(plan, () => { throw new Error("boom"); }).error, /could not run gh release create: boom/, "an exception becomes an error result");
});
