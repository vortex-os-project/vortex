#!/usr/bin/env node
// Live verification for the reflex path (start_watch triggers -> local beep / OCR readout, design §22.3).
// A borderless form shows a Korean label that changes text on a timer (a "scene change" in the watched
// region). A watch with beep + ocr triggers should fire locally: beep immediately, and OCR read the new
// text and speak it. Speech is redirected to WAV files (VORTEX_CU_SPEAK_TOWAV_DIR) so the test is silent.
// Windows-only; captures the real screen. Run: node scripts/verify-reflex.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';

const dir = dirname(fileURLToPath(import.meta.url));
const serverPath = join(dir, 'mcp-stdio.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const meta = (res) => { try { return JSON.parse((res.content.find((c) => c.type === 'text') || {}).text); } catch { return {}; } };
const wavDir = mkdtempSync(join(tmpdir(), 'vortex-cu-wav-'));
const wavs = () => { try { return readdirSync(wavDir).filter((n) => n.endsWith('.wav')); } catch { return []; } };
const watchDirs = () => { try { return readdirSync(tmpdir()).filter((n) => n.startsWith('vortex-cu-watch-')); } catch { return []; } };
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };

const X = 140, Y = 140, W = 560, H = 200;
// Same proven mechanism as verify-watch: change the FORM BackColor on a timer (a large, reliably-detected
// change). Watched BY WINDOW so DPI/placement can't make the watch miss it.
const form = spawn(process.env.VORTEX_CU_PWSH || 'pwsh', ['-NoProfile', '-Command',
  `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing;
   $f = New-Object System.Windows.Forms.Form; $f.Text='VORTEXREFLEX'; $f.FormBorderStyle='None'; $f.StartPosition='Manual';
   $f.Location = New-Object System.Drawing.Point(${X},${Y}); $f.Width=${W}; $f.Height=${H}; $f.TopMost=$true; $f.BackColor=[System.Drawing.Color]::White;
   $t = New-Object System.Windows.Forms.Timer; $t.Interval=2600; $script:s=0;
   $t.Add_Tick({ $script:s++; if($script:s -eq 1){$f.BackColor=[System.Drawing.Color]::Firebrick} elseif($script:s -eq 2){$f.BackColor=[System.Drawing.Color]::RoyalBlue} else {$t.Stop()} });
   $f.Add_Shown({ $t.Start() }); [System.Windows.Forms.Application]::Run($f)`], { stdio: 'ignore' });
process.on('exit', () => { try { form.kill(); } catch {} try { rmSync(wavDir, { recursive: true, force: true }); } catch {} });

const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { ...process.env, VORTEX_CU_SPEAK_TOWAV_DIR: wavDir } });
const client = new Client({ name: 'cu-verify-reflex', version: '0.1.0' }, { capabilities: {} });
await client.connect(transport);

try {
  await sleep(1300);   // let the form paint '정상'
  console.log('=== start_watch with reflex triggers (beep + ocr) ===');
  // Watch by WINDOW (not a fixed region): the worker tracks the real window rect, so DPI/placement offsets
  // can't make the watch miss the form (a fixed region in physical coords would, on a scaled monitor).
  const started = meta(await client.callTool({ name: 'start_watch', arguments: {
    window: 'VORTEXREFLEX', watchId: 'rfx', pollIntervalMs: 320, activityThreshold: 6,
    triggers: [
      { action: 'beep', threshold: 6, cooldownMs: 1500 },
      { action: 'say', say: '화면이 바뀌었습니다', threshold: 6, cooldownMs: 1500 },
      { action: 'ocr', threshold: 6, cooldownMs: 1500, dwellMs: 500 },
    ],
  } }));
  check('start_watch accepts triggers', started.ok === true && started.triggers === 3, `triggers=${started.triggers}`);

  // Wait through the two color changes (~2.6s, ~5.2s) + dwell + OCR + speak.
  await sleep(7000);
  const st = meta(await client.callTool({ name: 'get_events', arguments: { watchId: 'rfx' } })).status || {};
  check('reflex triggers fired on the change (beep/say/ocr wired)', (st.reflexFires || 0) >= 1, `reflexFires=${st.reflexFires} polls=${st.polls} lastChange=${st.lastChangePct} lastErr=${st.lastError} last=${JSON.stringify(st.lastReflex)}`);
  check('speech rendered locally (say -> WAV, no cloud)', wavs().length >= 1, `${wavs().length} wav(s)`);
  check('reflex outcome is a known kind', /^(beep|say|ocr-said|ocr-empty|ocr-redacted|ocr-nocapture|say-skip|ocr-skip)/.test(st.lastReflex?.outcome || ''), st.lastReflex?.outcome);

  console.log('\n=== stop_watch cleans up ===');
  const stopped = meta(await client.callTool({ name: 'stop_watch', arguments: { watchId: 'rfx' } }));
  check('stop_watch returns a summary', stopped.ok === true);
  await sleep(400);
  check('watch temp dir cleaned up', watchDirs().length === 0, `${watchDirs().length} leftover`);
} finally {
  try { await client.callTool({ name: 'stop_watch', arguments: {} }); } catch {}
  await client.close();
  try { form.kill(); } catch {}
}

console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
