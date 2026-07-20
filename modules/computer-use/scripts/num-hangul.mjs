// computer-use — spoken Korean numerals (숫자+단위 → 우리말 수사). PURE logic (no fs/process/env) so the unit
// tests (test-num-hangul.mjs) can drive it directly; speak-reply-hook.mjs applies it right before the TTS.
//
// WHY: digits left in front of a NATIVE-numeral counter get read with the Sino reading by the TTS ("85개" →
// "팔십오개"/"팔십다개", "6번째" → "육번째" — owner corrections 2026-07-21, failure ledger tts-unfriendly-spoken-copy
// ×7, ladder PROMOTE → this deterministic guard). Only counters that take native numerals are converted; Sino
// counters (분·초·년·월·일·원·회·퍼센트…) already read correctly as digits and are deliberately left alone.
//
// Counter selection is deliberately conservative (Codex review 2026-07-21): 번·장·대(round tens)·판·권 read as
// NUMBERS as often as counts in technical prose ("3번 포트"=삼 번, "20대 사용자"=이십 대, "3장에서는"=삼 장) —
// a wrong Sino reading of a count ("삼 개") is merely stiff, but a wrong native reading of a number ("세 번
// 포트") changes meaning. Ambiguous counters are therefore excluded; a term the owner corrects gets added with
// its own guard instead.
//
// Layering: the hook runs lexicon → THIS → G2P transliteration. Hangul output here is never re-touched by the
// later layers (they only match Latin runs).

const NATIVE_UNITS = ['', '한', '두', '세', '네', '다섯', '여섯', '일곱', '여덟', '아홉'];
const NATIVE_TENS = ['', '열', '스물', '서른', '마흔', '쉰', '예순', '일흔', '여든', '아흔'];
const SINO_DIGITS = ['', '일', '이', '삼', '사', '오', '육', '칠', '팔', '구'];

// Determiner (관형) form used before a counter: 한/두/세/네 … 스무 (20) / 스물한 (21+).
export function nativeCount(n) {
  if (!Number.isInteger(n) || n < 1 || n > 99) return null;
  if (n === 20) return '스무';
  return NATIVE_TENS[Math.floor(n / 10)] + NATIVE_UNITS[n % 10];
}

// Sino reading for the round-hundreds part (백/천/만 자리), standard style: 일백 → 백, 일천 → 천.
function sinoRead(n) {
  if (!Number.isInteger(n) || n < 1 || n > 99999) return null;
  let out = '';
  const man = Math.floor(n / 10000), rest = n % 10000;
  if (man) out += (man === 1 ? '' : SINO_DIGITS[man]) + '만';
  const cheon = Math.floor(rest / 1000), baek = Math.floor((rest % 1000) / 100);
  const sip = Math.floor((rest % 100) / 10), il = rest % 10;
  if (cheon) out += (cheon === 1 ? '' : SINO_DIGITS[cheon]) + '천';
  if (baek) out += (baek === 1 ? '' : SINO_DIGITS[baek]) + '백';
  if (sip) out += (sip === 1 ? '' : SINO_DIGITS[sip]) + '십';
  if (il) out += SINO_DIGITS[il];
  return out || null;
}

// Counting form for a native-numeral counter: native under 100; Sino hundreds + native remainder above
// ("145개" → "백마흔다섯 개" — the owner-approved mixed reading; the remainder keeps the determiner form, so
// "120개" → "백스무 개"). null = leave the digits alone.
export function countHangul(n) {
  if (!Number.isInteger(n) || n < 1 || n > 99999) return null;
  if (n < 100) return nativeCount(n);
  const rem = n % 100;
  const high = sinoRead(n - rem);
  if (!high) return null;
  return rem ? high + nativeCount(rem) : high;
}

// Fused adjacent-range words ("4~5개" → "네다섯 개"). Quantity counters only — an ORDINAL range ("1~2번째")
// reads as "첫 번째에서 두 번째", never "한두 번째". Non-adjacent ranges fall back to "N 단위에서 M 단위".
const RANGE_FUSED = {
  '1,2': '한두', '2,3': '두세', '3,4': '서너', '4,5': '네다섯',
  '5,6': '대여섯', '6,7': '예닐곱', '7,8': '일고여덟', '8,9': '여덟아홉',
};

// Counters that take NATIVE numerals — unambiguous ones only (see header). Longest first so 시간 wins over 시.
// Guards: 개월/개국/개년/개소 are Sino compounds, 달러 is currency, 시간 must not be eaten by 시, and clock-시
// must be followed by a boundary, a time particle (에/까지/부터/쯤/경/엔/반) or a common postposition/copula
// syllable (가/는/를/도/께/마다/만/와/과/나/면/로/야/죠/다/임/입니다/예요/였/라 — Codex r3 #1) so
// 6시그마/시스템-like words are never split (Codex r2 #3).
const COUNTER_ALT = '번째|시간|가지|군데|그루|봉지|사람|켤레|마리|명|살|잔|줄|채|칸|통|벌|곳|건|달(?!러)|시(?!간)(?=$|[^가-힣A-Za-z0-9]|[에까부쯤경엔반가는를도께마만와과나면로야죠다임입예였라])|개(?![월국년소])';

// The number token: ASCII digits, optionally with thousands commas (normalized inside the match only — a comma
// elsewhere in the sentence is untouched). No digit/dot/comma immediately before (skips the "5" of 3.5), no
// dot/digit after (skips the "3" of 3.5). The 제-prefix guard (제3장 / 제 3장 = Sino ordinals) lives in
// skipByPrefix() below — as a regex lookbehind it also blocked 문제/과제-final words (Codex r2 #1).
const NUM = '(\\d{1,3}(?:,\\d{3})+|\\d{1,5})';
const GUARD_BEFORE = '(?<![\\d.,])';
const GUARD_AFTER = '(?![\\d.])';
// Range separators: tilde family always; hyphen/dash only HERE (a counter right after the pair is strong
// evidence of a range — a bare hyphen between numbers elsewhere is version/date punctuation, left alone).
// The left number may carry its own copy of the counter ("3개~10개"); a DIFFERENT left counter is not a range.
// Whitespace inside a number expression is bounded ({0,3}) so the fixed 12-char prefix slice in
// skipByPrefix() can never be outrun by pathological spacing (Codex r3 #2).
const RANGE_RE = new RegExp(`${GUARD_BEFORE}${NUM}\\s{0,3}(${COUNTER_ALT})?\\s{0,3}[~〜∼\\-–—]\\s{0,3}${NUM}\\s{0,3}(${COUNTER_ALT})${GUARD_AFTER}`, 'g');
const COUNT_RE = new RegExp(`${GUARD_BEFORE}${NUM}\\s{0,3}(${COUNTER_ALT})${GUARD_AFTER}`, 'g');

// Context the regexes can't see (checked on the text before the match): a WORD-INITIAL 제 (제3장, 제 3장 — but
// never the 제 of 문제/과제/경제), and the tail number of a range whose head was rejected ("제1~2번째" — the
// head is 제-guarded, so the tail must not convert alone; a VALID range was already consumed by RANGE_RE).
const JE_PREFIX = /(?<![가-힣])제\s?\d*$/;
const RANGE_TAIL = /\d\s*[~〜∼\-–—]\s*$/;
// 32 chars comfortably covers the longest guarded prefix (제 + space + 5 digits, or digits + separator with
// eccentric spacing) — the bounded \s{0,3} in the match regexes plus this margin keeps the fixed slice from
// ever cutting a guard token off (Codex r3 #2).
const skipByPrefix = (str, off) => {
  const pre = str.slice(Math.max(0, off - 32), off);
  return JE_PREFIX.test(pre) || RANGE_TAIL.test(pre);
};

const parseNum = (raw) => (/^0\d/.test(raw) ? null : parseInt(raw.replace(/,/g, ''), 10));   // 03번/007 are identifiers, not counts

// One number+counter → spoken form, with the per-counter policies. null = leave as written.
function readCount(n, counter) {
  if (n == null) return null;
  if (counter === '번째') return n === 1 ? '첫 번째' : (countHangul(n) ? countHangul(n) + ' 번째' : null);
  if (counter === '시' && (n < 1 || n > 12)) return null;        // 13~24시 are read Sino (열여섯 시 is not how clock time is said)
  if (counter === '살' && n >= 100) return null;                 // 백 살+ reads Sino more naturally
  const read = countHangul(n);
  return read ? `${read} ${counter}` : null;
}

export function spokenNumerals(text) {
  let s = String(text || '');
  if (!/\d/.test(s)) return s;
  // Ranged count first ("4~5개", "3개~10개", "4-5개") so the single-count rule can't split it.
  s = s.replace(RANGE_RE, (m, a, leftCounter, b, counter, off, str) => {
    if (skipByPrefix(str, off)) return m;
    if (leftCounter && leftCounter !== counter) return m;        // "3시간~2일" is not a range of one unit
    const x = parseNum(a), y = parseNum(b);
    if (x == null || y == null) return m;
    // Fused forms are for QUANTITIES: an ordinal range is 첫 번째에서 두 번째, a clock range is 세 시에서
    // 네 시 — never 한두 번째 / 서너 시 (Codex r1 #6, r2 #4).
    if (counter !== '번째' && counter !== '시' && !leftCounter) {
      const fused = RANGE_FUSED[`${x},${y}`];
      if (fused) return `${fused} ${counter}`;
    }
    const xa = readCount(x, counter), ya = readCount(y, counter);
    return xa && ya ? `${xa}에서 ${ya}` : m;
  });
  // Tilde between number-ish tokens reads as silence/"물결" — say it as a range ("7/13~7/18", "3시 17분~4시
  // 39분" → "…에서 …"). BEFORE the single-count pass: converting "4시" first would hide the digit the tilde
  // rule keys on (Codex r2 #5). Only between a digit/Hangul and a digit, never hyphens (dates/versions),
  // and never inside a 제-prefixed compound (제1~2번째 stays whole).
  s = s.replace(/(?<=[\d가-힣])(\s{0,3}[~〜∼]\s{0,3})(?=\d)/g, (m, _sep, off, str) =>
    JE_PREFIX.test(str.slice(Math.max(0, off - 12), off)) ? m : '에서 ');
  s = s.replace(COUNT_RE, (m, num, counter, off, str) =>
    skipByPrefix(str, off) ? m : (readCount(parseNum(num), counter) ?? m));
  return s;
}
