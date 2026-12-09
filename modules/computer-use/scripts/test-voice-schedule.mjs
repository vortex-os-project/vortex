#!/usr/bin/env node
// 음성 시간표(voice-schedule.mjs) 시험. Run: npm run test:schedule
//   1) 순수 판정: 경계(07:59/08:00/17:50/17:51), 주말, 공휴일, 자정 넘김, 여러 규칙, 시간대, 잘못된 설정, 환경변수.
//   2) 설정 파일 읽기(임시 폴더): 상대 경로 공휴일 표, 표를 못 읽을 때, 깨진 JSON.
//   3) (Windows) 실제 MCP 서버를 띄워 speak 도구 경로 확인 — 소리 없이: 시간 밖 → skipped, 시간 안 → WAV 로만 렌더.
//      VORTEX_CU_STATE_DIR 를 임시 폴더로 돌려 실제 목소리 장부·잠금은 건드리지 않는다. 건너뛰기: --no-server.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateVoiceSchedule, checkVoiceSchedule, parseDays, parseHM, compileSchedule, prevDate, localParts, untilInstantMs } from './voice-schedule.mjs';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
const KST = (iso) => new Date(`${iso}+09:00`);   // 한국 시각으로 적은 시각
const WORK = { tz: 'Asia/Seoul', rules: [{ days: 'mon-fri', from: '08:00', to: '17:50' }], holidayMode: 'off' };
const ev = (raw, iso, opts = {}) => evaluateVoiceSchedule(raw, KST(iso), opts);
const HOL = new Set(['2026-12-25', '2027-01-01']);

console.log('=== 기본: 시간표 없음 = 늘 말함 ===');
check('voiceSchedule 없음 → 허용', ev(undefined, '2026-12-05T03:00').allow === true && ev(undefined, '2026-12-05T03:00').code === 'no-schedule');
check('null → 허용', ev(null, '2026-12-05T03:00').allow === true);
check('false → 허용', ev(false, '2026-12-05T03:00').allow === true);

console.log('=== 평일 08:00~17:50 경계 (2026-12-03 목) ===');
check('07:59 → 안 됨', ev(WORK, '2026-12-03T07:59').allow === false);
check('08:00 → 됨', ev(WORK, '2026-12-03T08:00').allow === true);
check('17:50 → 됨(포함)', ev(WORK, '2026-12-03T17:50').allow === true);
check('17:50:59 → 됨(분 단위 포함)', ev(WORK, '2026-12-03T17:50:59').allow === true);
check('17:51 → 안 됨', ev(WORK, '2026-12-03T17:51').allow === false);
const out = ev(WORK, '2026-12-03T17:51');
check('시간 밖 이유에 "글로만" 안내와 현지 시각', out.code === 'outside' && /글로만/.test(out.reason) && /17:51/.test(out.reason), out.reason);

console.log('=== 주말 ===');
check('토 10:00 → 안 됨', ev(WORK, '2026-12-05T10:00').allow === false);
check('일 10:00 → 안 됨', ev(WORK, '2026-12-06T10:00').allow === false);
check('월 10:00 → 됨', ev(WORK, '2026-12-07T10:00').allow === true);

console.log('=== 임시 예외(override) ===');
{
  const ON = { ...WORK, override: { mode: 'on', until: '2026-12-06 18:00' } };
  const r1 = ev(ON, '2026-12-05T19:00');   // 토요일 저녁, 평소엔 안 됨
  check('토 19:00 + on 예외 → 말함', r1.allow === true && r1.code === 'override-on', JSON.stringify(r1));
  check('끝 시각 그 분(18:00)까지 포함', ev(ON, '2026-12-06T18:00').code === 'override-on');
  check('끝난 뒤(18:01) → 평소 규칙(일요일이라 안 됨)', ev(ON, '2026-12-06T18:01').code === 'outside');
  check('끝난 뒤 평일 근무 시간 → 평소대로 말함', ev(ON, '2026-12-07T10:00').code === 'in-window');
  const MUTE = { ...WORK, override: { mode: 'mute', until: '2026-12-03 12:00' } };
  const r2 = ev(MUTE, '2026-12-03T10:00');
  check('평일 근무 시간 + mute 예외 → 안 말함, 끝 시각 안내', r2.allow === false && r2.code === 'override-mute' && /12:00/.test(r2.reason), r2.reason);
  check('mute 예외 끝난 뒤 → 평소대로 말함', ev(MUTE, '2026-12-03T12:01').code === 'in-window');
  check('on 예외도 공휴일보다 앞섬', ev({ ...ON, override: { mode: 'on', until: '2026-12-25 23:00' } }, '2026-12-25T10:00', { holidays: HOL }).code === 'override-on');
  const far = ev({ ...WORK, override: { mode: 'on', until: '2027-12-06 18:00' } }, '2026-12-05T19:00');
  check('31일보다 먼 끝 시각(오타로 봄) → 안 말함', far.allow === false && far.code === 'invalid' && /31일/.test(far.reason), far.reason);
  for (const [label, o] of [['형식 오류', { mode: 'on', until: '내일 6시' }], ['없는 날', { mode: 'on', until: '2026-02-30 10:00' }],
    ['시각 오류', { mode: 'on', until: '2026-12-06 24:00' }], ['모드 오류', { mode: 'loud', until: '2026-12-06 18:00' }], ['배열', ['on']]]) {
    const r = ev({ ...WORK, override: o }, '2026-12-05T19:00');
    check(`잘못된 예외(${label}) → 안 말함 + 설정 오류`, r.allow === false && r.code === 'invalid' && /override/.test(r.reason), r.reason);
  }
  check('override: null → 없는 것과 같음', ev({ ...WORK, override: null }, '2026-12-05T19:00').code === 'outside');
  check('환경변수 mute 가 on 예외보다 앞섬', ev(ON, '2026-12-05T19:00', { envMode: 'mute' }).code === 'env-mute');
  // 일광절약시간: 뉴욕 2026-11-01 01:00~01:59 가 두 번 온다. 끝 시각은 "처음" 01:30 → 시계가 돌아가도 안 살아남.
  const NY = { tz: 'America/New_York', rules: [{ days: 'daily', from: '09:00', to: '17:00' }], override: { mode: 'on', until: '2026-11-01 01:30' } };
  const nyAt = (z) => evaluateVoiceSchedule(NY, new Date(z));
  check('서머타임: 첫 01:30(05:30Z)까지 on', nyAt('2026-11-01T05:30:30Z').code === 'override-on');
  check('서머타임: 첫 01:31(05:31Z) → 끝남', nyAt('2026-11-01T05:31:00Z').code === 'outside');
  check('서머타임: 시계가 돌아간 두 번째 01:00(06:00Z)에도 다시 안 살아남', nyAt('2026-11-01T06:00:00Z').code === 'outside', JSON.stringify(nyAt('2026-11-01T06:00:00Z')));
  check('봄 건너뛴 시각(뉴욕 02:30): 03:00 EDT(07:00Z) 직전까지', untilInstantMs('2026-03-08 02:30', 'America/New_York') === Date.parse('2026-03-08T07:00:00Z') - 1);
  const gap = (z) => evaluateVoiceSchedule({ tz: 'America/New_York', rules: [{ days: 'daily', from: '00:00', to: '23:59' }], override: { mode: 'mute', until: '2026-03-08 02:30' } }, new Date(z)).code;
  check('봄 건너뛴 시각: 01:45 EST 에는 아직 mute', gap('2026-03-08T06:45:00Z') === 'override-mute');
  check('봄 건너뛴 시각: 03:00 EDT 부터 평소 규칙', gap('2026-03-08T07:00:00Z') === 'in-window');
  check('하루가 통째로 없는 경우(사모아 2011-12-30): 다음 유효 시각 직전까지', untilInstantMs('2011-12-30 12:30', 'Pacific/Apia') === Date.parse('2011-12-30T10:00:00Z') - 1);
  check('untilInstantMs: 서울은 단순 변환(18:00:59.999 KST)', untilInstantMs('2026-12-06 18:00', 'Asia/Seoul') === Date.parse('2026-12-06T09:00:59.999Z'));
  check('"T" 구분자도 받음', ev({ ...WORK, override: { mode: 'on', until: '2026-12-06T18:00' } }, '2026-12-05T19:00').code === 'override-on');
}

console.log('=== 공휴일 ===');
check('공휴일(금 12-25) 10:00 → 안 됨', ev(WORK, '2026-12-25T10:00', { holidays: HOL }).allow === false);
check('공휴일 이유 코드 holiday', ev(WORK, '2026-12-25T10:00', { holidays: HOL }).code === 'holiday');
check('holidayMode rules → 공휴일도 평소대로', ev({ ...WORK, holidayMode: 'rules' }, '2026-12-25T10:00', { holidays: HOL }).allow === true);
check('공휴일 표 못 읽음 → 경고 + 요일·시각만', (() => { const r = ev({ ...WORK, holidays: 'x.json' }, '2026-12-25T10:00', { holidaysError: '공휴일 표를 읽지 못했습니다(x.json): ENOENT' }); return r.allow === true && r.warnings.length === 1; })());
check('설정 안의 날짜 배열도 공휴일', ev({ ...WORK, holidays: ['2026-12-25'] }, '2026-12-25T10:00').allow === false);

console.log('=== 자정 넘김 (22:00~02:00, 시작 요일 기준) ===');
const NIGHT = { tz: 'Asia/Seoul', rules: [{ days: 'fri', from: '22:00', to: '02:00' }] };
check('금 21:59 → 안 됨', ev(NIGHT, '2026-12-04T21:59').allow === false);
check('금 22:00 → 됨', ev(NIGHT, '2026-12-04T22:00').allow === true);
check('토 01:30 → 됨(금요일 창)', ev(NIGHT, '2026-12-05T01:30').allow === true);
check('토 02:00 → 됨(포함)', ev(NIGHT, '2026-12-05T02:00').allow === true);
check('토 02:01 → 안 됨', ev(NIGHT, '2026-12-05T02:01').allow === false);
check('금 01:30 → 안 됨(목요일은 규칙 없음)', ev(NIGHT, '2026-12-04T01:30').allow === false);
check('시작일이 공휴일이면 넘긴 새벽도 안 됨', ev(NIGHT, '2026-12-26T01:00', { holidays: HOL }).allow === false);
check('월말·연말 넘김: 2027-01-01 00:30, 시작 12-31(목) 규칙 thu', ev({ tz: 'Asia/Seoul', rules: [{ days: 'thu', from: '23:00', to: '01:00' }] }, '2027-01-01T00:30').allow === true);

console.log('=== 여러 규칙(합집합) ===');
const MULTI = { tz: 'Asia/Seoul', rules: [{ days: 'mon-fri', from: '08:00', to: '12:00' }, { days: 'mon-fri', from: '13:00', to: '17:50' }, { days: 'sat,sun', from: '10:00', to: '11:00' }] };
check('평일 12:30(점심) → 안 됨', ev(MULTI, '2026-12-03T12:30').allow === false);
check('평일 13:00 → 됨', ev(MULTI, '2026-12-03T13:00').allow === true);
check('토 10:30 → 됨', ev(MULTI, '2026-12-05T10:30').allow === true);
check('토 11:01 → 안 됨', ev(MULTI, '2026-12-05T11:01').allow === false);
check('빈 rules → 늘 안 됨(허용 창 없음)', ev({ tz: 'Asia/Seoul', rules: [] }, '2026-12-03T10:00').allow === false);
check('days 만(시간 없음) → 하루 종일', ev({ tz: 'Asia/Seoul', rules: [{ days: '주말' }] }, '2026-12-05T03:00').allow === true);

console.log('=== 시간대 ===');
// 2026-12-03 00:30 UTC = 한국 09:30(목) / 뉴욕 12-02 19:30(수)
const t = new Date('2026-12-03T00:30:00Z');
check('Asia/Seoul 로 보면 근무 시간', evaluateVoiceSchedule(WORK, t).allow === true);
check('America/New_York 로 보면 밖', evaluateVoiceSchedule({ ...WORK, tz: 'America/New_York' }, t).allow === false);
check('localParts 한국 날짜·요일', JSON.stringify(localParts(t, 'Asia/Seoul')) === JSON.stringify({ date: '2026-12-03', dow: 4, min: 570, hm: '09:30' }), JSON.stringify(localParts(t, 'Asia/Seoul')));
check('prevDate 연초', prevDate('2027-01-01') === '2026-12-31');
check('prevDate 윤년 3-1', prevDate('2028-03-01') === '2028-02-29');

console.log('=== 요일·시각 표기 ===');
const ds = (s) => [...parseDays(s)].sort().join('');
check('mon-fri', ds('mon-fri') === '12345');
check('fri-mon(넘어가는 범위)', ds('fri-mon') === '0156');
check('weekdays / weekend / daily', ds('weekdays') === '12345' && ds('weekend') === '06' && ds('daily') === '0123456');
check('한글 월-금 / 토,일 / 평일', ds('월-금') === '12345' && ds('토,일') === '06' && ds('평일') === '12345');
check('배열 ["mon","Wed"]', ds(['mon', 'Wed']) === '13');
check('parseHM 08:00 / 17:50', parseHM('08:00') === 480 && parseHM('17:50') === 1070);

console.log('=== 잘못된 설정 → 말하지 않음 + 이유 ===');
const bads = [
  ['rules 가 배열 아님', { rules: 'mon-fri' }],
  ['모르는 요일', { rules: [{ days: 'mon-fry', from: '08:00', to: '17:50' }] }],
  ['시각 형식', { rules: [{ days: 'mon-fri', from: '8시', to: '17:50' }] }],
  ['시각 범위 25:00', { rules: [{ days: 'mon-fri', from: '08:00', to: '25:00' }] }],
  ['from 만 있음', { rules: [{ days: 'mon-fri', from: '08:00' }] }],
  ['모르는 tz', { tz: 'Asia/Seol', rules: [{ days: 'daily' }] }],
  ['holidayMode 오타', { rules: [{ days: 'daily' }], holidayMode: 'of' }],
  ['includeBeep 문자열', { rules: [{ days: 'daily' }], includeBeep: 'yes' }],
  ['voiceSchedule 이 문자열', 'weekdays 8-18'],
];
for (const [name, raw] of bads) {
  const r = ev(raw, '2026-12-03T10:00');
  check(`${name} → 안 됨(invalid)`, r.allow === false && r.code === 'invalid' && /글로만/.test(r.reason), r.reason);
}
let threw = false; try { compileSchedule({ rules: [{ days: 'xyz' }] }); } catch (e) { threw = /rules\[0\]/.test(e.message); }
check('오류 메시지가 몇 번째 규칙인지 알려 줌', threw);

console.log('=== 환경변수 덮어쓰기 ===');
check('off → 시간 밖이어도 말함', ev(WORK, '2026-12-05T03:00', { envMode: 'off' }).allow === true);
check('off → 잘못된 설정이어도 말함', ev({ rules: 'x' }, '2026-12-05T03:00', { envMode: 'off' }).allow === true);
check('mute → 시간 안이어도 안 말함', ev(WORK, '2026-12-03T10:00', { envMode: 'mute' }).allow === false);
check('mute → 시간표 없어도 안 말함', ev(undefined, '2026-12-03T10:00', { envMode: 'MUTE' }).allow === false);
check('모르는 값 → 무시 + 경고', (() => { const r = ev(WORK, '2026-12-03T10:00', { envMode: 'quiet' }); return r.allow === true && r.warnings.length === 1; })());

console.log('=== 설정 파일 안의 덮어쓰기 "off" / "mute" (훅과 서버에 똑같이 닿음) ===');
check('"voiceSchedule": "off" → 늘 말함', ev('off', '2026-12-05T03:00').allow === true);
check('"voiceSchedule": "mute" → 늘 안 말함', (() => { const r = ev('mute', '2026-12-03T10:00'); return r.allow === false && r.code === 'env-mute'; })());
check('"voiceSchedule": true → invalid(무음)', ev(true, '2026-12-03T10:00').code === 'invalid');

console.log('=== beep (includeBeep) ===');
check('기본: beep 은 시간 밖이어도 울림', ev(WORK, '2026-12-05T03:00', { kind: 'beep' }).allow === true);
check('includeBeep:true → beep 도 시간표', ev({ ...WORK, includeBeep: true }, '2026-12-05T03:00', { kind: 'beep' }).allow === false);
check('includeBeep:true, 시간 안 → 울림', ev({ ...WORK, includeBeep: true }, '2026-12-03T10:00', { kind: 'beep' }).allow === true);
check('mute 여도 includeBeep 없으면 beep 은 그대로', ev(WORK, '2026-12-03T10:00', { kind: 'beep', envMode: 'mute' }).allow === true);

console.log('=== 설정 파일 읽기(임시 폴더) ===');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-sched-test-'));
const cfgP = path.join(tmp, 'computer-use.config.json');
fs.mkdirSync(path.join(tmp, 'data'));
fs.writeFileSync(path.join(tmp, 'data', 'holidays-kr.json'), JSON.stringify({ _설명: '시험', 2026: ['2026-12-25'] }));
const env0 = {};
fs.writeFileSync(cfgP, JSON.stringify({ replyVoice: { budgetSeconds: 45 }, voiceSchedule: { ...WORK, holidays: 'data/holidays-kr.json' } }));
check('상대 경로 공휴일 표 → 크리스마스 안 됨', checkVoiceSchedule({ configPath: cfgP, now: KST('2026-12-25T10:00'), env: env0 }).code === 'holiday');
check('같은 설정, 평일 → 됨', checkVoiceSchedule({ configPath: cfgP, now: KST('2026-12-24T10:00'), env: env0 }).allow === true);
fs.writeFileSync(path.join(tmp, 'data', 'hol-bom.json'), '\uFEFF' + JSON.stringify({ 2026: ['2026-12-25'] }));
fs.writeFileSync(cfgP, JSON.stringify({ voiceSchedule: { ...WORK, holidays: 'data/hol-bom.json' } }));
check('BOM 붙은 공휴일 표도 읽음(PowerShell 5.1 저장본)', checkVoiceSchedule({ configPath: cfgP, now: KST('2026-12-25T10:00'), env: env0 }).code === 'holiday');
fs.writeFileSync(path.join(tmp, 'data', 'hol-bad.json'), '{"SECRET_TOKEN_abc": [');
fs.writeFileSync(cfgP, JSON.stringify({ voiceSchedule: { ...WORK, holidays: 'data/hol-bad.json' } }));
const badHol = checkVoiceSchedule({ configPath: cfgP, now: KST('2026-12-25T10:00'), env: env0 });
check('깨진 공휴일 표 경고에 파일 내용이 섞이지 않음', badHol.warnings.length === 1 && !/SECRET/.test(badHol.warnings[0]), badHol.warnings[0]);
fs.writeFileSync(cfgP, JSON.stringify({ voiceSchedule: { ...WORK, holidays: 'data/없는표.json' } }));
const miss = checkVoiceSchedule({ configPath: cfgP, now: KST('2026-12-25T10:00'), env: env0 });
check('표 파일 없음 → 경고 남기고 요일·시각대로(허용)', miss.allow === true && miss.warnings.length === 1, miss.warnings[0]);
fs.writeFileSync(cfgP, '{ "replyVoice": { "budgetSeconds": 45 }, ');
check('깨진 JSON, voiceSchedule 언급 없음 → 기존 동작(허용)', checkVoiceSchedule({ configPath: cfgP, now: KST('2026-12-05T03:00'), env: env0 }).allow === true);
fs.writeFileSync(cfgP, '{ "voiceSchedule": { "rules": [ } ');
const brk = checkVoiceSchedule({ configPath: cfgP, now: KST('2026-12-03T10:00'), env: env0 });
check('깨진 JSON, voiceSchedule 언급 있음 → 안 말함 + 이유', brk.allow === false && brk.code === 'invalid', brk.reason);
check('설정 파일 자체가 없음 → 허용', checkVoiceSchedule({ configPath: path.join(tmp, 'none.json'), now: KST('2026-12-05T03:00'), env: env0 }).allow === true);
fs.writeFileSync(cfgP, '\uFEFF' + JSON.stringify({ voiceSchedule: WORK }));
check('BOM 붙은 설정도 읽음', checkVoiceSchedule({ configPath: cfgP, now: KST('2026-12-05T10:00'), env: env0 }).code === 'outside');

// ── 2b) 답변 자동 읽기 훅: 시간 밖이면 transcript 를 기다리지 않고 조용히 끝내고 진단에 이유를 남긴다 ──
if (process.platform === 'win32') {
  console.log('=== 답변 읽기 훅(speak-reply-hook) ===');
  const { spawnSync } = await import('node:child_process');
  const hook = path.join(path.dirname(fileURLToPath(import.meta.url)), 'speak-reply-hook.mjs');
  const hstate = path.join(tmp, 'hook-state'); fs.mkdirSync(hstate);
  const tp = path.join(tmp, 'transcript.jsonl'); fs.writeFileSync(tp, '');
  const runHook = (schedule, extra = {}) => {
    fs.writeFileSync(cfgP, JSON.stringify({ voiceSchedule: schedule }));
    try { fs.unlinkSync(path.join(hstate, 'reply-voice-diag.jsonl')); } catch {}
    const env = { ...process.env, VORTEX_CU_STATE_DIR: hstate, VORTEX_CU_REPLY_SETTLE_MS: '400', ...extra };
    delete env.VORTEX_CU_CONFIG; delete env.VORTEX_CU_REPLY_VOICE; if (!extra.VORTEX_CU_VOICE_SCHEDULE) delete env.VORTEX_CU_VOICE_SCHEDULE;
    // run inside Claude Code, CLAUDE_PROJECT_DIR points at a real instance whose config the hook would read first
    if (!extra.CLAUDE_PROJECT_DIR) delete env.CLAUDE_PROJECT_DIR;
    const t0 = Date.now();
    spawnSync(process.execPath, [hook], { input: JSON.stringify({ transcript_path: tp, cwd: tmp }), env, timeout: 30000 });
    let last = null; try { last = JSON.parse(fs.readFileSync(path.join(hstate, 'reply-voice-diag.jsonl'), 'utf8').trim().split('\n').pop()); } catch {}
    return { last, ms: Date.now() - t0 };
  };
  const h1 = runHook({ tz: 'Asia/Seoul', rules: [] });
  check('시간 밖 → 진단 skip:"voice-schedule"', h1.last && h1.last.skip === 'voice-schedule' && h1.last.schedule === 'outside', JSON.stringify(h1.last));
  const h2 = runHook({ tz: 'Asia/Seoul', rules: [{ days: 'daily' }] });
  check('시간 안 → 시간표가 막지 않음(빈 transcript 라 no-closing-text)', h2.last && h2.last.skip === 'no-closing-text', JSON.stringify(h2.last));
  const h3 = runHook({ tz: 'Asia/Seoul', rules: [] }, { VORTEX_CU_VOICE_SCHEDULE: 'off' });
  check('VORTEX_CU_VOICE_SCHEDULE=off → 훅도 시간표 무시', h3.last && h3.last.skip === 'no-closing-text', JSON.stringify(h3.last));
  const h4 = runHook('mute');
  check('설정 "voiceSchedule": "mute" → 훅도 안 말함(환경변수 없이)', h4.last && h4.last.skip === 'voice-schedule' && h4.last.schedule === 'env-mute', JSON.stringify(h4.last));
  const h5 = runHook({ rules: [{ days: 'mon-fry' }] });
  check('설정 오류 → 훅 진단에 이유까지 남김', h5.last && h5.last.schedule === 'invalid' && /mon-fry/.test(h5.last.reason || ''), JSON.stringify(h5.last));
  const h6 = runHook({ tz: 'Asia/Seoul', rules: [{ days: 'daily' }], holidays: 'data/없는표.json' });
  check('공휴일 표 못 읽음 → 훅 진단에 경고 남김', h6.last && Array.isArray(h6.last.scheduleWarnings) && h6.last.scheduleWarnings.length === 1, JSON.stringify(h6.last));
}

// ── 3) 실제 speak 도구 경로(소리 없이) ─────────────────────────────────────────
if (process.platform === 'win32' && !process.argv.includes('--no-server')) {
  console.log('=== speak 도구 경로: 실제 MCP 서버(임시 상태 폴더, WAV 렌더) ===');
  let Client, StdioClientTransport;
  try {
    ({ Client } = await import('@modelcontextprotocol/sdk/client/index.js'));
    ({ StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js'));
  } catch { console.log('  SKIP  @modelcontextprotocol/sdk 없음'); }
  if (Client) {
    const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-stdio.mjs');
    const state = path.join(tmp, 'state'), wav = path.join(tmp, 'wav');
    fs.mkdirSync(state); fs.mkdirSync(wav);
    const meta = (res) => { try { return JSON.parse(res.content.find((c) => c.type === 'text').text); } catch { return {}; } };
    const run = async (schedule, envExtra, fn) => {
      fs.writeFileSync(cfgP, JSON.stringify({ voiceSchedule: schedule }));
      const env = { ...process.env, VORTEX_CU_CONFIG: cfgP, VORTEX_CU_STATE_DIR: state, VORTEX_CU_SPEAK_TOWAV_DIR: wav, VORTEX_CU_TTS_ENGINE: 'heami', VORTEX_CU_TTS_VOICE: 'M1', VORTEX_CU_DUCK: 'off', ...envExtra };
      delete env.VORTEX_CU_VOICE_SCHEDULE; Object.assign(env, envExtra);
      const client = new Client({ name: 'cu-sched-test', version: '0.1.0' }, { capabilities: {} });
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath], env, stderr: 'ignore' }));
      try { return await fn(client); } finally { await client.close(); }
    };
    const NEVER = { tz: 'Asia/Seoul', rules: [] };                       // 허용 창 없음 = 지금은 늘 시간 밖
    const ALWAYS = { tz: 'Asia/Seoul', rules: [{ days: 'daily' }] };     // 하루 종일
    await run(NEVER, {}, async (c) => {
      const r = meta(await c.callTool({ name: 'speak', arguments: { text: '시간표 시험 문장' } }));
      check('시간 밖 speak → ok:false, skipped:"voice-schedule", reason 에 "글로만"', r.ok === false && r.skipped === 'voice-schedule' && /글로만/.test(r.reason || ''), JSON.stringify(r));
      // (includeBeep 없는 beep 은 실제로 소리가 나므로 서버 시험에서는 부르지 않는다 — 순수 판정 시험이 덮는다.)
    });
    await new Promise((r) => setTimeout(r, 300));
    check('시간 밖이면 WAV 가 하나도 안 생김(렌더러도 안 띄움)', fs.readdirSync(wav).length === 0, `${fs.readdirSync(wav).length}개`);
    await run({ ...NEVER, includeBeep: true }, {}, async (c) => {
      const b = meta(await c.callTool({ name: 'beep', arguments: { pattern: 'info' } }));
      check('includeBeep:true, 시간 밖 → beep 건너뜀', b.ok === false && b.skipped === 'voice-schedule', JSON.stringify(b));
    });
    await run(ALWAYS, {}, async (c) => {
      const r = meta(await c.callTool({ name: 'speak', arguments: { text: '시간표 시험 문장' } }));
      check('시간 안 speak → ok:true(WAV 로만 렌더, 소리 없음)', r.ok === true, JSON.stringify(r));
      // 설정을 서버가 떠 있는 동안 바꾸면 다음 호출부터 반영(재시작 불필요)
      fs.writeFileSync(cfgP, JSON.stringify({ voiceSchedule: NEVER }));
      const r2 = meta(await c.callTool({ name: 'speak', arguments: { text: '두 번째' } }));
      check('설정을 바꾸면 다음 호출에 바로 반영', r2.skipped === 'voice-schedule', JSON.stringify(r2));
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && !fs.readdirSync(wav).some((n) => n.endsWith('.wav') && fs.statSync(path.join(wav, n)).size > 1000)) await new Promise((r) => setTimeout(r, 250));
    });
    check('시간 안 첫 문장은 WAV 로 렌더됨', fs.readdirSync(wav).filter((n) => n.endsWith('.wav')).length === 1, fs.readdirSync(wav).join(','));
    await run(NEVER, { VORTEX_CU_VOICE_SCHEDULE: 'off' }, async (c) => {
      const r = meta(await c.callTool({ name: 'speak', arguments: { text: '덮어쓰기' } }));
      check('VORTEX_CU_VOICE_SCHEDULE=off → 시간 밖이어도 말함', r.ok === true, JSON.stringify(r));
    });
    await run(ALWAYS, { VORTEX_CU_VOICE_SCHEDULE: 'mute' }, async (c) => {
      const r = meta(await c.callTool({ name: 'speak', arguments: { text: '덮어쓰기' } }));
      check('VORTEX_CU_VOICE_SCHEDULE=mute → 시간 안이어도 안 말함', r.skipped === 'voice-schedule' && r.schedule === 'env-mute', JSON.stringify(r));
    });
    await run({ ...ALWAYS, holidays: 'data/없는표.json' }, {}, async (c) => {
      const r = meta(await c.callTool({ name: 'speak', arguments: { text: '경고 확인' } }));
      check('공휴일 표를 못 읽으면 말하되 speak 결과에 warning 을 실음', r.ok === true && /공휴일 표/.test(r.warning || ''), JSON.stringify(r));
    });
    await run('mute', {}, async (c) => {
      const r = meta(await c.callTool({ name: 'speak', arguments: { text: '설정 mute' } }));
      check('설정 "voiceSchedule": "mute" → 서버도 안 말함', r.skipped === 'voice-schedule' && r.schedule === 'env-mute', JSON.stringify(r));
    });
    await run({ rules: 'oops' }, {}, async (c) => {
      const r = meta(await c.callTool({ name: 'speak', arguments: { text: '오류' } }));
      check('잘못된 시간표 → 안 말함 + 설정 오류 이유', r.skipped === 'voice-schedule' && r.schedule === 'invalid' && /rules/.test(r.reason || ''), JSON.stringify(r));
    });
  }
}

await new Promise((r) => setTimeout(r, 500));
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
