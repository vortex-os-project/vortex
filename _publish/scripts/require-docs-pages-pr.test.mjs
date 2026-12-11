// Tests for the pull-request docs-pages check (require-docs-pages-pr.mjs).
// Run: node --test _publish/scripts/require-docs-pages-pr.test.mjs
//
// Each test builds a throwaway git repository with its own mapping file and runs the
// real checker against it with --repo, the way the workflow does.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { covers, parseMapping, PAGE_SOURCES, MAPPING_PATH } from "./require-docs-pages-pr.mjs";

const checker = fileURLToPath(new URL("./require-docs-pages-pr.mjs", import.meta.url));

// No inherited GIT_* variables: from a hook they would point git at the caller's repo.
function cleanEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k)) env[k] = v;
  return env;
}
const env = cleanEnv();

const DEFAULT_MAP = {
  pages: {
    "docs/page.html": ["mod/src/", "lib/one.ts"],
  },
};

function makeRepo(t, { map = DEFAULT_MAP, files = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "docs-pages-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  const write = (rel, text) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  const commit = (msg) => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  const all = {
    "docs/page.html": "<p>page v1</p>\n",
    "mod/src/a.ts": "a1\n",
    "mod/src-other/x.ts": "x1\n",
    "lib/one.ts": "one1\n",
    "README.md": "readme\n",
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) write(rel, text);
  if (map !== null) write(MAPPING_PATH, typeof map === "string" ? map : JSON.stringify(map, null, 2));
  const base = commit("base");
  return { dir, git, write, commit, base, rm: (rel) => rmSync(join(dir, rel)) };
}

function run(repo, base, head) {
  const r = spawnSync(process.execPath, [checker, "--repo", repo, "--base", base, "--head", head], { encoding: "utf8", env });
  return { code: r.status, out: (r.stdout || "") + (r.stderr || "") };
}

test("a mapped source changed without the page fails", (t) => {
  const r = makeRepo(t);
  r.write("mod/src/a.ts", "a2\n");
  const head = r.commit("change source");
  const res = run(r.dir, r.base, head);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /docs\/page\.html explains code this pull request changes/);
  assert.match(res.out, /mod\/src\/a\.ts/);
  assert.match(res.out, /change source/); // the commit list explains the failure
});

test("a mapped source changed together with the page passes", (t) => {
  const r = makeRepo(t);
  r.write("mod/src/a.ts", "a2\n");
  r.commit("change source");
  r.write("docs/page.html", "<p>page v2</p>\n");
  const head = r.commit("update page");
  const res = run(r.dir, r.base, head);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /updated with their code: docs\/page\.html/);
});

test("an unrelated change passes", (t) => {
  const r = makeRepo(t);
  r.write("README.md", "readme 2\n");
  const head = r.commit("readme");
  const res = run(r.dir, r.base, head);
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /no mapped source changed/);
});

test("renaming a mapped source without the page fails", (t) => {
  const r = makeRepo(t);
  renameSync(join(r.dir, "lib/one.ts"), join(r.dir, "lib/renamed.ts"));
  const head = r.commit("rename");
  const res = run(r.dir, r.base, head);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /lib\/one\.ts/);
});

test("deleting a mapped page fails", (t) => {
  const r = makeRepo(t);
  r.rm("docs/page.html");
  const head = r.commit("delete page");
  const res = run(r.dir, r.base, head);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /docs\/page\.html was deleted/);
});

test("a folder entry matches on a / boundary only (src/ vs src-other/)", (t) => {
  const r = makeRepo(t);
  r.write("mod/src-other/x.ts", "x2\n");
  const other = r.commit("sibling folder");
  const pass = run(r.dir, r.base, other);
  assert.equal(pass.code, 0, pass.out);
  r.write("mod/src/deep/new.ts", "new\n");
  const inside = r.commit("inside the folder");
  const fail = run(r.dir, other, inside);
  assert.equal(fail.code, 1, fail.out);
  assert.match(fail.out, /mod\/src\/deep\/new\.ts/);
  assert.equal(covers("mod/src/", "mod/src-other/x.ts"), false);
  assert.equal(covers("mod/src/", "mod/src/x.ts"), true);
  assert.equal(covers("lib/one.ts", "lib/one.ts.bak"), false);
});

test("an entry present only in the base mapping still applies", (t) => {
  const r = makeRepo(t);
  r.write(MAPPING_PATH, JSON.stringify({ pages: { "docs/page.html": ["mod/src/"] } }));
  r.write("lib/one.ts", "one2\n"); // removed from the mapping in the same change
  const head = r.commit("drop lib/one.ts from the mapping and change it");
  const res = run(r.dir, r.base, head);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /lib\/one\.ts/);
});

test("a malformed head mapping fails closed", (t) => {
  const r = makeRepo(t);
  r.write(MAPPING_PATH, "{ not json");
  const head = r.commit("break the mapping");
  const res = run(r.dir, r.base, head);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /head commit's .* is not valid/);
});

test("a structurally wrong head mapping fails closed", (t) => {
  const r = makeRepo(t);
  r.write(MAPPING_PATH, JSON.stringify({ pages: { "docs/page.html": ["../outside"] } }));
  const head = r.commit("bad path");
  const res = run(r.dir, r.base, head);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /bad source path/);
});

test("a head commit without the mapping fails closed", (t) => {
  const r = makeRepo(t);
  r.rm(MAPPING_PATH);
  const head = r.commit("remove the mapping");
  const res = run(r.dir, r.base, head);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /head commit has no/);
});

test("a base commit without the mapping uses the head mapping (bootstrap)", (t) => {
  const r = makeRepo(t, { map: null });
  r.write(MAPPING_PATH, JSON.stringify(DEFAULT_MAP));
  r.write("mod/src/a.ts", "a2\n");
  const head = r.commit("introduce the mapping and change a source");
  const res = run(r.dir, r.base, head);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /base commit has no mapping yet/);
  assert.match(res.out, /mod\/src\/a\.ts/);
});

test("working-tree changes are ignored", (t) => {
  const r = makeRepo(t);
  r.write("README.md", "readme 2\n");
  const head = r.commit("unrelated");
  r.write("mod/src/a.ts", "dirty source\n"); // not committed: must not fail the check
  const pass = run(r.dir, r.base, head);
  assert.equal(pass.code, 0, pass.out);
  r.write("lib/one.ts", "one2\n");
  r.git("add", "lib/one.ts");
  r.git("commit", "-q", "-m", "committed source");
  const head2 = r.git("rev-parse", "HEAD");
  r.write("docs/page.html", "<p>dirty page</p>\n"); // not committed: must not count as updated
  const fail = run(r.dir, r.base, head2);
  assert.equal(fail.code, 1, fail.out);
});

test("a page changed and then reverted inside the range does not count", (t) => {
  const r = makeRepo(t);
  r.write("docs/page.html", "<p>page v2</p>\n");
  r.commit("edit page");
  r.write("mod/src/a.ts", "a2\n");
  r.commit("change source");
  r.write("docs/page.html", "<p>page v1</p>\n");
  const head = r.commit("revert page");
  const res = run(r.dir, r.base, head);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /docs\/page\.html explains code/);
});

test("an unresolvable commit or an option-like argument fails closed", (t) => {
  const r = makeRepo(t);
  const bad = run(r.dir, r.base, "0123456789abcdef0123456789abcdef01234567");
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /cannot resolve --head/);
  const opt = run(r.dir, "--output=x", r.base);
  assert.notEqual(opt.code, 0, opt.out);
});

test("a shallow clone fails closed", (t) => {
  const r = makeRepo(t);
  r.write("README.md", "readme 2\n");
  const head = r.commit("second");
  const shallow = mkdtempSync(join(tmpdir(), "docs-pages-shallow-"));
  t.after(() => rmSync(shallow, { recursive: true, force: true }));
  execFileSync("git", ["clone", "-q", "--depth", "1", pathToFileURL(r.dir).href, shallow], { env });
  const res = run(shallow, head, head);
  assert.equal(res.code, 1, res.out);
  assert.match(res.out, /shallow clone/);
});

test("control characters in commit subjects are not printed", (t) => {
  const r = makeRepo(t);
  r.write("mod/src/a.ts", "a2\n");
  const head = r.commit("evil \x1b[31m subject");
  const res = run(r.dir, r.base, head);
  assert.equal(res.code, 1, res.out);
  assert.equal(res.out.includes("\x1b"), false);
  assert.match(res.out, /evil \?\[31m subject/);
});

test("the checked-in mapping is valid and PAGE_SOURCES mirrors it", () => {
  assert.ok(Object.keys(PAGE_SOURCES).length > 0);
  assert.throws(() => parseMapping({ pages: { "a/": ["b"] } }), /bad page path/);
  assert.throws(() => parseMapping({ pages: { a: [] } }), /non-empty list/);
  assert.throws(() => parseMapping({ pages: { a: ["/abs"] } }), /bad source path/);
  assert.throws(() => parseMapping({ pages: { a: ["x\\y"] } }), /bad source path/);
  assert.doesNotThrow(() => parseMapping({ pages: { a: [".github/workflows/x.yml"] } }));
});
