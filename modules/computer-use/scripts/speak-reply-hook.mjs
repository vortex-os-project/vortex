#!/usr/bin/env node
// computer-use -- "speak my reply" Stop hook (Windows-first). Fire-and-forget BACKSTOP for voice replies.
//
// WHY: when an instance turns reply-voice on, the agent is supposed to speak each reply via the `speak` tool, but
// it reliably forgets during heavy tool work (failure ledger: standing-directive-dropped-under-task-focus). This
// Stop hook is the deterministic guarantee: at turn end, IF the agent did NOT already call a speak tool this turn,
// it speaks the lead of the agent's final text reply. When the agent DID speak, the hook stays silent (no double).
//
// Contract (Claude Code Stop hook): reads a JSON object on stdin: { transcript_path, cwd, session_id,
// stop_hook_active, ... }. Exits 0 with NO stdout -> non-blocking, the turn ends normally; the TTS runs detached.
// Toggle off with VORTEX_CU_REPLY_VOICE=off. Windows-only (the TTS path is Windows).
//
// Voice consistency: Claude Code passes no session id to MCP servers, so the hook can't be handed the session's
// claimed voice directly. The MCP server PUBLISHES its resolved TTS settings to a cwd-keyed file (active-tts-<key>.json);
// this hook reads it back by its own cwd so it speaks in the SAME voice/gain/speed as the agent's manual `speak`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function readStdin() { try { return fs.readFileSync(0, 'utf8'); } catch { return ''; } }
function cuStateDir() {
  const d = process.env.VORTEX_CU_STATE_DIR || (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'vortex-computer-use') : path.join(os.homedir(), '.vortex', 'computer-use'));
  return d;
}
function cwdKey(p) { return String(p || process.cwd()).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'default'; }

// Read this session's resolved TTS settings (published by the MCP server) so the hook matches its voice. Returns
// null if the file is ABSENT/unreadable — the caller then stays SILENT rather than guess a voice/language that
// might be wrong (a default-on first-run safety: the server writes this at startup, so a missing file means
// something is off and silence beats speaking in the wrong voice). Present-but-partial falls back per field.
function activeTts(cwd) {
  let s;
  try { s = JSON.parse(fs.readFileSync(path.join(cuStateDir(), `active-tts-${cwdKey(cwd)}.json`), 'utf8')); } catch { return null; }
  if (!s || typeof s !== 'object') return null;
  return {
    engine: s.engine || process.env.VORTEX_CU_TTS_ENGINE || 'auto',
    voice: s.voice || process.env.VORTEX_CU_TTS_VOICE || 'M1',
    gain: s.gain != null ? s.gain : (process.env.VORTEX_CU_TTS_GAIN ? Number(process.env.VORTEX_CU_TTS_GAIN) : null),
    speed: s.speed != null ? s.speed : (process.env.VORTEX_CU_TTS_SPEED ? Number(process.env.VORTEX_CU_TTS_SPEED) : null),
    lang: s.lang || process.env.VORTEX_CU_TTS_LANG || process.env.VORTEX_CU_OCR_LANG || 'ko',
    modelDir: s.modelDir || process.env.VORTEX_CU_TTS_MODEL_DIR || path.join(os.homedir(), '.vortex', 'computer-use', 'supertonic-3'),
  };
}

// Walk the transcript backward over the CURRENT turn (the assistant lines since the last real user prompt). Return
// { spoke, text }: spoke = the agent already called a speak tool this turn; text = its final user-facing text block.
function lastTurn(transcriptPath) {
  let lines;
  try { lines = fs.readFileSync(transcriptPath, 'utf8').split(/\r?\n/).filter(Boolean); } catch { return { spoke: false, text: '' }; }
  let spoke = false, finalText = '';
  for (let i = lines.length - 1; i >= 0; i--) {
    let o; try { o = JSON.parse(lines[i]); } catch { continue; }
    const m = o.message || o;
    const role = m.role || o.type;
    const content = m.content;
    if (role === 'user') {
      // A tool_result comes back as a user-role line; that's part of THIS turn, keep scanning. A real user prompt
      // (string content, or a text block, and not solely tool_result) is the turn boundary -> stop.
      const isToolResult = Array.isArray(content) && content.length > 0 && content.every((b) => b && b.type === 'tool_result');
      if (!isToolResult) break;
      continue;
    }
    if (role === 'assistant' && Array.isArray(content)) {
      for (const b of content) {
        // EXACT speak-tool match (the MCP `speak` tool, namespaced or bare) — not a loose /speak/ that would
        // false-match an unrelated tool whose name merely contains "speak".
        if (b && b.type === 'tool_use') { const n = b.name || ''; if (n === 'speak' || /(^|__)speak$/.test(n)) spoke = true; }
      }
      if (!finalText) {   // first text block found scanning backward = the turn's LAST (closing) text
        const t = content.filter((b) => b && b.type === 'text' && b.text).map((b) => b.text).join('\n').trim();
        if (t) finalText = t;
      }
    }
  }
  return { spoke, text: finalText };
}

// Reduce a markdown reply to a short spoken LEAD (the conclusion — the agent leads with it). Strip code, markup,
// links, list/quote markers; collapse whitespace; keep the first ~2-3 sentences, capped. Best-effort: English
// words remain (a backstop; the agent's own manual `speak` lines are the Hangul-clean primary path).
function cleanForSpeech(md, cap) {
  let s = String(md || '');
  if (s.length > cap * 8) s = s.slice(0, cap * 8);  // pre-cap before the regex passes so a pathological huge reply can't burn CPU
  s = s.replace(/```[\s\S]*?```/g, ' ');          // fenced code
  s = s.replace(/`[^`]*`/g, ' ');                  // inline code
  s = s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1'); // links/images -> text
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, '');        // headings
  s = s.replace(/^\s{0,3}>\s?/gm, '');             // blockquotes
  s = s.replace(/^\s*[-*+]\s+/gm, '');             // bullets
  s = s.replace(/^\s*\d+\.\s+/gm, '');             // ordered list
  s = s.replace(/[*_~]+/g, '');                    // bold/italic/strike marks
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return '';
  // Take a concise lead: first few sentences up to the cap.
  const lead = [];
  let used = 0;
  for (const sent of s.split(/(?<=[.!?。!?…])\s+/)) {
    if (lead.length >= 3 || used + sent.length > cap) break;
    lead.push(sent); used += sent.length + 1;
  }
  let out = (lead.join(' ') || s).slice(0, cap).trim();
  return out;
}

// Are the shared ears busy RIGHT NOW? Checked at turn-end BEFORE we spend time synthesizing, so a busy-at-fire
// backstop reply is dropped up front — closing the Supertonic window where synthesis (~1-2s) could outlast the
// busy period and then play a stale reply late. (The renderer's own wait=0 still covers the free->busy race.)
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

function speak(text, s) {
  // Reuse the same coordinated renderers the `speak` tool uses (they acquire the cross-process speak lock, so the
  // hook's voice never overlaps another host / a manual speak). Priority 'agent' => waits its turn, BUT with a
  // DROP-WHEN-BUSY: a backstop reply plays only if the ears are free right now; if busy it is dropped, never queued
  // — so rapid turns can't backlog stale replies that play late, and a playing utterance is never cut off. (Wait 0 =
  // skip-if-busy; honored by Get-CULockWaitMs. Override grace with VORTEX_CU_REPLY_LOCK_WAIT_MS if you'd rather wait.)
  const env = { ...process.env, VORTEX_CU_SPEAK_LOCK_WAIT_MS: process.env.VORTEX_CU_REPLY_LOCK_WAIT_MS || '0' };
  const useSuper = (s.engine === 'supertonic' || s.engine === 'auto') && supertonicReady(s.modelDir, s.voice);
  let child;
  if (useSuper) {
    const args = [path.join(__dirname, 'speak-supertonic.mjs'), '--text', text, '--voice', s.voice, '--lang', s.lang, '--model-dir', s.modelDir, '--priority', 'agent', '--max-chars', '2000'];
    if (s.speed != null) args.push('--speed', String(s.speed));
    if (s.gain != null) args.push('--gain', String(s.gain));
    child = spawn(process.execPath, args, { stdio: 'ignore', detached: true, windowsHide: true, env });
  } else {
    const args = ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'speak.ps1'), '-Text', text, '-Priority', 'agent', '-MaxChars', '2000'];
    child = spawn(resolvePwsh(), args, { stdio: 'ignore', detached: true, windowsHide: true, env });
  }
  child.on('error', () => {});
  if (child.unref) child.unref();
}

function main() {
  if (process.platform !== 'win32') return;
  if (String(process.env.VORTEX_CU_REPLY_VOICE || '').toLowerCase() === 'off') return;   // toggle
  let input = {};
  try { input = JSON.parse(readStdin() || '{}'); } catch {}
  if (input.stop_hook_active) return;                 // never loop
  const tp = input.transcript_path;
  if (!tp || !fs.existsSync(tp)) return;
  const { spoke, text } = lastTurn(tp);
  if (spoke) return;                                  // the agent already spoke this turn -> stay silent
  if (earsBusy()) return;                             // someone's speaking -> drop this backstop BEFORE synthesizing
  const s = activeTts(input.cwd);
  if (!s) return;                                     // no published session voice -> stay silent (don't guess)
  const line = cleanForSpeech(text, 600);   // speak a concise lead (the conclusion), not the whole reply
  if (line) speak(line, s);
}

try { main(); } catch {}
