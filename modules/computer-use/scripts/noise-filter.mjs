// @vortex-os/computer-use — noise filter for the watch layer (design §22.1).
//
// Problem: video / games / scrolling change every frame, so a raw per-frame change threshold
// floods the agent with one event per ripple of the SAME activity (each event costs a capture
// + an LLM look). Measured calibration: a playing video jitters ~2.5–4% frame-to-frame, a real
// scene cut jumps ~16.8%. We want to ignore the steady jitter and report only meaningful,
// settled changes — without ever going completely silent on a screen that keeps moving.
//
// Design: debounce + cooldown COMBINED, with hysteresis. Neither alone works:
//   - debounce alone ("report once it goes quiet") starves on video/games that never go quiet.
//   - cooldown alone ("report at most once per N s") fires on a half-drawn transition frame (bad quality).
// So they split roles:
//   - debounce  = QUALITY  — emit the frame AFTER motion settles (a clean, stable shot).
//   - cooldown  = FREQUENCY — never emit more than once per cooldownMs (suppress the ripples).
//   - maxWait   = ANTI-STARVATION — once WOKEN, if motion never settles, emit anyway every maxWaitMs, so a
//                 screen with sustained ABOVE-threshold motion still yields periodic snapshots (not silence).
//   - hysteresis = two thresholds so ambient jitter never even wakes the filter (no flapping).
// Note on the silence boundary: a screen that changes only BELOW activityThreshold (e.g. steady video jitter
// at 2.5-4%) is intentionally treated as "nothing happening" and produces no events — that IS the goal of
// ignoring the ripple, and it means maxWait only applies once a real (above-threshold) change has woken the
// filter. Lower activityThreshold if you want fainter sustained motion to count as activity.
//
// This module is pure (no I/O, no timers of its own — the caller feeds it samples with an explicit
// `now`), so the state machine is deterministically unit-testable from a synthetic change sequence.

// Calibrated against the measured numbers above. All tunable per start_watch.
export const FILTER_DEFAULTS = {
  // % frame-to-frame change to WAKE the filter (enter an "active" episode). Set well above the
  // measured video jitter ceiling (~4%) so steady playback never registers as a new event, yet
  // below a scene cut (~16.8%) so real transitions do. The whole-frame metric dilutes tiny local
  // changes (a clock, a cursor), so target a meaningful region/window for small UI events.
  activityThreshold: 8,
  // % below which a frame counts as "still". Hysteresis: must be < activityThreshold so a woken
  // episode keeps tracking motion down to a lower floor before it's declared settled.
  quietThreshold: 5,
  // Motion must stay below quietThreshold this long before we emit a "settled" event (quality gate).
  // Keep it a small multiple of the poll interval so a couple of quiet polls confirm the settle.
  debounceQuietMs: 900,
  // Minimum gap between emitted events (frequency cap). Suppresses the ripples of one activity.
  cooldownMs: 6000,
  // If an episode never settles (sustained motion: video, ongoing battle), emit anyway this often
  // so a continuously-moving screen still produces periodic snapshots instead of going silent.
  maxWaitMs: 8000,
};

const clampNum = (v, lo, hi, dflt) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
};

// Sanitize caller-supplied options into a coherent, safe config. Enforces the hysteresis invariant
// (quietThreshold < activityThreshold) so a misconfiguration can't make the filter flap or never wake.
export function resolveFilterConfig(opts = {}) {
  const d = FILTER_DEFAULTS;
  let activityThreshold = clampNum(opts.activityThreshold, 0.1, 100, d.activityThreshold);
  let quietThreshold = clampNum(opts.quietThreshold, 0, 100, d.quietThreshold);
  // Keep the quiet floor strictly below the wake threshold (hysteresis). If a caller inverts them,
  // pull the quiet floor down to just under the wake threshold rather than silently swapping intent.
  if (quietThreshold >= activityThreshold) quietThreshold = Math.max(0, activityThreshold - 1);
  return {
    activityThreshold,
    quietThreshold,
    debounceQuietMs: clampNum(opts.debounceQuietMs, 0, 60000, d.debounceQuietMs),
    cooldownMs: clampNum(opts.cooldownMs, 0, 600000, d.cooldownMs),
    maxWaitMs: clampNum(opts.maxWaitMs, 100, 600000, d.maxWaitMs),
  };
}

export class NoiseFilter {
  constructor(opts = {}) {
    this.cfg = resolveFilterConfig(opts);
    this.phase = 'idle';        // idle | active | cooldown
    this.activeStart = 0;       // ts the current episode woke
    this.lastMotionTs = 0;      // last ts change was >= quietThreshold (i.e. "still moving")
    this.lastEmitTs = -Infinity; // ts of the last emitted event
    this.peakPct = 0;           // strongest change seen during the current episode
    this.samples = 0;           // total samples fed (diagnostics)
  }

  // Feed one polled sample. Returns an emit descriptor { reason, peakPct, activeMs } when this sample
  // triggers an event, otherwise null. `now` is the caller's clock (ms); `baseline` true means the
  // change metric is not meaningful for this sample (fresh baseline / lost watch state) — reset the episode.
  push({ changePct, now, baseline = false }) {
    this.samples++;
    const c = Number.isFinite(Number(changePct)) ? Number(changePct) : 0;
    const cfg = this.cfg;

    if (baseline) {
      // A (re)baseline carries no comparable diff — abandon any in-progress episode, stay armed.
      this.phase = 'idle';
      this.peakPct = 0;
      return null;
    }

    // Re-arm after cooldown expires, then evaluate this same sample as idle (so a sample that arrives
    // already above the wake threshold starts the next episode immediately, no wasted poll).
    if (this.phase === 'cooldown') {
      if (now - this.lastEmitTs >= cfg.cooldownMs) this.phase = 'idle';
      else return null;
    }

    if (this.phase === 'idle') {
      if (c >= cfg.activityThreshold) {
        this.phase = 'active';
        this.activeStart = now;
        this.lastMotionTs = now;
        this.peakPct = c;
      }
      return null;
    }

    // phase === 'active'
    if (c > this.peakPct) this.peakPct = c;
    if (c >= cfg.quietThreshold) this.lastMotionTs = now;   // still moving — push the settle clock back
    const quietFor = now - this.lastMotionTs;
    const activeFor = now - this.activeStart;
    if (quietFor >= cfg.debounceQuietMs) return this._emit('settled', now, activeFor);
    if (activeFor >= cfg.maxWaitMs) return this._emit('maxwait', now, activeFor);
    return null;
  }

  _emit(reason, now, activeMs) {
    const peakPct = this.peakPct;
    this.lastEmitTs = now;
    this.phase = 'cooldown';
    this.peakPct = 0;
    return { reason, peakPct, activeMs };
  }

  // Snapshot for status reporting / tests.
  get status() {
    return { phase: this.phase, samples: this.samples, peakPct: this.peakPct };
  }
}
