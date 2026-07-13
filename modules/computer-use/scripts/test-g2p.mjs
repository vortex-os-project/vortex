#!/usr/bin/env node
// Unit tests for g2p-hangul.mjs (automatic English→Hangul transliteration).
// Run: npm run test:g2p  (or: node scripts/test-g2p.mjs). No network / dictionary file needed.
import { phonesToHangul, transliterateLatin, spellLetters } from './g2p-hangul.mjs';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };

// Inline mini-dictionary (real CMUdict pronunciations) so tests run without the fetched file.
const DICT = {
  commit: 'K AH0 M IH1 T', test: 'T EH1 S T', hook: 'HH UH1 K', node: 'N OW1 D', push: 'P UH1 SH',
  claude: 'K L AO1 D', git: 'G IH1 T', computer: 'K AH0 M P Y UW1 T ER0', server: 'S ER1 V ER0',
  update: 'AH0 P D EY1 T', file: 'F AY1 L', string: 'S T R IH1 NG', data: 'D EY1 T AH0',
  branch: 'B R AE1 N CH', vortex: 'V AO1 R T EH0 K S', reply: 'R IH0 P L AY1', voice: 'V OY1 S',
  show: 'SH OW1', shell: 'SH EH1 L', it: 'IH1 T', us: 'AH1 S', "can't": 'K AE1 N T',
};
const lookup = (w) => (DICT[w] ? DICT[w].split(' ') : null);
const g2p = (w) => phonesToHangul(DICT[w].split(' '));

console.log('=== phonesToHangul (known words) ===');
check('commit → 커밋', g2p('commit') === '커밋', g2p('commit'));
check('test → 테스트', g2p('test') === '테스트', g2p('test'));
check('hook → 훅', g2p('hook') === '훅', g2p('hook'));
check('node → 노드', g2p('node') === '노드', g2p('node'));
check('push → 푸시', g2p('push') === '푸시', g2p('push'));
check('claude → 클로드', g2p('claude') === '클로드', g2p('claude'));
check('git → 깃', g2p('git') === '깃', g2p('git'));
check('computer → 컴퓨터', g2p('computer') === '컴퓨터', g2p('computer'));
check('server → 서버', g2p('server') === '서버', g2p('server'));
check('update → 업데이트', g2p('update') === '업데이트', g2p('update'));
check('file → 파일', g2p('file') === '파일', g2p('file'));
check('string → 스트링', g2p('string') === '스트링', g2p('string'));
check('data → 데이터', g2p('data') === '데이터', g2p('data'));
check('branch → 브랜치', g2p('branch') === '브랜치', g2p('branch'));
check('vortex → 보텍스', g2p('vortex') === '보텍스', g2p('vortex'));

check('show → 쇼 (SH y-shift)', g2p('show') === '쇼', g2p('show'));
check('shell → 셸 (SH y-shift)', g2p('shell') === '셸', g2p('shell'));

console.log('=== letter names / acronyms ===');
check('MCP → 엠시피', spellLetters('MCP') === '엠시피');
check('API → 에이피아이', spellLetters('API') === '에이피아이');
{
  const t = transliterateLatin('IT 부서와 US 지사', lookup);
  check('all-caps acronym beats the lowercase dictionary word', t === '아이티 부서와 유에스 지사', t);
}
{
  const t = transliterateLatin("can't 처리와 Codex's 판정", lookup);
  check("contraction looked up whole; possessive miss left intact", t === '캔트 처리와 Codex\'s 판정', t);
}

console.log('=== transliterateLatin (token routing) ===');
{
  const t = transliterateLatin('오늘 commit 두 건과 MCP 설정', lookup);
  check('dict word converted in place', t.includes('커밋'), t);
  check('all-caps acronym spelled', t.includes('엠시피'), t);
}
{
  const t = transliterateLatin('replyVoice 항목', lookup);
  check('camelCase split then converted', t === '리플라이 보이스 항목', t);
}
{
  const t = transliterateLatin('unknownword 하나', lookup);
  check('unknown long word left as-is', t === 'unknownword 하나', t);
}
{
  const t = transliterateLatin('npm 설치', lookup);
  check('vowelless lowercase abbreviation spelled by letters', t === '엔피엠 설치', t);
}
{
  const t = transliterateLatin('go 명령과 no 표시', null);
  check('short vowel-bearing words are NOT spelled out (absent dict)', t === 'go 명령과 no 표시', t);
}
{
  const t = transliterateLatin('한글만 있는 문장입니다.', lookup);
  check('no Latin → unchanged', t === '한글만 있는 문장입니다.');
}

console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
