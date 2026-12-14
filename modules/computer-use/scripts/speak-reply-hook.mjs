#!/usr/bin/env node
// computer-use -- Claude Code and Codex (--codex) Stop hook for Windows and macOS.
//
// WHY: when an instance turns reply-voice on, the agent is supposed to speak each reply via the `speak` tool, but
// it reliably forgets during heavy tool work (failure ledger: standing-directive-dropped-under-task-focus). This
// Stop hook is the deterministic guarantee: at turn end, IF the agent did NOT already cover the reply with a speak
// call this turn, it reads the agent's CLOSING text reply — composed (conclusion → section outline → closing
// question) into a per-instance spoken-time budget, not just a 3-sentence lead. A speak call marked
// coversReply:false is a mid-turn progress note and does NOT suppress this reading (progress narration and the
// final reading coexist — owner decision 2026-07-14).
//
// SETTLE-BEFORE-READ: the transcript file can lag the turn end (observed 2026-07-14: the hook read a turn-START
// status note aloud because the closing reply had not reached the file yet). The hook now polls until the turn's
// last text is genuinely CLOSING (no tool activity after it) and the file has stopped growing; if that never
// happens within the settle timeout it stays SILENT (silence beats reading a mid-turn note) and records why in
// the diagnostic file (reply-voice-diag.jsonl in the state dir, self-capped).
//
// Contract (Claude Code Stop hook): reads a JSON object on stdin: { transcript_path, cwd, session_id,
// stop_hook_active, ... }. Exits 0 with NO stdout -> non-blocking (wired async), the turn ends normally; the TTS
// runs detached. Toggle off with VORTEX_CU_REPLY_VOICE=off.
//
// macOS (2026-12-10): the reading goes through the same renderers the `speak` tool uses there — the Supertonic
// renderer (speak-supertonic.mjs, which plays with afplay under the shared port lock) or the in-box `say` — and
// this hook STAYS ALIVE until that reading ends instead of detaching. The macOS renderer abandons a reading once
// its parent process is gone (so a dead MCP server never talks), which would silence a detached reading the
// moment the hook exits; the hook is wired `async`, so waiting does not hold up the turn.
//
// Config (instance-root computer-use.config.json, hot-read every turn — no server restart needed):
//   "replyVoice": { "budgetSeconds": 35, "lockWaitMs": 15000 }
// budgetSeconds — target spoken length; converted to a char budget via the calibrated speech rate × the session's
//   speed multiplier (env override: VORTEX_CU_REPLY_VOICE_BUDGET). Clamped 5..180.
// lockWaitMs — how long the reading may WAIT for the shared speakers before being dropped (env override:
//   VORTEX_CU_REPLY_LOCK_WAIT_MS). Default 15000: the closing reading is the actual answer, worth a short queue —
//   set 0 to restore the old drop-when-busy. Settle timeout: VORTEX_CU_REPLY_SETTLE_MS (default 7000).
//
// Voice consistency: Claude Code passes no session id to MCP servers, so the hook can't be handed the session's
// claimed voice directly. The MCP server PUBLISHES its resolved TTS settings: primarily to a pid-keyed file
// carrying the server's ancestor PID chain (active-tts-pid-<pid>.json) — this hook walks ITS OWN ancestors and
// picks the live publisher whose chain intersects, since both descend from the same AI-host process. That makes
// the voice session-accurate even when several sessions share one instance dir (owner-approved 2026-07-21; the
// old cwd-only key let a second same-dir session overwrite the first one's voice). The legacy cwd-keyed file
// (active-tts-<cwdkey>.json) stays as the fallback chain: cwd → install root → single live publisher.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { composeSpokenReply, budgetChars, parseTurn, parseCodexTurn, applyLexicon, mergeLexicon } from './reply-voice.mjs';
import { transliterateLatin } from './g2p-hangul.mjs';
import { spokenNumerals } from './num-hangul.mjs';
import { procTable, chainFromTable, sameInstance, nearestCommonDepth } from './proc-ancestry.mjs';
import { checkVoiceSchedule } from './voice-schedule.mjs';
import { redactOpaqueTokens } from './speech-safety.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function readStdin() { try { return fs.readFileSync(0, 'utf8'); } catch { return ''; } }
function cuStateDir() {
  const d = process.env.VORTEX_CU_STATE_DIR || (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'vortex-computer-use') : path.join(os.homedir(), '.vortex', 'computer-use'));
  return d;
}
function cwdKey(p) { return String(p || process.cwd()).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'default'; }
function sleepSync(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} }

// The instance root derived from where this hook is INSTALLED (<root>/node_modules/@vortex-os/computer-use/
// scripts/). The Stop hook's input.cwd tracks the session's persistent shell cwd, which drifts when the agent
// `cd`s into another repo mid-session (observed 2026-07-14: three replies went silent as "no-published-voice"
// after a commit in a second repo moved the cwd — the cwd-keyed voice lookup and the config lookup both missed).
// The install location doesn't drift, so it anchors the fallbacks below.
const INSTANCE_ROOT = path.resolve(__dirname, '..', '..', '..', '..');

// Read this session's resolved TTS settings (published by the MCP server) so the hook matches its voice.
// Primary path: pid-keyed publishers (active-tts-pid-<pid>.json, carrying the server's ancestor chain +
// creation stamp). One process-table snapshot verifies each publisher is the SAME process instance (pid AND
// creation time — a reused pid doesn't pass; Codex r1 #4) and yields OUR ancestor chain; the candidate sharing
// the NEAREST common ancestor wins (both descend from this session's AI-host process, which is closer than the
// terminal ancestors every session shares — Codex r1 #1). A TIE at the same depth, or no intersection at all,
// resolves to NULL — while live pid publishers exist the overwrite-prone legacy files are OFF LIMITS, since
// falling back to the cwd file would resurrect exactly the reported bug (last same-dir server wins; Codex r1
// #2). Only a degraded snapshot (no table — CIM/proc unavailable) accepts a SOLE live publisher unverified.
// Legacy fallbacks (cwd key → install-root key → single live cwd-keyed publisher) serve only when no pid-keyed
// publisher is alive (old server version, or every session's server is gone).
// Returns null if nothing sensible exists — the caller then stays SILENT rather than guess a voice/language
// that might be wrong (silence beats speaking in the wrong voice). Present-but-partial falls back per field.
export function activeTts(cwd) {   // exported for the integration check in test-active-tts.mjs
  let s = null;
  let pidPublishersLive = false;
  try {
    const dir = cuStateDir();
    const cands = [];
    for (const n of fs.readdirSync(dir)) {
      if (!/^active-tts-pid-\d+\.json$/.test(n)) continue;
      let c; try { c = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { continue; }
      if (c && typeof c === 'object' && c.pid) cands.push(c);
    }
    if (cands.length) {
      const table = procTable();
      const degraded = !(table instanceof Map) || table.size === 0;
      const live = degraded
        ? cands.filter((c) => { try { process.kill(c.pid, 0); return true; } catch { return false; } })
        : cands.filter((c) => sameInstance(table, c.pid, c.created));
      if (live.length) {
        pidPublishersLive = true;
        if (degraded) {
          if (live.length === 1) s = live[0];   // can't walk chains: a sole live publisher is the best available floor
        } else {
          const mine = chainFromTable(table);
          let best = null, bestD = Infinity, tie = false;
          for (const c of live) {
            const d = nearestCommonDepth(mine, c.hosts);
            if (d < bestD) { best = c; bestD = d; tie = false; }
            else if (d === bestD && d !== Infinity) tie = true;
          }
          if (best && !tie && bestD !== Infinity) s = best;
          // tie / disjoint: s stays null and pidPublishersLive keeps the legacy path closed — silence over a
          // voice that is provably some OTHER session's.
        }
      }
    }
  } catch {}
  // 옛 cwd 기준 파일은 그 파일이 가리키는 서버가 아직 살아 있을 때만 믿는다(2026-12-03 관찰: 꺼진 41672 의 F1 이
  // 남아 있어, 발행자가 모두 사라진 뒤에는 죽은 세션의 목소리로 읽을 수 있었다). pid 가 없는 아주 옛 파일은 그대로 받는다.
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); } };
  for (const k of (s || pidPublishersLive) ? [] : new Set([cwdKey(cwd), cwdKey(INSTANCE_ROOT)])) {
    try { s = JSON.parse(fs.readFileSync(path.join(cuStateDir(), `active-tts-${k}.json`), 'utf8')); } catch { s = null; }
    if (s && typeof s === 'object' && (!s.pid || alive(s.pid))) break;
    s = null;
  }
  if (!s && !pidPublishersLive) {
    try {
      const dir = cuStateDir();
      const live = [];
      for (const n of fs.readdirSync(dir)) {
        // pid-keyed files were already tried in the chain-match pass above — counting them here too would
        // double-count every server (cwd file + pid file) and wrongly trip the >1 conservative bail-out.
        if (!/^active-tts-.*\.json$/.test(n) || /^active-tts-pid-/.test(n)) continue;
        let c; try { c = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { continue; }
        if (!c || typeof c !== 'object' || !c.pid) continue;
        try { process.kill(c.pid, 0); live.push(c); } catch {}   // keep only publishers still running
        if (live.length > 1) break;
      }
      if (live.length === 1) s = live[0];
    } catch {}
  }
  if (!s || typeof s !== 'object') return null;
  return {
    engine: s.engine || process.env.VORTEX_CU_TTS_ENGINE || 'auto',
    voice: s.voice || process.env.VORTEX_CU_TTS_VOICE || 'M1',
    gain: s.gain != null ? s.gain : (process.env.VORTEX_CU_TTS_GAIN ? Number(process.env.VORTEX_CU_TTS_GAIN) : null),
    speed: s.speed != null ? s.speed : (process.env.VORTEX_CU_TTS_SPEED ? Number(process.env.VORTEX_CU_TTS_SPEED) : null),
    lang: s.lang || process.env.VORTEX_CU_TTS_LANG || process.env.VORTEX_CU_OCR_LANG || 'ko',
    modelDir: s.modelDir || process.env.VORTEX_CU_TTS_MODEL_DIR || path.join(os.homedir(), '.vortex', 'computer-use', 'supertonic-3'),
    sayVoice: typeof s.sayVoice === 'string' && s.sayVoice ? s.sayVoice : null,   // macOS in-box voice name, if the session set one
  };
}

// Claude Code 가 훅에 넘기는 인스턴스 폴더(세션을 시작한 곳). 없거나 비어 있으면 null.
function projectDir() {
  const d = process.env.CLAUDE_PROJECT_DIR;
  return d && d.trim() ? d.trim() : null;
}

// 시간표를 읽을 설정 파일: VORTEX_CU_CONFIG(있을 때) → CLAUDE_PROJECT_DIR → 세션 cwd → 설치 위치의 인스턴스 루트 → 옛 scripts/ 위치
// (서버의 resolveConfigPath 와 같은 마지막 대체지). 아무 데도 없으면 null(시간표 없음 = 기존 동작).
export function hookConfigPath(cwd) {
  const env = process.env.VORTEX_CU_CONFIG;
  // CLAUDE_PROJECT_DIR(세션을 시작한 인스턴스 폴더)를 세션 cwd보다 먼저 본다: 세션이 다른 저장소로 옮겨 가도
  // 인스턴스의 시간표를 읽는다(옮겨 간 폴더에 설정이 없으면 시간표 없이 말하던 문제).
  const cands = [...(env && env.trim() ? [env] : []), ...new Set([projectDir(), cwd || process.cwd(), INSTANCE_ROOT, __dirname].filter(Boolean).map((r) => path.join(r, 'computer-use.config.json')))];
  for (const p of cands) { try { if (fs.statSync(p).isFile()) return p; } catch {} }
  return null;
}

// Per-turn hot-read config: instance-root computer-use.config.json → replyVoice section; env overrides win.
// Tries the session cwd first, then the install root (same cwd-drift recovery as the voice lookup above).
function replyVoiceConfig(cwd) {
  let rv = {};
  // Same file the voice schedule is read from (VORTEX_CU_CONFIG → project → cwd → install root), so one config
  // file can't apply its schedule while its replyVoice section is ignored.
  const cfgPath = hookConfigPath(cwd);
  if (cfgPath) { try { rv = (JSON.parse(fs.readFileSync(cfgPath, 'utf8')) || {}).replyVoice || {}; } catch {} }
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
  const envBudget = num(process.env.VORTEX_CU_REPLY_VOICE_BUDGET);
  let budgetSeconds = envBudget != null && envBudget > 0 ? envBudget : (num(rv.budgetSeconds) != null && num(rv.budgetSeconds) > 0 ? num(rv.budgetSeconds) : 35);
  budgetSeconds = Math.min(Math.max(budgetSeconds, 5), 180);
  const envWait = num(process.env.VORTEX_CU_REPLY_LOCK_WAIT_MS);
  let lockWaitMs = envWait != null && envWait >= 0 ? envWait : (num(rv.lockWaitMs) != null && num(rv.lockWaitMs) >= 0 ? num(rv.lockWaitMs) : 15000);
  lockWaitMs = Math.min(lockWaitMs, 120000);
  const envSettle = num(process.env.VORTEX_CU_REPLY_SETTLE_MS);
  const settleTimeoutMs = envSettle != null && envSettle > 0 ? Math.min(envSettle, 30000) : 7000;
  const lexicon = rv.lexicon && typeof rv.lexicon === 'object' ? rv.lexicon : null;
  const autoTransliterate = rv.autoTransliterate !== false;   // default on; the lexicon stays the taste override
  const numerals = rv.spokenNumerals !== false;               // default on; digits before native counters → 우리말 수사
  return { budgetSeconds, lockWaitMs, settleTimeoutMs, lexicon, autoTransliterate, numerals };
}

// Lazy CMU-dictionary lookup for the automatic transliteration (fetched once by fetch-cmudict.mjs; no dict file
// means dictionary conversion is simply absent — the lexicon and letter-name layers still run). Loading ~3MB per
// firing is fine: the hook is a short-lived detached process that already waits ~350ms+ for the transcript.
function cmudictLookup() {
  const dir = process.env.VORTEX_CU_CMUDICT_DIR || path.join(os.homedir(), '.vortex', 'computer-use', 'cmudict');
  let map;
  try {
    map = new Map();
    for (const line of fs.readFileSync(path.join(dir, 'cmudict.txt'), 'utf8').split('\n')) {
      const sp = line.indexOf(' ');
      if (sp > 0) map.set(line.slice(0, sp), line.slice(sp + 1));
    }
  } catch { return null; }
  return (w) => { const v = map.get(w); return v ? v.split(' ') : null; };
}

// Read only the transcript's TAIL (the current turn lives there) instead of re-reading a whole late-session file
// on every poll (Codex r1 fix 4). If the tail window did not reach the turn's start (no typed-prompt boundary
// seen), escalate ONCE per poll to the full file so speak-suppression can't be missed.
const TAIL_WINDOW = 2 * 1024 * 1024;
function readTurnLines(tp) {
  let size = -1;
  try { size = fs.statSync(tp).size; } catch { return { lines: [], size, truncated: false }; }
  const start = Math.max(0, size - TAIL_WINDOW);
  let text = '';
  try {
    const fd = fs.openSync(tp, 'r');
    try {
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      text = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return { lines: [], size, truncated: false }; }
  if (start > 0) { const nl = text.indexOf('\n'); text = nl >= 0 ? text.slice(nl + 1) : ''; }   // drop the cut partial line
  return { lines: text.split(/\r?\n/).filter(Boolean), size, truncated: start > 0 };
}

// Poll the transcript until the turn's CLOSING text is present and the file has stopped growing (two identical
// sizes one interval apart). A covering speak call returns immediately (the answer is already voiced). On timeout
// WITHOUT that stability, settled stays FALSE — the caller keeps silent rather than risk reading a still-growing
// reply (silence beats a wrong line; Codex r1 fix 1).
function settleTurn(tp, settleTimeoutMs, parse = parseTurn) {
  const t0 = Date.now();
  let prevSize = -1;
  let turn = { spoke: false, text: '', closing: false };
  let size = -1;
  let polls = 0;
  for (;;) {
    let r = readTurnLines(tp);
    turn = parse(r.lines);
    if (r.truncated && !turn.sawBoundary) { try { turn = parse(fs.readFileSync(tp, 'utf8').split(/\r?\n/).filter(Boolean)); } catch {} }
    size = r.size;
    polls++;
    if (turn.spoke) return { turn, settled: true, waitedMs: Date.now() - t0, size, polls };
    if (turn.text && turn.closing && size === prevSize) return { turn, settled: true, waitedMs: Date.now() - t0, size, polls };
    if (Date.now() - t0 >= settleTimeoutMs) return { turn, settled: false, waitedMs: Date.now() - t0, size, polls };
    prevSize = size;
    sleepSync(350);
  }
}

// One JSONL line per firing — what was picked and why (or why not) — so a wrong/missing reading is diagnosable
// from the last few lines instead of a re-occurrence hunt. Self-capped: trimmed to the newest ~80 lines past 128KB.
function diag(rec) {
  try {
    const p = path.join(cuStateDir(), 'reply-voice-diag.jsonl');
    try {
      if (fs.statSync(p).size > 131072) {
        const tail = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean).slice(-80);
        fs.writeFileSync(p, tail.join('\n') + '\n');
      }
    } catch {}
    fs.appendFileSync(p, JSON.stringify(rec) + '\n');
  } catch {}
}

// Are the shared ears busy RIGHT NOW? With lockWaitMs=0 this is checked BEFORE synthesizing so a busy-at-fire
// reading is dropped up front (the old drop-when-busy). With a positive lockWaitMs the reading instead queues at
// the renderer's cross-process lock for up to that long — the closing reading is the actual answer, worth a short
// wait — and is dropped only if the ears never free up.
// "Busy" = the speak lock file exists and its recorded owner PID is alive; a dead/absent owner is not busy.
function earsBusy() {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(cuStateDir(), 'speak.lock'), 'utf8'));
    if (!info || !info.pid) return false;
    try { process.kill(info.pid, 0); } catch { return false; }   // owner gone -> stale lock -> not busy
    return true;                                                  // live owner holds it -> busy
  } catch { return false; }                                       // no lock / unreadable -> not busy
}

function resolvePwsh() {
  if (process.env.VORTEX_CU_PWSH) return process.env.VORTEX_CU_PWSH;
  try { const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { stdio: 'ignore', timeout: 8000, windowsHide: true }); if (!r.error && r.status === 0) return 'pwsh'; } catch {}
  const ps51 = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(ps51) ? ps51 : 'pwsh';
}

function supertonicReady(modelDir, voice) {
  try {
    const onnx = path.join(modelDir, 'onnx');
    const need = ['duration_predictor.onnx', 'text_encoder.onnx', 'vector_estimator.onnx', 'vocoder.onnx', 'tts.json', 'unicode_indexer.json'];
    if (!need.every((f) => fs.existsSync(path.join(onnx, f)))) return false;
    if (!fs.existsSync(path.join(modelDir, 'voice_styles', `${voice}.json`))) return false;
    return true;
  } catch { return false; }
}

function speak(text, s, lockWaitMs, maxChars) {
  // Reuse the same coordinated renderers the `speak` tool uses (they acquire the cross-process speak lock, so the
  // hook's voice never overlaps another host / a manual speak). Priority 'agent' => waits its turn up to the
  // configured lockWaitMs (0 = skip-if-busy; honored by Get-CULockWaitMs).
  const env = { ...process.env, VORTEX_CU_SPEAK_LOCK_WAIT_MS: String(lockWaitMs) };
  const useSuper = (s.engine === 'supertonic' || s.engine === 'auto') && supertonicReady(s.modelDir, s.voice);
  let child;
  if (useSuper) {
    const args = [path.join(__dirname, 'speak-supertonic.mjs'), '--text', text, '--voice', s.voice, '--lang', s.lang, '--model-dir', s.modelDir, '--priority', 'agent', '--max-chars', String(maxChars)];
    if (s.speed != null) args.push('--speed', String(s.speed));
    if (s.gain != null) args.push('--gain', String(s.gain));
    child = spawn(process.execPath, args, { stdio: 'ignore', detached: true, windowsHide: true, env });
  } else {
    const args = ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'speak.ps1'), '-Text', text, '-Priority', 'agent', '-MaxChars', String(maxChars)];
    child = spawn(resolvePwsh(), args, { stdio: 'ignore', detached: true, windowsHide: true, env });
  }
  child.on('error', () => {});
  if (child.unref) child.unref();
}

// macOS: render + play, waiting for the end (see the header). The utterance goes on stdin, not argv (other
// same-user processes can read a process's arguments). Mirrors the `speak` tool's macOS fallback rules: the renderer
// reports through marked status lines (VORTEX_CU_STATUS_MARKER) — once sound has STARTED it is never replayed from the
// top, a reading skipped because the speakers stayed busy stays skipped, and a renderer this hook had to kill (hung
// past its watchdog) gets no second reading. Only a renderer that failed before any sound falls back to `say`.
const MARK = '@@vortex-tts-status@@';
function runMacRenderer(args, text, env, watchdogMs) {
  return new Promise((resolve) => {
    let proc, buf = '', last = null, playing = false, killed = false, ended = false, exitTimer = null;
    const end = () => {
      if (ended) return; ended = true;
      clearTimeout(timer); if (exitTimer) clearTimeout(exitTimer);
      try { if (proc && proc.stdout) proc.stdout.destroy(); } catch {}
      resolve({ last, playing, killed });
    };
    try { proc = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'ignore'], env }); } catch { return resolve({ last: null, playing: false, killed: false, spawnFailed: true }); }
    proc.on('error', end);
    // SIGTERM, then SIGKILL 2 s later: a stuck renderer (model read blocked, suspended) must not keep this hook — or
    // the speakers — forever, and a pile of such hooks must not build up turn after turn.
    const timer = setTimeout(() => { killed = true; try { proc.kill(); } catch {} const k = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 2000); if (k.unref) k.unref(); }, watchdogMs);
    if (proc.stdout) proc.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        const k = line.indexOf(MARK);
        if (k < 0) continue;
        try { const o = JSON.parse(line.slice(k + MARK.length)); if (o && o.phase === 'playing') playing = true; else if (o && o.phase === 'not-playing') playing = false; else if (o && typeof o.ok === 'boolean') last = o; } catch {}
      }
      if (buf.length > 65536) buf = buf.slice(-65536);
    });
    proc.on('close', end);
    // An inherited stdout may never close. The renderer has exited, so the watchdog no longer applies — clear it, or a
    // renderer that failed just before its deadline would be counted as killed and lose its `say` fallback.
    proc.on('exit', () => { clearTimeout(timer); exitTimer = setTimeout(end, 1000); });
    if (proc.stdin) { proc.stdin.on('error', () => {}); proc.stdin.end(text); }
  });
}

// Returns how the reading went, for the diagnostic line.
async function speakMac(text, s, lockWaitMs, maxChars) {
  const env = { ...process.env, VORTEX_CU_SPEAK_LOCK_WAIT_MS: String(lockWaitMs), VORTEX_CU_STATUS_MARKER: '1' };
  const playMs = Math.min(300000, text.length * 220 + 15000);
  if ((s.engine === 'supertonic' || s.engine === 'auto') && supertonicReady(s.modelDir, s.voice)) {
    const args = [path.join(__dirname, 'speak-supertonic.mjs'), '--text-stdin', '--voice', s.voice, '--lang', s.lang, '--model-dir', s.modelDir, '--priority', 'agent', '--max-chars', String(maxChars)];
    if (s.speed != null) args.push('--speed', String(s.speed));
    if (s.gain != null) args.push('--gain', String(s.gain));
    const r = await runMacRenderer(args, text, env, playMs + lockWaitMs + 60000);   // + model load/render
    if (r.last && r.last.ok === true) return 'supertonic';
    if (r.last && r.last.ok === false && r.last.reason === 'skipped') return 'supertonic-skipped';
    if (r.playing) return 'supertonic-partial';
    if (r.killed) return 'supertonic-timeout';
  }
  // In-box voice, same turn-taking, same wait, and the session's own voice name when it set one.
  if (s.sayVoice) process.env.VORTEX_CU_TTS_VOICE = s.sayVoice;
  const MAC = await import('./mac-backend.mjs');
  const h = MAC.spawnSay(text, { priority: 'agent', waitMs: lockWaitMs, maxMs: playMs });
  if (!h) return 'say-busy';
  await new Promise((resolve) => h.once('exit', resolve));
  return h.played ? 'say' : 'say-skipped';
}

async function main() {
  if (process.platform !== 'win32' && process.platform !== 'darwin') return;
  if (String(process.env.VORTEX_CU_REPLY_VOICE || '').toLowerCase() === 'off') return;   // toggle
  let input = {};
  try { input = JSON.parse(readStdin() || '{}'); } catch {}
  if (input.stop_hook_active) return;                 // never loop
  const codex = process.argv.includes('--codex');
  // Stop input is immutable. Waiting for a transcript cannot fill missing fields.
  if (codex && [input.turn_id, input.last_assistant_message].some(v => typeof v !== 'string' || !v.trim())) return;
  const tp = input.transcript_path;
  if (!tp || !fs.existsSync(tp)) return;
  // 음성 시간표(voiceSchedule): 시간 밖이면 transcript 를 기다리기 전에 조용히 끝낸다(이유는 진단 파일에만).
  const gate = checkVoiceSchedule({ configPath: hookConfigPath(input.cwd) });
  // 이유(설정 오류 내용 포함)와 경고를 진단에 남긴다 — 답변 읽기만 쓰는 사용자가 "왜 조용한지" 알 수 있게.
  if (!gate.allow) return diag({ ts: new Date().toISOString(), key: cwdKey(input.cwd), skip: 'voice-schedule', schedule: gate.code, local: gate.local, reason: gate.reason, ...(gate.warnings.length ? { scheduleWarnings: gate.warnings } : {}) });
  const scheduleWarn = gate.warnings && gate.warnings.length ? { scheduleWarnings: gate.warnings } : {};
  const cfg = replyVoiceConfig(input.cwd);
  const parse = codex ? lines => parseCodexTurn(lines, input) : parseTurn;
  const res = settleTurn(tp, cfg.settleTimeoutMs, parse);
  const base = { ts: new Date().toISOString(), key: cwdKey(input.cwd), size: res.size, waitedMs: res.waitedMs, polls: res.polls, settled: res.settled, ...scheduleWarn };
  if (res.turn.spoke) return diag({ ...base, skip: 'agent-spoke' });          // covered by the agent's own speak
  if (!res.turn.text || !res.settled) return diag({ ...base, skip: 'no-closing-text' }); // silence beats a mid-turn note
  const s = activeTts(input.cwd);
  if (!s) return diag({ ...base, skip: 'no-published-voice' });               // don't guess a voice
  if (earsBusy() && cfg.lockWaitMs <= 0) return diag({ ...base, skip: 'ears-busy' });
  const engine = (s.engine === 'supertonic' || (s.engine === 'auto' && supertonicReady(s.modelDir, s.voice))) ? 'supertonic' : 'fallback';
  const budget = budgetChars(cfg.budgetSeconds, engine, s.speed);
  // Pronunciation layers after composition, right before the TTS (owner-approved 2026-07-14): the explicit
  // lexicon first (taste overrides), then spoken numerals (digits before native counters → 우리말 수사,
  // owner-approved 2026-07-21), then automatic English→Hangul for whatever Latin remains — dictionary words
  // via CMU phonemes, acronym-ish leftovers as letter names. No native-English phonology in the reading.
  // The same opaque-token mask the `speak` tool applies, FIRST — the later layers split a key into readable letter
  // pieces (measured 2026-12-10: masking after transliteration read a token aloud letter by letter).
  // composeSpokenReply masks key/token-shaped runs on the plain text before clipping; the second pass here is a
  // belt for whatever the composer joins afterwards. Never mask the RAW markdown — that breaks the syntax (an
  // HTML comment's `<!--` swallowed into the mask exposed the comment body, PR #33 r1).
  let line = applyLexicon(redactOpaqueTokens(composeSpokenReply(res.turn.text, budget)), mergeLexicon(cfg.lexicon));
  if (cfg.numerals) line = spokenNumerals(line);
  if (cfg.autoTransliterate && /[A-Za-z]/.test(line)) line = transliterateLatin(line, cmudictLookup());
  // Diag identifies WHAT was picked without persisting reply content (Codex r1 fix 5): a short hash by default;
  // set VORTEX_CU_REPLY_DIAG_TEXT=1 to record the plaintext lead while actively debugging a wrong-line pick.
  // A code-/table-only reply composes to '' — intentional silence (the screen carries what a voice can't).
  const leadInfo = !line ? { skip: 'empty-composition' }
    : (process.env.VORTEX_CU_REPLY_DIAG_TEXT === '1' ? { lead: line.slice(0, 80) } : { leadHash: crypto.createHash('sha1').update(line).digest('hex').slice(0, 10) });
  diag({ ...base, spoken: !!line, budget, chars: line.length, ...leadInfo });
  if (!line) return;
  if (process.platform === 'darwin') {
    const how = await speakMac(line, s, cfg.lockWaitMs, Math.max(2000, budget + 200));
    if (how !== 'supertonic') diag({ ts: new Date().toISOString(), key: base.key, macReading: how });
    return;
  }
  speak(line, s, cfg.lockWaitMs, Math.max(2000, budget + 200));
}

// Run only when executed as the hook — importing this module (tests import activeTts) must not start reading stdin.
const invokedDirectly = (() => {
  try {
    if (!process.argv[1]) return false;
    const a = fs.realpathSync(process.argv[1]), b = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;   // Windows paths are case-insensitive
  } catch { return false; }
})();
if (invokedDirectly) main().catch(() => {}).finally(() => {
  if (process.argv.includes('--codex')) process.stdout.write('{}\n');
});
