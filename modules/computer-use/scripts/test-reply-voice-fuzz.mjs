#!/usr/bin/env node
// computer-use — property (fuzz) check for the reply-voice composer.
//
// WHY a fuzz pass on top of test-reply-voice.mjs: the 2026-09-05 "opening spoken twice" defect was shaped by the
// reply's STRUCTURE (a bold-only first line, whose paragraph is both the conclusion source and the first
// heading's body), not by any particular wording. Hand-written cases cover the shapes someone thought of; this
// walks 20k randomly-shaped replies and asserts the invariants that must hold for all of them. It is also the
// closure that the cross-model review could not provide that day — the local reviewer degenerated into a
// repetition loop and never returned a verdict, so the fix was closed against the code instead.
//
// Invariants:
//   1. NO DUPLICATION — the first paragraph is spoken at most once. (Each generated sentence carries a unique
//      "표식N번" marker so a repeat is detectable; an earlier version of this harness used repeating filler and
//      reported 17k false hits, which is exactly the mistake the marker prevents.)
//   2. BUDGET — output never runs far past the budget; only whole-sentence rounding may exceed it.
//   3. NO DOUBLED STOP — a section title that already ends in terminal punctuation gets one stop, not two.
//
// Measured against the pre-fix composer for contrast (2026-09-05, same seed, 20000 cases):
//   before → 9121 duplications, 13085 doubled stops | after → 0, 0. Budget behaviour identical (max ratio 1.21).
//
// Run: node modules/computer-use/scripts/test-reply-voice-fuzz.mjs [cases]

import { composeSpokenReply, parseBlocks } from './reply-voice.mjs';

const CASES = Number(process.argv[2]) > 0 ? Number(process.argv[2]) : 20000;

let seed = 20260905;                                   // fixed seed: a failure is reproducible
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const pick = (a) => a[Math.floor(rnd() * a.length)];

let uid = 0;
const sentence = (n) => {
  const tag = `표식${++uid}번`;
  return tag + '가나다라마바사아자차'.repeat(Math.ceil(n / 10)).slice(0, Math.max(1, n - tag.length)) + '.';
};

function makeReply() {
  const parts = [];
  // 60% of replies open with a bold-only line — the shape that caused the defect.
  if (rnd() < 0.6) parts.push('**' + sentence(1 + Math.floor(rnd() * 78)).replace('.', pick(['.', '', '?', '!', '…'])) + '**');
  parts.push([sentence(5 + Math.floor(rnd() * 120)), sentence(5 + Math.floor(rnd() * 60))].join(' '));
  const sections = Math.floor(rnd() * 4);
  for (let i = 0; i < sections; i++) {
    parts.push(rnd() < 0.5 ? '## ' + sentence(3 + Math.floor(rnd() * 30)) : '**' + sentence(3 + Math.floor(rnd() * 30)) + '**');
    if (rnd() < 0.85) parts.push(sentence(5 + Math.floor(rnd() * 100)));   // a title with no body is a real shape too
  }
  if (rnd() < 0.5) parts.push(sentence(5 + Math.floor(rnd() * 80)).replace(/\.$/, '?'));   // closing ask
  return parts.join('\n\n');
}

let checked = 0, dup = 0, over = 0, doubled = 0, worst = 0;
const firstFailure = {};

for (let i = 0; i < CASES; i++) {
  const md = makeReply();
  const budget = 120 + Math.floor(rnd() * 500);
  let out;
  try {
    out = composeSpokenReply(md, budget);
  } catch (e) {
    console.log(`THROW: ${e.message}\n--- input ---\n${md}`);
    process.exit(1);
  }
  checked++;

  const p0 = parseBlocks(md).find((b) => b.type === 'para');
  const marker = p0 ? (p0.text.match(/표식[0-9]+번/) || [''])[0] : '';
  if (marker && out.split(marker).length - 1 > 1) {
    dup++; firstFailure.dup ??= { md, budget, out };
  }
  worst = Math.max(worst, out.length / budget);
  if (out.length > budget * 1.5 + 60) { over++; firstFailure.over ??= { md, budget, out }; }
  if (/[.!?][ ]?\.[ ]/.test(out)) { doubled++; firstFailure.doubled ??= { md, budget, out }; }
}

const fail = dup + over + doubled;
console.log(`fuzz: ${checked} cases — duplication ${dup} · over-budget ${over} · doubled stop ${doubled} · max budget ratio ${worst.toFixed(2)}`);
for (const [k, v] of Object.entries(firstFailure)) {
  console.log(`\n--- first ${k} failure (budget ${v.budget}) ---\ninput:\n${v.md}\noutput:\n${v.out}`);
}
console.log(fail === 0 ? '=== RESULT: pass' : `=== RESULT: ${fail} failing cases`);
process.exit(fail === 0 ? 0 : 1);
