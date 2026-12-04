#!/usr/bin/env node
// Commit-time PII / secret guard for this repository.
//
// `_publish/scripts/scan-leaks.mjs` checks the *files* that become public on a
// release. It cannot see commit MESSAGES or author identities, and it runs only
// at publish time. This guard closes that gap at commit/push time:
//
//   node scripts/pii-guard.mjs --staged        # added lines of the staged diff + author/committer identity
//   node scripts/pii-guard.mjs --msg <file>    # a commit message (git commit-msg hook)
//   node scripts/pii-guard.mjs --text <file>   # any text about to be posted publicly (PR title/body, review or issue comment)
//   node scripts/pii-guard.mjs --range <rev-args…> # messages + identities of commits (pre-push), e.g. A..B
//   node scripts/pii-guard.mjs --install-hooks # wire pre-commit / commit-msg / pre-push in .git/hooks
//
// Terms come from the same LOCAL-ONLY denylist the release scan uses
// (`_publish/scripts/leak-denylist.json`, gitignored because it holds the very
// terms it guards; see `leak-denylist.example.json`). No denylist → only the
// built-in secret patterns run, with a warning. A present-but-broken denylist
// FAILS CLOSED. Exit code 1 = findings (the commit/push is refused).
//
// Optional second layer (scripts/pii-semantic.mjs): when a local, gitignored
// `_publish/scripts/pii-llm.json` exists, --text / --msg / --range also ask an
// LLM whether the text reveals private information by MEANING. It runs only
// after the keyword layer is clean (text with a known hit is never sent).
// block → exit 1; flag → warning and exit 0, except --text exits 3 so whoever
// posts must look first; no provider answering → exit 1 (skip the layer for
// one run deliberately with VORTEX_PII_SEMANTIC=off). --staged never calls an LLM.
// --range also runs the keyword layer over every line the outgoing commits
// add (commits made with --no-verify, cherry-picks and rebases skip pre-commit).

import { readFileSync, existsSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";

// Read a text file the way an editor would: honour a UTF-16 BOM (Windows
// PowerShell's `>` writes UTF-16LE) and drop a UTF-8 BOM. Without this a
// UTF-16 file reads as UTF-8 with a NUL between every letter and nothing matches.
function readTextFile(path) {
  return decodeText(readFileSync(path));
}

function decodeText(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const le = Buffer.alloc(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) { le[i - 2] = buf[i + 1]; le[i - 1] = buf[i]; }
    return le.toString("utf16le");
  }
  const s = buf.toString("utf8");
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSemanticConfig, checkSemantic, SemanticConfigError } from "./pii-semantic.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
// EVERY git call goes through gitBuf()/git(). The guard parses git's output,
// so nothing in the user's or the repository's configuration may change its
// format: each call pins the settings below on the command line (which
// overrides every config file), and the per-command flags repeat the most
// important ones (--no-ext-diff, --no-textconv, --src/--dst-prefix,
// --encoding=UTF-8, --no-show-signature, --no-use-mailmap, --no-color).
//   core.quotePath      paths as raw UTF-8, not octal-quoted
//   core.pager          never page
//   color.*             no escape codes in the output
//   diff.noprefix / diff.mnemonicPrefix / diff.srcPrefix / diff.dstPrefix
//                       "+++ b/<path>" headers as the parser expects
//   diff.external       no external diff program (also --no-ext-diff)
//   diff.relative       paths from the repository root
//   diff.interHunkContext / diff.suppressBlankEmpty / diff.colorMoved /
//   diff.wsErrorHighlight
//                       -U0 hunks with nothing else in them
//   log.showRoot        the root commit's diff is shown
//   log.showSignature   no GPG output mixed into the log
//   log.mailmap         identities as recorded in the commit, not as mapped
//   log.decorate / log.follow
//                       no ref names, no path following
//   i18n.logOutputEncoding
//                       messages in UTF-8 (also --encoding=UTF-8)
// Environment variables with the same effect are removed (GIT_EXTERNAL_DIFF,
// GIT_DIFF_OPTS, GIT_PAGER, PAGER, GIT_TRACE*), and git's own messages are
// kept in the C locale. GIT_DIR / GIT_INDEX_FILE / GIT_WORK_TREE are kept on
// purpose: a hook sets them to the repository being committed to.
const PINNED_GIT_CONFIG = [
  "core.quotePath=false",
  "core.pager=cat",
  "color.ui=false",
  "color.diff=false",
  "diff.noprefix=false",
  "diff.mnemonicPrefix=false",
  "diff.srcPrefix=a/",
  "diff.dstPrefix=b/",
  "diff.external=",
  "diff.relative=false",
  "diff.interHunkContext=0",
  "diff.suppressBlankEmpty=false",
  "diff.colorMoved=no",
  "diff.wsErrorHighlight=none",
  "log.showRoot=true",
  "log.showSignature=false",
  "log.mailmap=false",
  "log.decorate=no",
  "log.follow=false",
  "i18n.logOutputEncoding=UTF-8",
];
const GIT_ENV = (() => {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(?:GIT_EXTERNAL_DIFF|GIT_DIFF_OPTS|GIT_PAGER|PAGER|GIT_TRACE\w*|LANG|LANGUAGE|LC_\w+)$/i.test(k)) continue;
    env[k] = v;
  }
  env.LC_ALL = "C";
  return env;
})();
const gitBuf = (args, opts = {}) =>
  execFileSync("git", ["-C", repoRoot, ...PINNED_GIT_CONFIG.flatMap((kv) => ["-c", kv]), ...args], { maxBuffer: 1 << 28, env: GIT_ENV, ...opts });
const git = (...args) => gitBuf(args).toString();
// Flags for every `git log` whose output is parsed.
const LOG_OPTS = ["--encoding=UTF-8", "--no-show-signature", "--no-use-mailmap", "--no-color"];

const SECRET_PATTERNS = [
  /gh[pousr]_[A-Za-z0-9]{36,}/,
  /github_pat_[A-Za-z0-9_]{60,}/,
  /sk-ant-[A-Za-z0-9_-]{40,}/,
  /\bnpm_[A-Za-z0-9]{36}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /xox[abpr]-[A-Za-z0-9-]{20,}/,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
];
// Obvious test fixtures that intentionally look like secrets. Only WHOLE dummy
// values are exempt (a substring exemption would let a real token that merely
// contains "AAAA…" through): AWS's documented example key, or a known prefix
// followed by one repeated character or the plain A–Z0–9 run.
const SECRET_PREFIX = /^(?:gh[pousr]_|github_pat_|sk-ant-|npm_|AKIA|xox[abpr]-)/;
function isDummySecret(value) {
  if (value === "AKIA" + "IOSFODNN7EXAMPLE") return true; // split so the release scan does not flag this file
  const rest = value.replace(SECRET_PREFIX, "");
  if (rest === value) return false;
  return /^(.)\1+$/.test(rest) || "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".startsWith(rest);
}
const SKIP_FILES = new Set(["_publish/scripts/leak-denylist.json", "_publish/scripts/leak-denylist.example.json"]);

function loadDenylist() {
  const p = join(repoRoot, "_publish", "scripts", "leak-denylist.json");
  if (!existsSync(p)) {
    console.error("[pii-guard] warning: no _publish/scripts/leak-denylist.json — personal-term checks are OFF (secret patterns still run).");
    return { literals: [], patterns: [] };
  }
  try {
    const dl = JSON.parse(readFileSync(p, "utf8"));
    return {
      literals: (dl.literals ?? []).filter((s) => typeof s === "string" && s.trim()).map((s) => s.toLowerCase()),
      patterns: (dl.patterns ?? []).map((src) => new RegExp(src)),
    };
  } catch (e) {
    console.error(`[pii-guard] leak-denylist.json is present but invalid (${e.message}) — refusing (fail closed).`);
    process.exit(1);
  }
}

let deny = { literals: [], patterns: [] };
const findings = [];

function scanLine(line, where) {
  const lower = line.toLowerCase();
  for (const lit of deny.literals) if (lower.includes(lit)) findings.push(`personal/company term "${lit}" — ${where}`);
  for (const re of deny.patterns) if (re.test(line)) findings.push(`denylist pattern /${re.source}/ — ${where}`);
  // Check EVERY occurrence: a dummy earlier on the line must not hide a real
  // token after it.
  for (const re of SECRET_PATTERNS) {
    const all = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
    if ([...line.matchAll(all)].some((m) => !isDummySecret(m[0]))) findings.push(`secret-shaped value /${re.source}/ — ${where}`);
  }
}

function scanText(text, label) {
  text.split(/\r?\n/).forEach((line, i) => scanLine(line, `${label}:${i + 1}`));
}

function scanIdentity() {
  for (const v of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
    // Drop the trailing "<timestamp> <tz>" so only name + email are checked.
    const ident = git("var", v).trim().replace(/\s+\d+\s+[+-]\d{4}$/, "");
    scanLine(ident, v.toLowerCase().replace(/_/g, " "));
  }
}

function scanStaged() {
  const diff = git("diff", "--cached", ...DIFF_OPTS, "--diff-filter=ACMR");
  // Prose that git treats as binary (a "-diff" attribute, UTF-16) has no hunks.
  for (const r of binaryProse(git("diff", "--cached", ...NUMSTAT_OPTS, "--diff-filter=ACMR"), "", (path) => `:${path}`)) scanLine(r.text, r.label);
  let file = null;
  let lineNo = 0;
  let inHunk = false; // file headers ("+++ b/…") appear only BETWEEN hunks
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) { inHunk = false; file = null; continue; }
    if (!inHunk && line.startsWith("+++ ")) { file = headerPath(line.slice(4)); continue; }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
    if (hunk) { inHunk = true; lineNo = Number(hunk[1]); continue; }
    if (!inHunk || !file || SKIP_FILES.has(file)) continue;
    // Inside a hunk every "+" line is added content — including one that
    // itself begins with "++".
    if (line.startsWith("+")) { scanLine(line.slice(1), `${safeName(file)}:${lineNo}`); lineNo++; }
  }
  scanIdentity();
}

function scanMessageFile(path) {
  // Scan EVERY line, "#" lines included: whether git strips them depends on the
  // cleanup mode (`-m` and `--cleanup=verbatim` keep them), so fail toward
  // checking. Git's own comment template carries no personal terms.
  const text = readTextFile(path);
  scanText(text, "commit message");
  return text;
}

function scanRange(revArgs) {
  // Records start at a line holding the per-run marker (see MARK): a fixed
  // separator byte could occur in a message body and cut the record short.
  // Names and e-mails never contain a newline, so they take one line each.
  const out = git("log", ...LOG_OPTS, "--no-notes", `--format=${MARK}%H%n%an <%ae>%n%cn <%ce>%n%B`, ...revArgs);
  const commits = [];
  let cur = null;
  for (const line of out.split("\n")) {
    const m = line.match(MARK_LINE);
    if (m) { cur = { sha: m[1], lines: [] }; commits.push(cur); continue; }
    if (cur) cur.lines.push(line);
  }
  const records = []; // commit messages for the semantic layer (identities are never sent)
  for (const { sha, lines } of commits) {
    const short = sha.slice(0, 8);
    const [author = "", committer = "", ...body] = lines;
    const text = body.join("\n").replace(/\n+$/, "");
    scanLine(author, `${short} author`);
    scanLine(committer, `${short} committer`);
    scanText(text, `${short} message`);
    records.push({ text: `--- commit ${short} message ---`, label: `commit ${short}` }, ...toRecords(text, `${short} message`));
  }
  return records;
}

// ── semantic-layer input ──

function toRecords(text, label) {
  return text.split(/\r?\n/).map((t, i) => ({ text: t, label: `${label}:${i + 1}` }));
}

// `git commit -v` appends the diff below a scissors line, which git always
// strips — it is not part of the message, so it is not sent.
function dropScissors(text) {
  const lines = text.split(/\r?\n/);
  // The comment prefix may be several characters (core.commentString, git 2.45+).
  const cut = lines.findIndex((l) => /^\S+ -{24} >8 -{24}$/.test(l));
  return (cut === -1 ? lines : lines.slice(0, cut)).join("\n");
}

// Prose: documentation-type extensions, extensionless files (AUTHORS, NOTES),
// and anything under .github/ (issue / PR templates).
const PROSE_FILE = /\.(?:md|mdx|markdown|txt|rst|adoc|html?)$|(?:^|\/)[^/.]+$|^\.github\//i;
const NEVER_SEMANTIC = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|LICEN[CS]E(?:\.\w+)?)$|\.(?:min\.js|map|lock|snap)$|(?:^|\/)dist\//i;

// Path from a "+++ b/<path>" header. With core.quotePath=false git still
// C-quotes names holding a quote, backslash or control character
// ("b/a\"b.md", octal escapes), and appends a TAB to names containing a space.
function headerPath(rest) {
  let p = rest.replace(/\t$/, "");
  if (p.startsWith('"') && p.endsWith('"')) {
    const bytes = [];
    const s = p.slice(1, -1);
    const esc = { n: 10, t: 9, r: 13, b: 8, f: 12, v: 11, a: 7, '"': 34, "\\": 92 };
    for (let i = 0; i < s.length; i++) {
      if (s[i] !== "\\") { bytes.push(...Buffer.from(s[i])); continue; }
      const oct = s.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(oct)) { bytes.push(parseInt(oct, 8)); i += 3; }
      else { bytes.push(esc[s[i + 1]] ?? s.charCodeAt(i + 1)); i += 1; }
    }
    p = Buffer.from(bytes).toString("utf8");
  }
  return p.replace(/^b\//, "");
}

// A file name as shown in labels and in the headers sent to a provider:
// control characters (terminal escapes, newlines that would forge an
// unnumbered line) and bidirectional overrides become "?". A name that holds
// a secret-shaped value is never printed at all — it is shown by number.
const withheldNames = new Map();
function hasSecret(s) {
  return SECRET_PATTERNS.some((re) => [...s.matchAll(new RegExp(re.source, "g"))].some((m) => !isDummySecret(m[0])));
}
function safeName(name) {
  if (hasSecret(name)) {
    if (!withheldNames.has(name)) withheldNames.set(name, withheldNames.size + 1);
    return `file name #${withheldNames.get(name)}`;
  }
  return name.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "?");
}

// The user's git config must not change what the parser sees: -U0 alone is
// not enough (diff.interHunkContext adds context lines the parser would not
// count), log.showRoot=false hides the root commit's diff (hence --root), and
// diff.noprefix / diff.mnemonicPrefix change the "b/" the header parser strips.
const DIFF_OPTS = ["-p", "-U0", "--inter-hunk-context=0", "--src-prefix=a/", "--dst-prefix=b/", "--no-color", "--no-ext-diff", "--no-textconv"];

// Commit boundaries in `git log` output are marked with a value chosen afresh
// for every run: a fixed control character could also occur inside an added
// line or a file name and would cut a record short, hiding what follows.
const MARK = `@@pii-${randomBytes(8).toString("hex")}@@`;
const MARK_LINE = new RegExp(`^${MARK}([0-9a-f]+)$`);

function parseAddedLines(out, added, fixedShort) {
  let short = fixedShort ?? "";
  let file = null;
  let lineNo = 0;
  let inHunk = false;
  for (const line of out.split("\n")) {
    const m = fixedShort ? null : line.match(MARK_LINE);
    if (m) { short = m[1]; file = null; inHunk = false; continue; }
    if (line.startsWith("diff --git ")) { inHunk = false; file = null; continue; }
    if (!inHunk && line.startsWith("+++ ")) { file = line === "+++ /dev/null" ? null : headerPath(line.slice(4)); continue; }
    const hunk = line.match(/^@@@* -\d+(?:,\d+)? (?:-\d+(?:,\d+)? )*\+(\d+)/);
    if (hunk) { inHunk = true; lineNo = Number(hunk[1]); continue; }
    if (!inHunk || !file || !line.startsWith("+")) continue;
    added.push({ text: line.slice(1).replace(/\r$/, ""), label: `${safeName(file)}:${lineNo} (${short})`, file });
    lineNo++;
  }
}

// Every line ADDED by the outgoing commits, as { text, label, file }. A
// two-parent merge contributes what it adds beyond git's own automatic merge
// (conflict resolutions, hand edits) via --diff-merges=remerge (git 2.36+);
// remerge produces nothing for an octopus merge (3+ parents), so those are
// diffed against their first parent instead.
function rangeAddedLines(revArgs) {
  const base = ["log", ...LOG_OPTS, "--root", ...DIFF_OPTS, `--format=${MARK}%h`];
  let out;
  try {
    out = git(...base, "--diff-merges=remerge", ...revArgs);
  } catch {
    out = git(...base, "--no-merges", ...revArgs); // older git: merge-only edits are not seen
  }
  const added = [];
  parseAddedLines(out, added);
  for (const sha of git("rev-list", "--min-parents=3", ...revArgs).split("\n").filter(Boolean)) {
    parseAddedLines(git("diff", ...DIFF_OPTS, `${sha}^1`, sha), added, sha.slice(0, 8));
  }
  const numstat = git("log", ...LOG_OPTS, "--root", "--diff-merges=first-parent", ...NUMSTAT_OPTS, `--format=${MARK}%H`, ...revArgs);
  added.push(...binaryProse(numstat, "", (path, sha) => `${sha}:${path}`));
  return added.filter((a) => !SKIP_FILES.has(a.file));
}

// Any file git shows only as "Binary files … differ" — a "-diff" attribute on
// any path, or UTF-16 text — has no hunks, so its added lines would never be
// seen. Each such file's new version is read from git and decoded (BOM-aware,
// as for --text); if that yields text, EVERY line of it is checked (the
// semantic layer still takes only prose, per rangeDiff). Content that stays
// binary is skipped (images and the like) — except where text is expected
// (documentation extensions, extensionless names, anything under .github/),
// which is refused rather than passed unseen.
const NUMSTAT_OPTS = ["--numstat", "-z", "--no-color", "--no-ext-diff", "--no-textconv"];
const MUST_BE_TEXT = /\.(?:md|mdx|markdown|txt|rst|adoc|html?)$|(?:^|\/)[^/.]+$|^\.github\//i;

function binaryProse(numstatOut, defaultSha, blobSpec) {
  const tokens = numstatOut.split("\0");
  const files = [];
  let sha = defaultSha;
  for (let i = 0; i < tokens.length; i++) {
    let t = tokens[i].replace(/^\n/, "");
    const m = t.match(MARK_LINE);
    if (m) { sha = m[1]; continue; }
    const st = t.match(/^(-|\d+)\t(-|\d+)\t([\s\S]*)$/);
    if (!st) continue;
    let path = st[3];
    if (path === "") { i += 2; path = tokens[i] ?? ""; } // rename / copy: "\0old\0new"
    if (st[1] === "-" && path) files.push({ path, sha });
  }
  const records = [];
  for (const { path, sha: s } of files) {
    if (SKIP_FILES.has(path)) continue; // NEVER_SEMANTIC limits only what the semantic layer gets
    let buf;
    try {
      buf = gitBuf(["cat-file", "blob", blobSpec(path, s)], { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      continue; // not present in that version (deleted)
    }
    const short = s ? s.slice(0, 8) : "";
    const where = `${safeName(path)}${short ? ` (${short})` : ""}`;
    const text = decodeText(buf);
    if (text.includes("\0")) {
      if (MUST_BE_TEXT.test(path)) findings.push(`could not inspect text of ${where} — git treats it as binary and it is not UTF-8/UTF-16 text`);
      continue; // genuinely binary (an image, an archive): nothing to read
    }
    text.split(/\r?\n/).forEach((line, n) => records.push({ text: line, label: `${safeName(path)}:${n + 1} (${short ? `${short}, ` : ""}whole file)`, file: path }));
  }
  return records;
}

// Every path the outgoing commits touch (added, changed, renamed — including
// a rename or an empty file with no added line). With -z each name ends in a
// NUL and is never quoted; a commit header is a token that is exactly the
// per-run marker plus a hash, which no name can be. Merges list what they
// bring in relative to their first parent.
function rangeFileNames(revArgs) {
  const out = git("log", ...LOG_OPTS, "--root", "--diff-merges=first-parent", "--name-only", "-z", "--no-ext-diff", "--no-textconv", `--format=${MARK}%h`, ...revArgs);
  const names = [];
  let short = "";
  let afterHeader = false;
  for (let t of out.split("\0")) {
    const m = t.match(MARK_LINE);
    if (m) { short = m[1]; afterHeader = true; continue; }
    if (afterHeader && t.startsWith("\n")) t = t.slice(1); // the newline that ends the header line
    afterHeader = false;
    if (t) names.push({ name: t, short });
  }
  return names;
}

// The added lines to send to the semantic layer. Prose files (docs,
// changelog) come first so the size cap never squeezes them out behind code;
// with rangeDiff "prose" (the default) only they are sent at all — code stays
// with the keyword layer. Returns { records, skipped } (chars over the cap).
function rangeSemanticRecords(added, which, maxChars) {
  const usable = added.filter((a) => !NEVER_SEMANTIC.test(a.file));
  const prose = usable.filter((a) => PROSE_FILE.test(a.file));
  const other = which === "all" ? usable.filter((a) => !PROSE_FILE.test(a.file)) : [];
  const records = [];
  let used = 0;
  let skipped = 0;
  let lastFile = null;
  for (const r of [...prose, ...other]) {
    const len = r.text.length + 1;
    if (used + len > maxChars) { skipped += len; continue; }
    if (r.file !== lastFile) { records.push({ text: `--- added lines in ${safeName(r.file)} ---`, label: `added lines in ${safeName(r.file)}` }); lastFile = r.file; }
    records.push({ text: r.text, label: r.label });
    used += len;
  }
  return { records, skipped };
}

function installHooks() {
  // Ask git where hooks live: honours core.hooksPath and linked worktrees
  // (where .git is a file), instead of assuming .git/hooks.
  const hooksDir = resolve(repoRoot, git("rev-parse", "--git-path", "hooks").trim());
  mkdirSync(hooksDir, { recursive: true });
  const hooks = {
    "pre-commit": `node scripts/pii-guard.mjs --staged`,
    "commit-msg": `node scripts/pii-guard.mjs --msg "$1"`,
    // pre-push gets the remote NAME as $1 and "<local ref> <local sha> <remote
    // ref> <remote sha>" lines on stdin. For a new branch, exclude only history
    // already on THIS remote — commits that exist on another (private) remote
    // are still new to this one. A push to a bare URL matches no tracking refs,
    // so everything reachable is scanned (conservative).
    "pre-push": [
      `z=0000000000000000000000000000000000000000`,
      `remote="$1"`,
      `while read lref lsha rref rsha; do`,
      `  [ "$lsha" = "$z" ] && continue`,
      `  if [ "$rsha" = "$z" ]; then node scripts/pii-guard.mjs --range "$lsha" --not --remotes="$remote" || exit 1`,
      `  else node scripts/pii-guard.mjs --range "$rsha..$lsha" || exit 1; fi`,
      `done`,
      `node _publish/scripts/scan-leaks.mjs || exit 1`,
    ].join("\n"),
  };
  for (const [name, body] of Object.entries(hooks)) {
    const p = join(hooksDir, name);
    writeFileSync(p, `#!/bin/sh\n# installed by scripts/pii-guard.mjs --install-hooks\ncd "$(git rev-parse --show-toplevel)" || exit 1\n${body}\n`);
    try { chmodSync(p, 0o755); } catch { /* Windows: git for Windows runs it via sh regardless */ }
    console.log(`[pii-guard] installed ${p}`);
  }
}

const [mode, arg, ...rest] = process.argv.slice(2);
if (mode === "--install-hooks") { installHooks(); process.exit(0); }
if (["--staged", "--msg", "--range", "--text"].includes(mode)) deny = loadDenylist();
let semanticInput = null; // (cfg) => records; built only if the semantic layer runs
if (mode === "--staged") scanStaged();
else if (mode === "--msg" && arg) {
  const text = scanMessageFile(arg);
  semanticInput = () => toRecords(dropScissors(text), "commit message");
}
// PR titles/bodies and comments on a public repo are as public as the code, but no git hook
// sees them: run this on the text before `gh pr create` / `gh pr comment` / `gh issue comment`.
else if (mode === "--text" && arg) {
  const text = readTextFile(arg);
  scanText(text, arg);
  semanticInput = () => toRecords(text, arg);
}
else if (mode === "--range" && arg) {
  const messages = scanRange([arg, ...rest]);
  // The keyword layer also checks every added line of the outgoing commits:
  // cherry-pick, rebase, `git am` and --no-verify all bypass pre-commit, and
  // the semantic layer below must never be sent a line the keyword layer
  // has not seen.
  const added = rangeAddedLines([arg, ...rest]);
  for (const a of added) scanLine(a.text, a.label);
  // File names are public too (and are sent in the semantic headers).
  // A name in which a secret-shaped value is found is reported by number only.
  for (const f of rangeFileNames([arg, ...rest])) {
    scanLine(f.name, hasSecret(f.name) ? `${f.short} ${safeName(f.name)}` : `${f.short} file name ${safeName(f.name)}`);
  }
  semanticInput = (cfg) => {
    if (cfg.rangeDiff === "off") return messages;
    const { records, skipped } = rangeSemanticRecords(added, cfg.rangeDiff, cfg.rangeDiffMaxChars);
    if (skipped) console.error(`[pii-guard] note: ${skipped} characters of added lines were over rangeDiffMaxChars and were NOT sent to the semantic check (the keyword layer still covered them).`);
    return [...messages, ...records];
  };
}
else {
  console.error("usage: pii-guard.mjs --staged | --msg <file> | --text <file> | --range <A..B> | --install-hooks");
  process.exit(2);
}

if (findings.length) {
  console.error(`[pii-guard] REFUSED — ${findings.length} finding(s):`);
  for (const f of findings.slice(0, 50)) console.error("  - " + f);
  if (findings.length > 50) console.error(`  … and ${findings.length - 50} more`);
  console.error("[pii-guard] Remove the term (use a neutral placeholder) or, for a genuine false positive, tighten the denylist.");
  process.exit(1);
}

// The semantic layer returns an exit code instead of calling process.exit():
// exiting while fetch() handles are closing aborts Node on Windows (a libuv
// assertion, exit 127), which would turn a clear refusal into a crash.
async function semanticLayer() {
  let cfg;
  try {
    cfg = loadSemanticConfig({ repoRoot });
  } catch (e) {
    if (!(e instanceof SemanticConfigError)) throw e;
    console.error(`[pii-guard] REFUSED — the semantic-check config is present but invalid: ${e.message} (fail closed).`);
    return { code: 1 };
  }
  const which = mode.slice(2);
  if (!cfg) return { code: 0, note: "; semantic layer not configured" };
  if (cfg.off) return { code: 0, note: `; semantic layer off: ${cfg.off}` };
  if (!cfg.modes.includes(which)) return { code: 0, note: `; semantic layer not enabled for --${which}` };
  const r = await checkSemantic(semanticInput(cfg), cfg);
  const via = [...r.providers].join(", ") || "-";
  if (r.verdict === "error") {
    console.error("[pii-guard] REFUSED — the semantic privacy check could not get a valid answer:");
    for (const e of r.errors.slice(0, 10)) console.error("  - " + e);
    console.error("[pii-guard] Fix the provider (see _publish/scripts/pii-llm.json), or skip this layer deliberately for ONE run:");
    console.error("[pii-guard]   sh: VORTEX_PII_SEMANTIC=off <command>   PowerShell: $env:VORTEX_PII_SEMANTIC='off'; <command>; Remove-Item Env:VORTEX_PII_SEMANTIC");
    return { code: 1 };
  }
  if (r.verdict === "block") {
    console.error(`[pii-guard] REFUSED — the semantic privacy check found private information (${via}):`);
    for (const x of r.reasons.length ? r.reasons : ["(no reason given)"]) console.error("  - " + x);
    console.error("[pii-guard] Rewrite it with neutral placeholders. For a false positive you are sure of, skip this layer for one run with VORTEX_PII_SEMANTIC=off.");
    return { code: 1 };
  }
  if (r.verdict === "flag") {
    console.error(`[pii-guard] WARNING — the semantic privacy check flagged possible private information (${via}):`);
    for (const x of r.reasons.length ? r.reasons : ["(no reason given)"]) console.error("  - " + x);
    if (mode === "--text") {
      console.error("[pii-guard] Look at the text before posting it (exit 3 = needs a human look).");
      return { code: 3 };
    }
    console.error("[pii-guard] Not blocking — check it before it becomes public.");
  }
  return { code: 0, warned: r.verdict === "flag", note: `; semantic ${r.verdict} via ${via}, ${r.chunks} chunk(s), ${(r.ms / 1000).toFixed(1)}s` };
}

const { code, warned, note = "" } = semanticInput ? await semanticLayer() : { code: 0 };
if (code === 0) console.log(`[pii-guard] ${warned ? "passed with a warning" : "clean"} (${mode}${note}).`);
process.exitCode = code;
