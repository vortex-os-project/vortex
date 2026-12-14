#!/usr/bin/env node
// Unit tests for reply-voice.mjs (pure logic: spoken composition + transcript-turn parsing).
// Run: npm run test:reply  (or: node scripts/test-reply-voice.mjs). No desktop / TTS needed.
import { composeSpokenReply, parseTurn, parseCodexTurn, budgetChars, parseBlocks, CHARS_PER_SEC, applyLexicon, mergeLexicon, DEFAULT_LEXICON, scrubInline, speakableCode } from './reply-voice.mjs';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };

{
  const event = (type, item, turn_id = 'current') => JSON.stringify({ type: 'event_msg', payload: { type, turn_id, item } });
  const start = event('task_started');
  const completed = (item, turn) => event('item_completed', item, turn);
  const call = { type: 'McpToolCall', server: 'vortex-computer-use', tool: 'speak', status: 'completed', arguments: {} };
  const reply = completed({ type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'Text', text: 'Done' }] });
  const parse = (...lines) => parseCodexTurn(lines, { turn_id: 'current', last_assistant_message: 'Done' });
  check('Codex reads only the matching final answer', parse(start, reply).text === 'Done');
  check('Codex ignores commentary', !parse(start, completed({ type: 'AgentMessage', phase: 'commentary' })).closing);
  check('Codex suppresses covering speech', parse(start, completed(call), reply).spoke);
  check('Codex ignores progress speech', !parse(start, completed({ ...call, arguments: { coversReply: false } }), reply).spoke);
  check('Codex ignores failed calls', !parse(start, completed({ ...call, status: 'failed' }), reply).spoke);
  check('Codex ignores other tools and servers', !parse(start, completed({ ...call, server: 'other' }), reply).spoke);
  check('Codex isolates turns', !parse(start, completed(call, 'old'), reply).spoke);
  check('Codex waits for the complete turn window', !parse(reply).closing);
  check('Codex tolerates partial writes', !parse(start, '{').closing);
  check('Codex ignores stale final text', !parseCodexTurn([start, reply], { turn_id: 'current', last_assistant_message: 'Other' }).closing);
}

// ── transcript line builders (Claude Code JSONL shape) ──
const asst = (...blocks) => JSON.stringify({ message: { role: 'assistant', content: blocks } });
const text = (t) => ({ type: 'text', text: t });
const tool = (name, input = {}) => ({ type: 'tool_use', name, input });
const toolResult = () => JSON.stringify({ message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } });
const userPrompt = (t) => JSON.stringify({ message: { role: 'user', content: t } });
const reminder = () => JSON.stringify({ message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>tasks…</system-reminder>' }] }, isMeta: true });

const STRUCTURED = [
  '결론입니다 — 기록을 찾았습니다. 검토와 논의를 거쳐 확정된 건이 있습니다.',
  '',
  '## 첫째 절',
  '첫째 절의 첫 문장입니다. 둘째 문장은 낭독에서 빠져야 합니다.',
  '',
  '| 표 | 헤더 |',
  '|---|---|',
  '| 값 | 값 |',
  '',
  '**둘째 절**',
  '둘째 절의 첫 문장입니다.',
  '```',
  'code_block_content()',
  '```',
  '',
  '이 건을 이어서 진행하시겠습니까?',
].join('\n');

console.log('=== composeSpokenReply ===');
{
  const out = composeSpokenReply(STRUCTURED, 400);
  check('conclusion leads', out.startsWith('결론입니다'));
  check('outline carries section titles', out.includes('첫째 절') && out.includes('둘째 절'));
  check('outline carries first sentences', out.includes('첫째 절의 첫 문장입니다.'));
  check('closing question is read', out.includes('진행하시겠습니까?'));
  check('question comes last', out.trim().endsWith('진행하시겠습니까?'));
  check('table content excluded', !out.includes('헤더'));
  check('code content excluded', !out.includes('code_block_content'));
}
{
  const LONG_SECTIONS = [
    '결론입니다 — 기록을 찾았습니다. 검토와 논의를 거쳐 확정된 건이 있습니다.',
    '',
    '## 첫째 절',
    '첫째 절의 첫 문장은 일부러 아주 길게 써서 작은 예산의 남는 자리에는 결코 통째로 들어갈 수 없도록 만들어 둔 문장입니다.',
    '',
    '이 건을 이어서 진행하시겠습니까?',
  ].join('\n');
  const out = composeSpokenReply(LONG_SECTIONS, 120);
  check('small budget collapses to conclusion+question', out.includes('결론입니다') && out.includes('진행하시겠습니까?') && !out.includes('아주 길게 써서'));
  check('small budget respects the cap (+slack)', out.length <= 180, `len=${out.length}`);
}
{
  const flat = '문장 하나. 문장 둘. 문장 셋. 문장 넷. 문장 다섯.\n\n다음 문단의 첫 문장. 다음 문단의 둘째 문장.';
  const out = composeSpokenReply(flat, 600);
  check('unstructured reply reads on into later paragraphs', out.includes('다음 문단의 첫 문장'));
}
{
  const one = '하나의 문단입니다. 둘째 문장. 셋째 문장. 넷째 문장. 어떻게 할까요?';
  const out = composeSpokenReply(one, 400);
  check('single-paragraph ask still reaches the voice', out.includes('어떻게 할까요?'));
}
{
  const LONG_ASK = '결론 문장입니다.\n\n이 질문은 일부러 아주 길게 늘여 써서 작은 예산의 예약 상한만이 아니라 결론을 빼고 남는 본문 예산 전체보다도 길어지도록 같은 취지의 수식을 거듭거듭 덧붙여 어떤 경로로도 통째로는 들어가지 못하게 만든, 들어가지 못하면 잘리지 않고 통째로 빠져야 하는 긴 질문 문장인데 과연 어떻게 될까요?';
  const out = composeSpokenReply(LONG_ASK, 120);
  check('over-budget question is dropped whole, never cut mid-sentence', !out.includes('어떻게 될까요') && !out.includes('아주 길게 늘여'), `len=${out.length}`);
}
{
  const out = composeSpokenReply(STRUCTURED, 400);
  check('output stays within budget + sentence rounding', out.length <= 460, `len=${out.length}`);
}
{
  // Codex r2 fix 1: a single-sentence question too long even for the big-budget cap (170) must not re-enter
  // through the unstructured-extension path as a mid-sentence fragment — it is read whole or not at all.
  const HUGE_ASK = '결론 문장입니다.\n\n이 마지막 질문 문장은 백칠십 자의 예약 상한을 확실히 넘기려고 같은 취지의 수식어를 몇 번이고 되풀이해 덧붙여 늘여 놓은 것으로, 예약에서 탈락한 뒤 비구조 확장 경로로 다시 들어올 때 문장 중간에서 잘린 조각으로 읽히는 일이 결코 없어야 하며, 통째로 들어가지 못한다면 아예 낭독에서 빠지는 쪽이 맞다는 것을 검증하기 위한 문장인데, 그렇게 동작합니까?';
  const out = composeSpokenReply(HUGE_ASK, 400);
  check('rejected long question never re-enters as a fragment', !out.includes('예약 상한을 확실히') || out.trim().endsWith('동작합니까?'), `len=${out.length}`);
}
{
  const blocks = parseBlocks(STRUCTURED);
  check('parseBlocks: headings found', blocks.filter((b) => b.type === 'heading').length === 2);
  check('parseBlocks: bold-only line is a heading', blocks.some((b) => b.type === 'heading' && b.text === '둘째 절'));
}
{
  const codeOnly = '```\nconst x = 1;\n```';
  check('code-only reply composes to empty (intentional silence)', composeSpokenReply(codeOnly, 400) === '');
}
{
  // Owner report 2026-07-14 (first live use): a section whose first sentence can't fit whole must not leave a
  // dangling title-only item ("…남은 것." then silence) — the item is dropped entirely, and a headed reply whose
  // outline all dropped collapses to conclusion(+question), not to untitled body fragments.
  const LONG_FIRST = [
    '결론 문장입니다. 둘째 문장입니다.',
    '',
    '**남은 것**',
    '이 절의 첫 문장은 백오십 자의 통문장 상한을 확실히 그리고 여유 있게 넘기도록 같은 취지의 안내와 부연과 조건과 예외와 참고 사항과 당부와 덧붙임과 되풀이되는 수식을 쉼표로 계속 이어 붙여 하나의 아주 길고 긴 문장으로 일부러 만들어 둔 것이라서 어떤 낭독 예산에서도 통째로는 어떤 개요 항목에도 결코 실릴 수 없게 되어 있는 문장입니다.',
    '',
    '분량이 길거나 짧으면 말씀해 주시기 바랍니다.',
  ].join('\n');
  const out = composeSpokenReply(LONG_FIRST, 400);
  check('no dangling title-only outline item', !out.includes('남은 것'), `out=${out.slice(0, 60)}…`);
  check('headed reply with dropped outline does not read untitled body fragments', !out.includes('쉼표로 계속 이어'));
}

{
  // Regression (owner report 2026-09-05, reproduced from the live reply): a reply whose FIRST line is a
  // bold-only heading has that heading's body as paras[0] — the conclusion's own source. The outline used to
  // re-emit that heading with the same paragraph, so the opening was spoken twice.
  const LEAD_TITLE = [
    '**첫 번째 — 네, 슬랙에서 만드는 것이 맞습니다.**',
    '',
    '대표님 문장 자체가 그렇습니다. 방향은 하나입니다.',
    '',
    '**두 번째 — 스페이스 구조는 바꾸지 마십시오.**',
    '',
    '양식에 항목을 넣는 것 자체는 됩니다.',
  ].join('\n');
  const out = composeSpokenReply(LEAD_TITLE, 400);
  const firstBody = '대표님 문장 자체가 그렇습니다.';
  const hits = out.split(firstBody).length - 1;
  check('opening paragraph is spoken exactly once', hits === 1, `hits=${hits} out=${out}`);
  check('opening title is kept, as the conclusion headline', out.startsWith('첫 번째 — 네, 슬랙에서 만드는 것이 맞습니다.'), `out=${out.slice(0, 60)}…`);
  check('later section titles still read', out.includes('두 번째 — 스페이스 구조는 바꾸지 마십시오'));
  check('no doubled stop after a title that already ends in a period', !/\.\s*\.\s/.test(out), `out=${out}`);
}
{
  // A long opening title on a small budget must be DROPPED, not pushed past the cap — but the duplication it
  // caused must stay fixed either way (the outline skip is unconditional).
  const LONG_TITLE = [
    '**' + '아주 긴 제목을 일부러 늘여 써서 작은 예산에는 도저히 들어가지 못하게 만든 소제목입니다' + '**',
    '',
    '본문 첫 문장입니다. 본문 둘째 문장입니다.',
  ].join('\n');
  const out = composeSpokenReply(LONG_TITLE, 120);
  check('over-long opening title is dropped, not squeezed in', !out.includes('아주 긴 제목을'), `out=${out}`);
  check('body after a dropped opening title is still spoken once', (out.split('본문 첫 문장입니다.').length - 1) === 1, `out=${out}`);
  check('small-budget conclusion stays within cap (+rounding)', out.length <= 180, `len=${out.length}`);
}
{
  // A heading whose title carries no terminal punctuation still gets its separator.
  const PLAIN = ['## 요약', '', '첫 문장입니다. 둘째 문장입니다.', '', '## 다음', '', '다음 절의 첫 문장.'].join('\n');
  const out = composeSpokenReply(PLAIN, 400);
  check('title without punctuation is joined with a period', out.startsWith('요약. 첫 문장입니다.'), `out=${out.slice(0, 40)}…`);
}

console.log('=== pronunciation lexicon ===');
{
  const lex = mergeLexicon(null);
  check('default term replaced, case-insensitive', applyLexicon('Commit 두 건을 남겼습니다.', lex) === '커밋 두 건을 남겼습니다.');
  check('longest key wins', applyLexicon('Claude Code에서 확인', lex) === '클로드 코드에서 확인');
  check('no match inside a longer Latin word', applyLexicon('digits 값', lex) === 'digits 값');
  check('multi-word tech name', applyLexicon('computer-use 애드온', lex) === '컴퓨터 유즈 애드온');
  check('unknown Latin left untouched', applyLexicon('foobar 상태', lex) === 'foobar 상태');
  check('vortex deliberately absent (pinned English)', !('vortex' in DEFAULT_LEXICON));
}
{
  const lex = mergeLexicon({ commit: '코밋', hook: '' });
  check('user override wins', applyLexicon('commit 완료', lex) === '코밋 완료');
  check('empty-string opt-out restores original', applyLexicon('hook 실행', lex) === 'hook 실행');
}
{
  const lex = mergeLexicon({ 'c++': '씨쁠쁠' });
  check('regex-special key is escaped, not crashed', applyLexicon('c++ 코드', lex) === '씨쁠쁠 코드');
}
{
  const lex = mergeLexicon({ foo: 'bar 노트', bar: '바' });
  check('a reading is never reprocessed by a later entry (single pass)', applyLexicon('foo 확인', lex) === 'bar 노트 확인');
  const trimmed = mergeLexicon({ ' commit ': '코밋' });
  check('user keys are trimmed', applyLexicon('commit 완료', trimmed) === '코밋 완료');
}

console.log('=== budgetChars ===');
check('floor at 240', budgetChars(5, 'supertonic', 1.0) === 240);
check('scales with seconds and speed', budgetChars(60, 'supertonic', 1.0) === Math.round(60 * CHARS_PER_SEC.supertonic));
check('fallback engine rate', budgetChars(60, 'fallback', 1.0) === Math.round(60 * CHARS_PER_SEC.fallback));

console.log('=== parseTurn ===');
{
  const t = parseTurn([userPrompt('질문'), asst(text('중간 안내문입니다.'), tool('Grep')), toolResult(), asst(text('최종 답변입니다.'))]);
  check('picks the closing text', t.text === '최종 답변입니다.');
  check('closing text after tools is closing', t.closing === true);
  check('no speak -> not suppressed', t.spoke === false);
}
{
  const t = parseTurn([userPrompt('질문'), asst(text('중간 안내문입니다.'), tool('Grep')), toolResult()]);
  check('mid-turn note is NOT closing (transcript lag)', t.text === '중간 안내문입니다.' && t.closing === false);
}
{
  const lines = [userPrompt('질문'), asst(text('중간 안내문')), toolResult(), asst(text('최종 답변')).slice(0, 30)];
  const t = parseTurn(lines);
  check('half-flushed last line is skipped, mid note not closing', t.closing === false);
}
{
  const t = parseTurn([userPrompt('질문'), asst(tool('speak', { text: '요약' })), toolResult(), asst(text('최종 답변'))]);
  check('bare speak suppresses (covers the reply)', t.spoke === true);
}
{
  const t = parseTurn([userPrompt('질문'), asst(tool('mcp__vortex-computer-use__speak', { text: '진행 중', coversReply: false })), toolResult(), asst(text('최종 답변'))]);
  check('progress speak (coversReply:false) does NOT suppress', t.spoke === false && t.closing === true);
}
{
  const t = parseTurn([userPrompt('질문'), asst(tool('speak', { text: '진행', coversReply: false })), toolResult(), asst(tool('speak', { text: '최종 요약' })), toolResult(), asst(text('최종 답변'))]);
  check('mixed speaks: the covering one wins', t.spoke === true);
}
{
  const t = parseTurn([userPrompt('질문'), asst(text('중간 안내'), tool('Grep')), toolResult(), reminder(), asst(text('최종 답변'))]);
  check('injected system-reminder line is not a turn boundary', t.text === '최종 답변' && t.closing === true);
}
{
  const t = parseTurn([userPrompt('질문'), asst(text('이전 턴의 답변')), userPrompt('새 질문'), asst(text('이번 턴 답변'))]);
  check('turn boundary respected (previous turn invisible)', t.text === '이번 턴 답변');
}
{
  const t = parseTurn([userPrompt('질문'), asst(text('최종이지만 도구와 한 몸'), tool('Bash'))]);
  check('text sharing a message with tool_use is not closing', t.closing === false);
}
{
  const t = parseTurn([userPrompt('질문'), asst(text('답변'))]);
  const t2 = parseTurn([toolResult(), asst(text('답변'))]);
  check('sawBoundary reflects whether the typed prompt was reached', t.sawBoundary === true && t2.sawBoundary === false);
}

// ── inline code: short speakable names are read, the rest dropped ──
console.log('\ninline code');
check('short tool name is read', scrubInline('지금까지 새 프로그램, `deploy-tool` 확장, 방화벽 설정') === '지금까지 새 프로그램, deploy-tool 확장, 방화벽 설정');
check('option dashes not voiced', speakableCode('--parallel 2') === 'parallel 2');
check('file name is read', speakableCode('reply-voice.mjs') === 'reply-voice.mjs');
check('Korean token is read', speakableCode('대장') === '대장');
for (const c of ['in_flight=0', 'a.b(c)', 'npm i @vortex-os/base@latest', 'X-Request-Deadline: 1796529208123', 'one two three four', '']) check(`dropped: ${JSON.stringify(c)}`, speakableCode(c) === '');
// A dropped code must not leave a hole: hex ids, URLs and paths get a stand-in that reveals nothing of the value.
check('commit id read as 번호', speakableCode('cfbd50c7') === '번호');
check('full sha read as 번호', speakableCode('0f9186e3a1b2c3d4e5f60718293a4b5c6d7e8f90') === '번호');
check('path read by its last name', speakableCode('/etc/systemd/system/app.service.d/override.conf') === 'override.conf');
check('relative path read by its last name', speakableCode('data/Projects/x.md') === 'x.md');
check('two-segment names are read whole, leading underscore dropped', speakableCode('data/_memory') === 'data memory');
check('owner/repo, dir/ and branch names are read', speakableCode('Incept5-AI/inferd') === 'Incept5-AI inferd'
  && speakableCode('backends/') === 'backends' && speakableCode('backup/pre-merge-20261208-202748') === 'backup pre merge');
check('a long digit-only file name in a deep path reads as 경로',
  speakableCode('/home/agent/codex-reviews/20261208-203339-130323.out.h') === '경로');
check('Windows path read by its last name', speakableCode('C:\\Users\\me\\notes.md') === 'notes.md');
check('an opaque last name is masked, the folder is read', speakableCode('/keys/AbC4dszNGes70HIJK12L6DRx') === 'keys'
  && speakableCode('/a/b/AbC4dszNGes70HIJK12L6DRx') === '경로');
check('URL read as 주소', speakableCode('https://example.com/a?token=AbC4dszNGes70HIJK12L6DRx') === '주소');
check('upper-case word with vowels is read', speakableCode('MEMORY.md') === 'MEMORY.md' && speakableCode('README') === 'README');
check('random capitals still dropped', speakableCode('XQMP') === '');
check('R3-11 digits-only ids of 7+ read as 번호, never their digits', speakableCode('1796529208123') === '번호'
  && speakableCode('0487605') === '번호' && speakableCode('482731') === '');
check('sentence keeps its shape', scrubInline('커밋 `cfbd50c7`로 올렸습니다').replace(/\s+/g, ' ').trim() === '커밋 번호 로 올렸습니다');

// --- PR 22 bot review round 1 reproductions ---
for (const c of ['1/2', '2026/12/08']) check(`R1-1 number slash notation is dropped: ${c}`, speakableCode(c) === '');
check('R1-1 word slash notations read both words', speakableCode('TCP/IP') === 'TCP IP' && speakableCode('and/or') === 'and or');
check('R1-2 Windows path with spaces', speakableCode('C:\\Program Files\\App\\start.exe') === 'start.exe');
check('R1-2 long path has no length cap', speakableCode('/' + 'dir/'.repeat(60) + 'final.md') === 'final.md');
check('R1-3 upper-case hex id', speakableCode('ABC12EF') === '번호' && speakableCode('AbC12eF') === '번호');
// Policy 2026-12-08: names are read, random-looking pieces are masked (the opaque piece itself is never said).
check('S1 an opaque segment is masked, the name beside it is read', speakableCode('AbC4dszNGes70HIJK12L6DRx/leafname') === 'leafname'
  && speakableCode('/AbC4dszNGes70HIJK12L6DRx/leafname') === 'leafname');
for (const c of ['MAVE-ROTA', 'HELLOWORLD', 'KQTMEBZ']) check(`S2 random capitals not read: ${c}`, speakableCode(c) === '');
check('S3 triple-backtick span is a span', !scrubInline('본문 ```https://example.invalid/docs/leafname``` 완료.').includes('leafname'));
for (const c of ['https:example.invalid/docs/leafname', '//example.invalid/docs/leafname', 'example.invalid/docs/leafname'])
  check(`S4 URL variant read as 주소: ${c}`, speakableCode(c) === '주소');
check('S4/S11 x:// reads no part of it', speakableCode('C://Users/me/notes.md') === '경로' && speakableCode('x://host/path/leafname') === '경로');
check('S5 a ~~~ inside a ``` block does not close it',
  !composeSpokenReply(['```', '예제', '~~~', 'qZmvXkRpTs', '```', '안녕.'].join('\n'), 240).includes('qZmvXkRpTs'));
check('S5 a line like ```code``` is an inline span, not a fence',
  composeSpokenReply('```x``` 앞에서 끝.\n\n다음 문단.', 240).includes('다음 문단'));
check('S6 an unclosed span cut by the length cap reads nothing after the backtick',
  !composeSpokenReply('값은 `qZmvXkRpTs ' + 'x'.repeat(25000), 2000).includes('qZmvXkRpTs'));

// --- PR 22 bot review round 2 reproductions ---
check('S8 a fence indented 4 spaces inside a list item still hides its code',
  !composeSpokenReply(['- 단계', '    ~~~', '    AbC4dszNGes70HIJK12L6DRx', '    ~~~', '끝.'].join('\n'), 240).includes('AbC4dszNGes70HIJK12L6DRx'));
check('S8 same with a blank line inside the indented block',
  !composeSpokenReply(['- 단계', '    ```', '', '    AbC4dszNGes70HIJK12L6DRx', '    ```', '끝.'].join('\n'), 240).includes('AbC4dszNGes70HIJK12L6DRx'));
check('S9 a backtick inside a link target does not expose the target',
  !composeSpokenReply('문서는 [설명](https://example.invalid/docs/AbC4dszNGes70HIJK12L6DRx`x) 마지막 문장입니다.', 240).includes('AbC4dszNGes70HIJK12L6DRx'));
check('S6 an unpaired backtick silences the following lines up to a blank line',
  !composeSpokenReply(['값은 `시작', '| stdout', 'AbC4dszNGes70HIJK12L6DRx.', '` 끝.', '', '다음 문단.'].join('\n'), 400).includes('AbC4dszNGes70HIJK12L6DRx'));
check('S6 ...and reading resumes after the blank line',
  composeSpokenReply(['값은 `시작', '| stdout', 'AbC4dszNGes70HIJK12L6DRx.', '', '다음 문단.'].join('\n'), 400).includes('다음 문단'));
check('R2-5 anchored path with a number segment', speakableCode('/var/log/2026/app.log') === 'app.log');
check('R2-5 anchored path with a capitals segment', speakableCode('/etc/TODO') === 'etc TODO');
{
  const t0 = Date.now();
  composeSpokenReply('`'.repeat(23997), 400);
  check('R2-9 a long run of backticks stays fast', Date.now() - t0 < 200);
}

// --- PR 22 bot review round 3 reproductions ---
const SEC = 'OpaqueValue9';
const spoken = (md) => composeSpokenReply(md, 600);
check('S13 a link inside a code span does not shift the pairing',
  !spoken('시작 `[s](fake`) 값은 `' + SEC + '` 끝.').includes(SEC));
check('S14 a ] inside code in the link text does not expose the target',
  !spoken('문서는 [`list[0]`](https://example.invalid/docs/AbC4dszNGes70HIJK12L6DRx) 입니다.').includes('AbC4dszNGes70HIJK12L6DRx'));
check('S15 parentheses inside a link target are counted',
  !spoken('안내 [설명](https://example.invalid/docs/(x)/' + SEC + ') 끝.').includes(SEC)
  && spoken('안내 [설명](https://example.invalid/docs/(x)/' + SEC + ') 끝.').includes('끝'));
check('S16 a deeper fence-shaped line does not close the outer fence',
  !spoken(['예시는 다음과 같습니다.', '```md', '- 단계', '    ```', '    VALUE=' + SEC, '    ```', '```', '끝났습니다.'].join('\n')).includes(SEC)
  && spoken(['예시는 다음과 같습니다.', '```md', '- 단계', '    ```', '    VALUE=' + SEC, '    ```', '```', '끝났습니다.'].join('\n')).includes('끝났습니다'));
check('S17 U+2028 in a fence info string still opens the fence',
  !spoken(['~~~text\u2028example', SEC, '~~~', '마지막.'].join('\n')).includes(SEC));
for (const c of ['example.com./docs/fixture', 'docs.한국/docs/fixture', 'localhost.dev:8080/a/b'])
  check(`S18 host forms read as 주소: ${c}`, speakableCode(c) === '주소');
check('S18 a dot-folder path is still a path', speakableCode('.agent/guides/x.md') === 'x.md');
check('R3-10 a code span may cross lines', spoken('`deploy\ntool` 실행을 완료했습니다.').includes('실행을 완료했습니다'));
check('R3-10 a backtick inside a link target does not drop the next line',
  spoken('설명은 [문서](https://sample.invalid/path`section)입니다.\n정상 문장.').includes('정상 문장'));
{
  const t0 = Date.now();
  spoken('`' + '['.repeat(23950) + '` 끝.');
  spoken('['.repeat(24000));
  spoken('['.repeat(23000) + ']' + '('.repeat(900));
  check('R3-12 many [ stay fast', Date.now() - t0 < 500);
}

// --- PR 22 bot review round 4 reproductions (now parsed by marked) ---
check('S19 an unpaired backtick in a heading does not pair with the next line',
  !spoken('# 표기 `\n값은 `' + SEC + '`. 끝.').includes(SEC) && !spoken('- 값 `\n- 토큰은 `' + SEC + '`').includes(SEC));
check('S20 a backtick pair inside a link target does not resume reading the target',
  !spoken('안내 [설명](https://example.invalid/docs/`x`/' + SEC + ') 끝.').includes(SEC));
check('S21 a link text over 1,000 chars still hides the target',
  !spoken('안내 [설명' + ' '.repeat(1001) + '](https://example.invalid/docs/' + SEC + ') 끝.').includes(SEC)
  && !spoken('안내 [' + '가'.repeat(1001) + '](https://example.invalid/docs/' + SEC + ') 끝.').includes(SEC));
check('S24 a tab-indented or U+2028-trailed fence-shaped line does not close the block early',
  !spoken(['~~~md', '\t~~~', 'VALUE=' + SEC, '~~~', '끝.'].join('\n')).includes(SEC)
  && !spoken(['~~~md', '~~~\u2028', 'VALUE=' + SEC, '~~~', '끝.'].join('\n')).includes(SEC));
check('S25 a fence inside a quote or right after a list marker hides its code',
  !spoken(['> ~~~text', '> VALUE=' + SEC, '> ~~~', '', '끝.'].join('\n')).includes(SEC)
  && !spoken(['- ~~~text', '  VALUE=' + SEC, '  ~~~', '', '끝.'].join('\n')).includes(SEC));
check('S26 angle-bracket targets and titles with ) are never read',
  !spoken('안내 [설명](<https://example.invalid/docs)/' + SEC + '>) 끝.').includes(SEC)
  && !spoken('안내 [설명](https://example.invalid/ "note ) ' + SEC + '") 끝.').includes(SEC));
check('S27 an escaped backtick does not open a span',
  !spoken('앞 \\` 그리고 `' + SEC + '` 끝.').includes(SEC) && spoken('앞 \\` 그리고 `' + SEC + '` 끝.').includes('앞'));
check('S28 a reference definition is not read',
  !spoken('[설명][ref]\n\n[ref]: https://example.invalid/docs/' + SEC).includes(SEC));
check('R4-14 a line whose code is gone is not mistaken for a title or a table row',
  spoken('앞입니다.\n\n`in_flight=0` **완료했습니까?**').includes('완료했습니까'));
check('R4-15 SHA-256 and long digit ids read as 번호', speakableCode('a'.repeat(63) + '1') === '번호' && speakableCode('1'.repeat(41)) === '번호');
check('an auto link reads as 주소, not the URL', spoken('주소는 https://example.com/' + SEC + ' 입니다.').includes('주소') === true
  && !spoken('주소는 <https://example.com/' + SEC + '> 입니다.').includes(SEC));
check('over the length cap, the reply is cut at a blank line, never inside a span',
  !spoken('앞.\n\n값은 `' + SEC + ' ' + 'x'.repeat(25000) + '`').includes(SEC));
{
  const t0 = Date.now();
  spoken('시작 `' + ' '.repeat(23970) + 'token` 끝.');
  check('R4-13 a long run of spaces in a code span stays fast', Date.now() - t0 < 500);
}
{
  // Review round 5 (GB10 reviewer): marked slows down sharply on many unclosed link openers.
  const t0 = Date.now();
  for (const md of ['[a]('.repeat(6000), '![a]('.repeat(4800), '[a]('.repeat(400) + ' 문장.', '값 [a](`v`\n'.repeat(2900)]) spoken(md);
  check('R5 many unclosed link openers stay fast', Date.now() - t0 < 1500);
  check('R5 a reply with a few hundred links is still read',
    spoken('안내입니다. ' + Array.from({ length: 300 }, (_, i) => `[문서${i}](https://example.invalid/${i})`).join(' ')).includes('안내입니다'));
}

// --- PR 22 bot review round 5 reproductions ---
check('S29 image alt text resolves its code and links',
  !spoken('![Figure `OpaqueValue9`](u) 끝.').includes('OpaqueValue9') && spoken('![Figure `OpaqueValue9`](u) 끝.').includes('Figure')
  && !spoken('![a [b](https://x.invalid/OpaqueValue9)](u) 끝.').includes('OpaqueValue9'));
check('S30 hex fragments inside paths and UUIDs are masked',
  !spoken('Inspect `/tmp/cafebabe12` later.').includes('cafebabe12')
  && !/e89b|42d3|a456/.test(spoken('Request ID is `123e4567-e89b-42d3-a456-426614174000`.')));
check('S31 a long word with a digit tail is not read whole',
  !spoken('Value is `Qvsobcarlxozlbixelkfvixricprz42`. Done.').includes('Qvsobcarlxozlbixelkfvixricprz42')
  && !spoken('Value is `/opt/x/Qvsobcarlxozlbixelkfvixricprz42`. Done.').includes('Qvsobcarlxozlbixelkfvixricprz42'));
check('S32 inline <pre>/<code>/<kbd> bodies are not read',
  !spoken('Summary. <pre>BUILD_MODE=example</pre> Done.').includes('BUILD_MODE')
  && !spoken('값은 <code>OpaqueValue9</code> 입니다.').includes('OpaqueValue9')
  && spoken('Summary. <pre>BUILD_MODE=example</pre> Done.').includes('Done'));
check('S33 a leading indented code block in a transcript stays code', (() => {
  const line = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '    BUILD_MODE=example\n\nDone.' }] } });
  const turn = parseTurn([line]);
  return !composeSpokenReply(turn.text, 400).includes('BUILD_MODE');
})());
check('R5-16 bold list items read as text, not titles',
  spoken('- **Backup failed.**\n- **Migration stopped.**').includes('Backup failed'));
check('R5-16 a bold title with the colon outside is a title',
  spoken('앞입니다.\n\n**Deployment**:\nThe server restarted.').includes('Deployment'));
check('R5-16 a bold title with code inside is a title', parseBlocks('**`config` 수정**\n\n본문.')[0].type === 'heading');
check('R5-17 a link whose text is a file name reads the name', spoken('See [package.json](./package.json) for settings.').includes('package.json'));
check('R5-18 CRLF or space-only blank lines still allow the cap cut',
  spoken('Summary.\r\n\r\n' + '이 문장은 길게 이어집니다. '.repeat(1800)).includes('Summary')
  && spoken('Summary.\n  \n' + '이 문장은 길게 이어집니다. '.repeat(1800)).includes('Summary'));
check('R5-19 checked and unchecked boxes read differently',
  spoken('상태.\n\n- [x] Installed.\n- [ ] Deployed.') !== spoken('상태.\n\n- [ ] Installed.\n- [x] Deployed.'));

// --- PR 22 bot review round 6 reproductions ---
check('S30 a hex fragment is masked even when the whole name looks like a name',
  !spoken('Inspect `/tmp/run-e89b.csv` later.').includes('e89b') && speakableCode('a1b2-c3d4-e5f6-a7b8') === ''
  && !spoken('`/tmp/a1b2-c3d4-e5f6-a7b8.log`에 있습니다.').includes('a1b2'));
check('S32 an inner code tag does not end the outer silence; ">" in an attribute does not hide the tag',
  !spoken('Before <code>outer <kbd>inner</kbd> code sample</code> after.').includes('code sample')
  && !spoken('값 <code title="A>B">code sample</code> 끝.').includes('code sample'));
check('R6-22 a link text starting with "Word:" is read, not turned into 주소',
  spoken('[Status: Backup failed](https://example.invalid). Restore from disk.').includes('Backup failed'));
check('R6-16 a bold line holding only code is still a title',
  parseBlocks('Summary.\n\n**`config`**\n\nBackup failed.').some((b) => b.type === 'heading'));
{
  const t0 = Date.now();
  const line = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '끝.' + ' '.repeat(100000) }] } });
  parseTurn([line]);
  check('R6-23 a long run of trailing spaces is trimmed fast', Date.now() - t0 < 300);
}

// --- PR 22 bot review round 7 reproductions ---
check('S39 a ~~~ fence swallowed into a list item is not read',
  !spoken('- Intro.\n> ~~~\n> VALUE=qZmvXkRpTs9 ~~~\n\nDone.').includes('qZmvXkRpTs9'));
check('S39 a strikethrough ~~ is not mistaken for a fence', spoken('이것은 ~~지운 말~~ 입니다. 끝.').includes('끝'));
check('S40 a definition line with a trailing tab is not read',
  !spoken('Read [docs].\n\n[docs]: /downloads/qZmvXkRpTs9\t\n\nDone.').includes('qZmvXkRpTs9'));
check('S41 a wrapped <pre> split by blank lines stays silent across blocks',
  !spoken('<figure><pre>\n\nVALUE=qZmvXkRpTs9\n\n</pre></figure>\n\nDone.').includes('qZmvXkRpTs9')
  && spoken('<figure><pre>\n\nVALUE=qZmvXkRpTs9\n\n</pre></figure>\n\nDone.').includes('Done'));
for (const tag of ['script', 'style', 'textarea', 'template', 'noscript'])
  check(`S42 inline <${tag}> body is not read`, !spoken(`Before <${tag}>{"v":"qZmvXkRpTs9"}</${tag}> after.`).includes('qZmvXkRpTs9'));
check('S43 a UUID with letters-only groups reads as 번호',
  speakableCode('123e4567-eabc-42d3-beef-426614174000') === '번호'
  && !/eabc|beef/.test(spoken('Request ID is `123e4567-eabc-42d3-beef-426614174000`. Done.'))
  && !/eabc|beef/.test(spoken('`/tmp/123e4567-eabc-42d3-beef-426614174000.log` 확인.')));

// --- round 7 rebuttal check (Codex): ordinary replies must not lose text ---
check('R7c decorative tildes in Korean prose do not cut the sentence', spoken('좋아요~~~ 다음 단계로 넘어가세요.').includes('다음 단계로'));
check('R7c a bracketed label with a sentence is prose, not a definition', spoken('안내.\n\n- [Note]: Please restart the app.').includes('restart'));
check('R7c a tag name inside an html comment does not silence the reply',
  spoken('<!-- Wrap the example in <pre> -->\n\n**Deployment complete**\n\n본문입니다.').includes('Deployment complete'));
check('R7c a heading right after an unclosed fence in a quote is kept',
  parseBlocks('앞입니다.\n\n> ```sh\necho hello\n## Next steps').some((b) => b.type === 'heading' && b.text === 'Next steps'));

// Opaque values in every code form must never be voiced, not even in part.
{
  let seed = 20261208;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = (s) => s[Math.floor(rnd() * s.length)];
  const U = 'ABCDEFGHJKLMNPQRSTUVWXYZ', L = 'abcdefghijkmnopqrstuvwxyz', D = '23456789';
  let shown = 0;
  for (let k = 0; k < 3000; k++) {
    const n = 10 + Math.floor(rnd() * 20);
    let sec = pick(U) + pick(L) + pick(D);
    while (sec.length < n) sec += pick(U + L + D);
    const forms = ['`' + sec + '`', '``' + sec + '``', '```' + sec + '```', '`/home/' + sec + '/a.md`', '`' + sec + '/leafname`',
      '`https://h.example/' + sec + '`', '`//h.example/' + sec + '`', '`C:\\x\\' + sec + '\\y.md`', '`' + sec + ' tail',
      '[링크](https://h.example/' + sec + '`x)', '`x://h/' + sec + '/leafname`',
      '\n- 단계\n    ~~~\n    ' + sec + '\n    ~~~\n', '`열림\n| ' + sec + '\n' + sec + '.',
      '[`a[0]`](https://h.example/(x)/' + sec + ')', '`[s](a`) 값 `' + sec + '`',
      '[설명](<https://h.example/a)/' + sec + '>)', '\n> ~~~\n> ' + sec + '\n> ~~~\n', '\n[r]: https://h.example/' + sec + '\n'];
    for (const f of forms) {
      const out = composeSpokenReply('결과는 ' + f + ' 입니다.', 400);
      if (out.includes(sec) || out.includes(sec.slice(0, 8))) shown++;
    }
  }
  check('fuzz: 54,000 opaque code forms, none voiced even in part', shown === 0);
}
check('33+ chars dropped', speakableCode('a'.repeat(33)) === '');
check('dropped code leaves no double space', scrubInline('값은 `in_flight=0` 입니다') === '값은 입니다');
check('path code is read by its names', scrubInline('경로는 `/etc/x.conf` 입니다') === '경로는 etc x.conf 입니다');
for (const c of ['AbC4dszNGes70HIJK12L6DRx', 'abcdefghijklmnopq', 'xK9mQ2wErT7y', 'token AbCdEf1234Gh']) check(`random-looking dropped: ${c}`, speakableCode(c) === '');
check('underscores read as spaces, not glued', scrubInline('`my_var` and `build_cache.json`') === 'my var and build cache.json');
check('trailing period does not end the sentence', speakableCode('www.example.com.') === 'www.example.com');
check('a long option name is read by its words', speakableCode('--experimental-network-inspection') === 'experimental network inspection');
check('name with short number still read', speakableCode('node-24') === 'node-24' && speakableCode('gb10-busy'.replace('gb10','x64')) === 'x64-busy');
check('hex-looking value is read as 번호, never its digits', speakableCode('2f7a9c4e8b1d6a3') === '번호');
for (const c of ['482731', 'Ab3cD4eF-Gh5iJ6kL', '8q3mn7v5한2r9kx4p6', '2.1.337', '2+2', 'abcdefghijklmnopq', 'A7K3-XQMP', 'qZmvXkRpTs', 'PIN 0427', 'HTTP']) check(`not name-shaped, dropped: ${c}`, speakableCode(c) === '');
check('version with a letter is read', speakableCode('v2.1.337') === 'v2.1.337');
check('short lower-case mix command read', speakableCode('7z') === '7z' && speakableCode('GPU') === 'GPU');
check('double-backtick code gets the same allow-list', scrubInline('코드는 ``482731`` 입니다') === '코드는 입니다' && scrubInline('예제 ``prefix `qZmvXkRpTs` suffix`` 끝') === '예제 끝');
check('underscore then period does not end the sentence', speakableCode('release._backup') === 'release backup' && composeSpokenReply('`release._backup` 파일을 보관했습니다. 다음 문장.', 400).startsWith('release backup 파일을'));
check('dot run before underscore does not end the sentence', speakableCode('archive.._v2.zip') === 'archive v2.zip' && composeSpokenReply('`archive.._v2.zip` 파일을 보관했습니다. 다음.', 400).startsWith('archive v2.zip 파일을'));
check('composed reply keeps the name', composeSpokenReply('새 프로그램과 `deploy-tool` 확장을 만들었습니다.', 400).includes("deploy-tool"));

// ── key/token masking happens on the plain text, before clipping (PR #33 r1) ──
{
  const html = composeSpokenReply('<!--HiddenMarker123456789 검증용 암호는 예시암호입니다. -->\n\n정상 문단입니다.', 240);
  check('masking never breaks an HTML comment open (hidden body stays unread)', !html.includes('예시암호') && html.includes('정상 문단'), html);
  const bold = composeSpokenReply('가'.repeat(66) + ' 키 AbCd1234**EfGh5678IjKl9012** 입니다.', 120);
  check('a key split by **bold** markup is masked as one', !/AbCd|EfGh|IjKl/.test(bold), bold);
  const clip = composeSpokenReply('가 '.repeat(58) + 'sk-test-ABCDEFGHIJKLMNOPQRSTUVXYZ 입니다.', 120);
  check('clipping can never leave a key head readable', !/sk-test|ABCDEFG/.test(clip), clip);
  const plainKey = composeSpokenReply('Please validate sk-test-AbCdEf1234567890ABCDEF.', 240);
  check('a plain-text key is read as [가림]', plainKey.includes('[가림]') && !plainKey.includes('AbCdEf'), plainKey);
  const codeKey = composeSpokenReply('키는 `alpha_beta12_gamma99` 입니다.', 240);
  check('a key inside inline code is masked before the code rewrite splits it', !/alpha|beta|gamma/.test(codeKey) && codeKey.includes('[가림]'), codeKey);
  const wide = composeSpokenReply('키는 ＡｂＣｄＥｆＧｈＩｊＫｌＭｎＯｐＱｒＳ１ 입니다.', 240);
  check('a full-width key is folded (NFKC) and masked', !/[Ａ-ｚ]|AbCd/.test(wide) && wide.includes('[가림]'), wide);
  const name = composeSpokenReply('Use `get-computer-use-status` next.', 240);
  check('a long readable code name is still read', name.includes('get-computer-use-status'), name);
}

console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
