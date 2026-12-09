#!/usr/bin/env node
// vortex-voice-override — 음성 시간표의 임시 예외를 안전하게 쓰고/지우고/본다(2026-12-05).
//
//   vortex-voice-override on   --until "2026-12-06 18:00"   # 그 시각까지 시간표와 상관없이 말함
//   vortex-voice-override mute --until "2026-12-05 23:00"   # 그 시각까지 말하지 않음
//   vortex-voice-override clear                             # 예외 지우기(평소 규칙으로)
//   vortex-voice-override status                            # 지금 판정과 예외 보기
//   vortex-voice-override help                              # 사용법(아무것도 바꾸지 않음)
//
// WHY 명령으로: 시간표가 "있는데 망가지면" 말하지 않는(fail-closed) 설계라, 에이전트가 JSON 을 손으로 고치다
// 쉼표 하나 틀리면 음성이 통째로 꺼진다. 이 명령은 검사를 통과한 값만, 다른 설정은 그대로 두고, 임시 파일 →
// 이름 바꾸기로 쓴다(중간에 끊겨도 반쪽 파일이 남지 않게). until 은 시간표의 tz 기준이고 최대 31일.
// 설정 파일 위치는 MCP 서버(mcp-stdio.mjs resolveConfigPath)와 같은 순서: VORTEX_CU_CONFIG(있을 때) >
// <현재 폴더>/computer-use.config.json > 이 scripts 폴더의 옛 위치.
// 인수는 정해진 모양만 받는다: 오타나 --help 가 실제 쓰기로 이어지지 않게(PR #4 1회차).

import { chmodSync, existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { checkVoiceSchedule, compileSchedule, localParts, parseOverride, parseUntil, untilInstantMs, OVERRIDE_MAX_DAYS } from './voice-schedule.mjs';

const out = (s) => process.stdout.write(`${s}\n`);
const die = (s) => { process.stderr.write(`[voice-override] ${s}\n`); process.exit(1); };
const USAGE = [
  '사용법:',
  '  vortex-voice-override on   --until "YYYY-MM-DD HH:MM"   그 시각까지 말함',
  '  vortex-voice-override mute --until "YYYY-MM-DD HH:MM"   그 시각까지 말하지 않음',
  '  vortex-voice-override clear                             임시 예외 지우기',
  '  vortex-voice-override status                            지금 판정 보기',
].join('\n');

// ── 인수: 정해진 모양만 ─────────────────────────────────────────────
const args = process.argv.slice(2);
const cmd = (args[0] ?? 'status').toLowerCase();
if (['help', '--help', '-h'].includes(cmd)) { out(USAGE); process.exit(0); }
if (!['status', 'clear', 'on', 'mute'].includes(cmd)) die(`알 수 없는 명령입니다: ${args[0]}\n${USAGE}`);
let untilRaw;
if (cmd === 'on' || cmd === 'mute') {
  if (args.length !== 3 || args[1] !== '--until') die(`${cmd} 는 --until "YYYY-MM-DD HH:MM" 하나만 받습니다\n${USAGE}`);
  untilRaw = args[2];
} else if (args.length > 1) die(`${cmd} 는 추가 인수를 받지 않습니다: ${args.slice(1).join(' ')}\n${USAGE}`);

// ── 설정 파일 위치: 서버와 같은 순서 ──────────────────────────────────
function resolveConfigPath() {
  // 서버(mcp-stdio.mjs)와 똑같이: 공백만 있으면 없는 것으로 보고, 경로 자체는 다듬지 않은 값 그대로 쓴다.
  const env = process.env.VORTEX_CU_CONFIG;
  if (env && env.trim() && existsSync(env)) return env;
  const cwd = join(process.cwd(), 'computer-use.config.json');
  if (existsSync(cwd)) return cwd;
  const legacy = join(dirname(fileURLToPath(import.meta.url)), 'computer-use.config.json');
  if (existsSync(legacy)) return legacy;
  return cwd;
}
const configPath = resolveConfigPath();

// 읽은 원문을 함께 돌려준다(쓰기 직전 바뀌었는지 비교용). JSON 오류는 위치·종류만 — V8 메시지는 파일 내용 일부를 인용한다.
function load() {
  if (!existsSync(configPath)) die(`설정 파일이 없습니다: ${configPath}`);
  let text;
  try { text = readFileSync(configPath, 'utf8'); } catch (e) { die(`설정 파일을 읽지 못했습니다(${configPath}): ${e.code || '읽기 오류'}`); }
  let j;
  try { j = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { die(`설정 파일이 올바른 JSON 이 아닙니다(${configPath})`); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) die('설정 파일의 최상위가 객체가 아닙니다');
  return { j, text };
}

// 바로가기(심볼릭 링크)면 실제 파일 자리에 쓴다(링크를 일반 파일로 바꿔 버리지 않게). 원래 권한 유지,
// 임시 파일 → 이름 바꾸기, 그리고 이름 바꾸기 직전에 파일이 그새 바뀌었으면 쓰지 않는다(다른 편집을 덮지 않게).
function save(j, loadedText) {
  let target = configPath;
  try { target = realpathSync(configPath); } catch {}
  const tmp = join(dirname(target), `.computer-use.config.json.tmp-${process.pid}-${randomUUID()}`);
  let mode = 0o600;
  try { mode = statSync(target).mode & 0o777; } catch {}
  try {
    writeFileSync(tmp, `${JSON.stringify(j, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode });
    try { chmodSync(tmp, mode); } catch {}
    let now = null;
    try { now = readFileSync(target, 'utf8'); } catch {}
    if (now !== loadedText) throw new Error('읽은 뒤 설정 파일이 바뀌었습니다. 다시 실행하세요');
    renameSync(tmp, target);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch {}
    die(`설정 파일을 쓰지 않았습니다: ${e.message}`);
  }
}

function showStatus() {
  const { j } = load();   // 파일 오류면 여기서 멈춘다(판정만 보여 주고 성공처럼 보이지 않게)
  const r = checkVoiceSchedule({ configPath });
  const vs = j.voiceSchedule;
  const has = vs && typeof vs === 'object' && !Array.isArray(vs) && 'override' in vs && vs.override !== null;
  out(`지금 음성: ${r.allow ? '말함' : '말하지 않음'} (${r.code})${r.local ? ` — ${r.local}` : ''}`);
  if (!has) out('임시 예외: 없음');
  else {
    // 값의 모양을 믿지 않는다(이상한 값에서 죽거나 그대로 찍지 않게, PR #4 2회차)
    let ok = null;
    try { ok = parseOverride(vs.override); } catch { /* 형식 오류 */ }
    if (!ok) out('임시 예외: 형식이 잘못됨(clear 로 지우세요)');
    else {
      const why = r.code === 'override-on' || r.code === 'override-mute' ? ''
        : r.code === 'env-off' || r.code === 'env-mute' ? ' (환경 변수나 전체 전환이 우선해 쓰이지 않음)'
          : ' (지났거나 쓰이지 않음)';
      out(`임시 예외: ${ok.mode} ${ok.until}까지${why}`);
    }
  }
  if (!r.allow && r.reason) out(`이유: ${r.reason}`);
}

if (cmd === 'status') { showStatus(); process.exit(0); }

if (cmd === 'clear') {
  const { j, text } = load();
  const vs = j.voiceSchedule;
  if (!(vs && typeof vs === 'object' && !Array.isArray(vs) && 'override' in vs)) { out('지울 임시 예외가 없습니다.'); showStatus(); process.exit(0); }
  const rest = { ...vs };
  delete rest.override;
  // 예외 자체가 망가진 경우는 지우는 것이 고치는 것이므로 허용. 예외 말고 나머지가 망가졌으면 쓰지 않는다.
  try { compileSchedule(rest); } catch (e) { die(`예외 말고 시간표 자체에 오류가 있어 쓰지 않았습니다: ${e.message}`); }
  j.voiceSchedule = rest;
  save(j, text);
  out('임시 예외를 지웠습니다. 평소 시간표로 돌아갑니다.');
  showStatus();
  process.exit(0);
}

// on | mute
let until;
try { until = parseUntil(untilRaw); } catch (e) { die(e.message); }
const { j, text } = load();
const vs = j.voiceSchedule;
if (!vs || typeof vs !== 'object' || Array.isArray(vs)) {
  die('voiceSchedule 시간표가 객체로 설정돼 있지 않아 임시 예외를 붙일 수 없습니다(시간표가 없으면 늘 말하고, "off"/"mute" 는 전체 전환입니다)');
}
const candidate = { ...vs, override: { mode: cmd, until } };
// 저장 전에 시간표 전체를 검사: 기존 규칙이 망가져 있으면 예외를 적어도 판정기가 거부하므로(말하지 않음)
// "켰습니다"라고 거짓 성공을 알리지 않고 파일도 건드리지 않는다.
let compiled;
try { compiled = compileSchedule(candidate); } catch (e) { die(`지금 시간표에 오류가 있어 예외를 적지 않았습니다: ${e.message}`); }
const now = new Date();
const lp = localParts(now, compiled.tz);
const leftMs = untilInstantMs(until, compiled.tz) - now.getTime();
if (leftMs < 0) die(`끝 시각(${until})이 이미 지났습니다(지금 ${lp.date} ${lp.hm})`);
if (leftMs > OVERRIDE_MAX_DAYS * 864e5) die(`끝 시각은 최대 ${OVERRIDE_MAX_DAYS}일 뒤까지입니다(${until})`);
j.voiceSchedule = candidate;
save(j, text);
out(`${until}까지 음성을 ${cmd === 'on' ? '켭니다(시간표와 상관없이 말함)' : '끕니다(글로만 답함)'}. 그 뒤에는 저절로 평소 시간표로 돌아갑니다.`);
// 환경 변수(VORTEX_CU_VOICE_SCHEDULE)나 "off"/"mute" 전체 전환은 예외보다 앞선다. 그때는 지금 판정이 예외와
// 다르다는 것을 바로 알린다(성공 문구 뒤에 반대 판정만 찍혀 헷갈리지 않게, PR #4 3회차).
{
  const now2 = checkVoiceSchedule({ configPath });
  if (now2.code === 'env-off' || now2.code === 'env-mute') {
    out(`단, 지금은 환경 변수 VORTEX_CU_VOICE_SCHEDULE 가 우선해 예외가 적용되지 않습니다(${now2.code === 'env-off' ? '늘 말함' : '늘 말하지 않음'}). 그 설정을 지워야 예외가 적용됩니다.`);
  }
}
showStatus();
