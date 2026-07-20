#!/usr/bin/env node
// Unit tests for num-hangul.mjs (spoken Korean numerals in reply-voice).
// Run: npm run test:num  (or: node scripts/test-num-hangul.mjs). Pure — no fs/env.
import { nativeCount, countHangul, spokenNumerals } from './num-hangul.mjs';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
const eq = (name, got, want) => check(name, got === want, `got ${JSON.stringify(got)}`);

console.log('=== nativeCount / countHangul ===');
eq('1 → 한', nativeCount(1), '한');
eq('4 → 네', nativeCount(4), '네');
eq('20 → 스무', nativeCount(20), '스무');
eq('21 → 스물한', nativeCount(21), '스물한');
eq('45 → 마흔다섯', nativeCount(45), '마흔다섯');
eq('99 → 아흔아홉', nativeCount(99), '아흔아홉');
eq('100 → 백', countHangul(100), '백');
eq('120 → 백스무 (determiner stays consistent — Codex r1 #7)', countHangul(120), '백스무');
eq('145 → 백마흔다섯', countHangul(145), '백마흔다섯');
eq('1230 → 천이백서른', countHangul(1230), '천이백서른');
eq('0 → null (leave digits)', countHangul(0), null);
eq('100000 → null (too large)', countHangul(100000), null);

console.log('=== spokenNumerals: counters ===');
eq('6번째 → 여섯 번째 (owner case 2026-07-21)', spokenNumerals('같은 계열로는 6번째라'), '같은 계열로는 여섯 번째라');
eq('1번째 → 첫 번째', spokenNumerals('1번째 항목'), '첫 번째 항목');
eq('85개 → 여든다섯 개', spokenNumerals('85개'), '여든다섯 개');
eq('145개 → 백마흔다섯 개', spokenNumerals('145개'), '백마흔다섯 개');
eq('20개 → 스무 개', spokenNumerals('20개'), '스무 개');
eq('24시간 → 스물네 시간', spokenNumerals('24시간'), '스물네 시간');
eq('12건 → 열두 건', spokenNumerals('12건'), '열두 건');
eq('3시 → 세 시 (clock, 1–12)', spokenNumerals('3시 30분'), '세 시 30분');
eq('1,234개 → 천이백서른네 개 (comma inside match)', spokenNumerals('1,234개'), '천이백서른네 개');

console.log('=== spokenNumerals: ranges ===');
eq('4~5개 → 네다섯 개 (owner case 2026-07-21)', spokenNumerals('지정 단어가 4~5개 쌓여서'), '지정 단어가 네다섯 개 쌓여서');
eq('4-5개 → 네다섯 개 (hyphen separator — Codex r1 #3)', spokenNumerals('4-5개'), '네다섯 개');
eq('3~10개 → 세 개에서 열 개', spokenNumerals('3~10개'), '세 개에서 열 개');
eq('3개~10개 → 세 개에서 열 개 (both-sides counter — Codex r1 #3)', spokenNumerals('3개~10개'), '세 개에서 열 개');
eq('1~2번째 → 첫 번째에서 두 번째 (no fused ordinal — Codex r1 #6)', spokenNumerals('1~2번째'), '첫 번째에서 두 번째');
eq('1~2가지 → 한두 가지', spokenNumerals('1~2가지'), '한두 가지');
eq('bare tilde 7/13~7/18 → 에서', spokenNumerals('7/13~7/18 주간'), '7/13에서 7/18 주간');
eq('16시 17분~16시 39분 → 에서', spokenNumerals('16시 17분~16시 39분'), '16시 17분에서 16시 39분');
eq('3~4시 → 세 시에서 네 시 (clock range, no fused — Codex r2 #4)', spokenNumerals('3~4시'), '세 시에서 네 시');
eq('3시 17분~4시 39분 → tilde survives conversion (Codex r2 #5)', spokenNumerals('3시 17분~4시 39분'), '세 시 17분에서 네 시 39분');

console.log('=== spokenNumerals: must NOT convert ===');
eq('3.5개 (decimal) unchanged', spokenNumerals('3.5개'), '3.5개');
eq('3개월 (Sino compound) unchanged', spokenNumerals('3개월'), '3개월');
eq('300달러 (currency) unchanged', spokenNumerals('300달러'), '300달러');
eq('3번 포트 (number, ambiguous counter dropped — Codex r1 #1)', spokenNumerals('3번 포트'), '3번 포트');
eq('20대 사용자 (age band — Codex r1 #1)', spokenNumerals('20대 사용자'), '20대 사용자');
eq('3장에서는 (chapter — Codex r1 #1)', spokenNumerals('3장에서는'), '3장에서는');
eq('제3시 (제-prefixed) unchanged', spokenNumerals('제3시'), '제3시');
eq('제 3시 (제 + space — Codex r1 #2)', spokenNumerals('제 3시'), '제 3시');
eq('문제 3개 → 문제 세 개 (제-final word converts — Codex r2 #1)', spokenNumerals('문제 3개'), '문제 세 개');
eq('과제 2건 → 과제 두 건 (Codex r2 #1)', spokenNumerals('과제 2건'), '과제 두 건');
eq('제1~2번째 stays whole (no partial tail — Codex r2 #2)', spokenNumerals('제1~2번째'), '제1~2번째');
eq('6시그마 unchanged (시 needs boundary/particle — Codex r2 #3)', spokenNumerals('6시그마'), '6시그마');
eq('3시까지 → 세 시까지 (particle allowed)', spokenNumerals('3시까지'), '세 시까지');
eq('6시가 되면 → 여섯 시가 (postposition — Codex r3 #1)', spokenNumerals('6시가 되면'), '여섯 시가 되면');
eq('6시마다 → 여섯 시마다 (Codex r3 #1)', spokenNumerals('6시마다'), '여섯 시마다');
eq('제1~<spaces>2번째 stays whole (bounded spacing — Codex r3 #2)', spokenNumerals('제1~           2번째'), '제1~           2번째');
eq('03개 (leading zero = identifier — Codex r1 #5)', spokenNumerals('03개'), '03개');
eq('16시 (clock ≥13 reads Sino)', spokenNumerals('16시'), '16시');
eq('1,234원 (Sino counter — comma kept, Codex r1 #4)', spokenNumerals('1,234원'), '1,234원');
eq('0개 unchanged', spokenNumerals('0개'), '0개');
eq('45분 (Sino counter) unchanged', spokenNumerals('45분'), '45분');
eq('2026년 unchanged', spokenNumerals('2026년 7월 21일'), '2026년 7월 21일');
eq('2026-07-21 (hyphen date) unchanged', spokenNumerals('2026-07-21'), '2026-07-21');
eq('3시간~2일 (mixed units — left converts alone, tilde → 에서)', spokenNumerals('3시간~2일'), '세 시간에서 2일');
eq('no digits fast path', spokenNumerals('숫자 없는 문장'), '숫자 없는 문장');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
