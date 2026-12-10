// Tests for mac-audio.mjs (loopback-port locks + voice claim; no audio is played). Runs on any OS with Node.
// Uses a private port range (VORTEX_CU_LOCK_PORT_BASE-style override via the `port`/`base` options) so it never
// touches a live server's locks.   node scripts/test-mac-audio.mjs
import { spawn } from 'node:child_process';
import { holdPort, acquireSpeakLock, claimVoiceMac, VOICE_POOL, portBase } from './mac-audio.mjs';

let pass = 0, fail = 0;
const ok = (c, name, got) => { if (c) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}${got !== undefined ? ` (got ${JSON.stringify(got)})` : ''}`); } };
const BASE = 30000 + Math.floor(Math.random() * 100) * 100;   // private, randomized test range (100 ports per run), below production (41000+)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('== holdPort ==');
process.env.VORTEX_CU_LOCK_PORT_BASE = '50000';
ok(portBase() !== 50000 && portBase() >= 41000 && portBase() < 57000, 'port base is uid-derived and NOT env-overridable (one shared lock per user)');
delete process.env.VORTEX_CU_LOCK_PORT_BASE;
const r1 = await holdPort(BASE);
ok(typeof r1 === 'function', 'first hold wins');
ok((await holdPort(BASE)) === null, 'second hold (same process) loses');
r1(); r1();   // double release is harmless
await sleep(50);
const r2 = await holdPort(BASE);
ok(typeof r2 === 'function', 'released port can be held again');
r2(); await sleep(50);

console.log('== kernel release on SIGKILL (separate process) ==');
const holder = spawn(process.execPath, ['--input-type=module', '-e',
  `import { holdPort } from ${JSON.stringify(new URL('./mac-audio.mjs', import.meta.url).href)}; const r = await holdPort(${BASE}); console.log(r ? 'held' : 'busy'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
const heldMsg = await new Promise((res) => holder.stdout.once('data', (d) => res(String(d).trim())));
ok(heldMsg === 'held', 'child process holds the lock');
ok((await holdPort(BASE)) === null, 'parent sees it busy while the child lives');
holder.kill('SIGKILL');
await new Promise((res) => holder.once('exit', res));
await sleep(100);
const r3 = await holdPort(BASE);
ok(typeof r3 === 'function', 'lock is free right after the holder is SIGKILLed (no stale state)');
r3(); await sleep(50);

console.log('== lock inherited by the player ==');
if (process.platform !== 'win32') {
  const rel = await holdPort(BASE + 5);
  ok(typeof rel.fd === 'number' && rel.fd >= 0, 'held lock exposes its socket fd', rel.fd);
  const kid = spawn('/bin/sleep', ['1'], { stdio: ['ignore', 'ignore', 'ignore', rel.fd] });
  rel();   // the parent lets go — the child still holds the socket
  await sleep(100);
  ok((await holdPort(BASE + 5)) === null, 'port stays held while the inheriting player runs');
  await new Promise((res) => kid.once('exit', res));
  await sleep(100);
  const again = await holdPort(BASE + 5);
  ok(typeof again === 'function', 'port frees when the player exits');
  if (again) again();
}

console.log('== acquireSpeakLock ==');
const a1 = await acquireSpeakLock('agent', { port: BASE });
ok(typeof a1 === 'function', 'agent acquires when free');
let t0 = Date.now();
ok((await acquireSpeakLock('reflex', { port: BASE })) === null && Date.now() - t0 < 100, 'reflex skips at once while busy');
const waiter = acquireSpeakLock('agent', { port: BASE, waitMs: 3000 });
setTimeout(() => a1(), 300);
const a2 = await waiter;
ok(typeof a2 === 'function', 'agent waits and gets the lock after release');
t0 = Date.now();
ok((await acquireSpeakLock('agent', { port: BASE, waitMs: 400 })) === null && Date.now() - t0 >= 350, 'agent gives up after its own waitMs');
let want = true; setTimeout(() => { want = false; }, 200);
t0 = Date.now();
ok((await acquireSpeakLock('agent', { port: BASE, waitMs: 5000, stillWanted: () => want })) === null && Date.now() - t0 < 1000, 'waiter abandons when no longer wanted (parent died)');
a2(); await sleep(50);
const gone = await acquireSpeakLock('agent', { port: BASE, stillWanted: () => false });
ok(gone === null && typeof (await holdPort(BASE)) === 'function', 'a requester that is gone does not keep (or use) a lock it just won');

console.log('== voice claim ==');
const s1 = await claimVoiceMac({ base: BASE + 20, pid: 101 });
const s2 = await claimVoiceMac({ base: BASE + 20, pid: 102 });
const s3 = await claimVoiceMac({ base: BASE + 20, pid: 103 });
ok(s1.voice === 'M1' && s2.voice === 'F1' && s3.voice === 'M2', 'alternates male/female per server', [s1.voice, s2.voice, s3.voice]);
s1.release(); await sleep(50);
const s4 = await claimVoiceMac({ base: BASE + 20, pid: 104 });
ok(s4.voice === 'M1', "an exited server's voice is reused");
const s5 = await claimVoiceMac({ base: BASE + 40, pid: 105, available: (v) => v !== 'M1' });
ok(s5.voice === 'F1', 'voices without a style file (partial download) are skipped');
const many = [];
for (let i = 0; i < 10; i++) many.push(await claimVoiceMac({ base: BASE + 60, pid: 200 + i }));
ok(new Set(many.map((m) => m.voice)).size === 10, 'ten servers get ten distinct voices');
const extra = await claimVoiceMac({ base: BASE + 60, pid: 299 });
ok(VOICE_POOL.includes(extra.voice), 'pool exhausted → a valid voice, no reservation stolen');
ok((await holdPort(BASE + 60 + 1 + VOICE_POOL.indexOf(extra.voice))) === null, "the 11th server didn't evict that voice's live owner");
for (const m of [s2, s3, s4, s5, ...many]) m.release();

// ── spawnSay: waitMs + played (macOS only — needs `say`; no sound: one line is skipped, the other renders to a file) ──
if (process.platform === 'darwin') {
  console.log('== spawnSay waitMs / played ==');
  const { spawnSay } = await import('./mac-backend.mjs');
  const fsm = await import('node:fs'), osm = await import('node:os'), pathm = await import('node:path');
  const done = (h) => new Promise((r) => h.once('exit', r));
  const held = await holdPort(portBase());   // the REAL shared lock, held for a moment
  if (typeof held === 'function') {
    const t0 = Date.now();
    const h = spawnSay('건너뛰어야 할 문장', { priority: 'agent', waitMs: 0, maxMs: 5000 });
    await done(h);
    held();
    ok(h.played === false, 'agent line with waitMs 0 is skipped while the speakers are held (played=false)', h.played);
    ok(Date.now() - t0 < 8000, 'waitMs 0 does not wait the old 60 s default', Date.now() - t0);
  } else {
    console.log('  SKIP  speakers busy (another session is reading) — waitMs 0 case not run');
  }
  const dir = fsm.mkdtempSync(pathm.join(osm.tmpdir(), 'vx-say-test-'));
  const f = spawnSay('파일로 만들기', { priority: 'agent', toFile: pathm.join(dir, 'x.aiff'), maxMs: 10000 });
  await done(f);
  ok(f.played === true && fsm.existsSync(pathm.join(dir, 'x.aiff')), 'a line that actually ran reports played=true', f.played);
  fsm.rmSync(dir, { recursive: true, force: true });
}

console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
