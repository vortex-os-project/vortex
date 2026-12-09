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
//
// The keyword layer also refuses HIDDEN characters (see HIDDEN_CHARS): text a
// reviewer — a person or a model — cannot see, but a compiler, an interpreter
// or an AI reads. Write them as escapes (`\uFEFF`) instead.

import { readFileSync, existsSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";

// ── text decoding: ONE place decides how bytes become text ──
//
// Used for --text / --msg files and for every blob the git modes read. The
// decision comes from the bytes themselves, never from git's text/binary
// judgment (which a .gitattributes "diff" / "-diff" can flip either way):
//   UTF-32 LE/BE BOM, UTF-16 LE/BE BOM, UTF-8 BOM → that encoding
//   no BOM but NUL bytes → UTF-16 LE/BE if NULs sit in alternate positions
//                           (ASCII-heavy UTF-16 without a BOM), else binary
//   EXCEPT a path that names text or code (TEXT_PATH): that file is ALWAYS text.
//     BOM → decode as above; no BOM → UTF-8 read leniently (a bad byte becomes
//     U+FFFD), NULs kept, UTF-16 never guessed. NULs never make it binary.
//   no NUL, valid UTF-8   → UTF-8
//   no NUL, invalid UTF-8 → Windows-1252 (Latin-1), plus the lossy UTF-8
//                           reading as `alt` so the keyword layer tries both
// Text that still contains a NUL after decoding is binary (null).
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }); // ignoreBOM: keep a U+FEFF that follows the byte BOM
const WIN1252 = new TextDecoder("windows-1252");

function swap16(b) {
  const out = Buffer.alloc(b.length - (b.length % 2));
  for (let i = 0; i + 1 < b.length; i += 2) { out[i] = b[i + 1]; out[i + 1] = b[i]; }
  return out;
}

// UTF-32 body, or null when it is not plausible UTF-32 (length not a multiple of 4, or a unit above U+10FFFF or a surrogate).
function decode32(b, little) {
  if (b.length % 4) return null;
  const parts = [];
  for (let i = 0; i < b.length; i += 4) {
    const cp = little ? b.readUInt32LE(i) : b.readUInt32BE(i);
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null;
    parts.push(String.fromCodePoint(cp));
  }
  return parts.join("");
}

// Lenient UTF-32 for the hidden-character check only: whole units only, a bad unit (above U+10FFFF or a surrogate) becomes U+FFFD.
function decode32Lenient(b, little) {
  const parts = [];
  for (let i = 0; i + 3 < b.length; i += 4) {
    const cp = little ? b.readUInt32LE(i) : b.readUInt32BE(i);
    parts.push(cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? String.fromCharCode(0xfffd) : String.fromCodePoint(cp));
  }
  return parts.join("");
}

function guessUtf16(b) {
  const n = Math.min(b.length, 8192) & ~1;
  let even = 0;
  let odd = 0;
  for (let i = 0; i < n; i += 2) { if (b[i] === 0) even++; if (b[i + 1] === 0) odd++; }
  const pairs = n / 2;
  if (!pairs) return null;
  if (odd >= 0.3 * pairs && even <= 0.05 * pairs) return "le";
  if (even >= 0.3 * pairs && odd <= 0.05 * pairs) return "be";
  return null;
}

// A byte-order mark left at the start of the first line would stop a
// "^…" denylist pattern from matching it.
const stripBom = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);

// Paths that name text or code: such a file is read as text whatever its bytes are, so stray NUL or
// invalid bytes cannot hide a hidden character from the check (Trojan Source).
const TEXT_EXT = new Set(("js mjs cjs ts tsx jsx json jsonc md txt yml yaml toml sh bash ps1 psm1 py rb go rs java kt c h cc cpp hpp cs php " +
  "html htm css scss svg xml sql ini cfg conf env gitignore gitattributes editorconfig lock " +
  "mts cts mjsx cjsx vue svelte astro graphql gql proto tf hcl nix lua pl pm r dart swift m mm scala groovy gradle bat cmd fish zsh " +
  "csv tsv rst adoc tex properties service").split(" "));
function isTextPath(path) {
  const name = String(path).split(String.fromCharCode(92)).join("/").split("/").pop().toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot === -1) return name.startsWith("dockerfile") || name.startsWith("makefile");
  return TEXT_EXT.has(name.slice(dot + 1));
}
// Known binary formats stay skipped. Any other path (an unlisted extension such as .mts, or none) that is
// overwhelmingly valid UTF-8 (under 1% invalid sequences) is read as text, so a NUL cannot hide a hidden
// character from node or an editor. A binary that merely happens to be valid UTF-8 (a tiny .wasm) is on this list.
const BINARY_EXT = new Set(("png jpg jpeg gif webp ico bmp tiff pdf zip gz tgz bz2 xz 7z rar jar war wasm so dll exe dylib bin o a class pyc " +
  "woff woff2 ttf otf eot mp3 mp4 mov avi mkv wav flac ogg webm sqlite db").split(" "));
function textLike(path, buf) {
  if (isTextPath(path)) return true;
  const name = String(path).split(String.fromCharCode(92)).join("/").split("/").pop().toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot !== -1 && BINARY_EXT.has(name.slice(dot + 1))) return false;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (!b.length) return true;
  let bad = 0;
  for (const ch of UTF8_LENIENT.decode(b)) if (ch === String.fromCharCode(0xfffd)) bad++;
  return bad < 0.01 * b.length;
}
// Paths an interpreter or compiler reads as UTF-8 code.
const CODE_EXT = new Set(("js mjs cjs ts mts cts tsx jsx mjsx cjsx sh bash zsh fish ps1 psm1 py rb go rs java kt c h cc cpp hpp cs php " +
  "lua pl pm r dart swift scala groovy gradle bat cmd vue svelte astro nix").split(" "));
function isCodePath(path) {
  const name = String(path).split(String.fromCharCode(92)).join("/").split("/").pop().toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot !== -1 && CODE_EXT.has(name.slice(dot + 1));
}
const UTF8_LENIENT = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

const startsWith = (b, ...bytes) => b.length >= bytes.length && bytes.every((x, i) => b[i] === x);

/** True if the bytes are plain UTF-8 text: no UTF-16/32 BOM, no NUL, valid UTF-8. */
function isPlainUtf8(b) {
  if (startsWith(b, 0xff, 0xfe) || startsWith(b, 0xfe, 0xff) || startsWith(b, 0, 0, 0xfe, 0xff)) return false;
  if (b.includes(0)) return false;
  try { UTF8_STRICT.decode(b); return true; } catch { return false; }
}

/** Decodes bytes as described above: { text, alt?, readings? }, or null for binary content. `readings` (BOM files) are extra readings for the hidden-character check only. */
function decodeBlob(buf, textPath = false, codePath = false, listed = true) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let text;
  let alt;
  let altRegex = true; // false: the auxiliary reading is one origin/main never scanned (hidden characters and literals only)
  // A UTF-16/32 byte-order mark is a strong text signal, and the BOM decides the encoding: only what it names is read.
  //   fe ff → UTF-16BE; ff fe (not followed by 00 00) → UTF-16LE (lenient: a trailing odd byte is ignored, unpaired surrogates stay)
  //   00 00 fe ff → UTF-32BE (lenient: whole units only, a bad unit becomes U+FFFD)
  //   ff fe 00 00 → ambiguous (UTF-32LE mark, or UTF-16LE mark + U+0000): both readings get the hidden-character check (`readings`)
  // NULs never make a BOM file binary.
  const bomLE16 = startsWith(b, 0xff, 0xfe);
  const bomBE16 = startsWith(b, 0xfe, 0xff);
  const bomBE32 = startsWith(b, 0, 0, 0xfe, 0xff);
  if (bomLE16 || bomBE16 || bomBE32) {
    const body16 = b.subarray(2);
    // The BOM names the encoding, but an attacker can put a UTF-8 body after it (a shell skips the junk first line and runs the rest).
    // The UTF-8 reading of the bytes after the BOM is checked too. For a CODE path it is the LENIENT reading (an invalid byte
    // becomes U+FFFD): interpreters and compilers read code as UTF-8, and real UTF-16 code files essentially do not exist, so one
    // stray byte must not hide the rest. For other (prose/data) paths it is checked only when STRICTLY valid UTF-8, because real
    // UTF-16 Korean/CJK prose never is (a lenient reading of it would be noise).
    const utf8 = (rest) => {
      if (codePath) return [{ name: "UTF-8", text: UTF8_LENIENT.decode(rest) }];
      try { return [{ name: "UTF-8", text: UTF8_STRICT.decode(rest) }]; } catch { return []; }
    };
    const extra = utf8(bomBE32 ? b.subarray(4) : body16);
    if (bomBE32) return { text: decode32(b.subarray(4), false) ?? decode32Lenient(b.subarray(4), false), alt, readings: extra };
    const u16 = (bomBE16 ? swap16(body16) : body16.subarray(0, body16.length & ~1)).toString("utf16le");
    if (!startsWith(b, 0xff, 0xfe, 0, 0)) return { text: u16, alt, readings: extra };
    const u32 = decode32(b.subarray(4), true);
    if (u32 !== null) return { text: u32, alt, readings: [{ name: "UTF-16LE", text: u16 }, ...extra] };
    return { text: u16, alt, readings: [{ name: "UTF-32LE", text: decode32Lenient(b.subarray(4), true) }, ...extra] };
  }
  {
    const body = startsWith(b, 0xef, 0xbb, 0xbf) ? b.subarray(3) : b;
    if (body.includes(0)) {
      const enc = guessUtf16(body);
      const utf16 = enc ? (enc === "le" ? body.toString("utf16le") : swap16(body).toString("utf16le")) : null;
      if (textPath) {
        // A text path is never binary: NULs and bad bytes stay in a lenient UTF-8 reading, which is always checked.
        // A UTF-16 look-alike is only an extra reading for the semantic text; it never replaces the UTF-8 one for the keyword layer.
        const lenient = UTF8_LENIENT.decode(body);
        if (utf16 === null) text = lenient;
        else { text = utf16; alt = lenient; altRegex = listed; }
      } else if (utf16 === null) return null; // NUL and no UTF-16 pattern: binary
      else text = utf16;
    } else {
      try { text = UTF8_STRICT.decode(body); } catch { text = WIN1252.decode(body); alt = body.toString("utf8"); }
    }
  }
  if (!textPath && text.includes(String.fromCharCode(0))) return null;
  // A byte BOM was consumed above; only ONE leading BOM is allowed, so a U+FEFF that follows it stays in the text.
  return { text, alt, altRegex };
}

// --text / --msg: read a file the way an editor would (see above). Content
// that cannot be decoded is read as raw UTF-8 rather than not at all. `alt`
// (the UTF-8 reading of a Latin-1 file) is for the keyword layer only.
function readTextFile(path) {
  const buf = readFileSync(path);
  return decodeBlob(buf, textLike(path, buf), isCodePath(path), isTextPath(path)) ?? { text: buf.toString("utf8") };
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

// Hidden characters render as nothing (or reorder what is shown), so what a reviewer reads differs from
// what runs:
//  - bidirectional controls reorder the displayed text (Trojan Source, CVE-2021-42574);
//  - line and paragraph separators end a `//` comment in JavaScript;
//  - zero-width, filler, joiner and soft-hyphen characters split or fake identifiers and words;
//  - tag characters and variation selectors can carry whole hidden messages (invisible prompt
//    injection or data smuggling aimed at AI agents).
// Allowed (and only these):
//  - a zero width joiner inside an emoji sequence (Extended_Pictographic, optional variation
//    selector or skin tone, joiner, Extended_Pictographic);
//  - ONE variation selector 15 or 16 right after an emoji or a CJK ideograph, and U+FE0F before a keycap;
//  - the three complete subdivision flags (England, Scotland, Wales): black flag, tag letters, cancel tag.
// A byte-order mark is consumed by decodeBlob; a second one is a finding.
// The class is built from numbers so this source never contains a hidden character or an escape of one.
const HIDDEN_RANGES = [
  [0x00ad], [0x034f], [0x061c], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f], [0x200b, 0x200f],
  [0x2028, 0x202e], [0x2060, 0x2064], [0x2065], [0x2066, 0x206f], [0x3164], [0xfe00, 0xfe0f], [0xfeff], [0xffa0],
  [0xfff0, 0xfff8], [0xfff9, 0xfffc], [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a], [0xe0000, 0xe0fff],
];
const BS = String.fromCharCode(92);
const hexOf = (cp) => cp.toString(16).toUpperCase();
const HIDDEN_CHARS = new RegExp(
  "[" + HIDDEN_RANGES.map(([a, b]) => BS + "u{" + hexOf(a) + "}" + (b ? "-" + BS + "u{" + hexOf(b) + "}" : "")).join("") + "]",
  "gu",
);
const HIDDEN_NAMES = {
  0x00ad: "soft hyphen", 0x034f: "combining grapheme joiner", 0x061c: "arabic letter mark", 0x115f: "hangul choseong filler", 0x1160: "hangul jungseong filler",
  0x17b4: "khmer vowel inherent aq", 0x17b5: "khmer vowel inherent aa",
  0x180b: "mongolian free variation selector", 0x180c: "mongolian free variation selector", 0x180d: "mongolian free variation selector",
  0x180e: "mongolian vowel separator", 0x180f: "mongolian free variation selector",
  0x200b: "zero width space", 0x200c: "zero width non-joiner", 0x200d: "zero width joiner",
  0x200e: "left-to-right mark", 0x200f: "right-to-left mark", 0x2028: "line separator", 0x2029: "paragraph separator",
  0x202a: "left-to-right embedding", 0x202b: "right-to-left embedding",
  0x202c: "pop directional formatting", 0x202d: "left-to-right override", 0x202e: "right-to-left override",
  0x2060: "word joiner", 0x2066: "left-to-right isolate", 0x2067: "right-to-left isolate", 0x2068: "first strong isolate",
  0x2069: "pop directional isolate", 0x3164: "hangul filler", 0xfeff: "zero width no-break space / byte-order mark", 0xffa0: "halfwidth hangul filler",
  0xfff9: "interlinear annotation anchor", 0xfffa: "interlinear annotation separator", 0xfffb: "interlinear annotation terminator", 0xfffc: "object replacement character",
};
function hiddenName(cp) {
  if (cp >= 0xe0000 && cp <= 0xe007f) return "tag character";
  if (cp >= 0xe0100 && cp <= 0xe01ef) return "variation selector supplement";
  if (cp >= 0xe0000) return "reserved tag-block code point";
  if (cp >= 0xfe00 && cp <= 0xfe0f) return "variation selector";
  if (cp >= 0x206a && cp <= 0x206f) return "deprecated formatting character";
  return HIDDEN_NAMES[cp] || "invisible formatting character";
}
/** A code point written as a visible escape (backslash, u, hex). */
const visibleEscape = (cp) => (cp > 0xffff ? BS + "u{" + hexOf(cp) + "}" : BS + "u" + hexOf(cp).padStart(4, "0"));

// The only tag runs allowed: England, Scotland and Wales, each directly after a black flag.
const BLACK_FLAG = String.fromCodePoint(0x1f3f4);
const FLAG_TAG_RUNS = ["gbeng", "gbsct", "gbwls"].map(
  (s) => [...s].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("") + String.fromCodePoint(0xe007f),
);
const EXT_PICT = /^\p{Extended_Pictographic}$/u;
const EMOJI_BASE = /^[\p{Extended_Pictographic}\p{Emoji}]$/u;
const EMOJI_MODIFIER = /^\p{Emoji_Modifier}$/u;
const CJK_IDEOGRAPH = /^[\p{Ideographic}\p{Script=Han}]$/u;
const KEYCAP_BASE = /^[0-9#*]$/;
const MAX_HIDDEN_PER_LINE = 5;

function charBefore(line, i) {
  if (i <= 0) return "";
  const lo = line.charCodeAt(i - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && i >= 2) {
    const hi = line.charCodeAt(i - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return line.slice(i - 2, i);
  }
  return line[i - 1];
}
const charAt = (line, i) => (i < line.length ? String.fromCodePoint(line.codePointAt(i)) : "");
const isSelector = (ch) => ch !== "" && ch.codePointAt(0) >= 0xfe00 && ch.codePointAt(0) <= 0xfe0f;

/** Returns the findings for one line (text without the location): at most MAX_HIDDEN_PER_LINE, then one summary. One linear pass. */
function hiddenChars(line) {
  line = String(line);
  const out = [];
  let total = 0;
  let skipUntil = 0; // inside an allowed flag tag run
  for (const m of line.matchAll(HIDDEN_CHARS)) {
    const i = m.index;
    if (i < skipUntil) continue;
    const cp = m[0].codePointAt(0);
    const end = i + m[0].length;
    const prev = charBefore(line, i);
    if (cp === 0x200d) {
      let left = prev;
      if (left === String.fromCodePoint(0xfe0f) || EMOJI_MODIFIER.test(left)) left = charBefore(line, i - left.length);
      if (EXT_PICT.test(left) && EXT_PICT.test(charAt(line, end))) continue;
    } else if (cp === 0xfe0e || cp === 0xfe0f) {
      const single = !isSelector(charAt(line, end));
      if (single && (EMOJI_BASE.test(prev) || CJK_IDEOGRAPH.test(prev))) continue;
      if (cp === 0xfe0f && charAt(line, end) === String.fromCodePoint(0x20e3) && KEYCAP_BASE.test(prev)) continue; // keycap: [0-9#*] + FE0F + 20E3
    } else if (cp >= 0xe0020 && cp <= 0xe007e && prev === BLACK_FLAG) {
      const run = FLAG_TAG_RUNS.find((r) => line.startsWith(r, i));
      if (run) { skipUntil = i + run.length; continue; }
    }
    total++;
    if (out.length < MAX_HIDDEN_PER_LINE) {
      out.push(`hidden character U+${hexOf(cp).padStart(4, "0")} (${hiddenName(cp)}) at column ${[...line.slice(0, i)].length + 1}`);
    }
  }
  if (total > out.length) out.push(`hidden character … and ${total - out.length} more hidden characters on this line`);
  return out;
}

/**
 * Hidden-character findings of a whole text, one pass: the text is searched for a hidden character first and only
 * the lines that hold one are cut out and analysed (no record per line). Returns [{ line, finding }] with 1-based
 * line numbers (lines end at LF; a CR before it is not part of the line).
 */
const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);
function hiddenCharsInText(text) {
  const out = [];
  let lineNo = 1; // number of the line that starts at `pos`
  let pos = 0;
  let doneUntil = 0; // everything before this index is already analysed
  const re = new RegExp(HIDDEN_CHARS.source, "gu");
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index < doneUntil) continue;
    const start = text.lastIndexOf(LF, m.index - 1) + 1;
    let end = text.indexOf(LF, m.index);
    if (end === -1) end = text.length;
    for (let nl = text.indexOf(LF, pos); nl !== -1 && nl < start; nl = text.indexOf(LF, nl + 1)) lineNo++;
    pos = start;
    let line = text.slice(start, end);
    if (line.endsWith(CR)) line = line.slice(0, -1);
    for (const finding of hiddenChars(line)) out.push({ line: lineNo, finding });
    doneUntil = end + 1;
    re.lastIndex = Math.max(re.lastIndex, doneUntil);
  }
  return out;
}

// `termsToo` false: only the hidden-character check (the public denylist example files hold the very terms
// the denylist checks look for, but must not hide invisible text).
function scanLine(line, where, termsToo = true, hiddenToo = true) {
  if (hiddenToo) for (const h of hiddenChars(line)) findings.push(`${h} — ${where}`);
  if (termsToo) scanTerms(line, where);
}

function scanTerms(line, where, regexToo = true) {
  const lower = line.toLowerCase();
  for (const lit of deny.literals) if (lower.includes(lit)) findings.push(`personal/company term "${lit}" — ${where}`);
  if (!regexToo) return;
  for (const re of deny.patterns) if (re.test(line)) findings.push(`denylist pattern /${re.source}/ — ${where}`);
  // Check EVERY occurrence: a dummy earlier on the line must not hide a real
  // token after it.
  for (const re of SECRET_PATTERNS) {
    const all = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
    if ([...line.matchAll(all)].some((m) => !isDummySecret(m[0]))) findings.push(`secret-shaped value /${re.source}/ — ${where}`);
  }
}

// Extra readings of an ambiguous blob: only the hidden-character check, naming the reading.
function scanReadings(readings, label) {
  for (const r of readings ?? []) for (const h of hiddenCharsInText(r.text)) findings.push(`${h.finding} — ${label}:${h.line} (as ${r.name})`);
}

// An auxiliary reading (`alt`) of a big file: the hidden check runs single-pass; the term checks run line by line exactly
// like the main reading (a regex sees one line, never the whole text, so "(?<!\s)" and "^" mean what they mean on main and
// "\s" cannot cross a newline), streaming the lines without storing records. `regexToo` false (a reading main never scanned):
// only the denylist LITERALS run, and they run over the whole text at once to find the lines worth a look.
function literalLines(text) {
  const lines = new Set();
  const lower = text.toLowerCase();
  const lineEnd = (src, i) => { const e = src.indexOf(LF, i); return e === -1 ? src.length : e; };
  for (const lit of deny.literals) {
    if (!lit) continue;
    let pos = 0;
    let n = 1;
    for (let i = lower.indexOf(lit); i !== -1; i = lower.indexOf(lit, lineEnd(lower, i) + 1)) {
      for (let nl = lower.indexOf(LF, pos); nl !== -1 && nl < i; nl = lower.indexOf(LF, pos)) { n++; pos = nl + 1; }
      lines.add(n);
      if (lineEnd(lower, i) >= lower.length) break;
    }
  }
  return lines;
}
function scanLinesLazy(text, label, termsToo = true, regexToo = true) {
  const at = typeof label === "function" ? label : (n) => `${label}:${n}`;
  for (const h of hiddenCharsInText(text)) findings.push(`${h.finding} — ${at(h.line)}`);
  if (!termsToo) return;
  const wanted = regexToo ? null : [...literalLines(text)].sort((x, y) => x - y);
  let k = 0;
  let n = 0;
  for (let pos = 0; pos <= text.length && (wanted === null || k < wanted.length); ) {
    let end = text.indexOf(LF, pos);
    if (end === -1) end = text.length;
    n++;
    if (wanted === null || n === wanted[k]) {
      if (wanted !== null) k++;
      let line = text.slice(pos, end);
      if (line.endsWith(CR)) line = line.slice(0, -1);
      scanTerms(line, at(n), regexToo);
    }
    pos = end + 1;
  }
}

function scanText(text, label) {
  text.split(/\r?\n/).forEach((line, i) => scanLine(line, `${label}:${i + 1}`));
}

function scanIdentity() {
  for (const v of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
    // Drop the trailing "<timestamp> <tz>" so only name + email are checked.
    const ident = git("var", v).replace(/\r?\n$/, "").replace(/\s+\d+\s+[+-]\d{4}$/, "");
    const where = v.toLowerCase().replace(/_/g, " ");
    scanLine(ident, where, false); // hidden characters on the untrimmed text (a leading BOM stays visible)
    // Terms on the text trimmed at both ends (String.trim strips whitespace and NBSP), so "^Name" patterns still match.
    scanTerms(ident.trim(), where);
  }
}

function scanStaged() {
  const added = [];
  parseAddedLines(git("diff", "--cached", ...DIFF_OPTS, "--diff-filter=ACMR"), added, "");
  // Files whose bytes are not plain UTF-8 (UTF-16/32, Latin-1, NULs) or that
  // git shows as binary are read whole from the index and decoded instead.
  const blobs = changedBlobRecords(
    git("diff", "--cached", ...RAW_OPTS, "--diff-filter=ACMR"),
    git("diff", "--cached", ...NUMSTAT_OPTS, "--diff-filter=ACMR"),
    "",
  );
  for (const a of added) if (!blobs.wholeKeys.has(`\0${a.file}`)) scanLine(a.text, a.label, !SKIP_FILES.has(a.file), !blobs.plainKeys.has(`\0${a.file}`));
  for (const r of blobs.records) scanLine(r.text, r.label, !r.hiddenOnly && !SKIP_FILES.has(r.file));
  scanIdentity();
}

function scanMessageFile(path) {
  // Scan EVERY line, "#" lines included: whether git strips them depends on the
  // cleanup mode (`-m` and `--cleanup=verbatim` keep them), so fail toward
  // checking. Git's own comment template carries no personal terms.
  const buf = readFileSync(path);
  const { text: decoded, alt, readings } = decodeBlob(buf) ?? { text: buf.toString("utf8") };
  // A message never gets the byte-order-mark allowance (--range refuses it too): keep a leading UTF-8 BOM as U+FEFF.
  const text = startsWith(buf, 0xef, 0xbb, 0xbf) ? String.fromCodePoint(0xfeff) + decoded : decoded;
  scanText(text, "commit message");
  if (alt) scanLinesLazy(alt, "commit message");
  scanReadings(readings, "commit message");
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
    const text = body.join("\n").replace(/\n+$/, ""); // a message never gets the BOM allowance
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
    // Walk by code point, not UTF-16 unit: an emoji is a surrogate pair, and
    // encoding each half alone would turn it into two U+FFFD.
    for (let i = 0; i < s.length; ) {
      if (s[i] !== "\\") {
        const ch = String.fromCodePoint(s.codePointAt(i));
        bytes.push(...Buffer.from(ch, "utf8"));
        i += ch.length;
        continue;
      }
      const oct = s.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(oct)) { bytes.push(parseInt(oct, 8)); i += 4; }
      else { bytes.push(esc[s[i + 1]] ?? s.charCodeAt(i + 1)); i += 2; }
    }
    p = Buffer.from(bytes).toString("utf8");
  }
  return p.replace(/^b\//, "");
}

// A file name as shown in labels and in the headers sent to a provider:
// control characters (terminal escapes, newlines that would forge an
// unnumbered line) become "?", and hidden characters (the set the check
// refuses) become visible escapes such as backslash-u-202E. A name that holds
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
  return name.replace(HIDDEN_CHARS, (ch) => visibleEscape(ch.codePointAt(0))).replace(/[\x00-\x1f\x7f-\x9f]/g, "?");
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

// Parses -p output into { text, label, file, sha } records. `fixedSha` is the
// commit for output that has no marker lines ("" for the index).
function parseAddedLines(out, added, fixedSha) {
  let sha = fixedSha ?? "";
  let file = null;
  let lineNo = 0;
  let inHunk = false;
  for (const line of out.split("\n")) {
    const m = fixedSha !== undefined ? null : line.match(MARK_LINE);
    if (m) { sha = m[1]; file = null; inHunk = false; continue; }
    if (line.startsWith("diff --git ")) { inHunk = false; file = null; continue; }
    if (!inHunk && line.startsWith("+++ ")) { file = line === "+++ /dev/null" ? null : headerPath(line.slice(4)); continue; }
    const hunk = line.match(/^@@@* -\d+(?:,\d+)? (?:-\d+(?:,\d+)? )*\+(\d+)/);
    if (hunk) { inHunk = true; lineNo = Number(hunk[1]); continue; }
    // Inside a hunk every "+" line is added content — including one that
    // itself begins with "++".
    if (!inHunk || !file || !line.startsWith("+")) continue;
    const text = line.slice(1).replace(/\r$/, "");
    added.push({ text: lineNo === 1 ? stripBom(text) : text, label: `${safeName(file)}:${lineNo}${sha ? ` (${sha.slice(0, 8)})` : ""}`, file, sha });
    lineNo++;
  }
}

// Every line ADDED by the outgoing commits, as { text, label, file, sha }. A
// two-parent merge contributes what it adds beyond git's own automatic merge
// (conflict resolutions, hand edits) via --diff-merges=remerge (git 2.36+);
// remerge produces nothing for an octopus merge (3+ parents), so those are
// diffed against their first parent instead. Files whose bytes are not plain
// UTF-8, or that git shows as binary, are replaced by their decoded whole
// new version (see changedBlobRecords).
function rangeAddedLines(revArgs) {
  const base = ["log", ...LOG_OPTS, "--root", ...DIFF_OPTS, `--format=${MARK}%H`];
  let out;
  try {
    out = git(...base, "--diff-merges=remerge", ...revArgs);
  } catch {
    out = git(...base, "--no-merges", ...revArgs); // older git: merge-only edits are not seen
  }
  const added = [];
  parseAddedLines(out, added);
  for (const sha of git("rev-list", "--min-parents=3", ...revArgs).split("\n").filter(Boolean)) {
    parseAddedLines(git("diff", ...DIFF_OPTS, `${sha}^1`, sha), added, sha);
  }
  const listing = ["log", ...LOG_OPTS, "--root", "--diff-merges=first-parent", `--format=${MARK}%H`];
  const blobs = changedBlobRecords(git(...listing, ...RAW_OPTS, ...revArgs), git(...listing, ...NUMSTAT_OPTS, ...revArgs));
  // noHidden: the hidden-character check of a plain text file covers its WHOLE new content (hiddenOnly records), so its added lines skip it.
  const lines = added.filter((a) => !blobs.wholeKeys.has(`${a.sha}\0${a.file}`)).map((a) => (blobs.plainKeys.has(`${a.sha}\0${a.file}`) ? { ...a, noHidden: true } : a));
  return [...lines, ...blobs.records];
}

// The bytes of every changed file decide how it is read, not git's text/binary
// judgment (a .gitattributes "diff" makes git diff UTF-16 as text, full of
// NULs; "-diff" hides any file's lines). A file is read WHOLE from git and
// decoded (decodeBlob) when git shows it as binary or its new version is not
// plain UTF-8; EVERY line of it is then checked (the semantic layer still
// takes only prose, per rangeDiff). Content that stays binary is skipped
// (images and the like) — except where text is expected (documentation
// extensions, extensionless names, anything under .github/), which is
// refused rather than passed unseen. So is such a file over BLOB_LIMIT.
const RAW_OPTS = ["--raw", "-z", "--no-abbrev", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv"];
const NUMSTAT_OPTS = ["--numstat", "-z", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv"];
const MUST_BE_TEXT = /\.(?:md|mdx|markdown|txt|rst|adoc|html?)$|(?:^|\/)[^/.]+$|^\.github\//i;
const BLOB_LIMIT = 32 << 20;

// "<marker><sha>" header tokens (log only), then per file ":<modes> <old> <new> <status>" + path.
function parseRaw(out, defaultSha) {
  const files = [];
  const tokens = out.split("\0");
  let sha = defaultSha;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i].replace(/^\n/, "");
    const m = t.match(MARK_LINE);
    if (m) { sha = m[1]; continue; }
    const r = t.match(/^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/);
    if (!r) continue;
    const path = tokens[++i] ?? "";
    const [, , newMode, , blob, status] = r;
    if (status === "D" || /^0+$/.test(blob) || newMode === "160000" || !path) continue; // deleted, submodule
    files.push({ sha, path, blob, mode: newMode });
  }
  return files;
}

function parseNumstatBinary(out, defaultSha) {
  const binary = new Set();
  let sha = defaultSha;
  for (const tok of out.split("\0")) {
    const t = tok.replace(/^\n/, "");
    const m = t.match(MARK_LINE);
    if (m) { sha = m[1]; continue; }
    const st = t.match(/^-\t-\t([\s\S]+)$/);
    if (st) binary.add(`${sha}\0${st[1]}`);
  }
  return binary;
}

// Reads many blobs with ONE `git cat-file --batch` (by object id, so no path
// ever goes through the line-based protocol). Returns Map<id, Buffer>.
function readBlobs(ids, sizes) {
  const out = new Map();
  const unique = [...new Set(ids)];
  if (!unique.length) return out;
  const total = unique.reduce((n, id) => n + (sizes.get(id) ?? 0) + 128, 0);
  const buf = gitBuf(["cat-file", "--batch"], { input: unique.join("\n") + "\n", maxBuffer: total + (1 << 20) });
  let p = 0;
  while (p < buf.length) {
    const nl = buf.indexOf(10, p);
    if (nl === -1) break;
    const [id, type, size] = buf.subarray(p, nl).toString().split(" ");
    p = nl + 1;
    if (type === "missing" || size === undefined) continue;
    const n = Number(size);
    out.set(id, buf.subarray(p, p + n));
    p += n + 1;
  }
  return out;
}

function changedBlobRecords(rawOut, numstatOut, defaultSha = "") {
  const files = parseRaw(rawOut, defaultSha);
  const binary = parseNumstatBinary(numstatOut, defaultSha);
  // Sizes first, so one huge file cannot exhaust memory.
  const sizes = new Map();
  if (files.length) {
    const ids = [...new Set(files.map((f) => f.blob))];
    for (const line of gitBuf(["cat-file", "--batch-check"], { input: ids.join("\n") + "\n" }).toString().split("\n")) {
      const [id, type, size] = line.split(" ");
      if (type === "blob") sizes.set(id, Number(size));
    }
  }
  const small = files.filter((f) => (sizes.get(f.blob) ?? 0) <= BLOB_LIMIT);
  const blobs = readBlobs(small.map((f) => f.blob), sizes);
  const records = [];
  const wholeKeys = new Set();
  const plainKeys = new Set(); // plain text files: the whole new content is checked for hidden characters
  for (const f of files) {
    const key = `${f.sha}\0${f.path}`;
    const short = f.sha ? f.sha.slice(0, 8) : "";
    const where = `${safeName(f.path)}${short ? ` (${short})` : ""}`;
    const buf = blobs.get(f.blob);
    if (!buf) {
      if (sizes.has(f.blob) && binary.has(key) && MUST_BE_TEXT.test(f.path)) findings.push(`could not inspect text of ${where} — over ${BLOB_LIMIT >> 20} MB and git treats it as binary`);
      continue; // over the limit: git's own diff (if text) was still checked
    }
    // A symlink's content is a target path: no byte-order-mark allowance. A regular file may start with ONE.
    const symlink = f.mode === "120000";
    const label = (n) => `${safeName(f.path)}:${n}${short ? ` (${short})` : ""}`;
    if (!binary.has(key) && isPlainUtf8(buf)) {
      // Whole new content, not only the added lines: a hidden character on an unchanged line of an edited file is refused too
      // (the tree is kept clean). The diff's added lines still get the term checks.
      plainKeys.add(key);
      let whole = UTF8_STRICT.decode(buf); // ignoreBOM: a leading U+FEFF is kept
      if (!symlink && whole.charCodeAt(0) === 0xfeff) whole = whole.slice(1);
      for (const h of hiddenCharsInText(whole)) findings.push(`${h.finding} — ${label(h.line)}`);
      continue;
    }
    wholeKeys.add(key);
    const d = decodeBlob(buf, textLike(f.path, buf), isCodePath(f.path), isTextPath(f.path));
    if (!d) {
      if (MUST_BE_TEXT.test(f.path)) findings.push(`could not inspect text of ${where} — it is neither UTF-8, UTF-16/32 nor Latin-1 text`);
      continue; // genuinely binary (an image, an archive): nothing to read
    }
    const tag = `${short ? `${short}, ` : ""}whole file`;
    if (symlink && startsWith(buf, 0xef, 0xbb, 0xbf)) d.text = String.fromCodePoint(0xfeff) + d.text;
    d.text.split(/\r?\n/).forEach((line, n) => records.push({ text: line, label: `${safeName(f.path)}:${n + 1} (${tag})`, file: f.path, sha: f.sha }));
    // Auxiliary readings: one single-pass hidden-character check each, findings only for lines with hits (never a record per line).
    for (const r of d.readings ?? []) for (const h of hiddenCharsInText(r.text)) findings.push(`${h.finding} — ${safeName(f.path)}:${h.line} (${tag}, as ${r.name})`);
    if (d.alt) scanLinesLazy(d.alt, (n) => `${safeName(f.path)}:${n} (${tag}, as UTF-8)`, !SKIP_FILES.has(f.path), d.altRegex);
  }
  return { records, wholeKeys, plainKeys };
}


// Every path the outgoing commits touch (added, changed, renamed — including
// a rename or an empty file with no added line). With -z each name ends in a
// NUL and is never quoted; a commit header is a token that is exactly the
// per-run marker plus a hash, which no name can be. Merges list what they
// bring in relative to their first parent.
function rangeFileNames(revArgs) {
  const out = git("log", ...LOG_OPTS, "--root", "--diff-merges=first-parent", "--name-only", "--diff-filter=d", "-z", "--no-ext-diff", "--no-textconv", `--format=${MARK}%h`, ...revArgs);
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
  const usable = added.filter((a) => !a.keywordOnly && !SKIP_FILES.has(a.file) && !NEVER_SEMANTIC.test(a.file));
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
    // so everything reachable is scanned (conservative). An update (including a
    // force-push after a rebase onto a newer main) also excludes history already
    // on THIS remote: those commits are public already, and re-checking them
    // would block every branch rebased past an old commit a newer rule flags.
    "pre-push": [
      `z=0000000000000000000000000000000000000000`,
      `remote="$1"`,
      `while read lref lsha rref rsha; do`,
      `  [ "$lsha" = "$z" ] && continue`,
      `  if [ "$rsha" = "$z" ]; then node scripts/pii-guard.mjs --range "$lsha" --not --remotes="$remote" || exit 1`,
      `  else node scripts/pii-guard.mjs --range "$rsha..$lsha" --not --remotes="$remote" || exit 1; fi`,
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
  const { text, alt, altRegex, readings } = readTextFile(arg);
  const shown = safeName(arg);
  scanText(text, shown);
  if (alt) scanLinesLazy(alt, shown, true, altRegex);
  scanReadings(readings, shown);
  semanticInput = () => toRecords(text, shown);
}
else if (mode === "--range" && arg) {
  const messages = scanRange([arg, ...rest]);
  // The keyword layer also checks every added line of the outgoing commits:
  // cherry-pick, rebase, `git am` and --no-verify all bypass pre-commit, and
  // the semantic layer below must never be sent a line the keyword layer
  // has not seen.
  const added = rangeAddedLines([arg, ...rest]);
  for (const a of added) scanLine(a.text, a.label, !a.hiddenOnly && !SKIP_FILES.has(a.file), !a.noHidden);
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
  if (findings.some((f) => f.startsWith("hidden character"))) console.error("[pii-guard] Hidden characters: remove them, or write them as escapes (e.g. \\uFEFF) so a reviewer can see them.");
  if (findings.some((f) => !f.startsWith("hidden character"))) console.error("[pii-guard] Remove the term (use a neutral placeholder) or, for a genuine false positive, tighten the denylist.");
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
