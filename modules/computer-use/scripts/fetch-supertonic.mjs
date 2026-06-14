#!/usr/bin/env node
// computer-use — Supertonic 3 model downloader (one-time, ~380 MB) for the optional neural TTS engine.
//
// Downloads Supertone/supertonic-3 (OpenRAIL-M weights — commercial use permitted) into the model cache the
// speak path expects. Idempotent: existing non-empty files are skipped, so re-running resumes a partial fetch.
// Usage: node fetch-supertonic.mjs [targetDir]   (default: VORTEX_CU_TTS_MODEL_DIR or ~/.vortex/computer-use/supertonic-3)
//
// The engine code (speak-supertonic.mjs) is adapted from Supertone's MIT Node example; only the weights are
// downloaded here, never bundled, keeping the npm package small and the license boundary clean.

import { createWriteStream, existsSync, statSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';

const HF = 'https://huggingface.co/Supertone/supertonic-3/resolve/main';
const FILES = [
  'onnx/duration_predictor.onnx',
  'onnx/text_encoder.onnx',
  'onnx/vector_estimator.onnx',
  'onnx/vocoder.onnx',
  'onnx/tts.json',
  'onnx/unicode_indexer.json',
  'config.json',
  ...['F1', 'F2', 'F3', 'F4', 'F5', 'M1', 'M2', 'M3', 'M4', 'M5'].map((v) => `voice_styles/${v}.json`),
];

const targetDir = process.argv[2] || process.env.VORTEX_CU_TTS_MODEL_DIR || join(homedir(), '.vortex', 'computer-use', 'supertonic-3');

async function fetchToFile(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const tmp = dest + '.part';
  mkdirSync(dirname(dest), { recursive: true });
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
  renameSync(tmp, dest);
  return statSync(dest).size;
}

async function main() {
  console.log(`Supertonic 3 model cache: ${targetDir}`);
  let downloaded = 0, skipped = 0, bytes = 0;
  for (const rel of FILES) {
    const dest = join(targetDir, rel);
    if (existsSync(dest) && statSync(dest).size > 0) { skipped++; continue; }
    process.stdout.write(`  ↓ ${rel} ... `);
    try {
      const t = Date.now();
      const sz = await fetchToFile(`${HF}/${rel}`, dest);
      bytes += sz;
      downloaded++;
      console.log(`${(sz / 1048576).toFixed(1)} MB (${((Date.now() - t) / 1000).toFixed(1)}s)`);
    } catch (e) {
      console.log(`FAILED: ${e.message}`);
      try { unlinkSync(dest + '.part'); } catch {}
      console.error(`\nDownload failed for ${rel}. Re-run to resume.`);
      process.exit(1);
    }
  }
  console.log(`\nDone — ${downloaded} downloaded (${(bytes / 1048576).toFixed(0)} MB), ${skipped} already present.`);
  console.log('Neural TTS is ready. Set VORTEX_CU_TTS_ENGINE=auto (default) to use it.');
}

main().catch((e) => { console.error(e); process.exit(1); });
