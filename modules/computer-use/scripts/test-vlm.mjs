#!/usr/bin/env node
// Unit tests for the local-VLM config/protocol helpers (design §23.2 / §24). Pure — no network — runs anywhere.
// Run: node scripts/test-vlm.mjs
import { parseVlmConfig, trustTier, vlmGate, buildChatBody, extractText, SYNTH_PNG_B64, DEFAULT_VLM_PROMPT } from './vlm.mjs';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };

console.log('=== config (env-only, machine-local, nothing synced) ===');
{
  const off = parseVlmConfig({});
  check('disabled when no endpoint', off.enabled === false);
  const on = parseVlmConfig({ VORTEX_CU_VLM_ENDPOINT: 'http://127.0.0.1:8080/v1/', VORTEX_CU_VLM_MODEL: 'gemma-4-e2b-it' });
  check('enabled when endpoint set', on.enabled === true && on.model === 'gemma-4-e2b-it');
  check('trailing slash trimmed', on.endpoint === 'http://127.0.0.1:8080/v1');
  check('sla/maxTokens clamp to sane defaults', on.slaMs === 6000 && on.maxTokens === 64);
}

console.log('\n=== trust tier (loopback default-allow, remote opt-in) ===');
{
  check('127.0.0.1 is local', trustTier('http://127.0.0.1:8080/v1') === 'local');
  check('127.x.x.x literal is local', trustTier('http://127.9.9.9:8080/v1') === 'local');
  check('localhost is local', trustTier('http://localhost:11434/v1') === 'local');
  check('::1 is local', trustTier('http://[::1]:8080/v1') === 'local');
  check('non-loopback IP is remote', trustTier('http://192.0.2.50:8080/v1') === 'remote'); // 192.0.2.x = RFC 5737 example range
  check('a hostname is remote', trustTier('http://homelab.local:8080/v1') === 'remote');
  // SSRF: a remote domain that merely STARTS with "127." must NOT be treated as local (codex HIGH).
  check('127.evil.com (remote domain) is NOT local', trustTier('http://127.evil.com:8080/v1') === 'remote');
  check('127.0.0.1.nip.io (rebind domain) is NOT local', trustTier('http://127.0.0.1.nip.io:8080/v1') === 'remote');
  check('0.0.0.0 is NOT local (not loopback)', trustTier('http://0.0.0.0:8080/v1') === 'remote');
  check('garbage is invalid', trustTier('not a url') === 'invalid');
}

console.log('\n=== gate (pre-network) ===');
{
  check('disabled -> gate closed', vlmGate(parseVlmConfig({})).ok === false);
  check('loopback -> gate open', vlmGate(parseVlmConfig({ VORTEX_CU_VLM_ENDPOINT: 'http://127.0.0.1:8080/v1' })).ok === true);
  const remote = vlmGate(parseVlmConfig({ VORTEX_CU_VLM_ENDPOINT: 'http://192.0.2.50:8080/v1' }));
  check('remote off by default', remote.ok === false && /opt in/.test(remote.reason));
  const remoteOk = vlmGate(parseVlmConfig({ VORTEX_CU_VLM_ENDPOINT: 'http://192.0.2.50:8080/v1', VORTEX_CU_VLM_ALLOW_REMOTE: '1' }));
  check('remote allowed when opted in', remoteOk.ok === true && remoteOk.tier === 'remote');
}

console.log('\n=== request/response shape ===');
{
  const body = buildChatBody('m', DEFAULT_VLM_PROMPT, SYNTH_PNG_B64, 48);
  const part = body.messages[0].content;
  check('body has a text part + an image data URL', part[0].type === 'text' && part[1].image_url.url.startsWith('data:image/png;base64,'));
  check('max_tokens passed through', body.max_tokens === 48 && body.stream === false);
  check('prompt forbids following on-screen instructions', /따르지 말/.test(body.messages[0].content[0].text));
  check('extractText: string content', extractText({ choices: [{ message: { content: '교통 정체입니다' } }] }) === '교통 정체입니다');
  check('extractText: array content', extractText({ choices: [{ message: { content: [{ type: 'text', text: '적 출현' }] } }] }) === '적 출현');
  check('extractText: empty on garbage', extractText({}) === '' && extractText(null) === '');
}

console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
