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

import { readFileSync, existsSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";

// Read a text file the way an editor would: honour a UTF-16 BOM (Windows
// PowerShell's `>` writes UTF-16LE) and drop a UTF-8 BOM. Without this a
// UTF-16 file reads as UTF-8 with a NUL between every letter and nothing matches.
function readTextFile(path) {
  const buf = readFileSync(path);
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
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args) => execFileSync("git", ["-C", repoRoot, ...args], { maxBuffer: 1 << 28 }).toString();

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
  const diff = git("diff", "--cached", "--no-color", "-U0", "--diff-filter=ACMR");
  let file = null;
  let lineNo = 0;
  let inHunk = false; // file headers ("+++ b/…") appear only BETWEEN hunks
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) { inHunk = false; file = null; continue; }
    if (!inHunk && line.startsWith("+++ ")) { file = line.slice(4).replace(/^b\//, ""); continue; }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
    if (hunk) { inHunk = true; lineNo = Number(hunk[1]); continue; }
    if (!inHunk || !file || SKIP_FILES.has(file)) continue;
    // Inside a hunk every "+" line is added content — including one that
    // itself begins with "++".
    if (line.startsWith("+")) { scanLine(line.slice(1), `${file}:${lineNo}`); lineNo++; }
  }
  scanIdentity();
}

function scanMessageFile(path) {
  // Scan EVERY line, "#" lines included: whether git strips them depends on the
  // cleanup mode (`-m` and `--cleanup=verbatim` keep them), so fail toward
  // checking. Git's own comment template carries no personal terms.
  scanText(readTextFile(path), "commit message");
}

function scanRange(revArgs) {
  const out = git("log", "--format=%H%x01%an <%ae>%x01%cn <%ce>%x01%B%x02", ...revArgs);
  for (const rec of out.split("\x02")) {
    const [sha, author, committer, body] = rec.trim().split("\x01");
    if (!sha) continue;
    const short = sha.slice(0, 8);
    scanLine(author, `${short} author`);
    scanLine(committer, `${short} committer`);
    scanText(body ?? "", `${short} message`);
  }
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
if (mode === "--staged") scanStaged();
else if (mode === "--msg" && arg) scanMessageFile(arg);
// PR titles/bodies and comments on a public repo are as public as the code, but no git hook
// sees them: run this on the text before `gh pr create` / `gh pr comment` / `gh issue comment`.
else if (mode === "--text" && arg) scanText(readTextFile(arg), arg);
else if (mode === "--range" && arg) scanRange([arg, ...rest]);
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
console.log(`[pii-guard] clean (${mode}).`);
