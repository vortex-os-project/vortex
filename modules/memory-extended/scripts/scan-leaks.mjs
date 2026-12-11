// Pre-publish leak scan (shared portable copy) — REFUSE to publish if anything
// that becomes PUBLIC on a release contains a secret, a never-publish file, a
// stray control byte, or one of the operator's personal/company markers.
// Publishing to a public registry is irreversible, so this is a MECHANICAL gate.
//
// This is a faithful sibling of `_publish/scripts/scan-leaks.mjs` (which guards
// the base package): ontos's `prepublishOnly` previously ran NO leak scan, so a
// release could ship a leak unchecked. Same four checks; roots are derived from
// the package cwd + a walk up to the repo root, and the operator's PII denylist
// is loaded from the shared `<repo>/_publish/scripts/leak-denylist.json`.
// (Known: two copies of this logic can drift — unifying them behind one
// parametrized script is a follow-up; correctness over DRY for a release gate.)

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, basename, relative, dirname } from "node:path";

const publishRoot = process.cwd(); // prepublishOnly runs in the package dir
const pkg = JSON.parse(readFileSync(join(publishRoot, "package.json"), "utf8"));

// Walk up to the actual repo root (the dir holding `.git`), so the git-tracked
// public-surface scan and the denylist lookup are repo-wide, not package-local.
let repoRoot = publishRoot;
for (let i = 0; i < 8; i++) {
  if (existsSync(join(repoRoot, ".git"))) break;
  const parent = dirname(repoRoot);
  if (parent === repoRoot) break;
  repoRoot = parent;
}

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

const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|tiff?|woff2?|ttf|eot|otf|zip|gz|tgz|tar|7z|pdf|wasm|mp[34]|wav|ogg|mov|node|exe|dll|so|dylib|class|jar)$/i;
const SKIP_NAMES = new Set(["leak-denylist.json", "leak-denylist.example.json"]);

const findings = [];

// --- operator PII/company denylist (optional, gitignored; shared with base) ---
let denyLiterals = [];
let denyPatterns = [];
let denylistLoaded = false;
const denylistPath = (() => {
  const local = join(repoRoot, "_publish", "scripts", "leak-denylist.json");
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

// --- file set = ontos npm ship-set UNION repo git-tracked files (public surface) ---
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
  trackedFiles = execFileSync("git", ["ls-files", "--full-name"], { cwd: repoRoot, encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean)
    .map((p) => join(repoRoot, p));
} catch {
  // not a git repo / git unavailable — the ship-set is still scanned
}

if (trackedFiles.some((f) => basename(f) === "leak-denylist.json")) {
  findings.push("leak-denylist.json is git-tracked — it must stay gitignored (it holds your PII); untrack it before publishing");
}

const files = [...new Set([...shipFiles, ...trackedFiles])].filter((f) => !SKIP_NAMES.has(basename(f)));

for (const abs of files) {
  const name = basename(abs);
  const rel = relative(repoRoot, abs);
  for (const re of DENY_FILENAME) {
    if (re.test(name)) findings.push(`never-publish file: ${rel}`);
  }
  if (BINARY_EXT.test(name)) continue;
  let text;
  try {
    text = readFileSync(abs, "utf8");
  } catch {
    continue;
  }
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
