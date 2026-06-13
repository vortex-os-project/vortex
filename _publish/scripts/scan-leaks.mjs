// Pre-publish leak scan: REFUSE to publish if the package that will ship
// contains a secret-shaped string or a never-publish file. Publishing to a
// public registry is effectively irreversible, so this is a mechanical gate,
// not a checklist item.
//
// It scans ONLY the files npm will actually include — the `files` whitelist
// plus the always-included package.json / README / LICENSE — so it sees
// exactly what would reach the registry (not repo cruft, and it still catches
// anything the whitelist accidentally lets through). Wired into
// `prepublishOnly` AFTER `npm run build`, so it scans the freshly-built dist.
//
// Patterns are deliberately PRECISE — known credential formats and explicit
// `secret = "…"` assignments — so the word "token" used all over normal code
// (CLI arg tokens, tokenizers, cache_*_tokens) does not trip a false positive.
//
// Known limits (acceptable for a first-iteration gate): scanning is LINE-
// oriented, so a secret split across lines or hidden in an arbitrary base64
// blob is not caught; it relies on known credential SHAPES, not entropy.

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, basename, relative } from "node:path";
import { fileURLToPath } from "node:url";

const publishRoot = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(publishRoot, "package.json"), "utf8"));

// What npm publishes: package.json/README/LICENSE are always included; the rest
// is the `files` whitelist. Mirror that exactly.
const shipEntries = ["package.json", "README.md", "LICENSE", ...(pkg.files ?? [])];

// Filenames that must NEVER ship (presence in the package = block).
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

// Secret-shaped CONTENT — specific credential formats + explicit secret
// assignments. Each must be tight enough not to match ordinary prose/code.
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
    // a credential-ish KEY immediately assigned a 12+ char opaque literal —
    // `apiKey: "abc123…"` and prefixed env names (`AWS_SECRET_ACCESS_KEY="…"`,
    // `STRIPE_SECRET_KEY=…`) match; `tokens.slice()` / `cacheReadTokens:` do not
    // (bare "token" is intentionally NOT a key here). The optional
    // `(WORD[_-])*` prefix is what reaches inside SCREAMING_SNAKE env names.
    re: /(?:[A-Za-z0-9]+[_-])*(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|master[_-]?key|private[_-]?key)(?:[_-][A-Za-z0-9]+)*["'`]?\s*[:=]\s*["'`][^"'`\s]{12,}["'`]/i,
  },
];

// NOTE: an absolute-home-path check (`/Users/<name>/`, `C:\Users\<name>\`) was
// considered but DROPPED — shipped docs legitimately use example paths like
// `C:/Users/me/notes`, so it false-positives and would block every publish.
// Instance/config leakage is already prevented structurally by the `files`
// whitelist; the real protection here is the secret-format + never-publish-file
// checks above, which are precise.

const TEXT_EXT = /\.(js|mjs|cjs|ts|tsx|d\.ts|json|md|map|txt|yml|yaml|cursorrules|sh)$/i;

function collectFiles(entry) {
  const abs = join(publishRoot, entry);
  if (!existsSync(abs)) return [];
  const st = statSync(abs);
  if (st.isFile()) return [abs];
  const out = [];
  for (const name of readdirSync(abs)) out.push(...collectFiles(join(entry, name)));
  return out;
}

const findings = [];
const files = [...new Set(shipEntries.flatMap(collectFiles))];

for (const abs of files) {
  const rel = relative(publishRoot, abs);
  const name = basename(abs);
  for (const re of DENY_FILENAME) {
    if (re.test(name)) findings.push(`never-publish file: ${rel}`);
  }
  if (!TEXT_EXT.test(name) && name !== ".cursorrules") continue;
  let text;
  try {
    text = readFileSync(abs, "utf8");
  } catch {
    continue;
  }
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const { name: pname, re } of SECRET_PATTERNS) {
      if (re.test(line)) findings.push(`possible ${pname} — ${rel}:${i + 1}`);
    }
  });
}

if (findings.length > 0) {
  console.error(`\n[leak-scan] REFUSING to publish ${pkg.name}@${pkg.version}: ${findings.length} finding(s) in the shipped files:`);
  for (const f of findings) console.error(`[leak-scan]   ✗ ${f}`);
  console.error(
    `[leak-scan] Remove the secret/file (or, if it is a genuine false positive, tighten scan-leaks.mjs) before publishing.\n`,
  );
  process.exit(1);
}
console.log(`[leak-scan] clean — scanned ${files.length} shipped file(s), no secrets or never-publish files.`);
