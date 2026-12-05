#!/usr/bin/env node
// vortex-voice-override — 음성 시간표의 임시 예외를 안전하게 쓰고/지우고/본다(2026-12-05).
//
//   vortex-voice-override on   --until "2026-12-06 18:00"   # 그 시각까지 시간표와 상관없이 말함
//   vortex-voice-override mute --until "2026-12-05 23:00"   # 그 시각까지 말하지 않음
//   vortex-voice-override clear                             # 예외 지우기(평소 규칙으로)
//   vortex-voice-override status                            # 지금 판정과 예외 보기
//
// WHY 명령으로: 시간표가 "있는데 망가지면" 말하지 않는(fail-closed) 설계라, 에이전트가 JSON 을 손으로 고치다
// 쉼표 하나 틀리면 음성이 통째로 꺼진다. 이 명령은 검사를 통과한 값만, 다른 설정은 그대로 두고, 임시 파일 →
// 이름 바꾸기로 쓴다(중간에 끊겨도 반쪽 파일이 남지 않게). until 은 시간표의 tz 기준이고 최대 31일.
// 설정 파일 위치는 MCP 서버와 같다: VORTEX_CU_CONFIG > <현재 폴더>/computer-use.config.json.

import { chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { checkVoiceSchedule, compileSchedule, localParts, parseUntil, untilInstantMs, OVERRIDE_MAX_DAYS } from './voice-schedule.mjs';

const out = (s) => process.stdout.write(`${s}\n`);
const die = (s) => { process.stderr.write(`[voice-override] ${s}\n`); process.exit(1); };

const args = process.argv.slice(2);
const cmd = (args[0] || 'status').toLowerCase();
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

const envPath = process.env.VORTEX_CU_CONFIG && process.env.VORTEX_CU_CONFIG.trim();
const configPath = envPath && existsSync(envPath) ? envPath : join(process.cwd(), 'computer-use.config.json');

function load() {
  if (!existsSync(configPath)) die(`설정 파일이 없습니다: ${configPath}`);
  let j;
  try { j = JSON.parse(readFileSync(configPath, 'utf8').replace(/^﻿/, '')); } catch (e) { die(`설정 파일이 올바른 JSON 이 아닙니다(${configPath}): ${e.message}`); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) die('설정 파일의 최상위가 객체가 아닙니다');
  return j;
}

function save(j) {
  const tmp = `${configPath}.tmp-${process.pid}-${randomUUID()}`;
  // 원래 파일의 권한을 그대로(예: 맥의 0600) — 새 파일은 umask 기본(0644)이라 이름 바꾸기로 덮으면 넓어진다.
  let mode = 0o600;
  try { mode = statSync(configPath).mode & 0o777; } catch {}
  try {
    writeFileSync(tmp, `${JSON.stringify(j, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode });
    try { chmodSync(tmp, mode); } catch {}
    renameSync(tmp, configPath);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch {}
    die(`설정 파일을 쓰지 못했습니다: ${e.message}`);
  }
}

function showStatus() {
  const r = checkVoiceSchedule({ configPath });
  const j = existsSync(configPath) ? load() : {};
  const o = j.voiceSchedule && typeof j.voiceSchedule === 'object' ? j.voiceSchedule.override : undefined;
  out(`지금 음성: ${r.allow ? '말함' : '말하지 않음'} (${r.code})${r.local ? ` — ${r.local}` : ''}`);
  if (o) out(`임시 예외: ${o.mode} ${o.until}까지${r.code === 'override-on' || r.code === 'override-mute' ? '' : ' (지났거나 쓰이지 않음)'}`);
  else out('임시 예외: 없음');
  if (!r.allow && r.reason) out(`이유: ${r.reason}`);
}

if (cmd === 'status') { showStatus(); process.exit(0); }

if (cmd === 'clear') {
  const j = load();
  if (j.voiceSchedule && typeof j.voiceSchedule === 'object' && !Array.isArray(j.voiceSchedule) && 'override' in j.voiceSchedule) {
    delete j.voiceSchedule.override;
    save(j);
    out('임시 예외를 지웠습니다. 평소 시간표로 돌아갑니다.');
  } else out('지울 임시 예외가 없습니다.');
  showStatus();
  process.exit(0);
}

if (cmd !== 'on' && cmd !== 'mute') die(`알 수 없는 명령입니다: ${cmd} (on | mute | clear | status)`);
const untilRaw = flag('--until');
if (!untilRaw) die('--until "YYYY-MM-DD HH:MM" 이 필요합니다');
let until;
try { until = parseUntil(untilRaw); } catch (e) { die(e.message); }

const j = load();
const vs = j.voiceSchedule;
if (!vs || typeof vs !== 'object' || Array.isArray(vs)) {
  die('voiceSchedule 시간표가 객체로 설정돼 있지 않아 임시 예외를 붙일 수 없습니다(시간표가 없으면 늘 말하고, "off"/"mute" 는 전체 전환입니다)');
}
const candidate = { ...vs, override: { mode: cmd, until } };
// 저장 전에 시간표 전체를 검사: 기존 규칙이 망가져 있으면 예외를 적어도 판정기가 거부하므로(말하지 않음)
// "켰습니다"라고 거짓 성공을 알리지 않고 파일도 건드리지 않는다(검토 SHOULD-FIX).
let compiled;
try { compiled = compileSchedule(candidate); } catch (e) { die(`지금 시간표에 오류가 있어 예외를 적지 않았습니다: ${e.message}`); }
const now = new Date();
const lp = localParts(now, compiled.tz);
const leftMs = untilInstantMs(until, compiled.tz) - now.getTime();
if (leftMs < 0) die(`끝 시각(${until})이 이미 지났습니다(지금 ${lp.date} ${lp.hm})`);
if (leftMs > OVERRIDE_MAX_DAYS * 864e5) die(`끝 시각은 최대 ${OVERRIDE_MAX_DAYS}일 뒤까지입니다(${until})`);
j.voiceSchedule = candidate;
save(j);
out(`${until}까지 음성을 ${cmd === 'on' ? '켭니다(시간표와 상관없이 말함)' : '끕니다(글로만 답함)'}. 그 뒤에는 저절로 평소 시간표로 돌아갑니다.`);
showStatus();
