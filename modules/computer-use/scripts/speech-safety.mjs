// @vortex-os/computer-use — speech safety for the reflex path (design §22.3; codex r1 HIGH/MED).
//
// The reflex path can speak text that came from the SCREEN (OCR) or a local vision model — i.e. UNTRUSTED,
// attacker-influencable content — directly into the user's ear, bypassing agent judgment. Speech is itself
// an action with authority: raw screen text could voice fake instructions, fake confirmations, urgency
// cues, "the agent says…", or secrets. So before anything is spoken we MUST:
//   1) PROVENANCE — never voice raw screen text as the whole utterance; prefix it so the human knows the
//      source ("화면 글자: …" / "로컬 비전: …"). Agent/user-authored fixed phrases ("say") need no prefix.
//   2) SHAPE — strip control/format (incl. bidi) chars, collapse whitespace, cap length, and redact opaque
//      secret-looking tokens (conservatively, so ordinary game numbers/words are kept).
//   3) BUDGET — a SPEECH budget (not just an event budget): cap utterances/min and spoken-seconds/min, never
//      overlap two utterances, drop-old when saturated. Prevents denial-of-attention (TTS spam).
//
// Pure module (no I/O): the watch loop renders the final string via speak.ps1. Unit-tested in test-speech-safety.mjs.

const PROVENANCE = { ocr: '화면 글자: ', vision: '로컬 비전: ' };

// Strip control + format chars (Unicode \p{C} — includes bidi override marks like U+202E), collapse
// whitespace, trim, and cap. Optionally redact long opaque tokens (api-key / hash / base64-like runs of
// 20+ url-safe chars) which are almost never legitimate spoken content — but leave plain digit groups and
// words alone so a game's money/population/score still reads naturally.
// Reply-voice masking: a 20+ run that LOOKS RANDOM (has a digit, or mixes upper and lower case) → "[가림]" — a key,
// token, hash or base64 blob. A long readable name (`get-computer-use-status`, `internationalization`) is not random-
// looking and stays readable (the 0.11.4 reading policy). The `speak` tool keeps its stricter any-20-run rule below.
//
// The guarantee: a random-looking 20+ run the reply shows is never voiced, in any form. So the mask must run BEFORE
// any step that changes characters. The renderer later applies NFKD, which turns a full-width or mathematical
// letter into plain ASCII — so such a character is folded to that ASCII FIRST (foldToAsciiToken). Only characters
// that become ONE token character are touched: whole-text NFKC also recomposed n+U+0301 into ń (shortening the
// ASCII run so a key slipped through) and rewrote unrelated text (ㅋ → a conjoining jamo, ⒈ → "1.") (PR #33 r3).
export function foldToAsciiToken(s) {
  return String(s ?? '').replace(/[^\x00-\x7F]/gu, (ch) => { const d = ch.normalize('NFKD'); return /^[A-Za-z0-9+/_-]$/.test(d) ? d : ch; });
}
export function redactOpaqueTokens(s) {
  return foldToAsciiToken(s).replace(/[A-Za-z0-9+/_-]{20,}/g, (m) => (/\d/.test(m) || (/[a-z]/.test(m) && /[A-Z]/.test(m)) ? '[가림]' : m));
}

// VORTEX_CU_SPEAK_LOCK_WAIT_MS as milliseconds: unset, empty or not a non-negative number → the default (60 s);
// capped at 5 min. The MCP server, the macOS renderer and the reply hook all read it through this one parser.
export function lockWaitMsFromEnv(env = process.env, dflt = 60000) {
  const raw = env.VORTEX_CU_SPEAK_LOCK_WAIT_MS;
  if (raw == null || String(raw).trim() === '') return dflt;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? Math.min(v, 300000) : dflt;
}

export function sanitizeForSpeech(text, { maxChars = 300, redactTokens = true } = {}) {
  let s = typeof text === 'string' ? text : String(text ?? '');
  if (s.length > maxChars * 8) s = s.slice(0, maxChars * 8);   // hard pre-cap BEFORE the regex passes, so an induced huge input can't waste CPU / blow a command line (codex r1 LOW)
  s = s.replace(/\p{C}/gu, ' ');
  if (redactTokens) s = s.replace(/[A-Za-z0-9+/_-]{20,}/g, '[가림]');
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > maxChars) s = s.slice(0, maxChars).trim();
  return s;
}

// Build the final utterance for a given source kind. Screen-derived kinds get a provenance prefix;
// an agent/user-authored fixed phrase ("say") is trusted content and is spoken as-is (still shaped).
export function buildUtterance(kind, text, opts = {}) {
  if (kind === 'say') {
    // Fixed phrase: the attacker controls only the trigger, not the words — no provenance, light shaping.
    const clean = sanitizeForSpeech(text, { ...opts, redactTokens: false });
    return clean;
  }
  if (kind === 'agent') {
    // The agent's OWN judged words (the `speak` tool): trusted authorship, so NO provenance mark (a mark would
    // defeat the point — agent speech IS the assistant). But keep secret redaction ON: defence-in-depth, so if
    // the agent is ever induced to voice a secret-looking token it gets garbled, not spoken (codex r1 HIGH).
    return sanitizeForSpeech(text, { ...opts, redactTokens: true });
  }
  const clean = sanitizeForSpeech(text, opts);
  if (!clean) return '';
  return (PROVENANCE[kind] || '') + clean;
}

// Rough spoken-duration estimate for budgeting (Korean TTS ≈ ~100ms/char at default rate). Not exact —
// only used to reserve against the seconds-per-minute budget. Floored so a tiny phrase still costs.
export function estimateSpeechMs(text, perCharMs = 100, floorMs = 600) {
  const n = (typeof text === 'string' ? text : '').length;
  return Math.max(floorMs, n * perCharMs);
}

// Rolling-window speech budget + no-overlap gate. The watch loop calls tryReserve() before spawning a
// speak; on success it must call release() when the speak process exits. Auto-mutes for muteMs once it has
// had to deny denyMuteThreshold reservations inside the window (a sustained-noise backstop).
export class SpeechBudget {
  constructor({ maxPerMin = 8, maxSecPerMin = 20, denyMuteThreshold = 6, muteMs = 30000 } = {}) {
    this.maxPerMin = maxPerMin;
    this.maxMsPerMin = maxSecPerMin * 1000;
    this.denyMuteThreshold = denyMuteThreshold;
    this.muteMs = muteMs;
    this.events = [];        // [{ at, ms }] spoken within the last 60s
    this.speaking = false;
    this.recentDenies = [];  // [at] denials within the last 60s
    this.mutedUntil = 0;
  }

  _prune(now) {
    const cut = now - 60000;
    while (this.events.length && this.events[0].at < cut) this.events.shift();
    while (this.recentDenies.length && this.recentDenies[0] < cut) this.recentDenies.shift();
  }
  _spokenMs() { return this.events.reduce((s, e) => s + e.ms, 0); }

  _deny(now, reason) {
    this.recentDenies.push(now);
    if (this.recentDenies.length >= this.denyMuteThreshold && this.mutedUntil < now) {
      this.mutedUntil = now + this.muteMs;
      return { ok: false, reason, muted: true, mutedMs: this.muteMs };
    }
    return { ok: false, reason };
  }

  // Reserve a speaking slot. Returns {ok:true} (and records it) or {ok:false, reason}. estMs from estimateSpeechMs.
  tryReserve(estMs, now) {
    this._prune(now);
    if (now < this.mutedUntil) return { ok: false, reason: 'muted' };
    if (this.speaking) return this._deny(now, 'overlap');
    if (this.events.length >= this.maxPerMin) return this._deny(now, 'utterance-budget');
    if (this._spokenMs() + estMs > this.maxMsPerMin) return this._deny(now, 'time-budget');
    this.events.push({ at: now, ms: estMs });
    this.speaking = true;
    return { ok: true };
  }

  release() { this.speaking = false; }

  get status() { return { speaking: this.speaking, perMin: this.events.length, spokenMs: this._spokenMs(), muted: this.mutedUntil }; }
}
