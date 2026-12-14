// The reply-voice Stop hook must read the INSTANCE's voice schedule even when the
// session has moved to another folder (Claude Code passes the instance as
// CLAUDE_PROJECT_DIR). Run: npm run test:hookcfg
//
// Runs the real hook as a child process with a throw-away state dir and a muted
// schedule; success = the hook stops at the schedule gate (diagnostic line
// skip: "voice-schedule"). The transcript is empty and the settle wait is short,
// so even a failing run has nothing to read aloud.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(__dirname, 'speak-reply-hook.mjs');

if (process.platform !== 'win32' && process.platform !== 'darwin') {
  console.log('[test-hook-config] skipped (the reply-voice hook runs on Windows and macOS)');
  process.exit(0);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vx-cu-hookcfg-'));
const instance = path.join(tmp, 'instance');
const elsewhere = path.join(tmp, 'elsewhere');
const state = path.join(tmp, 'state');
for (const d of [instance, elsewhere, state]) fs.mkdirSync(d, { recursive: true });
const pad = (n) => String(n).padStart(2, '0');
const d = new Date(Date.now() + 2 * 24 * 3600 * 1000);
const until = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} 12:00`;
fs.writeFileSync(path.join(instance, 'computer-use.config.json'), JSON.stringify({
  voiceSchedule: { rules: [{ days: 'daily' }], override: { mode: 'mute', until } },
}));
const transcript = path.join(elsewhere, 't.jsonl');
fs.writeFileSync(transcript, '');

let failed = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) failed++; };
const lastDiag = () => {
  try { const lines = fs.readFileSync(path.join(state, 'reply-voice-diag.jsonl'), 'utf8').trim().split('\n'); return JSON.parse(lines[lines.length - 1]); } catch { return null; }
};

const env = { ...process.env, VORTEX_CU_STATE_DIR: state, VORTEX_CU_REPLY_SETTLE_MS: '300', VORTEX_CU_REPLY_LOCK_WAIT_MS: '0', CLAUDE_PROJECT_DIR: instance };
delete env.VORTEX_CU_CONFIG;
delete env.VORTEX_CU_REPLY_VOICE;
delete env.VORTEX_CU_VOICE_SCHEDULE; // the caller's quick switch would decide before the config file
const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: elsewhere, transcript_path: transcript }), env, cwd: elsewhere, encoding: 'utf8', timeout: 20000 });
ok(r.status === 0, `hook exits cleanly (status ${r.status})`);
const diag = lastDiag();
ok(diag && diag.skip === 'voice-schedule', `session moved elsewhere → the instance's muted schedule is honoured (diag: ${JSON.stringify(diag)})`);

// An empty private state directory prevents audio even if an assertion fails.
delete env.CLAUDE_PROJECT_DIR;
const codex = (answer = 'Done') => {
  const input = { cwd: instance, transcript_path: transcript, turn_id: 'A', last_assistant_message: answer };
  const child = spawnSync(process.execPath, [HOOK, '--codex'], {
    input: JSON.stringify(input), env, cwd: instance, encoding: 'utf8', timeout: 10000,
  });
  ok(child.status === 0 && child.stdout.trim() === '{}', 'Codex receives a non-blocking JSON response');
};
const reset = () => fs.rmSync(path.join(state, 'reply-voice-diag.jsonl'), { force: true });
reset();
codex();
ok(lastDiag()?.skip === 'voice-schedule', 'Codex shares the schedule gate');
reset();
codex(null);
ok(!lastDiag(), 'No answer needs no transcript polling');
fs.writeFileSync(path.join(instance, 'computer-use.config.json'), '{}');
const writeTurn = coversReply => fs.writeFileSync(transcript, [
  { type: 'task_started' },
  { type: 'item_completed', item: { type: 'McpToolCall', server: 'vortex-computer-use', tool: 'speak',
    arguments: { coversReply }, status: 'completed' } },
  { type: 'item_completed', item: { type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'Text', text: 'Done' }] } },
].map(p => JSON.stringify({ type: 'event_msg', payload: { ...p, turn_id: 'A' } })).join('\n'));
writeTurn(true);
codex();
ok(lastDiag()?.skip === 'agent-spoke', 'Codex suppresses a duplicate reading');
writeTurn(false);
codex();
ok(lastDiag()?.skip === 'no-published-voice', 'Codex progress leaves the shared voice selection active');
fs.rmSync(tmp, { recursive: true, force: true });
if (failed) { console.log(`[test-hook-config] ${failed} failed`); process.exit(1); }
console.log('[test-hook-config] all passed');
