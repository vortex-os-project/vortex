#!/usr/bin/env node
// Unit tests for speech safety (design §22.3; codex r1 HIGH/MED). Pure — no audio, no screen — runs anywhere.
// Run: node scripts/test-speech-safety.mjs
import { sanitizeForSpeech, buildUtterance, estimateSpeechMs, SpeechBudget, redactOpaqueTokens, lockWaitMsFromEnv } from './speech-safety.mjs';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };

console.log('=== sanitize ===');
{
  // Strips a right-to-left override built at runtime (so the source holds no literal control byte).
  const RLO = String.fromCharCode(0x202E);
  const dirty = `pay${RLO}evil  now`;
  const s = sanitizeForSpeech(dirty);
  check('strips bidi/control chars', !s.includes(RLO), JSON.stringify(s));
  check('collapses whitespace', sanitizeForSpeech('a   b\n\tc') === 'a b c');
  check('caps length', sanitizeForSpeech('x'.repeat(500), { maxChars: 50, redactTokens: false }).length === 50);
}
{
  // Redacts opaque secret-like tokens, keeps ordinary game numbers/words.
  const r = sanitizeForSpeech('key sk-AbCdEf0123456789ZZZ leaked');
  check('redacts a long opaque token', r.includes('[가림]') && !r.includes('AbCdEf0123456789'), r);
  const keep = sanitizeForSpeech('인구 2,558 자금 1760582 교통 정체');
  check('keeps ordinary numbers/words (no over-redaction)', !keep.includes('가림') && keep.includes('2,558'), keep);
}

console.log('\n=== provenance ===');
{
  check('OCR text gets a screen-source prefix', buildUtterance('ocr', '예산 적자').startsWith('화면 글자: '));
  check('vision text gets a vision-source prefix', buildUtterance('vision', '적 출현').startsWith('로컬 비전: '));
  check('fixed say phrase has NO prefix (authored, trusted)', buildUtterance('say', '6시 방향 주의') === '6시 방향 주의');
  check('empty OCR yields empty utterance (nothing spoken)', buildUtterance('ocr', '      ') === '');
  // A fixed phrase is never redacted (it's authored, not screen content).
  check('fixed phrase keeps its content verbatim (shaped only)', buildUtterance('say', 'A'.repeat(25)) === 'A'.repeat(25));
}

console.log('\n=== speech budget ===');
{
  const b = new SpeechBudget({ maxPerMin: 3, maxSecPerMin: 100, denyMuteThreshold: 99 });
  let now = 1000;
  const r1 = b.tryReserve(600, now); check('first reserve ok', r1.ok === true);
  check('no overlap while speaking', b.tryReserve(600, now).ok === false && b.tryReserve(600, now).reason === 'overlap');
  b.release();
  now += 1000; check('second reserve ok after release', b.tryReserve(600, now).ok === true); b.release();
  now += 1000; check('third reserve ok', b.tryReserve(600, now).ok === true); b.release();
  now += 1000; const r4 = b.tryReserve(600, now); check('fourth reserve denied (per-minute cap)', r4.ok === false && r4.reason === 'utterance-budget');
  now += 60000; check('reserve ok again after the window slides', b.tryReserve(600, now).ok === true); b.release();
}
{
  const b = new SpeechBudget({ maxPerMin: 99, maxSecPerMin: 2 }); // 2s/min budget
  let now = 1000;
  check('time-budget: first 1.5s ok', b.tryReserve(1500, now).ok === true); b.release();
  now += 100; const r = b.tryReserve(1500, now);
  check('time-budget: second 1.5s denied (exceeds 2s/min)', r.ok === false && r.reason === 'time-budget');
}
{
  // Auto-mute after repeated denials.
  const b = new SpeechBudget({ maxPerMin: 1, denyMuteThreshold: 3, muteMs: 30000 });
  let now = 1000;
  b.tryReserve(600, now); b.release();   // uses the 1 slot
  let muted = false;
  for (let i = 0; i < 5; i++) { now += 100; const r = b.tryReserve(600, now); if (r.muted) muted = true; }
  check('auto-mutes after repeated denials', muted === true);
  check('stays muted', b.tryReserve(600, now + 100).reason === 'muted');
}

console.log('\n=== estimate ===');
check('duration estimate has a floor', estimateSpeechMs('') >= 600);
check('duration estimate scales with length', estimateSpeechMs('가'.repeat(30)) > estimateSpeechMs('가'.repeat(5)));

// ── reply-voice masking (redactOpaqueTokens) ──
check('key with digits is masked', redactOpaqueTokens('키 sk-proj-B3cD4efG5hiJ6klM7nO8pqR9stU0 끝') === '키 [가림] 끝');
check('long digit run is masked', redactOpaqueTokens('Read 123456789012345678901.') === 'Read [가림].');
check('mixed-case run without digits is masked', redactOpaqueTokens('x AbCdEfGhIjKlMnOpQrStUv y') === 'x [가림] y');
check('long readable kebab name stays', redactOpaqueTokens('Use get-computer-use-status next.') === 'Use get-computer-use-status next.');
check('long lower-case word stays', redactOpaqueTokens('internationalization works') === 'internationalization works');
check('full-width key is folded and masked', redactOpaqueTokens('ＡｂＣｄＥｆＧｈＩｊＫｌＭｎＯｐＱｒＳ１') === '[가림]');
check('a combining mark after a 20-char key does not shorten the run (no recomposition)', redactOpaqueTokens('Ab1Cd2Ef3Gh4Ij5Kl6Mn\u0301').startsWith('[가림]'));
check('unrelated compatibility text is left alone (⒈ stays, ㅋ stays U+314B)', redactOpaqueTokens('해야 할 일은 ⒈ 로그를 본다') === '해야 할 일은 ⒈ 로그를 본다' && redactOpaqueTokens('ㅋㅋ').codePointAt(0) === 0x314B);
check('a multi-letter compatibility char inside a key is judged by its NFKD (Ⅳ → IV)', redactOpaqueTokens('Ab1Cd2Ef3Gh4Ij5Kl6ⅣZ') === '[가림]');
check('a combining mark INSIDE a key does not split the run', redactOpaqueTokens('A\u0301b1Cd2Ef3Gh4Ij5Kl6Mnop') === '[가림]');
check('non-key text is never rewritten (2³ stays 2³)', redactOpaqueTokens('정답은 2³입니다.') === '정답은 2³입니다.');
check('a precomposed accented letter inside a key counts like its base letter (É)', redactOpaqueTokens('Ab1Cd2Ef3Éh4Ij5Kl6Mn') === '[가림]' && redactOpaqueTokens('Ab1Cd2Ef3Gh4Ij5Kl6Mnéop') === '[가림]');
check('accented words outside keys are untouched (café)', redactOpaqueTokens('café 에서 만나요') === 'café 에서 만나요');
check('19-char run is not touched', redactOpaqueTokens('Ab1Cd2Ef3Gh4Ij5Kl6M') === 'Ab1Cd2Ef3Gh4Ij5Kl6M');

// ── VORTEX_CU_SPEAK_LOCK_WAIT_MS — one parser for server, renderer and hook ──
check('lock wait: unset → default', lockWaitMsFromEnv({}) === 60000);
check('lock wait: empty string → default (not 0)', lockWaitMsFromEnv({ VORTEX_CU_SPEAK_LOCK_WAIT_MS: '' }) === 60000);
check('lock wait: "0" → 0 (skip if busy)', lockWaitMsFromEnv({ VORTEX_CU_SPEAK_LOCK_WAIT_MS: '0' }) === 0);
check('lock wait: garbage / negative → default', lockWaitMsFromEnv({ VORTEX_CU_SPEAK_LOCK_WAIT_MS: 'x' }) === 60000 && lockWaitMsFromEnv({ VORTEX_CU_SPEAK_LOCK_WAIT_MS: '-5' }) === 60000);
check('lock wait: capped at 5 min', lockWaitMsFromEnv({ VORTEX_CU_SPEAK_LOCK_WAIT_MS: '999999' }) === 300000);

console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
