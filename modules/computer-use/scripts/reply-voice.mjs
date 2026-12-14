// computer-use — reply-voice composition + transcript-turn parsing. PURE logic (no fs/process/env) so the unit
// tests (test-reply-voice.mjs) can drive it directly; speak-reply-hook.mjs owns the I/O around it.
//
// WHY a composer instead of "first 3 sentences": reading only the lead of a long structured reply sounds like the
// agent is still working ("is it still searching?" — owner report 2026-07-14). The reply's own structure is the
// segmentation contract — first paragraph = conclusion, headings = sections, closing paragraph = the ask — so the
// composer extracts CONCLUSION → OUTLINE (section titles + one sentence each) → QUESTION and fills a per-instance
// spoken-time budget (seconds → chars via the calibrated speech rate). One knob, graceful degradation: a small
// budget naturally collapses to conclusion+question; a large one approaches a full outline.

import { Lexer } from 'marked';
import { redactOpaqueTokens } from './speech-safety.mjs';

// ── speech-rate calibration ──
// supertonic: measured on the shipped Supertonic model (ko, speed 1.0) by rendering a 167-char Korean sample
// to WAV via `speak-supertonic.mjs --to-wav` and dividing chars by audio duration (2026-07-14: 167 chars /
// 26.4s ≈ 6.3). Effective rate scales linearly with the session's `speed` multiplier (the model divides
// durations by it). fallback: the built-in Windows voice, unmeasured — a nearby figure; erring low reads less.
export const CHARS_PER_SEC = { supertonic: 6.3, fallback: 5.5 };

export function budgetChars(budgetSeconds, engine, speed) {
  const rate = (engine === 'supertonic' ? CHARS_PER_SEC.supertonic : CHARS_PER_SEC.fallback)
    * (Number(speed) > 0 ? Number(speed) : 1.0);
  // Floor at 240 so no budget setting ever reads LESS than the old 3-sentence lead did.
  return Math.max(240, Math.round((Number(budgetSeconds) > 0 ? Number(budgetSeconds) : 35) * rate));
}

// ── pronunciation lexicon ──
// Latin-script terms left in Korean prose get read with native-English phonology by the TTS ("혀 굴린 발음" —
// owner complaint ×5, failure ledger tts-unfriendly-spoken-copy, ladder PROMOTE → this deterministic guard,
// approved 2026-07-14). Right before speaking, known terms are swapped for their Hangul readings. The default
// set covers the repeat offenders in agent replies; instances extend/override via computer-use.config.json →
// replyVoice.lexicon ({"term": "한글 읽기"}; "" removes a default so the original pronunciation is kept).
// NOTE "vortex" is deliberately ABSENT: the owner pinned its English pronunciation (memory 2026-06).
// Keys are matched case-insensitively on whole Latin runs (no match inside a longer word), longest key first.
export const DEFAULT_LEXICON = {
  'computer-use': '컴퓨터 유즈',
  'claude code': '클로드 코드',
  'vs code': '브이에스 코드',
  'gitea': '깃티',
  'github': '깃허브',
  'claude': '클로드',
  'codex': '코덱스',
  'commit': '커밋',
  'push': '푸시',
  'hook': '훅',
  'git': '깃',
  'node': '노드',
  'npm': '엔피엠',
  'json': '제이슨',
  'mcp': '엠시피',
  'cli': '씨엘아이',
  'api': '에이피아이',
  'sdk': '에스디케이',
  'config': '컨피그',
  'ontos': '온토스',
  'base': '베이스',
  'package-lock': '패키지락',
  'package': '패키지',
  'worklog': '워크로그',
  'changelog': '체인지로그',
  'readme': '리드미',
  'supertonic': '수퍼토닉',
};

export function mergeLexicon(userLexicon) {
  const merged = { ...DEFAULT_LEXICON };
  for (const [k, v] of Object.entries(userLexicon || {})) {
    if (typeof k !== 'string' || !k.trim()) continue;
    const key = k.trim().toLowerCase();
    if (typeof v === 'string' && v !== '') merged[key] = v;
    else delete merged[key];   // "" / null = opt a default back out to the original pronunciation
  }
  return merged;
}

// SINGLE-pass replacement over one alternation of every term (longest first): a reading is never itself
// re-matched by a later entry (Codex catch — a user reading that contains Latin text would otherwise cascade),
// and the function-form replacement means readings can never be mangled as $-patterns.
export function applyLexicon(text, lexicon) {
  const s = String(text || '');
  const entries = Object.entries(lexicon || {})
    .filter(([k, v]) => k && typeof v === 'string' && v !== '')
    .sort((a, b) => b[0].length - a[0].length);   // longest first: "claude code" wins over "claude"
  if (!entries.length) return s;
  const byKey = new Map(entries.map(([k, v]) => [k.toLowerCase(), v]));
  const alternation = entries.map(([k]) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  let re;
  try { re = new RegExp(`(?<![A-Za-z0-9])(?:${alternation})(?![A-Za-z0-9])`, 'gi'); } catch { return s; }
  return s.replace(re, (m) => byKey.get(m.toLowerCase()) ?? m);
}

// Inline code: a short, speakable name (a command, tool, package or file name such as `deploy-tool`,
// `--parallel 2`, `reply-voice.mjs`) is read as its text — dropping it left holes in the spoken sentence
// ("…, 확장, …"). Anything else inside backticks (paths, expressions, key=value, long snippets) stays
// unreadable aloud and is dropped as before. Leading option dashes are not voiced.
// Only NAME-shaped code is voiced (allow-list, not a secret detector: the spoken line reaches the TTS
// process and the speakers, and a short password, PIN or one-time code must never be read). Split on
// . _ + - and spaces; every piece must be one of:
//   a word: all lower-case, Capitalized, or Hangul (up to 15); Latin words of 4+ letters need a vowel,
//           so random-letter tokens (qZmvXkRpTs, XQMP) are not words;
//   an acronym: up to 3 upper-case letters (GPU, API, PR);
//   a short lower-case letter+digit mix of up to 5 characters (gb10, x64, mp3, 7z);
//   a number of up to 3 digits (node-24, parallel 2), never on its own.
// So deploy-tool, reply-voice.mjs, node-24 and 7z are read, while 482731, "PIN 0427", A7K3-XQMP,
// qZmvXkRpTs, 2f7a9c4e8b1d6a3 and bare version numbers are dropped. Underscores are read as spaces
// (later markup stripping would otherwise glue build_cache into "buildcache"), and periods that could
// end the sentence (trailing, or followed by a space after that) are dropped.
// All-capital words are NOT words in general (KQTMEBZ, MAVE-ROTA could be secrets); only the document
// names that are conventionally written in capitals are.
const SPEAKABLE_CODE = /^[A-Za-z0-9가-힣][A-Za-z0-9가-힣._+-]*(?: [A-Za-z0-9가-힣][A-Za-z0-9가-힣._+-]*){0,2}$/;
const CAPS_NAMES = new Set(['README', 'CHANGELOG', 'LICENSE', 'MEMORY', 'AGENTS', 'CLAUDE', 'GEMINI', 'TODO', 'NOTICE', 'CONTRIBUTING', 'SECURITY', 'INDEX']);
const isWord = (p) => p.length <= 15 && (/^[가-힣]+$/.test(p) || CAPS_NAMES.has(p)
  || ((/^[a-z]+$/.test(p) || /^[A-Z][a-z]+$/.test(p)) && (p.length < 4 || /[aeiouy]/i.test(p))));
const isAcronym = (p) => /^[A-Z]{1,3}$/.test(p);
const isMix = (p) => /^[a-z0-9]{1,5}$/.test(p) && /[a-z]/.test(p) && /\d/.test(p);
const isNum = (p) => /^\d{1,3}$/.test(p);
// One judgement of "readable piece" for whole names and for pieces alike (readable() below), so a hex
// fragment is masked whichever path a name takes (review round 6: "run-e89b.csv" was read whole).
function nameShaped(t) {
  const pieces = t.split(/[\s._+-]+/).filter(Boolean);
  return pieces.length > 0 && pieces.every((p) => readable(p) || isNum(p))
    && pieces.some((p) => !isNum(p));
}
function nameCode(raw) {
  if (raw.length > 32) return '';                       // length is checked before any trimming of dashes/dots
  const t = raw.replace(/^-{1,2}(?=[A-Za-z])/, '').replace(/\.+$/, '');
  if (!SPEAKABLE_CODE.test(t) || !nameShaped(t)) return '';
  return t.replace(/_/g, ' ').replace(/\.+\s+/g, ' ').replace(/\s+/g, ' ').trim();   // runs of dots before a space too (archive.._v2)
}

// A dropped code left a hole in the sentence ("커밋 cfbd50c7로" was heard as "커밋 로"). Policy (owner
// decision 2026-12-08): READ what reads as words, mask only random-looking pieces. The voice goes to the
// user's own speakers, and a user who finds that risky turns the voice off; what is still never voiced is a
// random-looking piece (the shape of a key or token).
//   hex id (commit, hash; any case)   -> "번호"
//   URL (scheme:, //host, host.tld/)  -> "주소"
//   anything with / or \              -> the readable word pieces of its segments (all segments when there are
//                                        at most two — owner/repo, dir/, branch/name — else the last one), with
//                                        long digit runs and random-looking pieces left out; "경로" when an
//                                        anchored path has no readable piece left
//   other code                        -> its readable pieces when it has some, else nothing
// A readable piece: a word (lower-case, Capitalized, Hangul, a conventional all-caps document name), an
// acronym of up to 3 capitals, a word with a 1-2 digit suffix (Incept5, Qwen4), a short letter+digit mix
// (gb10), or a number of up to 3 digits next to a word.
// A digit is required (letters-only "faacaae" stays a would-be name, as before); digits-only ids count too.
const HEX_ID = /^(?=[0-9a-f]*\d)[0-9a-f]{7,128}$/i;  // short commit id … SHA-512
const DRIVE = /^[A-Za-z]:[\\/](?![\\/])/;            // C:\x or C:/x — one separator only
const ANCHOR = /^(?:[A-Za-z]:|~|\.{1,2})?[\\/]/;      // C:\  C:/  /  \  ~/  ./  ../
function urlLike(raw) {
  if (DRIVE.test(raw)) return false;
  // scheme: followed directly by // or a host (https://x, https:x.example/...), not a header (X-Id: 123)
  if (/^[a-z][a-z0-9+.-]*:(?:[\\/]{2}|[\p{L}\p{N}-]+\.\p{L})/iu.test(raw) || /^[\\/]{2}/.test(raw)) return true;
  // host/... : a first segment with a dot whose last label has a letter (example.com/, example.com./,
  // docs.한국/, localhost.dev:8080/). Not a dot-file (.agent/).
  const host = raw.split(/[\\/]/)[0];
  if (!host.includes('.') || host.startsWith('.') || !/^[\p{L}\p{N}.-]+(?::\d+)?$/u.test(host)) return false;
  const labels = host.replace(/:\d+$/, '').split('.').filter(Boolean);
  return labels.length >= 2 && /\p{L}/u.test(labels[labels.length - 1]);
}
const isSuffixed = (p) => p.length <= 15 && /^[A-Za-z][a-z]+\d{1,2}$/.test(p) && /[aeiouy]/i.test(p);
// A piece made only of hex digits (with a digit) is an id fragment — a UUID part, a hash prefix
// (cafebabe12, e89b, 42d3) — and is masked like the whole id would be.
const isHexPiece = (p) => p.length >= 4 && /^[0-9a-f]+$/i.test(p) && /\d/.test(p);
const readable = (p) => !isHexPiece(p) && (isWord(p) || isAcronym(p) || isSuffixed(p) || isMix(p));
// The readable pieces of one name ("pre-merge-20261208-202748" -> "pre merge"). The part after the first dot
// counts only when the part before it reads too, so "20261208-130323.out.h" does not become "out h".
function namePieces(seg) {
  if (UUID.test(seg)) return '';                      // a name holding a UUID: no piece of it is read
  const whole = nameCode(seg.replace(/^[._]+/, ''));
  if (whole) return whole;
  const stem = seg.replace(/^[._]+/, '').split('.')[0];
  const pieces = stem.split(/[\s_+-]+/).filter(Boolean);
  const kept = pieces.filter((p) => readable(p) || isNum(p));
  return kept.some(readable) ? kept.join(' ') : '';
}
function readPieces(raw) {
  // Pieces are read only from names and paths. An expression or a command (in_flight=0, a.b(c), npm i x,
  // "PIN 0427") is not split into words: it is dropped as before.
  if (!/[\\/]/.test(raw) && !/^[\p{L}\p{N}._-]+$/u.test(raw)) return '';
  const anchored = ANCHOR.test(raw);
  if (/\s/.test(raw) && !anchored) return '';          // spaces only inside an anchored path (C:\Program Files\...)
  const segs = raw.replace(/^(?:[A-Za-z]:|~|\.{1,2})(?=[\\/])/, '').split(/[\\/]+/).filter(Boolean);
  if (!segs.length) return '';
  const pick = segs.length <= 2 ? segs : segs.slice(-1);
  const said = pick.map(namePieces).filter(Boolean).join(' ');
  if (said) return said;
  return /[\\/]/.test(raw) && anchored ? '경로' : '';
}

// A UUID is an id as a whole: its letters-only groups (eabc, beef) must not pass as words (review round 7).
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function speakableCode(code) {
  const raw = String(code || '').trim();
  if (new RegExp(`^${UUID.source}$`, 'i').test(raw)) return '번호';
  const name = nameCode(raw);
  if (name) return name;
  if (HEX_ID.test(raw)) return '번호';
  if (/^[A-Za-z]:[\\/]{2}/.test(raw)) return '경로';  // x://… could be a scheme or a drive
  if (urlLike(raw)) return '주소';
  return readPieces(raw);
}

// Markdown structure comes from `marked` (the same CommonMark/GFM parsing a screen renderer does), not from
// hand-written regexes: four review rounds of hand parsing kept opening holes where one rule undid another
// (a backtick inside a link target, a fence in a quote, an escaped backtick, a reference definition...).
// What marked calls code is code; what it calls a link target is never read. On top of marked, two
// deliberately conservative rules: a LITERAL backtick left in text (an unpaired one marked shows as-is)
// silences the rest of its paragraph, and a reply over the length cap is cut at a blank line, never inside
// a paragraph — so a span cut in half can never be read as plain text.
//   codespan       -> speakableCode (a short name, a stand-in such as "번호"/"주소"/"경로", or nothing)
//   link           -> its text; a bare/auto link whose text is the URL -> "주소"; the target never
//   image          -> its alt text
//   html, def, code, table, hr -> nothing
const MAX_MD_CHARS = 24000;
const MAX_BRACKETS = 400;
function capMarkdown(md) {
  const s = String(md || '');
  if (s.length <= MAX_MD_CHARS) return s;
  // The last blank line before the cap — CRLF and whitespace-only lines count as blank too.
  let cut = -1;
  for (const m of s.slice(0, MAX_MD_CHARS).matchAll(/\n[ \t]*\r?\n/g)) cut = m.index;
  return cut > 0 ? s.slice(0, cut) : '';
}

// Render inline tokens to lines of parts; each part is { text, strong } so a line made of one bold run can
// be recognised as a section title AFTER code has been resolved (a line "`x` **완료?**" is not a title).
// Returns { lines, cut }: cut=true when a literal backtick ended the text early.
// Tags whose body the screen shows as code or does not show at all: read nothing until the outermost one
// closes. Only the OUTERMOST tag ends the silence (an inner <kbd> closing must not), same-name nesting is
// counted, an opening tag is recognised by its name alone (an attribute may hold ">"), and the silence
// carries ACROSS blocks (html: one object shared by every block of a reply) — "<figure><pre>" + blank line
// + code + blank line + "</pre></figure>" is split into several blocks by markdown (review round 7).
const SILENT_TAG = /<(\/?)(pre|code|kbd|samp|tt|var|script|style|textarea|template|noscript)(?![\w-])[^>]*>?/gi;
function trackTags(text, html) {
  for (const m of String(text).replace(/<!--[\s\S]*?(?:-->|$)/g, ' ').matchAll(SILENT_TAG)) {   // not in comments
    const name = m[2].toLowerCase();
    if (!m[1]) {
      if (!html.skip) { html.skip = name; html.depth = 1; } else if (name === html.skip) html.depth++;
    } else if (name === html.skip && --html.depth === 0) html.skip = null;
  }
}
const newHtml = () => ({ skip: null, depth: 0 });

function renderInline(tokens, state = { lines: [[]], cut: false, html: newHtml() }, strong = false) {
  // `other` marks a part that came from something other than plain text (code, a link): even when it
  // reads as nothing, its line is not a bold-only title line.
  const push = (text, other = false) => {
    const parts = String(text).split('\n');
    parts.forEach((p, i) => {
      if (i > 0) state.lines.push([]);
      if (p) state.lines[state.lines.length - 1].push({ text: p, strong, other });
    });
  };
  for (const t of tokens || []) {
    if (state.cut) break;
    if (t.type === 'html') { trackTags(t.text, state.html); continue; }
    if (state.html.skip) continue;
    switch (t.type) {
      case 'text':
        if (t.tokens) { renderInline(t.tokens, state, strong); break; }
        // A literal backtick or a "~~~" left in TEXT means markdown did not see code where the screen may
        // (an unpaired span, a fence swallowed into a list item): read nothing after it.
        // ("~~~" only at a line start, where a fence could be: "좋아요~~~ 다음…" is decoration.)
        {
          const fence = /(?:^|\n)[ \t>]*~~~/.exec(t.text);
          const at = [t.text.indexOf('`'), fence ? fence.index : -1].filter((i) => i >= 0);
          if (at.length) { push(t.text.slice(0, Math.min(...at))); state.cut = true; break; }
        }
        push(t.text);
        break;
      case 'escape': push(t.text); break;
      case 'codespan': {
        // Mask on the RAW code first: speakableCode rewrites characters (`_` → space) and would split a key into
        // short, innocent-looking pieces that the block-level mask can no longer see (PR #33 r2).
        const code = t.text.replace(/\s+/g, ' ');
        push(redactOpaqueTokens(code) !== code ? ' [가림] ' : ` ${speakableCode(code)} `, true);
        break;
      }
      case 'link': {
        const inner = renderInline(t.tokens, { lines: [[]], cut: false, html: state.html }, strong);
        const text = inner.lines.map((l) => l.map((p) => p.text).join('')).join(' ').trim();
        // "주소" only for a link whose text is the URL itself (auto/bare links); [package.json](./x) reads its text.
        const isUrlText = text === t.href || /^(?:[a-z][a-z0-9+.-]*:\/\/|www\.|\/\/)/i.test(text);   // not "Status: …"
        push(` ${isUrlText ? '주소' : text} `, true);
        break;
      }
      case 'image': push(` ${scrubInline(t.text || '')} `, true); break;   // alt text, its code and links resolved
      case 'strong': renderInline(t.tokens, state, true); break;
      case 'em': case 'del': renderInline(t.tokens, state, strong); break;
      case 'br': push('\n'); break;
      default: break;                                 // html and anything unknown: not read
    }
  }
  return state;
}
const lineText = (line) => line.map((p) => p.text).join('');

// Block texts from parseBlocks are already plain (code, links and markup resolved once, by marked); the
// composer only normalises their spacing — re-parsing rendered text as markdown could misread it.
const plain = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// Strip inline markup only (block structure is handled by parseBlocks).
export function scrubInline(s) {
  const { lines } = renderInline(Lexer.lexInline(String(s || ''), { gfm: true }));
  return lines.map(lineText).join(' ').replace(/\s+/g, ' ').trim();
}

export function sentences(text) {
  return String(text || '').split(/(?<=[.!?。!?…])\s+/).filter((s) => s.trim());
}

// strict=true emits WHOLE sentences only (empty when even the first doesn't fit) — used for outline/extension
// segments so no mid-sentence cut can slip in through them (Codex r2 fix 1). The conclusion keeps the non-strict
// fallback slice: reading a clipped conclusion beats total silence when a reply opens with one huge sentence.
export function takeLead(text, maxSent, maxChars, strict = false) {
  const out = [];
  let used = 0;
  for (const s of sentences(text)) {
    if (out.length >= maxSent || used + s.length + (out.length ? 1 : 0) > maxChars) break;
    out.push(s); used += s.length + 1;
  }
  if (strict) return out.join(' ').trim();
  return (out.join(' ') || String(text || '')).slice(0, maxChars).trim();
}

// Join a section title to its sentence for speech. The title often already ends in terminal punctuation
// (a bold-only line like "**첫 번째 — 네, 맞습니다.**"), and appending another "." produced a doubled stop the
// TTS reads as an extra pause (owner report 2026-09-05).
function joinSpoken(title, sentence) {
  const t = String(title || '').replace(/[.!?。！？…]+\s*$/u, '').trim();
  if (!t) return String(sentence || '').trim();
  if (!sentence) return t;
  return `${t}. ${sentence}`;
}

function takeTail(text, maxSent, maxChars) {
  const ss = sentences(text);
  const out = [];
  for (let i = ss.length - 1; i >= 0 && out.length < maxSent; i--) {
    if (out.join(' ').length + ss[i].length + (out.length ? 1 : 0) > maxChars) break;
    out.unshift(ss[i]);
  }
  // Whole sentences only — a question that cannot fit is DROPPED, never cut mid-sentence (Codex r1 fix 2).
  return out.join(' ').trim();
}

// Parse markdown into speakable blocks: paragraphs and headings survive; fenced/indented code, tables, rules,
// html and link definitions are dropped whole (inherently unreadable aloud — the screen keeps them). A line
// that is one bold run counts as a heading (the reply style uses them as section titles). List items and
// block quotes read as paragraph text, as before.
export function parseBlocks(md) {
  const blocks = [];
  const html = newHtml();                          // code-tag silence shared by every block of the reply
  let para = [];
  const flush = () => { const t = para.join(' ').replace(/\s+/g, ' ').trim(); if (t) blocks.push({ type: 'para', text: t }); para = []; };
  // A bold-only line is a section title, as before: every part of the line is bold (code inside the bold
  // counts), with at least one plain-text part, up to 80 chars, an optional ":" after the bold. A line where
  // code sits OUTSIDE the bold ("`x` **완료?**") is not a title, and list items are never titles (they read
  // as text, as they always did).
  const inlineBlock = (tokens, inList = false) => {
    const { lines } = renderInline(tokens, { lines: [[]], cut: false, html });
    for (const line of lines) {
      const real = line.filter((p) => (p.text.trim() || p.other) && !(p.text.trim() === ':' && !p.strong));
      const title = real.map((p) => p.text).join('').replace(/\s+/g, ' ').trim().replace(/:$/, '');
      if (!inList && real.length && real.every((p) => p.strong) && title && title.length <= 80) {
        flush();
        blocks.push({ type: 'heading', text: title });
      } else {
        // A reference-definition-shaped line ("[x]: target") is never read, even when markdown did not take
        // it as a definition (a trailing tab, review round 7): its target is a link target.
        // Only a line that is a label plus ONE target (and an optional title): "[Note]: Please restart." is prose.
        if (!/^\s*\[[^\]]+\]:\s*\S+\s*(?:"[^"]*"|'[^']*'|\([^)]*\))?\s*$/.test(lineText(line))) para.push(lineText(line));
      }
    }
  };
  // A fence that markdown ended without a closing line (inside a list item or quote, markdown closes it at
  // the container's end) may still be open on screen: read nothing more until the next blank line
  // (review round 7: "- Intro.\n> ~~~\n> VALUE=… ~~~" read the value).
  let fenceOpen = false;
  const unclosedFence = (t) => {
    const fences = String(t.raw || '').split('\n').filter((l) => /^\s*(?:`{3,}|~{3,})/.test(l));
    return /^\s*(?:`{3,}|~{3,})/.test(String(t.raw || '')) && fences.length < 2;
  };
  const walk = (tokens, inList = false) => {
    for (const t of tokens || []) {
      if (t.type === 'space') { flush(); fenceOpen = false; continue; }
      if (t.type === 'heading') fenceOpen = false;    // a heading is structure, never code continuing
      if (fenceOpen) continue;
      if (t.type === 'code' && unclosedFence(t)) { flush(); fenceOpen = true; continue; }
      switch (t.type) {
        case 'heading': {
          flush();
          const text = renderInline(t.tokens, { lines: [[]], cut: false, html }).lines.map(lineText).join(' ').replace(/\s+/g, ' ').trim();
          if (text) blocks.push({ type: 'heading', text });
          break;
        }
        case 'paragraph': flush(); inlineBlock(t.tokens, inList); flush(); break;
        case 'text': inlineBlock(t.tokens || [{ type: 'text', text: t.text }], inList); break;   // tight list item
        case 'list':
          for (const item of t.items) {
            if (item.task) para.push(item.checked ? '완료:' : '미완료:');   // [x] / [ ] change the meaning
            walk(item.tokens, true);
          }
          flush();
          break;
        case 'blockquote': walk(t.tokens, inList); break;
        case 'html': trackTags(t.text, html); flush(); break;
        default: flush(); break;                       // code, table, hr, html, def, space
      }
    }
  };
  const text = capMarkdown(md);
  // marked's link parsing slows down sharply on many unclosed link openers ("[a](" repeated: 4,800 chars took
  // ~1.7 s, doubling the input took ~7x longer — review round 5). No real reply carries hundreds of brackets,
  // so such a text is not voiced at all: silence is the safe failure.
  if (text.split('[').length - 1 > MAX_BRACKETS) return [];
  walk(Lexer.lex(text, { gfm: true }));
  flush();
  return blocks;
}

// Compose the spoken form of a reply within a character budget.
// Segments, in spoken order: conclusion (first paragraph's lead — always) → outline (each section title + its
// first sentence, while budget lasts) → question (the closing ask). The question's room is RESERVED off the top
// before the body is sized, and only whole sentences are ever emitted — so the ask is either read in full or
// (when it alone cannot fit the budget) dropped, never truncated mid-sentence (Codex r1 fix 2). Output may
// exceed the budget only by whole-sentence rounding, never by a blind cut.
export function composeSpokenReply(md, budget) {
  budget = Math.max(120, Number(budget) || 240);
  // Mask key/token-shaped runs HERE: after marked has resolved markup to plain text (so `**`, HTML comments and
  // other syntax can neither split a token nor be broken by the mask) and before any clipping (so a cut can't
  // leave a short head that no longer looks like a token). Codex/bot r1 on PR #33, both reproduced.
  const blocks = parseBlocks(md).map((b) => ({ ...b, text: redactOpaqueTokens(b.text) }));
  const paras = blocks.filter((x) => x.type === 'para');
  if (!paras.length) {
    // Code-/table-only reply: nothing a voice can carry (matches the old lead-reader, which also went silent on
    // code-only text). Headings, if any, are read; otherwise the caller records an empty-composition diagnostic.
    return blocks.map((x) => plain(x.text)).filter(Boolean).join('. ').slice(0, budget).trim();
  }

  const first = plain(paras[0].text);

  // The closing ask: detected FIRST so its room can be reserved. Capped relative to the budget so a tiny budget
  // cannot be blown past by a long ask (the whole-sentence rule above then drops what can't fit).
  let question = '';
  const questionCap = Math.min(170, Math.floor(budget * 0.6));
  const lastScrub = plain(paras[paras.length - 1].text);
  if (paras.length > 1) {
    if (/[??]/.test(lastScrub)) question = takeTail(lastScrub, 2, questionCap);
  } else if (/[??]/.test(first)) {
    question = takeTail(first, 1, questionCap);
  }
  const bodyBudget = Math.max(80, budget - (question ? question.length + 1 : 0));

  // A reply that OPENS with a section title (a bold-only line counts as a heading) has that title's body as
  // paras[0] — the exact paragraph the conclusion is built from. Emitting that heading again in the outline
  // below spoke the opening TWICE (owner report 2026-09-05: "초반부를 두 번 반복"; reproduced from the live
  // reply). So the opening title is folded INTO the conclusion — it reads as the conclusion's own headline —
  // and its heading is skipped when the outline is built. The SKIP is unconditional (that is what removes the
  // duplication); folding the title in is the optional part, taken only when it fits — a long title on a small
  // budget is dropped rather than pushed past the cap, so the conclusion still honours conclusionCap exactly as
  // it did before this change.
  const firstParaIdx = blocks.findIndex((x) => x.type === 'para');
  const leadTitleIdx = firstParaIdx > 0 && blocks[firstParaIdx - 1].type === 'heading' ? firstParaIdx - 1 : -1;
  const leadTitle = leadTitleIdx >= 0 ? plain(blocks[leadTitleIdx].text) : '';

  const conclusionCap = Math.max(80, Math.min(Math.floor(budget * 0.55), bodyBudget));
  const titleRoom = leadTitle ? leadTitle.length + 2 : 0;   // +2 for the ". " separator
  const useTitle = Boolean(leadTitle) && titleRoom + 40 <= conclusionCap;
  const leadSent = takeLead(first, 3, conclusionCap - (useTitle ? titleRoom : 0));
  const conclusion = useTitle ? joinSpoken(leadTitle, leadSent) : leadSent;
  const parts = [conclusion];
  let remaining = bodyBudget - conclusion.length;

  // An outline item is emitted ONLY as title + first sentence together. A bare title sounds like the reading
  // stopped mid-thought ("…남은 것." — owner report 2026-07-14, first live use), so when a section's first
  // sentence can't fit whole (strict), the WHOLE item is dropped and the reading ends at the previous complete
  // segment instead of a dangling header.
  const outline = [];
  for (let i = 0; i < blocks.length; i++) {
    if (i === leadTitleIdx) continue;   // already spoken as the conclusion's headline
    if (blocks[i].type !== 'heading') continue;
    const title = plain(blocks[i].text);
    if (!title) continue;
    let firstSent = '';
    if (i + 1 < blocks.length && blocks[i + 1].type === 'para') firstSent = takeLead(plain(blocks[i + 1].text), 1, 150, true);
    if (firstSent) outline.push(joinSpoken(title, firstSent));
  }
  for (const item of outline) {
    if (item.length + 1 > remaining) break;
    parts.push(item); remaining -= item.length + 1;
  }
  if (!blocks.some((b) => b.type === 'heading')) {
    // Unstructured reply (no headings at all): keep reading subsequent paragraphs' leads into the leftover
    // budget. Whole sentences only (strict) — so a long closing question that failed its reservation can only
    // enter here IN FULL, never as a mid-sentence fragment (Codex r2 fix 1). A HEADED reply whose outline items
    // all got dropped deliberately does NOT fall through to this: untitled body sentences read as disconnected —
    // conclusion+question is the cleaner collapse.
    for (let k = 1; k < paras.length - (question ? 1 : 0); k++) {
      const lead = takeLead(plain(paras[k].text), 2, 170, true);
      if (!lead || lead.length + 1 > remaining) break;
      parts.push(lead); remaining -= lead.length + 1;
    }
  }
  if (question && !parts.some((p) => p.includes(question))) parts.push(question);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

// Parse the CURRENT turn out of transcript lines (raw JSONL strings), walking backward from the end.
// Returns:
//   spoke   — a COVERING speak-tool call happened this turn (input.coversReply !== false), so the backstop must
//             stay silent. A speak explicitly marked coversReply:false is a mid-turn progress note — it does NOT
//             suppress reading the final reply (owner decision 2026-07-14: progress narration and the final
//             reading coexist).
//   text    — the turn's last user-facing text block.
//   closing — that text is genuinely the CLOSING reply: nothing tool-related comes after it and it does not share
//             a message with a tool_use. A mid-turn note (text emitted before tool calls) is NOT closing — the
//             settle loop keeps polling instead of reading it aloud (the 2026-07-14 wrong-line incident: the hook
//             read a turn-start status note because the closing reply had not reached the transcript file yet).
//   sawBoundary — the walk reached a real typed user prompt. When the caller fed only a TAIL WINDOW of the
//             transcript and this is false, the turn may extend further back — re-read with a larger window
//             before trusting the speak-suppression result.
export function parseTurn(lines) {
  let spoke = false;
  let text = '';
  let closing = false;
  let toolMet = false;   // tool activity seen AFTER (chronologically) the point we're scanning
  let found = false;
  let sawBoundary = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    let o; try { o = JSON.parse(lines[i]); } catch { continue; }   // half-flushed last line parses as garbage -> skip
    const m = o.message || o;
    const role = m.role || o.type;
    const content = m.content;
    if (role === 'user') {
      const arr = Array.isArray(content) ? content : null;
      const hasToolResult = !!arr && arr.some((b) => b && b.type === 'tool_result');
      const pureToolResult = !!arr && arr.length > 0 && arr.every((b) => b && b.type === 'tool_result');
      // Injected system/hook lines (system-reminder text, possibly riding on a tool_result) are part of THIS
      // turn — not a user prompt. Only a genuine typed prompt is the turn boundary.
      const txt = arr ? arr.filter((b) => b && b.type === 'text' && b.text).map((b) => b.text).join('\n') : String(content || '');
      const injected = o.isMeta === true || /^\s*</.test(txt) && txt.includes('system-reminder');
      if (!pureToolResult && !hasToolResult && !injected) { sawBoundary = true; break; }   // real user prompt -> stop
      if (hasToolResult && !found) toolMet = true;
      continue;
    }
    if (role === 'assistant' && Array.isArray(content)) {
      let hasToolUse = false;
      for (const b of content) {
        if (b && b.type === 'tool_use') {
          hasToolUse = true;
          const n = b.name || '';
          // EXACT speak-tool match (namespaced or bare) — never a loose /speak/ substring.
          if (n === 'speak' || /(^|__)speak$/.test(n)) {
            if (!(b.input && b.input.coversReply === false)) spoke = true;
          }
        }
      }
      // Trim trailing space and leading BLANK LINES only: a first line indented 4 spaces is an indented code
      // block, and trimming its indent turned the code into plain text (review round 5).
      const t = content.filter((b) => b && b.type === 'text' && b.text).map((b) => b.text).join('\n')
        .replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();   // trimEnd: linear (a /\s+$/ regex was quadratic)
      if (!found) {
        if (t) { text = t; found = true; closing = !toolMet && !hasToolUse; }
        else if (hasToolUse) toolMet = true;
      }
    }
  }
  return { spoke, text, closing, sawBoundary };
}

// Codex Stop supplies the answer. Use structured events to confirm the turn and
// detect speech, including MCP calls wrapped in code mode. Never inspect code,
// reasoning, or tool output for text to read aloud. Unknown formats stay silent.
export function parseCodexTurn(lines, { turn_id: id, last_assistant_message: answer }) {
  const turn = { spoke: false, text: '', closing: false, sawBoundary: false };
  if (typeof id !== 'string' || !id || typeof answer !== 'string' || !answer.trim()) return turn;
  let final = '';
  for (let i = lines.length - 1; i >= 0; i--) {
    let row;
    try { row = JSON.parse(lines[i]); } catch { continue; }
    if (row?.type !== 'event_msg' || row.payload?.turn_id !== id) continue;
    const { type, item } = row.payload;
    if (type === 'task_started') {
      turn.sawBoundary = true;
      if (final && final === answer.trim()) {
        turn.text = answer;
        turn.closing = true;
      }
      break;
    }
    if (type === 'turn_aborted') break;
    if (type !== 'item_completed' || !item) continue;
    if (item.type === 'McpToolCall' && ['vortex-computer-use', 'computer-use'].includes(item.server)
        && item.tool === 'speak' && item.status === 'completed' && item.arguments?.coversReply !== false) {
      turn.spoke = true;
    }
    if (!final && item.type === 'AgentMessage' && item.phase === 'final_answer' && Array.isArray(item.content)) {
      final = item.content.map(part => part?.text).join('').trim();
    }
  }
  return turn;
}
