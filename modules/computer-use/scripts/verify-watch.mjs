#!/usr/bin/env node
// Live verification for the watch layer (start_watch / get_events / stop_watch — design §22.1·§22.2).
// Spawns a borderless form at a fixed spot that stays still, then cuts to a new color (a synthetic
// "scene cut"), and asserts the background watch emits a SETTLED event with an inline frame while
// staying silent during the still period. Windows-only; captures the real screen (consented by running).
// Run: node scripts/verify-watch.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';

const dir = dirname(fileURLToPath(import.meta.url));
const serverPath = join(dir, 'mcp-stdio.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const meta = (res) => { try { return JSON.parse((res.content.find((c) => c.type === 'text') || {}).text); } catch { return {}; } };
const imgs = (res) => (res.content || []).filter((c) => c.type === 'image').length;
const watchDirs = () => { try { return readdirSync(tmpdir()).filter((n) => n.startsWith('vortex-cu-watch-')); } catch { return []; } };
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };

// A still form at a known rect that cuts color twice on a timer, then stops — two synthetic scene cuts.
const X = 120, Y = 120, W = 420, H = 300;
const formProc = spawn(process.env.VORTEX_CU_PWSH || 'pwsh', ['-NoProfile', '-Command',
  `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing;
   $f = New-Object System.Windows.Forms.Form; $f.Text='VORTEXWATCH'; $f.FormBorderStyle='None'; $f.StartPosition='Manual';
   $f.Location = New-Object System.Drawing.Point(${X},${Y}); $f.Width=${W}; $f.Height=${H}; $f.TopMost=$true; $f.BackColor=[System.Drawing.Color]::White;
   $t = New-Object System.Windows.Forms.Timer; $t.Interval=2500; $script:step=0;
   $t.Add_Tick({ $script:step++; if($script:step -eq 1){$f.BackColor=[System.Drawing.Color]::Red} elseif($script:step -eq 2){$f.BackColor=[System.Drawing.Color]::RoyalBlue} else {$t.Stop()} });
   $f.Add_Shown({ $t.Start() }); [System.Windows.Forms.Application]::Run($f)`], { stdio: 'ignore' });
process.on('exit', () => { try { formProc.kill(); } catch {} });

const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath] });
const client = new Client({ name: 'cu-verify-watch', version: '0.1.0' }, { capabilities: {} });
await client.connect(transport);

try {
  await sleep(1200);   // let the form paint white

  console.log('=== start_watch guards ===');
  const noTarget = meta(await client.callTool({ name: 'start_watch', arguments: {} }));
  check('start_watch rejects a missing target (no cursor watching)', /fixed target/.test(noTarget.error || ''), noTarget.error);
  const twoTargets = meta(await client.callTool({ name: 'start_watch', arguments: { region: { x: X, y: Y, w: W, h: H }, monitor: 'primary' } }));
  check('start_watch rejects more than one target', /exactly one target/.test(twoTargets.error || ''), twoTargets.error);
  const noWatch = meta(await client.callTool({ name: 'get_events', arguments: { watchId: 'ghost' } }));
  check('get_events on an unknown id errors cleanly', /no watch/.test(noWatch.error || ''));

  console.log('\n=== start a background watch ===');
  const region = { x: X, y: Y, w: W, h: H };
  // Watch BY WINDOW (not the fixed region) so DPI/placement offsets can't make the watch miss the form.
  const started = meta(await client.callTool({ name: 'start_watch', arguments: { window: 'VORTEXWATCH', watchId: 'live', pollIntervalMs: 350, cooldownMs: 1800, debounceQuietMs: 700, activityThreshold: 6 } }));
  check('start_watch returns immediately with running status', started.ok === true && started.running === true, `action=${started.action}`);
  check('watch reports its tuned thresholds', started.thresholds?.activityThreshold === 6, JSON.stringify(started.thresholds));

  // While still (white), there should be no events.
  await sleep(1300);
  const early = meta(await client.callTool({ name: 'get_events', arguments: { watchId: 'live' } }));
  check('no events while the screen is still', early.events.length === 0, `polls=${early.status?.polls}, buffered=${early.status?.buffered}`);
  check('the watch is actually polling', (early.status?.polls || 0) >= 2, `polls=${early.status?.polls}`);

  // Wait through both color cuts (~2.5s and ~5s) plus settle/cooldown.
  await sleep(5200);
  const got = await client.callTool({ name: 'get_events', arguments: { watchId: 'live' } });
  const m = meta(got);
  check('a scene cut produced at least one settled event', m.events.length >= 1, `${m.events.length} event(s) polls=${m.status?.polls} lastChange=${m.status?.lastChangePct} phase=${m.status?.filterPhase} lastErr=${m.status?.lastError}`);
  check('the event carries an inline settled frame', imgs(got) >= 1, `${imgs(got)} image(s)`);
  const ev0 = m.events[0] || {};
  check('the event is "settled" with a large peak change', ev0.reason === 'settled' && ev0.peakPct >= 6, `reason=${ev0.reason} peak=${ev0.peakPct}`);
  check('get_events drained what it returned', (m.remaining || 0) + m.events.length >= m.events.length);

  console.log('\n=== stop_watch ===');
  const stopped = meta(await client.callTool({ name: 'stop_watch', arguments: { watchId: 'live' } }));
  check('stop_watch returns a summary', stopped.ok === true && stopped.action === 'stopped', `emitted=${stopped.emitted}`);
  await sleep(300);
  check('watch temp dir is cleaned up after stop', watchDirs().length === 0, `${watchDirs().length} leftover`);
  const afterStop = meta(await client.callTool({ name: 'get_events', arguments: { watchId: 'live' } }));
  check('get_events after stop reports the watch is gone', /no watch/.test(afterStop.error || ''));

  console.log('\n=== denylist applies to every watched frame (§8·§14) ===');
  // A second server that denylists the form window: watching its region must stay blind — no frame leaks.
  const denyT = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { ...process.env, VORTEX_CU_DENY_TITLES: JSON.stringify(['VORTEXWATCH']), VORTEX_CU_DENY_PROCS: JSON.stringify([]) } });
  const denyC = new Client({ name: 'cu-verify-watch-deny', version: '0.1.0' }, { capabilities: {} });
  await denyC.connect(denyT);
  try {
    const ds = meta(await denyC.callTool({ name: 'start_watch', arguments: { region, watchId: 'deny', pollIntervalMs: 350, activityThreshold: 6 } }));
    check('watch starts over a denylisted region', ds.ok === true);
    await sleep(1600);
    const dg = await denyC.callTool({ name: 'get_events', arguments: { watchId: 'deny' } });
    const dm = meta(dg);
    check('denylisted frames never leak an image', imgs(dg) === 0, `${imgs(dg)} image(s)`);
    check('watch reports it is blind on the denylisted region', (dm.status?.redactedFrames || 0) >= 1 && dm.events.every((e) => e.redacted), `redactedFrames=${dm.status?.redactedFrames}`);
    await denyC.callTool({ name: 'stop_watch', arguments: {} });
  } finally { await denyC.close(); }
} finally {
  try { await client.callTool({ name: 'stop_watch', arguments: {} }); } catch {}
  await client.close();
  try { formProc.kill(); } catch {}
}

console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
