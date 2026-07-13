// computer-use — automatic English→Hangul transliteration (owner-approved 2026-07-14, replacing per-word
// lexicon maintenance). PURE logic: the caller supplies a pronunciation lookup (word → ARPAbet phoneme string,
// from the fetched CMU dictionary); this module maps phonemes to Hangul syllables by 외래어-표기법-style rules.
//
// Layering (hook applies in this order): explicit lexicon (taste overrides) → this G2P for dictionary words →
// letter-name spelling for acronym-ish leftovers (MCP → 엠시피) → leave as-is. Deterministic, offline, no LLM.
// Quality note: 관용 표기 (bag→백, good→굿) can differ from the rule output (배그, 구드) — that is what the
// explicit lexicon layer is for. The goal is "no native-English phonology", not orthographic perfection.

// ── jamo tables (Unicode Hangul composition: 0xAC00 + (onset*21 + vowel)*28 + coda) ──
const ONSETS = ['ㄱ', 'ㄲ', 'ㄴ', 'ㄷ', 'ㄸ', 'ㄹ', 'ㅁ', 'ㅂ', 'ㅃ', 'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅉ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'];
const VOWELS = ['ㅏ', 'ㅐ', 'ㅑ', 'ㅒ', 'ㅓ', 'ㅔ', 'ㅕ', 'ㅖ', 'ㅗ', 'ㅘ', 'ㅙ', 'ㅚ', 'ㅛ', 'ㅜ', 'ㅝ', 'ㅞ', 'ㅟ', 'ㅠ', 'ㅡ', 'ㅢ', 'ㅣ'];
const CODAS = ['', 'ㄱ', 'ㄲ', 'ㄳ', 'ㄴ', 'ㄵ', 'ㄶ', 'ㄷ', 'ㄹ', 'ㄺ', 'ㄻ', 'ㄼ', 'ㄽ', 'ㄾ', 'ㄿ', 'ㅀ', 'ㅁ', 'ㅂ', 'ㅄ', 'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'];
function composeSyllable(onset, vowel, coda) {
  const o = ONSETS.indexOf(onset), v = VOWELS.indexOf(vowel), c = CODAS.indexOf(coda || '');
  if (o < 0 || v < 0 || c < 0) return '';
  return String.fromCharCode(0xac00 + (o * 21 + v) * 28 + c);
}

// ── phoneme maps (ARPAbet, stress digits stripped by the caller of phonesToHangul) ──
// Simple vowels → 중성; diphthongs → 중성 + a trailing bare-vowel syllable (아이/아우/오이/에이).
const VOWEL_MAP = {
  AA: ['ㅏ'], AE: ['ㅐ'], AH: ['ㅓ'], AO: ['ㅗ'], EH: ['ㅔ'], ER: ['ㅓ'], IH: ['ㅣ'], IY: ['ㅣ'],
  UH: ['ㅜ'], UW: ['ㅜ'], AW: ['ㅏ', 'ㅜ'], AY: ['ㅏ', 'ㅣ'], EY: ['ㅔ', 'ㅣ'], OW: ['ㅗ'], OY: ['ㅗ', 'ㅣ'],
};
const ONSET_MAP = {
  B: 'ㅂ', CH: 'ㅊ', D: 'ㄷ', DH: 'ㄷ', F: 'ㅍ', G: 'ㄱ', HH: 'ㅎ', JH: 'ㅈ', K: 'ㅋ', L: 'ㄹ', M: 'ㅁ',
  N: 'ㄴ', NG: 'ㅇ', P: 'ㅍ', R: 'ㄹ', S: 'ㅅ', SH: 'ㅅ', T: 'ㅌ', TH: 'ㅅ', V: 'ㅂ', Z: 'ㅈ', ZH: 'ㅈ',
};
// A consonant standing alone (no vowel to carry it) gets an epenthetic vowel: ㅡ row, except the ㅣ row for
// the palatal-ish ones (시/치/지) which is how they are conventionally written (push → 푸시, watch → 워치).
const EPENTHETIC = { SH: 'ㅣ', CH: 'ㅣ', JH: 'ㅣ', ZH: 'ㅣ' };
const CODA_MAP = { M: 'ㅁ', N: 'ㄴ', NG: 'ㅇ', L: 'ㄹ', P: 'ㅂ', T: 'ㅅ', K: 'ㄱ' };
const SHORT_VOWELS = new Set(['AA', 'AE', 'AH', 'EH', 'IH', 'UH', 'AO']);
const VOICELESS_STOPS = new Set(['P', 'T', 'K']);
// y-glide vowel shifts (SH+vowel → 샤셔쇼슈, Y+vowel → 야여요유): plain 중성 → its y-variant.
const Y_SHIFT = { 'ㅏ': 'ㅑ', 'ㅐ': 'ㅒ', 'ㅓ': 'ㅕ', 'ㅔ': 'ㅖ', 'ㅗ': 'ㅛ', 'ㅜ': 'ㅠ', 'ㅣ': 'ㅣ', 'ㅡ': 'ㅣ' };
// w-glide fusions (W+vowel → 와워위웨): plain 중성 → its w-variant.
const W_SHIFT = { 'ㅏ': 'ㅘ', 'ㅐ': 'ㅙ', 'ㅓ': 'ㅝ', 'ㅔ': 'ㅞ', 'ㅗ': 'ㅝ', 'ㅣ': 'ㅟ', 'ㅜ': 'ㅜ', 'ㅡ': 'ㅟ' };

// Convert one word's ARPAbet phoneme array (stress digits allowed; they are stripped here) to Hangul.
export function phonesToHangul(phones) {
  const ph = (phones || []).map((p) => String(p).toUpperCase().replace(/[0-9]/g, '')).filter(Boolean);
  // syllables under construction: { onset, vowel, coda, realVowel } — realVowel=false for epenthetic ㅡ/ㅣ rows
  // (a real coda never lands on those: 'test' must be 테스트, never 테슽).
  const syls = [];
  let pendingOnset = null;   // consonant jamo waiting for a vowel
  let pendingGlide = null;   // 'Y' | 'W' waiting to fuse with the next vowel
  let pendingPhone = null;   // the ARPAbet symbol behind pendingOnset (for epenthetic-row choice)
  const flushPending = () => {
    if (pendingOnset == null) return;
    syls.push({ onset: pendingOnset, vowel: EPENTHETIC[pendingPhone] || 'ㅡ', coda: '', realVowel: false });
    pendingOnset = null; pendingGlide = null; pendingPhone = null;
  };
  const last = () => syls[syls.length - 1];

  for (let i = 0; i < ph.length; i++) {
    const p = ph[i];
    if (VOWEL_MAP[p]) {
      let [v, ...tail] = VOWEL_MAP[p];
      if (pendingGlide === 'Y') v = Y_SHIFT[v] || v;
      else if (pendingGlide === 'W') v = W_SHIFT[v] || v;
      else if (pendingPhone === 'SH') v = Y_SHIFT[v] || v;   // SH+vowel → 샤/셔/쇼/슈/셰 (show→쇼, shell→셸; Codex catch)
      syls.push({ onset: pendingOnset || 'ㅇ', vowel: v, coda: '', realVowel: true });
      pendingOnset = null; pendingGlide = null; pendingPhone = null;
      for (const t of tail) syls.push({ onset: 'ㅇ', vowel: t, coda: '', realVowel: true });   // diphthong tail (아이/아우/…)
      continue;
    }
    if (p === 'Y' || p === 'W') { pendingGlide = p; continue; }   // glide fuses with the coming vowel; onset (if any) stays
    // consonant — "followed by a vowel" includes a glide+vowel pair (P Y UW → 퓨, K W IH → 퀴)
    const next = ph[i + 1];
    const nextIsVowel = !!(next && (VOWEL_MAP[next] || ((next === 'Y' || next === 'W') && VOWEL_MAP[ph[i + 2]])));
    if (pendingOnset != null) flushPending();                     // two bare consonants in a row: first becomes 으-row
    const prev = last();
    if (p === 'L') {
      // L before a vowel doubles across the boundary (클로드/팔로): ㄹ coda on the previous syllable + ㄹ onset.
      if (nextIsVowel) { if (prev && !prev.coda) prev.coda = 'ㄹ'; pendingOnset = 'ㄹ'; pendingPhone = p; continue; }
      if (prev && prev.realVowel && !prev.coda) { prev.coda = 'ㄹ'; continue; }   // coda L (파일/툴)
      syls.push({ onset: 'ㄹ', vowel: 'ㅡ', coda: '', realVowel: false });
      continue;
    }
    if (p === 'R') {
      if (nextIsVowel) { pendingOnset = 'ㄹ'; pendingPhone = p; continue; }
      continue;                                                   // post-vocalic R drops (파트/서버)
    }
    if (nextIsVowel) { pendingOnset = ONSET_MAP[p] || 'ㅇ'; pendingPhone = p; continue; }
    // consonant NOT followed by a vowel → coda on the previous syllable, or an epenthetic-row syllable
    if ((p === 'M' || p === 'N' || p === 'NG') && prev && prev.realVowel && !prev.coda) { prev.coda = CODA_MAP[p]; continue; }
    // …but a stop before a liquid stays an 으-row syllable (리플라이/애플), never a coda (would give 립라이).
    if (VOICELESS_STOPS.has(p) && next !== 'L' && next !== 'R' && prev && prev.realVowel && !prev.coda
        && SHORT_VOWELS.has(shortVowelOf(ph, i))) { prev.coda = CODA_MAP[p]; continue; }   // 훅/커밋/텍스
    syls.push({ onset: ONSET_MAP[p] || 'ㅇ', vowel: EPENTHETIC[p] || 'ㅡ', coda: '', realVowel: false });   // 트/프/크/스/드…
  }
  flushPending();
  return syls.map((s) => composeSyllable(s.onset, s.vowel, s.coda)).join('');
}

// The vowel phoneme that the syllable before position i was built from (walk back past consonants).
function shortVowelOf(ph, i) {
  for (let j = i - 1; j >= 0; j--) { if (VOWEL_MAP[ph[j]]) return ph[j]; if (ph[j] !== 'Y' && ph[j] !== 'W') return ''; }
  return '';
}

// ── letter-name spelling for acronym-ish tokens (엠시피/에이피아이) ──
const LETTER_NAMES = {
  a: '에이', b: '비', c: '시', d: '디', e: '이', f: '에프', g: '지', h: '에이치', i: '아이', j: '제이',
  k: '케이', l: '엘', m: '엠', n: '엔', o: '오', p: '피', q: '큐', r: '알', s: '에스', t: '티',
  u: '유', v: '브이', w: '더블유', x: '엑스', y: '와이', z: '제트',
};
export function spellLetters(token) {
  return String(token || '').toLowerCase().split('').map((ch) => LETTER_NAMES[ch] || ch).join('');
}

// ── token-level transliteration over a composed spoken line ──
// lookup(wordLowercase) → ARPAbet phoneme array or null (the hook backs this with the fetched CMU dictionary;
// tests use a small inline table). Tokens are Latin runs; camelCase and digit boundaries split into subwords.
// Per subword: dictionary hit → phoneme Hangul; else acronym-SHAPED (all-caps ≤6, or ≤4 letters with no vowel
// letter — npm/sql/css) → letter names; else left as-is (better an English-sounding word than a wrong guess —
// the lexicon layer above can pin it). The vowel guard keeps ordinary short words (go/no/to) from being spelled
// out when the dictionary is absent (Codex catch).
export function transliterateLatin(text, lookup, opts = {}) {
  const spellShort = opts.spellShort !== false;
  return String(text || '').replace(/[A-Za-z]+(?:'[A-Za-z]+)*/g, (run) => {
    // Contraction/possessive tokens (can't / Codex's) are looked up WHOLE (cmudict carries them); a miss leaves
    // the token untouched — never letter-spell apostrophe fragments (Codex catch).
    if (run.includes("'")) {
      const phones = lookup ? lookup(run.toLowerCase()) : null;
      if (phones && phones.length) { const h = phonesToHangul(phones); if (h) return h; }
      return run;
    }
    const parts = run.split(/(?<=[a-z])(?=[A-Z])/);   // camelCase boundary
    const out = parts.map((part) => {
      // ALL-CAPS ≤6 reads as an acronym BEFORE the dictionary — 'IT/US/ID' must be 아이티/유에스/아이디, not the
      // lowercase dictionary words 잇/어스/이드 (Codex catch). Word-shaped all-caps names (JSON, README, GITHUB)
      // are covered by the lexicon layer, which runs before this and wins.
      if (spellShort && part === part.toUpperCase() && part.length <= 6) return spellLetters(part);
      const phones = lookup ? lookup(part.toLowerCase()) : null;
      if (phones && phones.length) { const h = phonesToHangul(phones); if (h) return h; }
      if (spellShort && part.length <= 4 && !/[aeiouy]/i.test(part)) return spellLetters(part);   // npm/sql/css
      return part;
    });
    return out.join(' ');
  });
}
