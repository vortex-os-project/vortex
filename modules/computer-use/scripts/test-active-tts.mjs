#!/usr/bin/env node
// Integration checks for the session-accurate voice lookup (activeTts in speak-reply-hook.mjs) + the pure
// helpers in proc-ancestry.mjs. Run: npm run test:activetts. Uses a TEMP state dir via VORTEX_CU_STATE_DIR —
// never touches the real one. The headline scenario is the 2026-07-21 owner report: two same-dir sessions,
// the second session's cwd-file overwrite must no longer flip the first session's voice — WITH the legacy
// cwd file present under its REAL key, exactly as a live server publishes it (Codex r1 #8).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-tts-test-'));
process.env.VORTEX_CU_STATE_DIR = tmp;

const { activeTts } = await import('./speak-reply-hook.mjs');
const { procTable, chainFromTable, sameInstance, nearestCommonDepth, parseEtime, posixTableFromPs, psStdoutOrThrow } = await import('./proc-ancestry.mjs');

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
const write = (name, obj) => fs.writeFileSync(path.join(tmp, name), JSON.stringify(obj));
const clean = () => { for (const n of fs.readdirSync(tmp)) fs.unlinkSync(path.join(tmp, n)); };
const CWD_KEY = String(process.cwd()).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'default';

console.log('=== pure helpers (synthetic table) ===');
const T = new Map([[10, { ppid: 20, created: 100 }], [20, { ppid: 30, created: 90 }], [30, { ppid: 40, created: 80 }], [40, { ppid: 0, created: 70 }]]);
check('chainFromTable walks nearest-first', JSON.stringify(chainFromTable(T, 10)) === '[20,30,40]', JSON.stringify(chainFromTable(T, 10)));
const C = new Map([[1, { ppid: 2, created: 5 }], [2, { ppid: 1, created: 6 }]]);
check('chainFromTable survives a ppid cycle', JSON.stringify(chainFromTable(C, 1)) === '[2]', JSON.stringify(chainFromTable(C, 1)));
check('sameInstance: created match', sameInstance(T, 10, 102) === true);
check('sameInstance: created mismatch = PID reuse', sameInstance(T, 10, 500) === false);
check('sameInstance: unknown created falls back to presence', sameInstance(T, 10, null) === true);
check('nearestCommonDepth picks the closest hop', nearestCommonDepth([20, 30, 40], [40, 30]) === 1);
check('nearestCommonDepth disjoint = Infinity', nearestCommonDepth([20, 30], [99]) === Infinity);
check('parseEtime mm:ss', parseEtime('05:09') === 309);
check('parseEtime hh:mm:ss', parseEtime('2:05:09') === 7509);
check('parseEtime dd-hh:mm:ss', parseEtime('3-2:05:09') === 266709);
check('parseEtime garbage → null', parseEtime('elapsed') === null);

// Live fixtures: this process plays "my session's server", its parent plays "the other session's server" —
// both genuinely alive and instance-verified against the real process table.
const table = procTable();
const myChain = chainFromTable(table);
const myCreated = table.get(process.pid)?.created ?? null;
const parentCreated = table.get(process.ppid)?.created ?? null;
const farAncestor = myChain[Math.min(2, myChain.length - 1)];   // a shared "terminal-level" ancestor
console.log(`(live fixtures: chain depth ${myChain.length}, far ancestor idx ${Math.min(2, myChain.length - 1)})`);

console.log('=== headline: second same-dir session must not flip my voice ===');
clean();
write(`active-tts-${CWD_KEY}.json`, { voice: 'F1', engine: 'supertonic', pid: process.ppid });          // overwritten legacy file (bug shape, REAL key)
write(`active-tts-pid-${process.pid}.json`, { voice: 'M1', engine: 'supertonic', pid: process.pid, created: myCreated, hosts: myChain });
write(`active-tts-pid-${process.ppid}.json`, { voice: 'F1', engine: 'supertonic', pid: process.ppid, created: parentCreated, hosts: [999999901, farAncestor] });
let got = activeTts(process.cwd());
check('my session keeps M1 (nearest-ancestor wins over terminal-level match)', got && got.voice === 'M1', got && got.voice);

console.log('=== sole live publisher, chain intersects → picked ===');
clean();
write(`active-tts-pid-${process.pid}.json`, { voice: 'M2', engine: 'supertonic', pid: process.pid, created: myCreated, hosts: myChain });
got = activeTts(process.cwd());
check('sole live matching publisher wins', got && got.voice === 'M2', got && got.voice);

console.log('=== PID reuse: stale created → not my instance → legacy fallback ===');
clean();
write(`active-tts-pid-${process.pid}.json`, { voice: 'F3', engine: 'supertonic', pid: process.pid, created: 12345, hosts: myChain });   // live pid, wrong instance
write(`active-tts-${CWD_KEY}.json`, { voice: 'M4', engine: 'supertonic', pid: process.pid });
got = activeTts(process.cwd());
check('created-mismatch publisher ignored, legacy cwd file used', got && got.voice === 'M4', got && got.voice);

console.log('=== live publishers but no/ambiguous match → silence, legacy stays closed ===');
clean();
write(`active-tts-${CWD_KEY}.json`, { voice: 'F5', engine: 'supertonic', pid: process.ppid });          // would be the WRONG voice
write(`active-tts-pid-${process.pid}.json`, { voice: 'M5', engine: 'supertonic', pid: process.pid, created: myCreated, hosts: [999999905] });
write(`active-tts-pid-${process.ppid}.json`, { voice: 'F5', engine: 'supertonic', pid: process.ppid, created: parentCreated, hosts: [999999906] });
got = activeTts(process.cwd());
check('disjoint chains → null (silence beats another session\'s voice)', got === null, JSON.stringify(got));

clean();
write(`active-tts-${CWD_KEY}.json`, { voice: 'F5', engine: 'supertonic', pid: process.ppid });
write(`active-tts-pid-${process.pid}.json`, { voice: 'M5', engine: 'supertonic', pid: process.pid, created: myCreated, hosts: [farAncestor] });
write(`active-tts-pid-${process.ppid}.json`, { voice: 'F5', engine: 'supertonic', pid: process.ppid, created: parentCreated, hosts: [farAncestor] });
got = activeTts(process.cwd());
check('same-depth tie → null (ambiguity is never a pick)', got === null, JSON.stringify(got));

console.log('=== 옛 cwd 기준 파일이 죽은 pid 를 가리킬 때 (2026-12-03 관찰: 꺼진 41672 의 F1) ===');
clean();
write(`active-tts-${CWD_KEY}.json`, { voice: 'F1', engine: 'supertonic', pid: 999999907 });   // 죽은 서버의 목소리
got = activeTts(process.cwd());
check('발행자가 모두 사라졌고 cwd 파일 주인도 죽음 → null(죽은 세션 목소리로 읽지 않음)', got === null, JSON.stringify(got));
clean();
write(`active-tts-${CWD_KEY}.json`, { voice: 'F1', engine: 'supertonic', pid: 999999907 });
write(`active-tts-pid-999999907.json`, { voice: 'F1', engine: 'supertonic', pid: 999999907, created: 1, hosts: myChain });   // 죽은 pid 파일(못 거둔 것)
write(`active-tts-pid-${process.pid}.json`, { voice: 'M2', engine: 'supertonic', pid: process.pid, created: myCreated, hosts: myChain });
got = activeTts(process.cwd());
check('관찰 모양: 살아 있는 내 발행자가 있으면 죽은 F1(cwd·pid 파일)은 무시 → M2', got && got.voice === 'M2', got && got.voice);
clean();
write(`active-tts-${CWD_KEY}.json`, { voice: 'M3', engine: 'supertonic' });                    // pid 없는 아주 옛 파일
got = activeTts(process.cwd());
check('pid 가 없는 옛 cwd 파일은 그대로 받음(옛 서버 호환)', got && got.voice === 'M3', got && got.voice);

console.log('\n=== macOS ps: etimes → etime fallback (posixTableFromPs) ===');
{
  const NOW = 1000000;
  const darwin = (col) => col === 'etimes=' ? '   10    20\n   20    30\n   30     1\n' : '   10    20       01:00\n   20    30    02:00:00\n   30     1 1-00:00:00\n';
  const t = posixTableFromPs(darwin, NOW);
  check('empty etimes column → falls through to etime (created filled)', t.get(10)?.created === NOW - 60 && t.get(30)?.created === NOW - 86400, JSON.stringify([...t]));
  const gnu = (col) => { if (col !== 'etimes=') throw new Error('second pass must not run'); return '   10    20    60\n'; };
  check('GNU etimes accepted on the first pass', posixTableFromPs(gnu, NOW).get(10)?.created === NOW - 60);
  const failing = (col) => { if (col === 'etime=') throw new Error('ps timed out'); return '   10    20\n   20    30\n   30     1\n'; };
  const kept = posixTableFromPs(failing, NOW);
  check('a failing etime pass keeps the untimed pid/ppid table (ancestry not lost)', kept.size === 3 && kept.get(10).ppid === 20 && kept.get(10).created === null, JSON.stringify([...kept]));
  check('the ancestor chain still walks on the kept table', JSON.stringify(chainFromTable(kept, 10)) === '[20,30,1]', JSON.stringify(chainFromTable(kept, 10)));
  check('both passes empty → empty map', posixTableFromPs(() => '', NOW).size === 0);
  let clock = NOW;
  const slowFirst = (col) => { if (col === 'etimes=') { clock += 6; return '   10    20\n'; } return '   10    20       01:00\n'; };
  const late = posixTableFromPs(slowFirst, () => clock);
  check('creation time is measured after each pass (a slow first pass does not skew it)', late.get(10)?.created === NOW + 6 - 60, late.get(10)?.created);
  const threw = (r) => { try { psStdoutOrThrow(r); return false; } catch { return true; } };
  check('ps door: a timeout/spawn error is refused', threw({ error: new Error('ETIMEDOUT'), stdout: '11 10 00:02' }));
  check('ps door: a run killed by a signal is refused (partial output)', threw({ error: null, signal: 'SIGKILL', status: null, stdout: '1 2' }));
  check('ps door: a non-zero exit status is accepted (Darwin etimes exits 1)', !threw({ error: null, signal: null, status: 1, stdout: '1 2' }) && psStdoutOrThrow({ status: 1, stdout: '1 2' }) === '1 2');
}

try { clean(); fs.rmdirSync(tmp); } catch {}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
