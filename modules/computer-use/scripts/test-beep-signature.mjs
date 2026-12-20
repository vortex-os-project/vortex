// Unit checks for the per-window beep signature (beep-signature.mjs). Run: node scripts/test-beep-signature.mjs
import { resolveBeepSignature, applySignature, describeSignature, macSoundFor, beepPlayMs, psInt, MOTIFS, MAC_SOUNDS, VOICE_POOL } from './beep-signature.mjs';

let fails = 0;
const ok = (c, msg) => { if (!c) { fails++; console.error('FAIL', msg); } else console.log('ok  ', msg); };

ok(MOTIFS.length === 10 && MAC_SOUNDS.length === 10 && VOICE_POOL.length === 10, 'ten motifs, ten mac sounds, ten voices');
ok(new Set(MOTIFS.map((m) => m.notes.join('-'))).size === 10, 'every motif is a distinct note pair');
ok(new Set(MAC_SOUNDS).size === 10, 'every mac sound is distinct');
ok(MOTIFS.every((m) => m.notes[0] !== m.notes[1] && m.notes.every((f) => f >= 37 && f <= 32767)), 'motifs move (rise or fall) and stay in Console.Beep range');
// The first windows opened (claim order M1, F1, M2, F2) differ in contour AND register.
const dir = (i) => Math.sign(MOTIFS[i].notes[1] - MOTIFS[i].notes[0]);
ok(dir(0) !== dir(1) && dir(2) !== dir(3) && dir(0) !== dir(2), 'first four: M1 vs F1, M2 vs F2, M1 vs M2 differ in contour');
const reg = (i) => Math.min(...MOTIFS[i].notes);
ok(reg(1) > reg(0) && reg(3) > reg(2), 'first four: each M/F pair differs in register');

// Resolution.
ok(resolveBeepSignature({ voice: 'M1', distinctVoice: true, pid: 7 }) === 0, 'claimed M1 → motif 1');
ok(resolveBeepSignature({ voice: 'F5', distinctVoice: true, pid: 7 }) === 9, 'claimed F5 → motif 10');
const viaPid = resolveBeepSignature({ voice: 'F1', distinctVoice: false, pid: 23 });
ok(Number.isInteger(viaPid) && viaPid >= 0 && viaPid < 10, 'shared voice → pid picks a valid motif');
ok(resolveBeepSignature({ voice: 'F1', distinctVoice: false, pid: 23 }) === viaPid, 'pid pick is stable');
ok(Number.isInteger(resolveBeepSignature({ voice: 'zzz', distinctVoice: true, pid: 5 })), 'unknown voice name → pid picks');
// Windows PIDs are multiples of 4: every motif must still be reachable.
const hits = new Set(); for (let p = 1000; p < 1000 + 4 * 400; p += 4) hits.add(resolveBeepSignature({ distinctVoice: false, pid: p }));
ok(hits.size === 10, `multiples-of-4 pids reach all ten motifs (got ${hits.size})`);
ok(resolveBeepSignature({ envValue: 'off', voice: 'M1', distinctVoice: true }) === null, 'env off → no signature');
ok(resolveBeepSignature({ envValue: ' OFF ', voice: 'M1', distinctVoice: true }) === null, 'env off is case/space tolerant');
ok(resolveBeepSignature({ envValue: '4', voice: 'M1', distinctVoice: true }) === 3, 'env 4 pins motif 4');
ok(resolveBeepSignature({ envValue: '11', voice: 'M2', distinctVoice: true }) === 2, 'env out of range → ignored (voice decides)');
ok(resolveBeepSignature({ envValue: 'auto', voice: 'M2', distinctVoice: true }) === 2, 'env auto → voice decides');

// Applying.
const a = applySignature({ pattern: 'warn' }, 1);
ok(a.frequency === 1319 && a.frequency2 === 880 && a.durationMs === 110 && a.pattern === 'warn', 'motif fills both notes, keeps pattern');
ok(applySignature({ pattern: 'info', durationMs: 300 }, 0).durationMs === 150, 'caller durationMs is split over the two notes');
ok(applySignature({ pattern: 'info', durationMs: 5 }, 0).durationMs === 10, 'split duration floors at 10 ms');
ok(applySignature({ pattern: 'info', durationMs: 10000 }, 0).durationMs === 2500, 'split respects the old 5 s per-beep cap');
ok(applySignature({ pattern: 'info', durationMs: 301 }, 0).durationMs === 150, 'split never exceeds the requested total');
ok(macSoundFor({}, 2) === 'Pop' && macSoundFor({ frequency: 500 }, 2) === undefined && macSoundFor({}, null) === undefined, 'mac sound: window sound, legacy on explicit frequency or off');
const pinned = applySignature({ frequency: 500 }, 1);
ok(pinned.frequency === 500 && pinned.frequency2 === undefined, 'caller frequency → plain single tone');
ok(applySignature({ pattern: 'info' }, null).frequency === undefined, 'signature off → old behaviour');
const src = { pattern: 'info' }; applySignature(src, 2);
ok(src.frequency === undefined, 'input object not mutated');

ok(applySignature({ durationMs: 0 }, 0).durationMs === 110 && applySignature({ durationMs: -5 }, 0).durationMs === 110 && applySignature({ durationMs: 'abc' }, 0).durationMs === 110, 'zero / negative / junk durationMs → default, not 10 ms');

// Playback estimate (the worker timeout is sized from it).
ok(beepPlayMs({ pattern: 'info' }) === 200, 'plain info = 200 ms');
ok(beepPlayMs({ pattern: 'urgent' }) === 3 * 160 + 2 * 120, 'plain urgent = 3 x 160 + 2 gaps');
ok(beepPlayMs(applySignature({ pattern: 'warn' }, 0)) === 2 * 220 + 220, 'motif warn = 2 x (2 x 110) + one 220 gap');
const long = applySignature({ count: 10, durationMs: 1640 }, 0);
ok(beepPlayMs(long) === 10 * 1640 + 9 * 220 && beepPlayMs(long) > 10000, 'long valid motif beep exceeds the 10 s default (so the caller must extend it)');
ok(beepPlayMs({ count: 99, durationMs: 99999, frequency2: 1 }) === 10 * 10000 + 9 * 220, 'estimate follows the lib.ps1 clamps');

ok(beepPlayMs({ pattern: 'constructor' }) === 200 && beepPlayMs({ pattern: 'toString' }) === 200, 'inherited names are not patterns (finite estimate)');
ok(beepPlayMs({ pattern: 'URGENT', durationMs: 5000 }) === 3 * 5000 + 2 * 120, 'pattern is case-insensitive like lib.ps1');
ok(beepPlayMs({ pattern: 'urgent', count: 0.1 }) === 3 * 160 + 2 * 120, 'count 0.1 casts to 0 → pattern default count');
ok(psInt(2.5) === 2 && psInt(3.5) === 4 && psInt(-0.5) === 0 && psInt('x') === 0 && psInt(7) === 7, 'psInt matches [int] (half to even)');
ok(applySignature({ durationMs: 0.4 }, 0).durationMs === 110, 'durationMs 0.4 casts to 0 → default');

ok(describeSignature(null).signature === 'off', 'describe off');
const d = describeSignature(4, 'M3');
ok(d.signature === 5 && d.motif === 'mid-rise' && d.voice === 'M3' && d.macSound === 'Bottle', 'describe on');

if (fails) { console.error(`\n${fails} failure(s)`); process.exit(1); }
console.log('\nall beep-signature checks passed');
