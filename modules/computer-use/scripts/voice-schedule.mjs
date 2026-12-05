// computer-use — 음성 시간표(voiceSchedule): "언제 소리를 내도 되는가"를 정하는 순수 판정 + 설정 읽기.
//
// WHY: 음성 답변을 정해진 시간(예: 평일 08:00~17:50, 한국 시각)에만 내고 평일 야간·주말·공휴일에는 글로만
// 답하게 하려는 요구(2026-12-03). 인스턴스 쪽 PreToolUse 훅으로 speak 만 막던 것을 패키지 안으로 옮겨, 같은
// 판정이 (a) speak 도구 (b) 답변 자동 읽기 훅 (c) 화면 감시의 반사 음성에 똑같이 걸리게 한다.
//
// 설정(computer-use.config.json → voiceSchedule, 호출/턴마다 다시 읽음 — 재시작 불필요):
//   "voiceSchedule": {
//     "tz": "Asia/Seoul",                                   // IANA 시간대. 없으면 이 PC 의 시간대
//     "rules": [ { "days": "mon-fri", "from": "08:00", "to": "17:50" } ],   // 여러 개면 합집합
//     "holidays": "data/holidays-kr.json",                  // 설정 파일 폴더 기준 상대 경로 | 절대 경로 | 날짜 배열
//     "holidayMode": "off",                                 // off(공휴일은 말하지 않음, 기본) | rules(공휴일도 평소 규칙)
//     "includeBeep": false,                                 // true 면 beep 도 시간표를 따른다(기본 false)
//     "override": { "mode": "on", "until": "2026-12-06 18:00" }  // 임시 예외(선택). on|mute, tz 기준 끝 시각.
//   }                                                       //   끝나면 저절로 평소 규칙. 최대 31일. vortex-voice-override 로 쓰고 지운다.
//   - days: "mon-fri" · "sat,sun" · "weekdays" · "weekend" · "daily" · "fri-mon"(넘어가는 범위) · ["mon","wed"]
//           · 한글 "월-금" · "토,일" · "평일" · "주말" · "매일". 없으면 매일.
//   - from/to: "HH:MM"(00:00~23:59), 둘 다 포함(17:50 이면 17:50:59 까지). 둘 다 없으면 하루 종일.
//     to < from 이면 자정을 넘긴다(22:00~02:00) — 요일·공휴일은 시작한 날 기준.
//   - voiceSchedule 이 없거나 null/false 면 지금처럼 늘 말한다(기본 동작 그대로).
//   - "voiceSchedule": "off" → 시간표 무시(늘 말함) / "mute" → 늘 말하지 않음(서버·훅 모두에 닿는 전환).
//   - 환경변수 VORTEX_CU_VOICE_SCHEDULE=off|mute 가 파일보다 우선(단 .mcp.json env 는 서버에만 닿는다).
//
// 잘못된 설정의 처리(판단, 근거는 README): 시간표가 "있는데 망가진" 경우는 말하지 않고(fail-closed) 이유를
// 돌려준다. 시간표를 적었다는 것 자체가 "시간을 가려 말하라"는 뜻이라, 오타 하나로 한밤중·주말에 소리가 나는
// 쪽이 글로만 답하는 쪽보다 비싸다. 게다가 speak 결과의 reason 으로 에이전트가 사용자에게 바로 알릴 수 있어
// 조용히 묻히지 않는다(서버 stderr 경고는 아무도 못 본다). 예외: 공휴일 표 파일을 못 읽는 경우만은 요일·시각
// 규칙으로 계속 판정하고 경고만 단다 — 표 하나가 옮겨졌다고 일 년 내내 벙어리가 되는 것은 과하다.

import { readFileSync, existsSync } from 'node:fs';
import { isAbsolute, join, dirname } from 'node:path';

const DOW_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DOW_KO = ['일', '월', '화', '수', '목', '금', '토'];
// 요일 이름 → 0(일)~6(토). 영어 약어·전체 이름·한글 한 글자/요일.
const DOW_ALIASES = new Map();
DOW_KEYS.forEach((k, i) => {
  DOW_ALIASES.set(k, i);
  DOW_ALIASES.set(DOW_KO[i], i);
  DOW_ALIASES.set(`${DOW_KO[i]}요일`, i);
});
for (const [full, i] of [['sunday', 0], ['monday', 1], ['tuesday', 2], ['wednesday', 3], ['thursday', 4], ['friday', 5], ['saturday', 6],
  ['tues', 2], ['wednes', 3], ['thur', 4], ['thurs', 4]]) DOW_ALIASES.set(full, i);
const GROUPS = new Map([
  ['daily', [0, 1, 2, 3, 4, 5, 6]], ['everyday', [0, 1, 2, 3, 4, 5, 6]], ['all', [0, 1, 2, 3, 4, 5, 6]], ['매일', [0, 1, 2, 3, 4, 5, 6]],
  ['weekdays', [1, 2, 3, 4, 5]], ['weekday', [1, 2, 3, 4, 5]], ['평일', [1, 2, 3, 4, 5]],
  ['weekend', [0, 6]], ['weekends', [0, 6]], ['주말', [0, 6]],
]);

class ScheduleError extends Error {}
const bad = (msg) => { throw new ScheduleError(msg); };

// days 표기 → Set<0..6>. 잘못된 토큰은 ScheduleError.
export function parseDays(spec) {
  if (spec === undefined || spec === null) return new Set([0, 1, 2, 3, 4, 5, 6]);
  const tokens = Array.isArray(spec) ? spec : (typeof spec === 'string' ? spec.split(',') : bad(`days 는 문자열이나 배열이어야 합니다(${JSON.stringify(spec)})`));
  const out = new Set();
  for (const raw of tokens) {
    if (typeof raw !== 'string') bad(`days 항목은 문자열이어야 합니다(${JSON.stringify(raw)})`);
    const t = raw.trim().toLowerCase();
    if (!t) continue;
    if (GROUPS.has(t)) { for (const d of GROUPS.get(t)) out.add(d); continue; }
    const m = t.match(/^([^-~]+)\s*[-~]\s*([^-~]+)$/);   // 범위: mon-fri, fri-mon(넘어감), 월~금
    if (m) {
      const a = DOW_ALIASES.get(m[1].trim()), b = DOW_ALIASES.get(m[2].trim());
      if (a === undefined || b === undefined) bad(`알 수 없는 요일 범위 "${raw}"`);
      for (let d = a; ; d = (d + 1) % 7) { out.add(d); if (d === b) break; }
      continue;
    }
    const d = DOW_ALIASES.get(t);
    if (d === undefined) bad(`알 수 없는 요일 "${raw}"`);
    out.add(d);
  }
  if (!out.size) bad('days 가 비어 있습니다');
  return out;
}

// "HH:MM" → 자정부터의 분(0..1439). 잘못되면 ScheduleError.
export function parseHM(s, field = 'from/to') {
  if (typeof s !== 'string') bad(`${field} 는 "HH:MM" 문자열이어야 합니다(${JSON.stringify(s)})`);
  const m = s.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) bad(`${field} 형식이 "HH:MM" 이 아닙니다("${s}")`);
  const h = Number(m[1]), mi = Number(m[2]);
  if (h > 23 || mi > 59) bad(`${field} 시각 범위를 벗어났습니다("${s}", 00:00~23:59)`);
  return h * 60 + mi;
}

function validTz(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(0); return true; } catch { return false; }
}

// voiceSchedule 원본 → 검사를 마친 내부 형태. 잘못되면 ScheduleError(한국어 메시지).
export function compileSchedule(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('voiceSchedule 은 객체여야 합니다');
  let tz;
  if (raw.tz !== undefined && raw.tz !== null) {
    if (typeof raw.tz !== 'string' || !raw.tz.trim() || !validTz(raw.tz.trim())) bad(`tz 를 알 수 없습니다(${JSON.stringify(raw.tz)}) — 예: "Asia/Seoul"`);
    tz = raw.tz.trim();
  }
  if (!Array.isArray(raw.rules)) bad('rules 는 배열이어야 합니다');
  const rules = raw.rules.map((r, i) => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) bad(`rules[${i}] 는 객체여야 합니다`);
    const days = (() => { try { return parseDays(r.days); } catch (e) { bad(`rules[${i}]: ${e.message}`); } })();
    const hasFrom = r.from !== undefined && r.from !== null, hasTo = r.to !== undefined && r.to !== null;
    if (hasFrom !== hasTo) bad(`rules[${i}]: from 과 to 는 함께 적어야 합니다`);
    const from = hasFrom ? (() => { try { return parseHM(r.from, 'from'); } catch (e) { bad(`rules[${i}]: ${e.message}`); } })() : 0;
    const to = hasTo ? (() => { try { return parseHM(r.to, 'to'); } catch (e) { bad(`rules[${i}]: ${e.message}`); } })() : 1439;
    return { days, from, to };
  });
  const holidayMode = raw.holidayMode === undefined || raw.holidayMode === null ? 'off' : raw.holidayMode;
  if (holidayMode !== 'off' && holidayMode !== 'rules') bad(`holidayMode 는 "off" 또는 "rules" 여야 합니다(${JSON.stringify(raw.holidayMode)})`);
  const h = raw.holidays;
  if (h !== undefined && h !== null && typeof h !== 'string' && !Array.isArray(h)) bad('holidays 는 파일 경로(문자열)나 날짜 배열이어야 합니다');
  if (raw.includeBeep !== undefined && raw.includeBeep !== null && typeof raw.includeBeep !== 'boolean') bad('includeBeep 은 true/false 여야 합니다');
  const override = raw.override === undefined || raw.override === null ? null : parseOverride(raw.override);
  return { tz, rules, holidayMode, holidays: h ?? null, includeBeep: raw.includeBeep === true, override };
}

// 임시 예외(override): { "mode": "on" | "mute", "until": "YYYY-MM-DD HH:MM" } — until 은 시간표 tz 기준 시각.
// until 이 지나면 저절로 무시되어 평소 규칙으로 돌아간다(되돌리는 것을 잊어도 굳지 않게). 2026-12-05.
export const OVERRIDE_MAX_DAYS = 31;
export function parseUntil(s) {
  const m = typeof s === 'string' ? s.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/) : null;
  if (!m) bad(`override.until 은 "YYYY-MM-DD HH:MM" 형식이어야 합니다(${JSON.stringify(s)})`);
  const [y, mo, d, hh, mm] = m.slice(1).map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) bad(`override.until 의 날짜가 없는 날입니다(${s})`);
  if (hh > 23 || mm > 59) bad(`override.until 의 시각이 올바르지 않습니다(${s})`);
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}`;
}
export function parseOverride(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) bad('override 는 객체여야 합니다');
  const mode = typeof o.mode === 'string' ? o.mode.trim().toLowerCase() : o.mode;
  if (mode !== 'on' && mode !== 'mute') bad(`override.mode 는 "on" 또는 "mute" 여야 합니다(${JSON.stringify(o.mode)})`);
  return { mode, until: parseUntil(o.until) };
}
// 'YYYY-MM-DD HH:MM' 두 개의 분 차이(달력 계산 — 같은 tz 의 벽시계 시각끼리).
const wallAsUtcMs = (s) => { const [d, hm] = s.split(' '); const [y, mo, dd] = d.split('-').map(Number); const [h, mi] = hm.split(':').map(Number); return Date.UTC(y, mo - 1, dd, h, mi); };
export function minutesBetween(a, b) {
  return (wallAsUtcMs(b) - wallAsUtcMs(a)) / 60000;
}
// tz 의 벽시계 시각 'YYYY-MM-DD HH:MM' → 그 분이 끝나는 실제 시각(ms, 포함 경계). 일광절약시간으로 같은 벽시계
// 시각이 두 번 오면 "처음" 것을 쓴다 — 시계가 되돌아가도 끝난 예외가 다시 살아나지 않게(검토 SHOULD-FIX).
// 없는 시각(봄에 건너뛴 구간)이면 그 직후 시각. 서울처럼 일광절약시간이 없는 곳에서는 단순 변환과 같다.
export function untilInstantMs(until, tz) {
  const wall = wallAsUtcMs(until);
  const offsetAt = (t) => { const p = localParts(new Date(t), tz); return wallAsUtcMs(`${p.date} ${p.hm}`) - Math.floor(t / 60000) * 60000; };
  const cands = [...new Set([offsetAt(wall - 864e5), offsetAt(wall), offsetAt(wall + 864e5)])]
    .map((off) => wall - off)
    .filter((t) => { const p = localParts(new Date(t), tz); return `${p.date} ${p.hm}` === until; });
  if (cands.length) return Math.min(...cands) + 59999;
  // 없는 시각(봄에 건너뛴 구간, 드물게 하루 전체): 벽시계가 until 을 처음 넘는 실제 시각을 분 단위 이분 탐색으로
  // 찾아 그 직전까지(예: 뉴욕 03:00 EDT, 사모아 2011-12-31 00:00). 구간 길이를 가정하지 않는다(검토 r2, r3).
  const wallOf = (t) => { const p = localParts(new Date(t), tz); return `${p.date} ${p.hm}`; };
  let lo = Math.floor((wall - 3 * 864e5) / 60000), hi = Math.floor((wall + 3 * 864e5) / 60000); // 분 단위, ±3일
  while (lo < hi) { const mid = Math.floor((lo + hi) / 2); if (wallOf(mid * 60000) > until) hi = mid; else lo = mid + 1; }
  return lo * 60000 - 1;
}

// 지정 시간대의 달력 날짜·요일·분. tz 없으면 이 PC 의 시간대.
export function localParts(now, tz) {
  const opts = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' };
  if (tz) opts.timeZone = tz;
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', opts).formatToParts(now).map((x) => [x.type, x.value]));
  const dow = DOW_KEYS.indexOf(String(p.weekday).toLowerCase().slice(0, 3));
  return { date: `${p.year}-${p.month}-${p.day}`, dow, min: (Number(p.hour) % 24) * 60 + Number(p.minute), hm: `${p.hour}:${p.minute}` };
}

// 'YYYY-MM-DD' 의 전날(달력 계산 — 시간대·일광절약시간과 무관).
export function prevDate(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

// 공휴일 표 내용(파싱된 JSON) → Set<'YYYY-MM-DD'>. 형식: {"2026": ["2026-01-01", …], "_설명": …} 또는 날짜 배열.
export function holidaySetFrom(json) {
  const out = new Set();
  const add = (v) => { if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.trim())) out.add(v.trim()); };
  if (Array.isArray(json)) json.forEach(add);
  else if (json && typeof json === 'object') for (const [k, v] of Object.entries(json)) { if (/^\d{4}$/.test(k) && Array.isArray(v)) v.forEach(add); }
  else throw new Error('공휴일 표가 객체나 배열이 아닙니다');
  return out;
}

// holidays 설정 → { set: Set|null, error: string|null }. 문자열이면 baseDir 기준 파일, 배열이면 그대로.
export function loadHolidays(spec, baseDir) {
  if (spec === null || spec === undefined) return { set: null, error: null };
  if (Array.isArray(spec)) { try { return { set: holidaySetFrom(spec), error: null }; } catch (e) { return { set: null, error: e.message }; } }
  const p = isAbsolute(spec) ? spec : join(baseDir || process.cwd(), spec);
  // BOM 제거: Windows PowerShell 5.1 의 Set-Content -Encoding UTF8 / Out-File 은 BOM 을 붙인다(검토 SHOULD-FIX-1).
  try { return { set: holidaySetFrom(JSON.parse(readFileSync(p, 'utf8').replace(/^﻿/, ''))), error: null }; }
  // 오류 메시지에는 파일 내용이 섞이지 않게 코드/종류만 남긴다(V8 JSON 오류는 내용 일부를 인용한다).
  catch (e) { return { set: null, error: `공휴일 표를 읽지 못했습니다(${spec}): ${e && e.code ? e.code : (e instanceof SyntaxError ? 'JSON 형식 오류' : 'JSON 이 객체나 배열이 아님')}` }; }
}

const TEXT_ONLY = '소리 내지 말고 글로만 답하세요.';

// ── 순수 판정 ──────────────────────────────────────────────────────────────
// raw: voiceSchedule 원본(없으면 undefined). now: Date. opts:
//   envMode: VORTEX_CU_VOICE_SCHEDULE 값 · holidays: Set|null(이미 읽은 표) · holidaysError: string|null
//   kind: 'speech'(기본) | 'beep' · configError: 설정 파일 자체를 못 읽었을 때의 이유(voiceSchedule 이 있어 보일 때만)
// 반환: { allow, code, reason, warnings[], local? }
//   code: no-schedule | env-off | env-mute | override-on | override-mute | in-window | outside | holiday | invalid | beep-not-included
export function evaluateVoiceSchedule(raw, now = new Date(), opts = {}) {
  const warnings = [];
  const kind = opts.kind === 'beep' ? 'beep' : 'speech';
  // beep 은 includeBeep:true 일 때만 시간표(와 환경변수 덮어쓰기)를 따른다 — 기본은 지금처럼 늘 울린다.
  if (kind === 'beep' && !(raw && typeof raw === 'object' && raw.includeBeep === true)) return { allow: true, code: 'beep-not-included', reason: '', warnings };
  const env = String(opts.envMode ?? '').trim().toLowerCase();
  if (env === 'off') return { allow: true, code: 'env-off', reason: '시간표 무시(VORTEX_CU_VOICE_SCHEDULE=off)', warnings };
  if (env === 'mute') return { allow: false, code: 'env-mute', reason: `음성이 꺼져 있습니다(VORTEX_CU_VOICE_SCHEDULE=mute). ${TEXT_ONLY}`, warnings };
  if (env) warnings.push(`VORTEX_CU_VOICE_SCHEDULE="${opts.envMode}" 은 알 수 없는 값이라 무시합니다(off|mute)`);
  if (opts.configError) return { allow: false, code: 'invalid', reason: `음성 시간표 설정을 읽지 못해 말하지 않았습니다: ${opts.configError}. ${TEXT_ONLY}`, warnings };
  if (raw === undefined || raw === null || raw === false) return { allow: true, code: 'no-schedule', reason: '', warnings };
  // 설정 파일 안의 덮어쓰기: "voiceSchedule": "off" | "mute". 환경변수를 .mcp.json env 에 두면 MCP 서버에만 닿고
  // 답변 읽기 훅(Claude Code 프로세스 env)에는 안 닿으므로, 두 경로에 똑같이 닿는 방법이 필요하다(검토 SHOULD-FIX-2).
  if (typeof raw === 'string' && raw.trim().toLowerCase() === 'off') return { allow: true, code: 'env-off', reason: '시간표 꺼짐(voiceSchedule: "off")', warnings };
  if (typeof raw === 'string' && raw.trim().toLowerCase() === 'mute') return { allow: false, code: 'env-mute', reason: `음성이 꺼져 있습니다(voiceSchedule: "mute"). ${TEXT_ONLY}`, warnings };
  let s;
  try { s = compileSchedule(raw); }
  catch (e) {
    if (!(e instanceof ScheduleError)) throw e;
    return { allow: false, code: 'invalid', reason: `음성 시간표 설정 오류로 말하지 않았습니다: ${e.message}. computer-use.config.json 의 voiceSchedule 을 고치거나 VORTEX_CU_VOICE_SCHEDULE=off 로 끄세요. ${TEXT_ONLY}`, warnings };
  }
  let holidays = opts.holidays instanceof Set ? opts.holidays : null;
  if (s.holidayMode === 'off' && s.holidays !== null && !holidays) {
    if (opts.holidaysError) warnings.push(`${opts.holidaysError} — 공휴일은 평일처럼 판정합니다`);
    else if (Array.isArray(s.holidays)) { try { holidays = holidaySetFrom(s.holidays); } catch {} }
  }
  const lp = localParts(now, s.tz);
  const yDate = prevDate(lp.date), yDow = (lp.dow + 6) % 7;
  const tzLabel = s.tz || 'PC 시간대';
  const local = `${lp.date}(${DOW_KO[lp.dow]}) ${lp.hm} ${tzLabel}`;
  // 임시 예외: 요일·시각·공휴일 규칙보다 먼저. 끝 시각까지(그 분 포함) 유효, 지나면 조용히 평소 규칙.
  if (s.override) {
    const leftMs = untilInstantMs(s.override.until, s.tz) - now.getTime();
    if (leftMs > OVERRIDE_MAX_DAYS * 864e5) {
      return { allow: false, code: 'invalid', reason: `음성 임시 예외의 끝 시각(${s.override.until})이 ${OVERRIDE_MAX_DAYS}일보다 멀어 오타로 보고 말하지 않았습니다(${local}). vortex-voice-override 로 다시 정하세요. ${TEXT_ONLY}`, warnings, local };
    }
    if (leftMs >= 0) {
      if (s.override.mode === 'on') return { allow: true, code: 'override-on', reason: '', warnings, local, until: s.override.until };
      return { allow: false, code: 'override-mute', reason: `음성 임시 끔(${s.override.until}까지, ${local}). ${TEXT_ONLY}`, warnings, local, until: s.override.until };
    }
  }
  let holidayBlocked = null;
  for (const r of s.rules) {
    const starts = [];
    if (r.from <= r.to) { if (r.days.has(lp.dow) && lp.min >= r.from && lp.min <= r.to) starts.push(lp.date); }
    else {   // 자정 넘김: 시작한 날(요일·공휴일 판정 기준)이 오늘이거나 어제
      if (r.days.has(lp.dow) && lp.min >= r.from) starts.push(lp.date);
      if (r.days.has(yDow) && lp.min <= r.to) starts.push(yDate);
    }
    for (const start of starts) {
      if (s.holidayMode === 'off' && holidays && holidays.has(start)) { holidayBlocked = start; continue; }
      return { allow: true, code: 'in-window', reason: '', warnings, local };
    }
  }
  if (holidayBlocked) return { allow: false, code: 'holiday', reason: `공휴일(${holidayBlocked})이라 말하지 않았습니다(${local}). ${TEXT_ONLY}`, warnings, local };
  return { allow: false, code: 'outside', reason: `음성 시간표 밖이라 말하지 않았습니다(${local}). ${TEXT_ONLY}`, warnings, local };
}

// ── 설정 읽기 + 판정(I/O 포함) ─────────────────────────────────────────────────
// configPath: computer-use.config.json 경로(없으면 시간표 없음). 공휴일 상대 경로는 이 파일의 폴더 기준.
// 설정 파일이 JSON 으로 안 읽히면: 내용에 "voiceSchedule" 이 보일 때만 설정 오류(말하지 않음), 아니면 시간표
// 없음으로 본다 — 시간표를 쓴 적 없는 사용자의 깨진 설정 때문에 음성이 꺼지면 안 된다(기본 동작 유지).
export function readVoiceSchedule(configPath) {
  if (!configPath || !existsSync(configPath)) return { raw: undefined, baseDir: configPath ? dirname(configPath) : process.cwd(), configError: null };
  let text = '';
  try { text = readFileSync(configPath, 'utf8'); } catch (e) { return { raw: undefined, baseDir: dirname(configPath), configError: null }; }
  try {
    const j = JSON.parse(text.replace(/^﻿/, ''));
    return { raw: j && typeof j === 'object' ? j.voiceSchedule : undefined, baseDir: dirname(configPath), configError: null };
  } catch (e) {
    return { raw: undefined, baseDir: dirname(configPath), configError: /"voiceSchedule"/.test(text) ? `computer-use.config.json 이 올바른 JSON 이 아닙니다(${(e && e.message) || e})` : null };
  }
}

export function checkVoiceSchedule({ configPath, now = new Date(), env = process.env, kind = 'speech' } = {}) {
  try {
    const { raw, baseDir, configError } = readVoiceSchedule(configPath);
    let holidays = null, holidaysError = null;
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.holidayMode !== 'rules' && typeof raw.holidays === 'string') {
      ({ set: holidays, error: holidaysError } = loadHolidays(raw.holidays, baseDir));
    }
    return evaluateVoiceSchedule(raw, now, { envMode: env.VORTEX_CU_VOICE_SCHEDULE, holidays, holidaysError, kind, configError });
  } catch (e) {
    // 판정기 자체의 예기치 못한 오류: 시간표가 있는지조차 모르므로 이유를 남기고 말하지 않는다.
    return { allow: false, code: 'invalid', reason: `음성 시간표 판정 중 오류로 말하지 않았습니다: ${(e && e.message) || e}. ${TEXT_ONLY}`, warnings: [] };
  }
}
