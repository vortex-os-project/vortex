// computer-use — reply-voice composition + transcript-turn parsing. PURE logic (no fs/process/env) so the unit
// tests (test-reply-voice.mjs) can drive it directly; speak-reply-hook.mjs owns the I/O around it.
//
// WHY a composer instead of "first 3 sentences": reading only the lead of a long structured reply sounds like the
// agent is still working ("is it still searching?" — owner report 2026-07-14). The reply's own structure is the
// segmentation contract — first paragraph = conclusion, headings = sections, closing paragraph = the ask — so the
// composer extracts CONCLUSION → OUTLINE (section titles + one sentence each) → QUESTION and fills a per-instance
// spoken-time budget (seconds → chars via the calibrated speech rate). One knob, graceful degradation: a small
// budget naturally collapses to conclusion+question; a large one approaches a full outline.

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
function nameShaped(t) {
  const pieces = t.split(/[\s._+-]+/).filter(Boolean);
  return pieces.length > 0 && pieces.every((p) => isWord(p) || isAcronym(p) || isMix(p) || isNum(p))
    && pieces.some((p) => !isNum(p));
}
function nameCode(raw) {
  if (raw.length > 32) return '';                       // length is checked before any trimming of dashes/dots
  const t = raw.replace(/^-{1,2}(?=[A-Za-z])/, '').replace(/\.+$/, '');
  if (!SPEAKABLE_CODE.test(t) || !nameShaped(t)) return '';
  return t.replace(/_/g, ' ').replace(/\.+\s+/g, ' ').replace(/\s+/g, ' ').trim();   // runs of dots before a space too (archive.._v2)
}

// A dropped code left a hole in the sentence ("커밋 cfbd50c7로" was heard as "커밋 로"). The common kinds
// get a spoken stand-in that reveals nothing a secret could hide in:
//   hex id (commit, hash; any case)            -> "번호"
//   URL (scheme:, //host, or host.tld/...)     -> "주소" (never any part of it: a path or query may hold a token)
//   path                                       -> its last name, but only when EVERY segment is name-shaped;
//                                                 otherwise "경로" (a secret in any segment keeps all of it silent)
// Anything else is still dropped. Slash notations that are not paths (1/2, 2026/12/08, TCP/IP, and/or)
// are not treated as paths.
// A digit is required (letters-only "faacaae" stays a would-be name, as before); digits-only ids count too.
const HEX_ID = /^(?=[0-9a-f]*\d)[0-9a-f]{7,40}$/i;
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
function pathName(raw) {
  if (!/[\\/]/.test(raw)) return '';
  const anchored = ANCHOR.test(raw);
  if (!anchored && /\s/.test(raw)) return '';         // spaces only inside an anchored path (C:\Program Files\...)
  const segs = raw.replace(/^(?:[A-Za-z]:|~|\.{1,2})(?=[\\/])/, '').split(/[\\/]+/).filter(Boolean);
  if (!segs.length) return '';
  if (!anchored) {                                    // slash notations that are not paths: 1/2, TCP/IP, and/or
    if (segs.some((g) => /^\d+$/.test(g) || /^[A-Z]{1,5}$/.test(g))) return '';
    if (segs.length < 3 && !segs.some((g) => /[._-]/.test(g))) return '';
  }
  const names = segs.map((g) => nameCode(g.replace(/^[._]+/, '')));
  return names.every(Boolean) ? names[names.length - 1] : '경로';
}
function standIn(raw) {
  if (HEX_ID.test(raw)) return '번호';
  if (/^[A-Za-z]:[\\/]{2}/.test(raw)) return '경로';  // x://… could be a scheme or a drive: read no part of it
  if (urlLike(raw)) return '주소';
  return pathName(raw);
}

export function speakableCode(code) {
  const raw = String(code || '').trim();
  return nameCode(raw) || standIn(raw);
}

// Code and links, in ONE left-to-right pass (rebuilt after three review rounds of layered regexes kept
// opening holes where one rule undid another). The promise: text that is code on screen, or a link
// target, is never voiced — not even in part — except through speakableCode's stand-ins.
//   - A run of N backticks opens a code span that closes on the next run of exactly N (a whole run, never
//     the middle of a longer one). Code binds tighter than links: a span that starts first wins.
//   - [text](target): the text is kept (itself sanitized), the target dropped. The target is found by
//     counting parentheses. A backtick run inside a target that pairs with a later run makes the whole
//     stretch code (markdown's precedence), so it is dropped through that later run.
//   - Anything whose end cannot be found — an unpaired backtick run, a link target that never closes —
//     drops the REST of the text (cut: true). Callers run this on a whole blank-line-delimited chunk, so a
//     span may cross lines and table-shaped lines cannot split it.
// Line breaks inside a code span read as spaces (markdown does the same).
const LINK_TEXT_MAX = 1000;
const LINK_TARGET_MAX = 2000;
export function sanitizeInline(text) {
  const s = String(text || '');
  const n = s.length;
  const runsByLen = new Map();                        // run length -> sorted start positions
  for (let i = 0; i < n;) {
    if (s[i] !== '`') { i++; continue; }
    let j = i;
    while (j < n && s[j] === '`') j++;
    if (!runsByLen.has(j - i)) runsByLen.set(j - i, []);
    runsByLen.get(j - i).push(i);
    i = j;
  }
  const runLen = (i) => { let j = i; while (j < n && s[j] === '`') j++; return j - i; };
  const closeOf = (after, len) => {                   // first run of exactly `len` starting after `after`
    const list = runsByLen.get(len) || [];
    let lo = 0, hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid] <= after) lo = mid + 1; else hi = mid; }
    return lo < list.length ? list[lo] : -1;
  };
  const lastClose = s.lastIndexOf(']');

  // [text](target) starting at `at` (the '['): { end, text } | { cut, text } | null (not a link).
  function link(at) {
    if (lastClose <= at) return null;
    let depth = 0;
    let k = at;
    for (; k < n && k - at <= LINK_TEXT_MAX; k++) {
      const c = s[k];
      if (c === '`') {
        const len = runLen(k);
        const close = closeOf(k, len);
        if (close < 0) return null;                   // unpaired inside the text: not a link (the caller cuts)
        k = close + len - 1;
        continue;
      }
      if (c === '\\') { k++; continue; }
      if (c === '[') depth++;
      else if (c === ']' && --depth === 0) break;
    }
    if (k >= n || s[k] !== ']' || s[k + 1] !== '(') return null;
    const inner = sanitizeInline(s.slice(at + 1, k)).text;
    let pd = 0;
    for (let j = k + 1; j < n; j++) {
      if (j - k > LINK_TARGET_MAX) return { cut: true, text: inner };
      const c = s[j];
      if (c === '`') {
        const len = runLen(j);
        const close = closeOf(j, len);
        if (close >= 0) {
          // Does the target close before this run's partner? If not, the run is a code span that swallows
          // the rest of the "link": drop everything through its closing run.
          let p = pd, end = -1;
          for (let q = j + len; q < close; q++) { if (s[q] === '(') p++; else if (s[q] === ')' && --p === 0) { end = q; break; } }
          if (end < 0) return { end: close + len, text: '' };
        }
        j += len - 1;
        continue;
      }
      if (c === '\\') { j++; continue; }
      if (c === '(') pd++;
      else if (c === ')' && --pd === 0) return { end: j + 1, text: inner };
    }
    return { cut: true, text: inner };                // target never closes: read none of what follows
  }

  let out = '';
  for (let i = 0; i < n;) {
    const c = s[i];
    if (c === '`') {
      const len = runLen(i);
      const close = closeOf(i, len);
      if (close < 0) return { text: out, cut: true };
      out += ` ${speakableCode(s.slice(i + len, close).replace(/\s*\n\s*/g, ' '))} `;
      i = close + len;
      continue;
    }
    if (c === '[' || (c === '!' && s[i + 1] === '[')) {
      const at = c === '!' ? i + 1 : i;
      const l = link(at);
      if (l) {
        out += ` ${l.text} `;
        if (l.cut) return { text: out, cut: true };
        i = l.end;
        continue;
      }
    }
    out += c;
    i++;
  }
  return { text: out, cut: false };
}

// Strip inline markup only (line-level markers are handled while blocks are parsed).
export function scrubInline(s) {
  s = sanitizeInline(s).text;
  s = s.replace(/[*_~]+/g, '');                     // bold/italic/strike marks
  s = s.replace(/\s+/g, ' ').trim();
  return s;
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

// Parse markdown into speakable blocks: paragraphs and headings survive; fenced code, tables and rules are
// dropped whole (inherently unreadable aloud — the screen keeps them). Bold-only lines count as headings
// (the reply style uses them as section titles).
export function parseBlocks(md) {
  const blocks = [];
  let para = [];
  const flush = () => { const t = para.join(' ').trim(); if (t) blocks.push({ type: 'para', text: t }); para = []; };
  const classify = (line) => {
    if (!line.trim()) { flush(); return; }
    if (/^\s*\|/.test(line)) { flush(); return; }                   // table row
    if (/^\s*[-*_]{3,}\s*$/.test(line)) { flush(); return; }        // horizontal rule
    const h = line.match(/^\s{0,3}#{1,6}\s+(.*)$/);
    if (h) { flush(); blocks.push({ type: 'heading', text: h[1].trim() }); return; }
    const b = line.match(/^\s*\*\*([^*]{1,80})\*\*:?\s*$/);
    if (b) { flush(); blocks.push({ type: 'heading', text: b[1].trim() }); return; }
    para.push(line.replace(/^\s*>\s?/, '').replace(/^\s*[-*+]\s+/, '').replace(/^\s*\d+[.)]\s+/, ''));
  };
  // Code and links are resolved over a whole blank-line-delimited chunk BEFORE its lines are classified, so
  // a span may cross lines and a table-shaped line inside it cannot split it; a chunk whose code or link
  // never closes is cut there (see sanitizeInline).
  let chunk = [];
  const emitChunk = () => {
    if (chunk.length) for (const l of sanitizeInline(chunk.join('\n')).text.split('\n')) classify(l);
    chunk = [];
    flush();
  };
  // A fence (at any indent, so one inside a list item counts) closes only on the SAME character, at least
  // as long, with nothing after it, and indented at most 3 more than its opener — so a fence-shaped line
  // nested deeper inside the block does not end it. `[\s\S]` so an odd separator (U+2028) in the info
  // string cannot hide the fence.
  let fence = null;
  for (const line of String(md || '').slice(0, 24000).split(/\r?\n/)) {
    const f = line.match(/^([ \t]*)(`{3,}|~{3,})([\s\S]*)$/);
    if (fence) {
      if (f && f[2][0] === fence.ch && f[2].length >= fence.len && !f[3].trim() && f[1].length <= fence.indent + 3) fence = null;
      continue;
    }
    if (f && !(f[2][0] === '`' && f[3].includes('`'))) { emitChunk(); fence = { ch: f[2][0], len: f[2].length, indent: f[1].length }; continue; }
    if (!line.trim()) { emitChunk(); continue; }
    chunk.push(line);
  }
  emitChunk();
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
  const blocks = parseBlocks(md);
  const paras = blocks.filter((x) => x.type === 'para');
  if (!paras.length) {
    // Code-/table-only reply: nothing a voice can carry (matches the old lead-reader, which also went silent on
    // code-only text). Headings, if any, are read; otherwise the caller records an empty-composition diagnostic.
    return blocks.map((x) => scrubInline(x.text)).filter(Boolean).join('. ').slice(0, budget).trim();
  }

  const first = scrubInline(paras[0].text);

  // The closing ask: detected FIRST so its room can be reserved. Capped relative to the budget so a tiny budget
  // cannot be blown past by a long ask (the whole-sentence rule above then drops what can't fit).
  let question = '';
  const questionCap = Math.min(170, Math.floor(budget * 0.6));
  const lastScrub = scrubInline(paras[paras.length - 1].text);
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
  const leadTitle = leadTitleIdx >= 0 ? scrubInline(blocks[leadTitleIdx].text) : '';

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
    const title = scrubInline(blocks[i].text);
    if (!title) continue;
    let firstSent = '';
    if (i + 1 < blocks.length && blocks[i + 1].type === 'para') firstSent = takeLead(scrubInline(blocks[i + 1].text), 1, 150, true);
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
      const lead = takeLead(scrubInline(paras[k].text), 2, 170, true);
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
      const t = content.filter((b) => b && b.type === 'text' && b.text).map((b) => b.text).join('\n').trim();
      if (!found) {
        if (t) { text = t; found = true; closing = !toolMet && !hasToolUse; }
        else if (hasToolUse) toolMet = true;
      }
    }
  }
  return { spoke, text, closing, sawBoundary };
}
