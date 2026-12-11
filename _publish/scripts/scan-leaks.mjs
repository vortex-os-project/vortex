// Pre-publish leak scan: REFUSE to publish if anything that becomes PUBLIC on a
// release contains a secret, a never-publish file, or one of the operator's
// personal/company markers. Publishing to a public registry / pushing a public
// repo is effectively irreversible, so this is a mechanical gate, not a thing
// you remember to check.
//
// PUBLIC SURFACE scanned = the files npm will ship (the `files` whitelist +
// package.json / README / LICENSE) UNION the git-tracked files of this repo
// (which is a PUBLIC GitHub repo: README, CHANGELOG, data/ docs, templates,
// source). So it covers exactly what reaches a public place on a release.
//
// FOUR checks:
//   1. never-publish FILENAMES (.release-verified, .env*, ssh keys, *.pem …);
//   2. secret-shaped CONTENT — precise credential formats + explicit `secret=…`
//      assignments, so the word "token" all over normal code never trips it;
//   3. the operator's PII / company DENYLIST (leak-denylist.json, gitignored
//      because it holds the very terms to guard) — literals + regex patterns
//      (e.g. internal domains, private IPs, real name, company name). Absent
//      file → checks 1-2 still run; only the personal markers are skipped.
//   4. stray literal CONTROL BYTES (C0 except tab/LF/CR, plus DEL) anywhere in
//      the public tree — they "binary"-ify a text file and recur silently;
//      this is the whole-tree backstop for plugins/ and modules/ source that
//      no per-package verify scans (the write-guard catches them at write time,
//      this catches anything that slipped past before it reaches the registry).
//
// Known limit (fine for this gate): scanning is line-oriented, so a secret
// split across lines or hidden in a base64 blob is not caught.

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, basename, relative } from "node:path";
import { fileURLToPath } from "node:url";

const publishRoot = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = join(publishRoot, "..");
const pkg = JSON.parse(readFileSync(join(publishRoot, "package.json"), "utf8"));

const DENY_FILENAME = [
  /^\.release-verified$/,
  /^\.env(\..+)?$/,
  /^id_(?:rsa|dsa|ecdsa|ed25519)$/,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^\.npmrc$/,
];

const SECRET_PATTERNS = [
  { name: "private key block", re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----/ },
  { name: "GitHub token", re: /\bgh[posru]_[A-Za-z0-9]{30,}\b/ },
  { name: "GitHub fine-grained PAT", re: /\bgithub_pat_[A-Za-z0-9_]{40,}\b/ },
  { name: "npm token", re: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { name: "OpenAI/Anthropic key", re: /\bsk-(?:ant-)?[A-Za-z0-9]{20,}\b/ },
  { name: "AWS access key id", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  {
    name: "secret assignment",
    re: /(?:[A-Za-z0-9]+[_-])*(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|master[_-]?key|private[_-]?key)(?:[_-][A-Za-z0-9]+)*["'`]?\s*[:=]\s*["'`][^"'`\s]{12,}["'`]/i,
  },
];

// True binaries to skip from CONTENT scanning; everything else is read as text.
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|tiff?|woff2?|ttf|eot|otf|zip|gz|tgz|tar|7z|pdf|wasm|mp[34]|wav|ogg|mov|node|exe|dll|so|dylib|class|jar)$/i;
// The denylist files themselves hold the terms to guard / placeholder patterns —
// scanning them would self-trigger, so they are never scanned.
const SKIP_NAMES = new Set(["leak-denylist.json", "leak-denylist.example.json"]);

const findings = [];

// --- load the operator's PII/company denylist (optional, gitignored) ---
// FAIL CLOSED: a present-but-broken denylist (bad JSON or bad regex) is a
// BLOCKING finding, not a silent skip — the operator meant to guard PII, so a
// broken guard must STOP the publish, not quietly pass. Only an ABSENT denylist
// is a deliberate opt-out of the personal-marker checks (secrets/files still run).
let denyLiterals = [];
let denyPatterns = [];
let denylistLoaded = false;
const denylistPath = (() => {
  const local = join(publishRoot, "scripts", "leak-denylist.json");
  if (existsSync(local)) return local;
  // Gitignored, so a linked git worktree lacks it: fall back to the main worktree.
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const main = join(common, "..", "_publish", "scripts", "leak-denylist.json");
    if (common && existsSync(main)) return main;
  } catch { /* keep the local path */ }
  return local;
})();
if (existsSync(denylistPath)) {
  try {
    const dl = JSON.parse(readFileSync(denylistPath, "utf8"));
    denyLiterals = (dl.literals ?? []).filter((s) => typeof s === "string" && s.trim());
    denyPatterns = (dl.patterns ?? [])
      .filter((s) => typeof s === "string" && s.trim())
      .map((s) => ({ src: s, re: new RegExp(s) }));
    denylistLoaded = true;
  } catch (e) {
    findings.push(`leak-denylist.json is present but invalid (${e.message}) — fix or remove it before publishing`);
  }
}

// --- file set = npm ship-set UNION git-tracked files (the public surface) ---
function collectShip(entry) {
  const abs = join(publishRoot, entry);
  if (!existsSync(abs)) return [];
  if (statSync(abs).isFile()) return [abs];
  return readdirSync(abs).flatMap((n) => collectShip(join(entry, n)));
}
const shipEntries = ["package.json", "README.md", "LICENSE", ...(pkg.files ?? [])];
const shipFiles = shipEntries.flatMap(collectShip);

let trackedFiles = [];
try {
  trackedFiles = execFileSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean)
    .map((p) => join(repoRoot, p));
} catch {
  // not a git repo / git unavailable — the ship-set is still scanned
}

// The denylist must NEVER be committed (it holds the PII). If it is tracked,
// SKIP_NAMES would hide it from the content scan, so flag it BEFORE that filter.
if (trackedFiles.some((f) => basename(f) === "leak-denylist.json")) {
  findings.push("leak-denylist.json is git-tracked — it must stay gitignored (it holds your PII); untrack it before publishing");
}

const files = [...new Set([...shipFiles, ...trackedFiles])].filter((f) => !SKIP_NAMES.has(basename(f)));

// --- scan ---
for (const abs of files) {
  const name = basename(abs);
  const rel = relative(repoRoot, abs);
  for (const re of DENY_FILENAME) {
    if (re.test(name)) findings.push(`never-publish file: ${rel}`);
  }
  // Skip true binaries (by extension); scan everything else as text — so
  // extensionless public files (LICENSE / NOTICE / Dockerfile) are scanned,
  // not silently passed. A binary read as utf8 won't match the precise secret
  // patterns, but it WILL trip the control-byte check below (NUL etc.) — so a
  // binary asset whose extension is NOT in BINARY_EXT fails closed (refuses the
  // publish) rather than slipping through. If a legitimate such asset is ever
  // shipped, add its extension to BINARY_EXT.
  if (BINARY_EXT.test(name)) continue;
  let text;
  try {
    text = readFileSync(abs, "utf8");
  } catch {
    continue;
  }
  // stray control byte — a literal C0/DEL byte (NUL, BEL, US, …; tab/LF/CR
  // excluded) makes a text/source file "binary" to git/grep/editors and recurs
  // silently. The write-guard hook blocks these at write time, but a byte that
  // slips past it (a script, a merge, a hand edit) would otherwise reach the
  // registry. This whole-tree publish gate is the last backstop — it covers
  // plugins/ and modules/ source that no per-package verify scans. Control
  // bytes are all < 128, so they survive utf8 decoding 1:1; scanning `text` is
  // exact. Mirrors guard.ts isForbidden (C0 except 9/10/13, plus 127 DEL).
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 127) {
      const hex = c.toString(16).toUpperCase().padStart(4, "0");
      findings.push(`stray control byte U+${hex} — ${rel} @ char ${i} (use \\uXXXX escapes, not literal control bytes)`);
      break;
    }
  }
  text.split(/\r?\n/).forEach((line, i) => {
    for (const { name: pname, re } of SECRET_PATTERNS) {
      if (re.test(line)) findings.push(`possible ${pname} — ${rel}:${i + 1}`);
    }
    const lower = line.toLowerCase();
    for (const lit of denyLiterals) {
      if (lower.includes(lit.toLowerCase())) findings.push(`personal/company term "${lit}" — ${rel}:${i + 1}`);
    }
    for (const { src, re } of denyPatterns) {
      if (re.test(line)) findings.push(`denylist pattern /${src}/ — ${rel}:${i + 1}`);
    }
  });
}

if (findings.length > 0) {
  console.error(`\n[leak-scan] REFUSING to publish ${pkg.name}@${pkg.version}: ${findings.length} finding(s) in public-facing files:`);
  for (const f of [...new Set(findings)]) console.error(`[leak-scan]   ✗ ${f}`);
  console.error(`[leak-scan] Remove it before publishing (or, if a genuine false positive, tighten scan-leaks.mjs / leak-denylist.json).\n`);
  process.exit(1);
}
const dl = denylistLoaded ? `${denyLiterals.length} literal(s) + ${denyPatterns.length} pattern(s)` : "no denylist (personal-marker checks OFF — add leak-denylist.json)";
console.log(`[leak-scan] clean — scanned ${files.length} public file(s); secrets + never-publish files + PII denylist [${dl}].`);
