// Per-window beep signature — so a beep tells WHICH host/window it came from, not just that something happened.
//
// WHY: by day each host speaks in its own pooled voice (M1..F5, claimed per server at startup), so the user knows
// which window is talking. Outside the voice schedule only `beep` sounds, and every host used the identical tone,
// so the user could not tell which window wanted attention (owner request 2026-12-21).
//
// HOW: the signature follows the SAME identity the voice uses. Each server's resolved voice (pooled claim, or a
// pinned VORTEX_CU_TTS_VOICE) maps to one of ten two-note motifs. A motif differs in contour (rising / falling) and
// register (low / mid / high) — those are what an ear tells apart without a reference tone; absolute pitch alone
// is not. The pattern meaning is unchanged: info = the motif once, warn = twice, urgent = three times.
// The pool order (M1, F1, M2, F2, …) is the claim order, so the first windows opened get the most contrasting motifs.
//
// Overrides: VORTEX_CU_BEEP_SIGNATURE = off (old single tone, same for every host) | auto (default) | 1..10 (pin a
// motif). An explicit `frequency` argument on a beep call also bypasses the motif (the caller asked for a tone).
// macOS has no tone generator in the box: the signature there picks a per-window system sound instead (count kept).

export const VOICE_POOL = ['M1', 'F1', 'M2', 'F2', 'M3', 'F3', 'M4', 'F4', 'M5', 'F5'];

// [first Hz, second Hz] per pool index. Low ≈ G4–A4, mid ≈ D5–A5, high ≈ C6–G6; intervals are a fifth or an octave
// (wide enough to hear the direction on a PC speaker).
export const MOTIFS = [
  { name: 'low-rise',          notes: [440, 660] },    // M1
  { name: 'high-fall',         notes: [1319, 880] },   // F1
  { name: 'low-fall',          notes: [660, 440] },    // M2
  { name: 'high-rise',         notes: [880, 1319] },   // F2
  { name: 'mid-rise',          notes: [587, 880] },    // M3
  { name: 'mid-fall',          notes: [880, 587] },    // F3
  { name: 'low-octave-rise',   notes: [392, 784] },    // M4
  { name: 'high-octave-fall',  notes: [1568, 784] },   // F4
  { name: 'mid-octave-rise',   notes: [523, 1047] },   // M5
  { name: 'mid-octave-fall',   notes: [1047, 523] },   // F5
];

// macOS system sounds, one per pool index (all ship in /System/Library/Sounds).
export const MAC_SOUNDS = ['Tink', 'Glass', 'Pop', 'Ping', 'Bottle', 'Purr', 'Morse', 'Hero', 'Frog', 'Submarine'];

// Resolve this server's signature index (0..9) or null for "off".
//   envValue: VORTEX_CU_BEEP_SIGNATURE · voice: the server's resolved TTS voice · distinctVoice: true when that
//   voice is per-server (pooled claim or pinned), false when every host shares it (e.g. the SAPI engine) — then
//   the pid picks the motif so hosts still differ.
export function resolveBeepSignature({ envValue, voice, distinctVoice, pid }) {
  const v = String(envValue ?? '').trim().toLowerCase();
  if (v === 'off' || v === '0' || v === 'false') return null;
  if (/^\d+$/.test(v)) { const n = Number(v); if (n >= 1 && n <= MOTIFS.length) return n - 1; }
  const idx = VOICE_POOL.indexOf(String(voice || ''));
  if (distinctVoice && idx >= 0) return idx;
  // Mix the bits first: Windows PIDs are multiples of 4, so a bare `pid % 10` would only ever reach five motifs.
  const p = Math.abs(Math.floor(Number(pid) || 0)) >>> 0;
  let h = Math.imul(p ^ (p >>> 16), 0x45d9f3b) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) % MOTIFS.length;   // >>> 0: `^` yields a signed int, which could go negative
}

// Worker (Windows) args for one beep call. Leaves the call untouched when the signature is off or the caller
// pinned a frequency; otherwise adds frequency + frequency2 (the motif) and a per-note duration.
export function applySignature(args, sigIndex) {
  const out = { ...args };
  if (sigIndex == null || out.frequency != null) return out;
  const m = MOTIFS[sigIndex];
  out.frequency = m.notes[0];
  out.frequency2 = m.notes[1];
  // Per note. A caller's durationMs keeps meaning "one beep", so the two notes split it after the same 10..5000 ms
  // clamp lib.ps1 applies to a single beep (total within a few ms of the old one, never above its 5 s cap);
  // the default makes a motif last ~the old single beep (160–200 ms) plus a little.
  // A missing, zero, negative or non-numeric durationMs means "use the default", as lib.ps1 treats it.
  const want = psInt(out.durationMs);
  out.durationMs = want > 0 ? Math.max(10, Math.floor(Math.min(5000, want) / 2)) : 110;
  return out;
}

// Upper bound of how long the worker will be busy playing these (already signed) worker args, mirroring lib.ps1's
// defaults and clamps. The caller gives the worker at least this plus a margin, so a long but valid beep is not
// killed by the generic per-op timeout (the motif's longer pause would otherwise push some inputs past it).
// Inputs are read the way the worker reads them: worker.ps1 casts with [int] (round half to even), lib.ps1's
// pattern switch is case-insensitive and treats anything unknown as info.
const PATTERN_DEFAULTS = { warn: { count: 2, durationMs: 180 }, urgent: { count: 3, durationMs: 160 } };
export function beepPlayMs(args) {
  const pat = String(args.pattern ?? '').toLowerCase();
  const d0 = Object.hasOwn(PATTERN_DEFAULTS, pat) ? PATTERN_DEFAULTS[pat] : { count: 1, durationMs: 200 };
  const c = psInt(args.count), n = psInt(args.durationMs);
  const count = Math.max(1, Math.min(10, c > 0 ? c : d0.count));
  const note = Math.max(10, Math.min(5000, n > 0 ? n : d0.durationMs));
  const motif = psInt(args.frequency2) > 0;
  return count * note * (motif ? 2 : 1) + (count - 1) * (motif ? 220 : 120);
}

// PowerShell's [int] cast of a JSON number: round half to even; anything non-numeric reads as 0 here (the worker
// would fail the cast, so no sound plays and the estimate only has to stay finite).
export function psInt(v) {
  const x = Number(v);
  if (!Number.isFinite(x)) return 0;
  const r = Math.round(x);
  return (Math.abs(x % 1) === 0.5 && r % 2 !== 0) ? r - 1 : r;
}

// The macOS system sound for this call: the window's sound unless the signature is off or the caller pinned a
// frequency (then the legacy per-pattern sound, matching the plain tone on Windows).
export function macSoundFor(args, sigIndex) {
  if (sigIndex == null || args.frequency != null) return undefined;
  return MAC_SOUNDS[sigIndex];
}

export function describeSignature(sigIndex, voice) {
  if (sigIndex == null) return { signature: 'off' };
  return { signature: sigIndex + 1, motif: MOTIFS[sigIndex].name, notes: MOTIFS[sigIndex].notes, voice: voice || null, macSound: MAC_SOUNDS[sigIndex] };
}
