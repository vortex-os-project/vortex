#!/usr/bin/env node
// One-time fetch of the CMU Pronouncing Dictionary (~3.5MB download, BSD-2-Clause, Carnegie Mellon University)
// for the reply-voice automatic English→Hangul transliteration. Mirrors the fetch-supertonic.mjs pattern:
// explicit manual step, network only here — the hook itself never touches the network.
//
// Run: node scripts/fetch-cmudict.mjs
// Stores a normalized copy (lowercase headword, first variant only, stress digits kept — g2p strips them) at
// <dir>/cmudict.txt where <dir> = VORTEX_CU_CMUDICT_DIR or ~/.vortex/computer-use/cmudict, plus an ATTRIBUTION
// note. Idempotent: re-running overwrites with a fresh copy.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const URL = 'https://raw.githubusercontent.com/cmusphinx/cmudict/master/cmudict.dict';
const dir = process.env.VORTEX_CU_CMUDICT_DIR || path.join(os.homedir(), '.vortex', 'computer-use', 'cmudict');

const res = await fetch(URL);
if (!res.ok) { console.error(`[fetch-cmudict] download failed: HTTP ${res.status} ${URL}`); process.exit(1); }
const raw = await res.text();

let kept = 0;
const out = [];
for (const line of raw.split('\n')) {
  const t = line.trim();
  if (!t || t.startsWith(';;;')) continue;
  const noComment = t.split(' #')[0].trim();          // trailing comments in cmudict.dict
  const sp = noComment.indexOf(' ');
  if (sp <= 0) continue;
  const word = noComment.slice(0, sp).toLowerCase();
  if (word.includes('(')) continue;                    // alternate pronunciations word(2) — keep the first only
  if (word.length > 40 || !/^[a-z][a-z'.-]*$/.test(word)) continue;   // headwords only (skip punctuation entries)
  // Validate the phone tail so a changed/hostile upstream line can never smuggle garbage into the data file
  // that the hook would later turn into 으-syllable noise (Codex catch): ARPAbet symbols + optional stress only.
  const phones = noComment.slice(sp + 1).trim().split(/\s+/);
  if (!phones.length || phones.length > 32 || !phones.every((p) => /^[A-Z]{1,3}[0-2]?$/.test(p))) continue;
  out.push(`${word} ${phones.join(' ')}`);
  kept++;
}
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'cmudict.txt'), out.join('\n') + '\n');
fs.writeFileSync(path.join(dir, 'ATTRIBUTION.txt'),
  'CMU Pronouncing Dictionary (cmudict), Carnegie Mellon University.\n' +
  'License: BSD-2-Clause. Source: https://github.com/cmusphinx/cmudict\n' +
  'Normalized copy (lowercase headwords, first variant only) fetched by @vortex-os/computer-use scripts/fetch-cmudict.mjs\n');
console.log(`[fetch-cmudict] ${kept} entries → ${path.join(dir, 'cmudict.txt')}`);
