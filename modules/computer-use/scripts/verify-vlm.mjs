#!/usr/bin/env node
// Live verification for the local-VLM middle path (design §22.3 / §24) using a MOCK OpenAI-compatible
// endpoint — so the wiring is exercised end-to-end with no GPU/model. Confirms: probe reports the VLM as
// available (synthetic image only), a `vision` trigger sends the gated crop to the VLM and speaks the
// "로컬 비전: …" description, and that with NO endpoint a `vision` trigger degrades to OCR. Speech -> WAV
// (silent). Windows-only (drives the real screen). Run: node scripts/verify-vlm.mjs
import http from 'node:http';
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
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };

// ── mock local VLM (OpenAI-compatible) ──
let vlmHits = 0, sawRealCrop = false;
const mock = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url.includes('/chat/completions')) {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      vlmHits++;
      try {
        const parts = (JSON.parse(body).messages || [])[0].content || [];
        const img = parts.find((p) => p.type === 'image_url');
        if (img && (img.image_url.url || '').length > 500) sawRealCrop = true;   // a real crop is much bigger than the 1x1 synthetic probe
      } catch {}
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '테스트 상황 설명입니다' } }] }));
    });
  } else { res.writeHead(404); res.end(); }
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const endpoint = `http://127.0.0.1:${mock.address().port}/v1`;

const X = 150, Y = 150, W = 520, H = 200;
const form = spawn(process.env.VORTEX_CU_PWSH || 'pwsh', ['-NoProfile', '-Command',
  `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing;
   $f = New-Object System.Windows.Forms.Form; $f.Text='VORTEXVLM'; $f.FormBorderStyle='None'; $f.StartPosition='Manual';
   $f.Location = New-Object System.Drawing.Point(${X},${Y}); $f.Width=${W}; $f.Height=${H}; $f.TopMost=$true; $f.BackColor=[System.Drawing.Color]::White;
   $t = New-Object System.Windows.Forms.Timer; $t.Interval=2600; $script:s=0;
   $t.Add_Tick({ $script:s++; $c = $script:s % 3; if($c -eq 0){$f.BackColor=[System.Drawing.Color]::White} elseif($c -eq 1){$f.BackColor=[System.Drawing.Color]::Firebrick} else {$f.BackColor=[System.Drawing.Color]::RoyalBlue} });
   $f.Add_Shown({ $t.Start() }); [System.Windows.Forms.Application]::Run($f)`], { stdio: 'ignore' });
process.on('exit', () => { try { form.kill(); } catch {} try { mock.close(); } catch {} try { rmSync(wavDir, { recursive: true, force: true }); } catch {} });

async function withServer(env, fn) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { ...process.env, ...env } });
  const client = new Client({ name: 'cu-verify-vlm', version: '0.1.0' }, { capabilities: {} });
  await client.connect(transport);
  try { return await fn(client); } finally { await client.close(); }
}

try {
  await sleep(1300);

  console.log('=== VLM configured (mock endpoint) ===');
  await withServer({ VORTEX_CU_VLM_ENDPOINT: endpoint, VORTEX_CU_VLM_MODEL: 'mock-vlm', VORTEX_CU_SPEAK_TOWAV_DIR: wavDir }, async (client) => {
    const probe = meta(await client.callTool({ name: 'probe', arguments: {} }));
    check('probe reports the local VLM available', probe.vlm && probe.vlm.available === true && probe.vlm.tier === 'local', JSON.stringify(probe.vlm));
    const hitsAfterProbe = vlmHits;
    check('probe used a synthetic image (no real crop yet)', hitsAfterProbe >= 1 && sawRealCrop === false, `hits=${hitsAfterProbe} realCrop=${sawRealCrop}`);

    const started = meta(await client.callTool({ name: 'start_watch', arguments: {
      window: 'VORTEXVLM', watchId: 'vlm', pollIntervalMs: 320, activityThreshold: 6,
      triggers: [{ action: 'vision', threshold: 6, cooldownMs: 1500, dwellMs: 500 }],
    } }));
    check('start_watch accepts a vision trigger', started.ok === true && started.triggers === 1);

    await sleep(7000);
    const st = meta(await client.callTool({ name: 'get_events', arguments: { watchId: 'vlm' } })).status || {};
    check('vision trigger described the change via the VLM', /vision-said/.test(st.lastReflex?.outcome || ''), `last=${JSON.stringify(st.lastReflex)}`);
    check('the VLM was sent a real crop (not just the probe)', sawRealCrop === true, `hits=${vlmHits}`);
    check('the description was spoken locally (WAV with "로컬 비전:" prefix)', wavs().length >= 1, `${wavs().length} wav(s)`);
    await client.callTool({ name: 'stop_watch', arguments: { watchId: 'vlm' } });
  });

  console.log('\n=== VLM NOT configured -> vision degrades to OCR ===');
  await withServer({ VORTEX_CU_SPEAK_TOWAV_DIR: wavDir }, async (client) => {
    const probe = meta(await client.callTool({ name: 'probe', arguments: {} }));
    check('probe omits vlm block when no endpoint set', probe.vlm === undefined);
    const started = meta(await client.callTool({ name: 'start_watch', arguments: {
      window: 'VORTEXVLM', watchId: 'deg', pollIntervalMs: 320, activityThreshold: 6,
      triggers: [{ action: 'vision', threshold: 6, cooldownMs: 1500, dwellMs: 500 }],
    } }));
    check('start_watch accepts the trigger', started.ok === true);
    await sleep(8500);
    const st = meta(await client.callTool({ name: 'get_events', arguments: { watchId: 'deg' } })).status || {};
    check('vision degrades to OCR when no VLM (outcome shows vision→ocr)', /vision→ocr/.test(st.lastReflex?.outcome || ''), `reflexFires=${st.reflexFires} polls=${st.polls} lastChange=${st.lastChangePct} last=${JSON.stringify(st.lastReflex)}`);
    await client.callTool({ name: 'stop_watch', arguments: { watchId: 'deg' } });
  });
} finally {
  try { form.kill(); } catch {} try { mock.close(); } catch {}
}

console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
