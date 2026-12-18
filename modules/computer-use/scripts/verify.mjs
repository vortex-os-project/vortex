#!/usr/bin/env node
// Verification harness for @vortex-os/computer-use. Spawns the local MCP server and exercises the perception tools
// plus the §21.4d redaction + audit gate. Requires a desktop session (captures the real screen, consented by running this).
// Windows runs everything. macOS runs only the tools its backend supports (probe, capture_screen, poll_change) and
// reports the Windows-only checks (read_ui, watch_capture, the WinForms redaction windows) as SKIP — the macOS
// backend's own checks live in test-mac-backend.mjs / test-mac-audio.mjs. Run: node scripts/verify.mjs  (or: npm run verify)
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { spawn } from 'node:child_process';

const dir = dirname(fileURLToPath(import.meta.url));
const serverPath = join(dir, 'mcp-stdio.mjs');
const ALPHA = 'VORTEXALPHA', GAMMA = 'VORTEXGAMMA';
// Capture work dirs only: `vortex-cu-tts-*` belongs to a reading another session's renderer may be playing right now.
const reqDirs = () => { try { return readdirSync(tmpdir()).filter((n) => n.startsWith('vortex-cu-') && !n.startsWith('vortex-cu-tts-')); } catch { return []; } };
const imgs = (res) => (res.content || []).filter((c) => c.type === 'image').length;
const meta = (res) => { try { return JSON.parse((res.content.find((c) => c.type === 'text') || {}).text); } catch { return {}; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FULL = { x: 0, y: 0, w: 3840, h: 2160 };
let pass = 0, fail = 0, skipped = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
const WIN = process.platform === 'win32';
const skip = (name, why) => { console.log(`  SKIP  ${name} — ${why}`); skipped++; };
const result = () => `${pass} passed, ${fail} failed${skipped ? `, ${skipped} skipped` : ''}`;

async function withServer(denyTitles, fn) {
  const env = { ...process.env, VORTEX_CU_DENY_TITLES: JSON.stringify(denyTitles || []), VORTEX_CU_DENY_PROCS: JSON.stringify([]) };
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env });
  const client = new Client({ name: 'cu-verify', version: '0.1.0' }, { capabilities: {} });
  await client.connect(transport);
  try { return await fn(client); } finally { await client.close(); }
}

// ── 1. perception smoke (no denylist) ──
console.log('=== perception smoke ===');
await withServer([], async (client) => {
  const probe = meta(await client.callTool({ name: 'probe', arguments: {} }));
  check('probe reports a display', probe.displayCount >= 1, `displays=${probe.displayCount}`);

  if (WIN) {
    const read = meta(await client.callTool({ name: 'read_ui', arguments: { target: 'foreground' } }));
    check('read_ui returns a structured tree, 0 image tokens', read.elements >= 1 && read.imageTokens === 0, `elements=${read.elements}`);
  } else skip('read_ui returns a structured tree, 0 image tokens', 'Windows-only tool');

  const cap = await client.callTool({ name: 'capture_screen', arguments: { boxW: 200, boxH: 150 } });
  check('capture_screen returns an inline image', imgs(cap) >= 1 && meta(cap).image === 'inline');
  check('capture leaves no temp dir behind', reqDirs().length === 0, `${reqDirs().length} leftover`);

  const p1 = meta(await client.callTool({ name: 'poll_change', arguments: { boxW: 200, boxH: 150, reset: true } }));
  const p2 = meta(await client.callTool({ name: 'poll_change', arguments: { boxW: 200, boxH: 150 } }));
  check('poll_change baseline then continuity', p1.baseline === true && p2.baseline === false);

  if (WIN) {
    const w = meta(await client.callTool({ name: 'watch_capture', arguments: { frames: 2, intervalMs: 150, boxW: 200, boxH: 150, changeOnly: true } }));
    check('watch_capture runs and returns frames', !!w.watch && Array.isArray(w.captures), `saved=${w.saved}`);
  } else skip('watch_capture runs and returns frames', 'Windows-only tool');
});

// The redaction section opens real WinForms windows through PowerShell — Windows only.
if (!WIN) {
  skip('redaction + audit gate (WinForms test windows)', 'Windows-only; macOS denylist logic is covered by test-mac-backend.mjs');
  console.log(`\n=== RESULT: ${result()} ===`);
  process.exit(fail ? 1 : 0);
}

// ── 2. redaction + audit gate (§21.4d) ──
console.log('\n=== redaction + audit gate ===');
const procA = spawn(process.env.VORTEX_CU_PWSH || 'pwsh', ['-NoProfile', '-Command',
  `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing;
   $f = New-Object System.Windows.Forms.Form; $f.Text = '${ALPHA}'; $f.StartPosition = 'Manual'; $f.Location = New-Object System.Drawing.Point(100,100); $f.Width = 320; $f.Height = 200; $f.TopMost = $true;
   [System.Windows.Forms.Application]::Run($f)`], { stdio: 'ignore' });
// Keep every test window inside 1024x768, the screen of a CI runner, so a region capture can see it.
const procB = spawn(process.env.VORTEX_CU_PWSH || 'pwsh', ['-NoProfile', '-Command',
  `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing;
   $f1 = New-Object System.Windows.Forms.Form; $f1.Text = 'VORTEXBETA'; $f1.StartPosition = 'Manual'; $f1.Location = New-Object System.Drawing.Point(460,100); $f1.Width = 300; $f1.Height = 180;
   $f2 = New-Object System.Windows.Forms.Form; $f2.Text = '${GAMMA}'; $f2.StartPosition = 'Manual'; $f2.Location = New-Object System.Drawing.Point(460,320); $f2.Width = 300; $f2.Height = 180; $f2.TopMost = $true;
   $f1.Add_Shown({ $f2.Show() }); [System.Windows.Forms.Application]::Run($f1)`], { stdio: 'ignore' });
process.on('exit', () => { try { procA.kill(); } catch {} try { procB.kill(); } catch {} });

let appeared = false;
for (let i = 0; i < 30; i++) {
  await sleep(300);
  const pr = spawn(process.env.VORTEX_CU_PWSH || 'pwsh', ['-NoProfile', '-Command', `(Get-Process | Where-Object { $_.MainWindowTitle -eq '${ALPHA}' }).Count`], { stdio: ['ignore', 'pipe', 'ignore'] });
  let out = ''; pr.stdout.on('data', (d) => out += d);
  await new Promise((r) => pr.on('close', r));
  if (parseInt(out.trim(), 10) >= 1) { appeared = true; break; }
}
await sleep(900);
check('test windows launched', appeared);

await withServer([GAMMA], async (client) => {
  const cap = await client.callTool({ name: 'capture_screen', arguments: { region: FULL } });
  check('non-main (secondary) denylisted window blocks a region capture', meta(cap).redacted === true && imgs(cap) === 0);
});
await withServer([ALPHA], async (client) => {
  const capWin = meta(await client.callTool({ name: 'capture_screen', arguments: { window: ALPHA } }));
  check('window-mode capture of denylisted window is redacted', capWin.redacted === true);
  check('redacted result does not leak the window title', capWin.window === undefined);
  check('region capture redacted', meta(await client.callTool({ name: 'capture_screen', arguments: { region: FULL } })).redacted === true);
  check('read_ui of denylisted window is redacted', meta(await client.callTool({ name: 'read_ui', arguments: { window: ALPHA } })).redacted === true);
  check('poll_change (no image) is redacted before signature capture', meta(await client.callTool({ name: 'poll_change', arguments: { region: FULL, reset: true } })).redacted === true);
  const ww = meta(await client.callTool({ name: 'watch_capture', arguments: { window: ALPHA, frames: 2, intervalMs: 150 } }));
  check('watch multi-frame redacted, no title leak', ww.window === undefined && (ww.redacted === true || ww.partialRedacted === true));
});
await withServer(['ZZZNONEXISTENTZZZ'], async (client) => {
  const cap = await client.callTool({ name: 'capture_screen', arguments: { window: ALPHA } });
  check('non-matching denylist does not over-block', !meta(cap).redacted && imgs(cap) >= 1);
});

// audit log
const auditDir = join(process.env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'vortex-computer-use', 'audit');
const auditFile = join(auditDir, `cu-${new Date().toISOString().slice(0, 10)}.jsonl`);
check('audit dir is outside the instance data tree', !auditDir.replace(/\\/g, '/').includes('/data/'), auditDir);
if (existsSync(auditFile)) {
  const lines = readFileSync(auditFile, 'utf8').trim().split('\n').filter(Boolean);
  let allJson = true, anyRedacted = false, leaks = false;
  for (const ln of lines) { let r; try { r = JSON.parse(ln); } catch { allJson = false; continue; } if (r.redacted) anyRedacted = true; if (JSON.stringify(r).includes(ALPHA) || JSON.stringify(r).includes(GAMMA) || r.path) leaks = true; }
  check('audit lines are all valid JSON (no injection)', allJson, `${lines.length} lines`);
  check('audit records a redacted refusal', anyRedacted);
  check('audit never stores a plaintext window title', !leaks);
} else { check('audit file written', false, auditFile); }

check('no temp dir left behind after redaction tests', reqDirs().length === 0, `${reqDirs().length} leftover`);

try { procA.kill(); } catch {} try { procB.kill(); } catch {}
console.log(`\n=== RESULT: ${result()} ===`);
process.exit(fail ? 1 : 0);
