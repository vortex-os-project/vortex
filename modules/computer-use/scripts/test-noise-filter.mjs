#!/usr/bin/env node
// Deterministic unit tests for the noise filter (design §22.1). Pure — no screen, no timers — so it
// runs anywhere (CI, non-Windows). Feeds synthetic frame-to-frame change sequences with an explicit
// clock and asserts the debounce + cooldown + maxWait + hysteresis behavior. Run: node scripts/test-noise-filter.mjs
import { NoiseFilter, resolveFilterConfig, FILTER_DEFAULTS } from './noise-filter.mjs';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };

// Drive a filter through a change sequence sampled every `stepMs`. Returns the list of emits with their ts.
function run(filter, changes, stepMs = 600, { baselineFirst = true } = {}) {
  const emits = [];
  let now = 0;
  for (let i = 0; i < changes.length; i++) {
    const baseline = baselineFirst && i === 0;          // first poll establishes a baseline (changePct not meaningful)
    const e = filter.push({ changePct: changes[i], now, baseline });
    if (e) emits.push({ ...e, ts: now });
    now += stepMs;
  }
  return emits;
}

console.log('=== noise filter — calibrated behavior ===');

// 1. Steady video jitter (2.5–4%) never wakes the filter -> zero events (the core "ignore the ripple" goal).
{
  const f = new NoiseFilter();
  const seq = [0, 3, 2.5, 4, 3.2, 2.8, 3.9, 3.1, 2.6, 3.7, 4, 2.9];
  const emits = run(f, seq);
  check('steady video jitter produces NO events', emits.length === 0, `${emits.length} emit(s)`);
}

// 2. One scene cut then quiet -> exactly one SETTLED event, carrying the cut's peak magnitude.
{
  const f = new NoiseFilter();
  // baseline, cut(16.8), then quiet frames -> should settle after debounceQuietMs (900ms = ~2 polls).
  const seq = [0, 16.8, 2, 1.5, 1, 1, 1];
  const emits = run(f, seq);
  check('one scene cut -> exactly one event', emits.length === 1, `${emits.length} emit(s)`);
  check('the cut event is "settled" (waited for the frame to stabilize)', emits[0]?.reason === 'settled', emits[0]?.reason);
  check('the event reports the cut magnitude as peak', Math.abs((emits[0]?.peakPct ?? 0) - 16.8) < 0.01, `peak=${emits[0]?.peakPct}`);
}

// 3. Sustained motion that never settles -> periodic MAXWAIT events (anti-starvation), not a flood, not silence.
{
  const f = new NoiseFilter();
  const seq = Array.from({ length: 60 }, (_, i) => (i === 0 ? 0 : 10)); // 60 polls * 600ms = 36s of constant 10% motion
  const emits = run(f, seq);
  check('sustained motion still emits (no starvation)', emits.length >= 1, `${emits.length} emit(s)`);
  check('sustained-motion events are "maxwait"', emits.every((e) => e.reason === 'maxwait'), emits.map((e) => e.reason).join(','));
  check('sustained motion is throttled, not a flood', emits.length <= 4, `${emits.length} over 36s`);
}

// 4. Cooldown suppresses a second burst that arrives too soon -> one event, not two.
{
  const f = new NoiseFilter({ cooldownMs: 6000 });
  // cut -> settle (emit ~1200ms) -> second cut at 1800ms (within cooldown) -> suppressed.
  const seq = [0, 16.8, 1, 1, 16.8, 1, 1, 1];
  const emits = run(f, seq);
  check('a second burst within cooldown is suppressed', emits.length === 1, `${emits.length} emit(s)`);
}

// 5. A re-baseline mid-episode (lost watch state) abandons the episode and re-arms without emitting.
{
  const f = new NoiseFilter();
  const emits = [];
  let now = 0;
  const feed = (changePct, baseline = false) => { const e = f.push({ changePct, now, baseline }); if (e) emits.push({ ...e, ts: now }); now += 600; };
  feed(0, true);        // baseline
  feed(16.8);           // wake -> active
  feed(2, true);        // state lost / re-baseline mid-episode -> abandon, re-arm
  feed(1); feed(1);     // quiet — nothing to settle, episode was abandoned
  check('a re-baseline abandons the in-progress episode (no event)', emits.length === 0, `${emits.length} emit(s)`);
}

console.log('\n=== noise filter — config hardening ===');

// 6. Hysteresis invariant is enforced even if the caller inverts the thresholds.
{
  const c = resolveFilterConfig({ activityThreshold: 5, quietThreshold: 20 });
  check('quietThreshold is forced below activityThreshold (hysteresis)', c.quietThreshold < c.activityThreshold, `quiet=${c.quietThreshold} activity=${c.activityThreshold}`);
}

// 7. Out-of-range / garbage knobs fall back to defaults rather than producing a broken filter.
{
  const c = resolveFilterConfig({ activityThreshold: 'oops', cooldownMs: -5, maxWaitMs: 1e9 });
  check('garbage activityThreshold falls back to default', c.activityThreshold === FILTER_DEFAULTS.activityThreshold, `${c.activityThreshold}`);
  check('negative cooldown is clamped to >= 0', c.cooldownMs >= 0, `${c.cooldownMs}`);
  check('absurd maxWait is clamped to the ceiling', c.maxWaitMs <= 600000, `${c.maxWaitMs}`);
}

console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
