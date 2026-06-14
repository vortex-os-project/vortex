#!/usr/bin/env node
// Unit tests for speech safety (design §22.3; codex r1 HIGH/MED). Pure — no audio, no screen — runs anywhere.
// Run: node scripts/test-speech-safety.mjs
import { sanitizeForSpeech, buildUtterance, estimateSpeechMs, SpeechBudget } from './speech-safety.mjs';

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

console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
