// Unit tests for the pure parts of mac-backend.mjs (runs on any OS — no osascript/screencapture needed).
//   node scripts/test-mac-backend.mjs
import { dockStrips, bmpSignature, sigDiffPct, checkDenyRect, checkDenyTarget, resolveTarget, clampRect, virtualScreen, canonicalProc, parseVoiceList, chooseVoice, neutralizeSpeechCommands, ci } from './mac-backend.mjs';

let pass = 0, fail = 0;
const ok = (cond, name, got) => { if (cond) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}${got !== undefined ? ` (got ${JSON.stringify(got)})` : ''}`); } };
const throws = (fn, re, name) => { try { fn(); ok(false, name, 'no throw'); } catch (e) { ok(re.test(e.message), name, e.message); } };

// ── BMP signature ──
function makeBmp(w, h, bpp, px, topDown = false) {
  const bytes = bpp / 8, stride = Math.ceil((w * bytes) / 4) * 4, size = 54 + stride * h;
  const b = Buffer.alloc(size);
  b.write('BM', 0, 'latin1'); b.writeUInt32LE(size, 2); b.writeUInt32LE(54, 10); b.writeUInt32LE(40, 14);
  b.writeInt32LE(w, 18); b.writeInt32LE(topDown ? -h : h, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(bpp, 28); b.writeUInt32LE(0, 30);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [r, g, bl] = px(x, y); const row = 54 + (topDown ? y : h - 1 - y) * stride; const i = row + x * bytes;
    b[i] = bl; b[i + 1] = g; b[i + 2] = r; if (bytes === 4) b[i + 3] = 255;
  }
  return b;
}
console.log('== bmpSignature / sigDiffPct ==');
{
  const white = bmpSignature(makeBmp(32, 32, 24, () => [255, 255, 255]));
  const black = bmpSignature(makeBmp(32, 32, 32, () => [0, 0, 0]));
  ok(white.length === 1024 && white.every((v) => v === 255), 'white 24-bit → all 255', white[0]);
  ok(black.every((v) => v === 0), 'black 32-bit → all 0');
  ok(sigDiffPct(white, black) === 100, 'white vs black = 100%', sigDiffPct(white, black));
  ok(sigDiffPct(white, white) === 0, 'identical = 0%');
  ok(sigDiffPct(null, white) === 100, 'missing previous = 100%');
  // orientation: top row red in a bottom-up file must land in sig row 0
  const bu = bmpSignature(makeBmp(4, 2, 24, (x, y) => (y === 0 ? [255, 0, 0] : [0, 0, 0])), 0);
  const td = bmpSignature(makeBmp(4, 2, 24, (x, y) => (y === 0 ? [255, 0, 0] : [0, 0, 0]), true), 0);
  ok(bu[0] === 76 && bu[4] === 0, 'bottom-up row order', [...bu]);
  ok(td[0] === 76 && td[4] === 0, 'top-down row order', [...td]);
  // odd width → row padding handled
  const odd = bmpSignature(makeBmp(3, 3, 24, (x) => (x === 2 ? [0, 255, 0] : [0, 0, 0])), 0);
  ok(odd[2] === 150 && odd[5] === 150 && odd[8] === 150 && odd[0] === 0, 'stride padding (w=3)', [...odd]);
  throws(() => bmpSignature(Buffer.from('nope')), /not a BMP/, 'rejects non-BMP');
  throws(() => bmpSignature(makeBmp(16, 16, 24, () => [0, 0, 0])), /unexpected BMP size/, 'rejects wrong dimensions');
  const tr = makeBmp(32, 32, 24, () => [1, 2, 3]); throws(() => bmpSignature(tr.subarray(0, tr.length - 10)), /truncated/, 'rejects truncated pixels');
  // BI_BITFIELDS V5 top-down, as sips writes it: masks honoured (here a swapped layout R=ff G=ff00 B=ff0000)
  const v5 = (w, h, px, masks) => { const off = 138, b = Buffer.alloc(off + w * h * 4); b.write('BM', 0, 'latin1'); b.writeUInt32LE(b.length, 2); b.writeUInt32LE(off, 10);
    b.writeUInt32LE(124, 14); b.writeInt32LE(w, 18); b.writeInt32LE(-h, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(32, 28); b.writeUInt32LE(3, 30);
    b.writeUInt32LE(masks[0], 54); b.writeUInt32LE(masks[1], 58); b.writeUInt32LE(masks[2], 62);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const [r, g, bl] = px(x, y); const sh = (m) => { let s2 = 0; while (((m >>> s2) & 1) === 0) s2++; return s2; };
      b.writeUInt32LE(((r << sh(masks[0])) | (g << sh(masks[1])) | (bl << sh(masks[2]))) >>> 0, off + (y * w + x) * 4); } return b; };
  const std = bmpSignature(v5(32, 32, (x, y) => (y === 0 ? [255, 0, 0] : [0, 0, 255]), [0xff0000, 0xff00, 0xff]));
  const swp = bmpSignature(v5(32, 32, (x, y) => (y === 0 ? [255, 0, 0] : [0, 0, 255]), [0xff, 0xff00, 0xff0000]));
  ok(std[0] === 76 && std[32] === 28, 'BI_BITFIELDS standard masks (red row 0, blue below)', [std[0], std[32]]);
  ok(swp[0] === 76 && swp[32] === 28, 'BI_BITFIELDS swapped masks decode the same', [swp[0], swp[32]]);
  const bad = v5(32, 32, () => [0, 0, 0], [0xff0000, 0xff00, 0xff]); bad.writeUInt32LE(0xf0f0, 58); throws(() => bmpSignature(bad), /non-contiguous/, 'rejects non-contiguous mask');
  const full = v5(32, 32, () => [0, 0, 0], [0xff0000, 0xff00, 0xff]); full.writeUInt32LE(0xffffffff, 54); throws(() => bmpSignature(full), /unsupported BMP channel mask/, 'all-ones mask rejected (no hang)');
  const z = makeBmp(32, 32, 24, () => [0, 0, 0]); z.writeUInt32LE(0, 10); throws(() => bmpSignature(z), /truncated/, 'pixel offset inside the header rejected');
  const hv = v5(32, 32, () => [0, 0, 0], [0xff0000, 0xff00, 0xff]); hv.writeUInt32LE(54, 10); throws(() => bmpSignature(hv), /truncated/, 'V5: pixel offset inside the 124-byte header rejected');
}

// ── denylist ──
console.log('== denylist ==');
const win = (o) => ({ pid: 1, owner: 'App', title: 'Doc', layer: 0, alpha: 1, x: 0, y: 0, w: 100, h: 100, bundle: 'com.example.app', exe: '/Applications/App.app/Contents/MacOS/App', ...o });
const none = { titles: [], procs: [] };
ok(checkDenyRect({ x: 0, y: 0, w: 10, h: 10 }, [win({ title: 'Bank' })], none) === null, 'no rules → null');
ok(checkDenyRect({ x: 0, y: 0, w: 10, h: 10 }, [win({ title: 'My Bank' })], { titles: ['bank'], procs: [] })?.match === 'bank', 'title match (case-insensitive)');
ok(checkDenyRect({ x: 200, y: 200, w: 10, h: 10 }, [win({ title: 'My Bank' })], { titles: ['bank'], procs: [] }) === null, 'non-overlapping window ignored');
ok(checkDenyRect({ x: 100, y: 0, w: 10, h: 10 }, [win({ title: 'My Bank' })], { titles: ['bank'], procs: [] }) === null, 'edge-touching is not overlap');
ok(/fail-closed/.test(checkDenyRect({ x: 0, y: 0, w: 10, h: 10 }, [win({ title: null })], { titles: ['bank'], procs: [] })?.reason || ''), 'title unavailable + title rule → fail-closed');
ok(checkDenyRect({ x: 0, y: 0, w: 10, h: 10 }, [win({ title: '' })], { titles: ['bank'], procs: [] }) === null, 'empty title is "no title", not unverifiable');
ok(checkDenyRect({ x: 0, y: 0, w: 10, h: 10 }, [win({ title: null, owner: 'KeePassXC' })], { titles: [], procs: ['keepass'] })?.match === 'keepass', 'proc rule works without titles');
ok(checkDenyRect({ x: 0, y: 0, w: 10, h: 10 }, [win({ owner: 'X', exe: '/opt/secret/bin/x' })], { titles: [], procs: ['/opt/secret'] })?.reason === 'denylisted process path in capture region', 'proc path match');
ok(/fail-closed/.test(checkDenyRect({ x: 0, y: 0, w: 10, h: 10 }, [win({ owner: '', exe: null })], { titles: [], procs: ['x'] })?.reason || ''), 'unresolvable process → fail-closed');
ok(/enumeration failed/.test(checkDenyRect({ x: 0, y: 0, w: 1, h: 1 }, null, { titles: ['a'], procs: [] })?.reason || ''), 'no window list → fail-closed');
ok(checkDenyRect({ x: 0, y: 0, w: 10, h: 10 }, [win({ title: 'Bank', layer: 3 })], { titles: ['bank'], procs: [] })?.match === 'bank', 'floating panel (layer 3) is checked too');
ok(checkDenyRect({ x: 0, y: 0, w: 10, h: 10 }, [win({ title: 'Bank', alpha: 0 })], { titles: ['bank'], procs: [] }) === null, 'fully transparent window ignored');
ok(/unresolvable/.test(checkDenyRect({ x: 0, y: 0, w: 10, h: 10 }, [win({ owner: 'Helper', exe: null })], { titles: [], procs: ['/opt/x'] })?.reason || ''), 'owner known but exe unknown + proc rule → fail-closed');
ok(checkDenyRect({ x: 0, y: 0, w: 10, h: 10 }, [win({ owner: 'Safari', bundle: 'com.apple.Safari' })], { titles: [], procs: ['com.apple.safari'] })?.match === 'com.apple.safari', 'bundle-id rule blocks pixels too');
const fApp = { name: 'A', bundle: 'b.c', exe: '/x/A', pid: 1 };
ok(/unavailable/.test(checkDenyTarget(fApp, [win({ title: null })], { titles: ['x'], procs: [] })?.reason || ''), 'target: unknown title + title rule → fail-closed');
ok(/unavailable/.test(checkDenyTarget(fApp, [], { titles: ['x'], procs: [] })?.reason || ''), 'target: no windows + title rule → fail-closed');
ok(checkDenyTarget(fApp, [win({ title: 'Main' }), win({ title: 'Secret Vault', layer: 8 })], { titles: ['vault'], procs: [] })?.match === 'vault', 'target: any window of the front app (panel) blocks');
ok(checkDenyTarget({ name: '1Password', bundle: 'com.1password.1password', exe: '/A/1Password' }, [], { titles: [], procs: ['1password'] })?.match === '1password', 'target: proc match');
ok(/unresolvable/.test(checkDenyTarget({ name: 'A', bundle: 'b', exe: null }, [], { titles: [], procs: ['zz'] })?.reason || ''), 'target: exe unknown + proc rule → fail-closed');
ok(/unavailable/.test(checkDenyTarget(null, [], { titles: [], procs: ['zz'] })?.reason || ''), 'target: no front app → fail-closed');
ok(checkDenyTarget(fApp, [win({ title: 'x' })], none) === null, 'target: no rules → null');
ok(ci('ΟΔΟΣ', 'οδος') && ci('Οδός', 'ΟΔΌΣ'), 'case fold works both ways (sigma)');
ok(ci('Cafe\u0301 menu', 'café') && ci('한글 문서', '한글'), 'NFC: decomposed accents match the composed rule');
{
  const scr = [{ x: 0, y: 0, w: 1512, h: 982 }];
  const strips = dockStrips(scr, { orientation: 'bottom' });
  ok(strips.length === 1 && strips[0].y === 822 && strips[0].h === 160, 'dock band at the bottom by default', strips);
  ok(dockStrips(scr, { orientation: 'left' })[0].w === 160 && dockStrips(scr, { orientation: 'left' })[0].x === 0, 'dock band on the left');
  ok(dockStrips(scr, { minimizeToApp: true }).length === 1, 'band kept even with minimize-into-app-icon (older thumbnails persist)');
  const off = [{ pid: 7, owner: 'Vault', title: 'Secrets', bundle: 'com.x.vault', exe: '/Applications/Vault.app/Contents/MacOS/Vault' }];
  const ctx = { offscreen: off, dockStrips: strips };
  ok(/off-screen/.test(checkDenyRect({ x: 0, y: 900, w: 200, h: 50 }, [], { titles: [], procs: ['vault'] }, undefined, ctx)?.reason || ''), 'minimized denied app blocks a grab over the Dock band');
  ok(checkDenyRect({ x: 0, y: 100, w: 200, h: 50 }, [], { titles: [], procs: ['vault'] }, undefined, ctx) === null, 'grab away from the Dock band unaffected');
  ok(/off-screen/.test(checkDenyRect({ x: 0, y: 900, w: 200, h: 50 }, [], { titles: ['secret'], procs: [] }, undefined, ctx)?.reason || ''), 'title rule also covers an off-screen window');
  ok(checkDenyRect({ x: 0, y: 900, w: 200, h: 50 }, [], { titles: [], procs: ['other'] }, undefined, ctx) === null, 'unrelated off-screen app does not block');
}
{
  const mir = [{ index: 1, x: 0, y: 0, w: 1920, h: 1080, scale: 1 }, { index: 2, x: 0, y: 0, w: 1920, h: 1080, scale: 1 }, { index: 3, x: 1920, y: -200, w: 1920, h: 1080, scale: 1 }];
  throws(() => clampRect({ x: 1800, y: -100, w: 240, h: 200 }, mir, 4e7), /gap between displays/, 'mirrored displays are not double-counted');
}
{
  const mb = { pid: 9, owner: 'Window Server', title: 'Menubar', layer: 24, alpha: 1, x: 0, y: 0, w: 1512, h: 33, bundle: null, exe: '/System/WindowServer' };
  const dlp = { titles: [], procs: ['vault'] };
  ok(checkDenyRect({ x: 0, y: 0, w: 50, h: 20 }, [mb], dlp, { name: 'Vault', bundle: 'com.x.vault', exe: '/Applications/Vault.app/Contents/MacOS/Vault' })?.reason === 'menu bar shows a denylisted frontmost app', 'menu bar inherits the frontmost app denial');
  ok(checkDenyRect({ x: 0, y: 0, w: 50, h: 20 }, [mb], dlp, { name: 'Notes', bundle: 'com.apple.Notes', exe: '/System/Applications/Notes.app/Contents/MacOS/Notes' }) === null, 'menu bar with an allowed frontmost app passes');
  ok(checkDenyRect({ x: 0, y: 100, w: 50, h: 20 }, [mb], dlp, { name: 'Vault', bundle: 'com.x.vault', exe: '/Applications/Vault.app/Contents/MacOS/Vault' }) === null, 'rect below the menu bar unaffected');
}
ok(/unresolvable/.test(checkDenyRect({ x: 0, y: 0, w: 10, h: 10 }, [win({ owner: 'Vault', exe: './Vault' })], { titles: [], procs: ['/opt/private'] })?.reason || ''), 'relative exe path (argv[0]) → fail-closed');
ok(/bundle id/.test(checkDenyRect({ x: 0, y: 0, w: 10, h: 10 }, [win({ owner: 'Safari', bundle: null, exe: '/Applications/Safari.app/Contents/MacOS/Safari' })], { titles: [], procs: ['com.apple.safari'] })?.reason || ''), 'app exe with unreadable bundle id → fail-closed');
ok(checkDenyRect({ x: 0, y: 0, w: 10, h: 10 }, [win({ owner: 'helperd', bundle: null, exe: '/usr/libexec/helperd' })], { titles: [], procs: ['zzz'] }) === null, 'non-app daemon without bundle id is fine');
ok(/bundle id/.test(checkDenyRect({ x: 0, y: 0, w: 10, h: 10 }, [win({ owner: 'Vault', bundle: null, exe: '/Applications/Vault.APP/Contents/MacOS/Vault' })], { titles: [], procs: ['zz'] })?.reason || ''), '.APP (case) with unreadable bundle id → fail-closed');

// ── targets / clamp ──
console.log('== resolveTarget / clampRect ==');
const st = { screens: [{ index: 1, x: 0, y: 0, w: 1512, h: 982, name: 'Built-in' }, { index: 2, x: 1512, y: -200, w: 1920, h: 1080, name: 'Ext' }],
  cursor: { x: 700, y: 500 }, windows: [win({ title: 'Report.pdf', x: 10, y: 40, w: 800, h: 600 }), win({ title: 'Report.pdf — Copy', x: 20, y: 50, w: 300, h: 200 })] };
const vs = virtualScreen(st.screens);
st.screens.forEach((x) => { x.scale = 2; });
ok(vs.x === 0 && vs.y === -200 && vs.w === 3432 && vs.h === 1182, 'virtual screen union', vs);
ok(resolveTarget(st, {}).target === 'cursor' && resolveTarget(st, {}).x === 400, 'cursor box centred', resolveTarget(st, {}));
ok(resolveTarget(st, { region: '1,2,3,4' }).w === 3, 'region parse');
throws(() => resolveTarget(st, { region: '1,2' }), /x,y,w,h/, 'bad region rejected');
ok(resolveTarget(st, { monitor: '2' }).monDevice === 'Ext', 'monitor index');
ok(resolveTarget(st, { monitor: 'primary' }).monDevice === 'Built-in', 'monitor primary');
throws(() => resolveTarget(st, { monitor: '3' }), /out of range/, 'monitor out of range');
ok(resolveTarget(st, { window: 'Report.pdf' }).w === 800, 'window exact match preferred');
throws(() => resolveTarget(st, { window: 'report' }, none), /multiple windows/, 'ambiguous window rejected');
{
  const dl = { titles: ['secret'], procs: [] };
  const st2 = { ...st, windows: [win({ title: 'Secret plan', x: 10, y: 40, w: 300, h: 300 }), win({ title: 'Notes', x: 900, y: 40, w: 300, h: 300 }), win({ title: 'Notebook', x: 900, y: 400, w: 300, h: 300 })] };
  const msgs = ['Secret plan', 'nope', 'note'].map((q) => { try { resolveTarget(st2, { window: q }, dl); return 'ok'; } catch (e) { return e.message.replace(/'[^']*'/, "''"); } });
  ok(msgs[0] === msgs[1] && msgs[1] === msgs[2] && /protected/.test(msgs[0]), 'denylist active: denied / missing / ambiguous look identical', msgs);
  ok(resolveTarget(st2, { window: 'Notes' }, dl).w === 300, 'denylist active: allowed window still resolves');
  const st3 = { ...st, windows: [win({ title: 'Report', x: 10, y: 40, w: 300, h: 300 }), win({ title: 'Report secret', x: 900, y: 40, w: 300, h: 300 })] };
  ok(resolveTarget(st3, { window: 'report' }, dl).x === 10, 'protected window neither matches nor makes the allowed one ambiguous');
  const m0 = (() => { try { resolveTarget({ ...st, windows: [] }, { window: 'x' }, dl); } catch (e) { return e.message.replace(/'[^']*'/, "''"); } })();
  const m1 = (() => { try { resolveTarget({ ...st, windows: [win({ title: 'Secret x' })] }, { window: 'x' }, dl); } catch (e) { return e.message.replace(/'[^']*'/, "''"); } })();
  ok(m0 === m1, 'denylist active: no windows vs one protected window give the same answer', [m0, m1]);
}
throws(() => resolveTarget({ ...st, windows: [win({ title: null })] }, { window: 'x' }), /Screen Recording/, 'window match without titles explains permission');
ok(clampRect({ x: -50, y: 0, w: 100, h: 100 }, st.screens, 4e7).x === 0 && clampRect({ x: -50, y: 0, w: 100, h: 100 }, st.screens, 4e7).w === 50, 'clamp to virtual screen');
throws(() => clampRect({ x: 5000, y: 0, w: 10, h: 10 }, st.screens, 4e7), /does not overlap/, 'off-screen rejected');
throws(() => clampRect({ x: NaN, y: 0, w: NaN, h: 10 }, st.screens, 4e7), /finite/, 'NaN rect rejected');
throws(() => resolveTarget(st, { boxW: 'abc', boxH: 10 }), /boxW\/boxH/, 'non-numeric box rejected');
throws(() => resolveTarget(st, { boxW: Infinity, boxH: 10 }), /boxW\/boxH/, 'infinite box rejected');
throws(() => clampRect({ x: 1400, y: -150, w: 200, h: 100 }, st.screens, 4e7), /gap between displays/, 'region over a display gap rejected');
ok(clampRect({ x: 1400, y: 100, w: 200, h: 100 }, st.screens, 4e7).w === 200, 'region spanning two adjacent displays ok');
throws(() => clampRect({ x: 0, y: 0, w: 1000, h: 900 }, st.screens, 1000 * 900 * 3), /too large/, 'pixel cap counts backing pixels (2x)');
{
  const mixed = [{ index: 1, x: 0, y: 0, w: 3008, h: 1692, scale: 2, name: 'R' }, { index: 2, x: 3008, y: 0, w: 3840, h: 2160, scale: 1, name: 'K' }];
  throws(() => clampRect({ x: 0, y: 0, w: 6848, h: 1692 }, mixed, 4e7), /too large/, 'mixed-DPI crop counted at the highest scale it touches');
  ok(clampRect({ x: 3008, y: 0, w: 3840, h: 2160 }, mixed, 4e7).w === 3840, '1x-only crop under the cap');
}

// ── app names / voices ──
console.log('== canonicalProc / parseVoiceList ==');
ok(canonicalProc({ bundle: 'com.apple.Terminal', name: '터미널' }) === 'terminal', 'localized Terminal → terminal');
ok(canonicalProc({ bundle: 'com.google.Chrome', name: 'Google Chrome' }) === 'chrome', 'Chrome → chrome');
ok(canonicalProc({ bundle: 'x.y', name: 'Foo', exe: '/Applications/Foo.app/Contents/MacOS/FooBar' }) === 'foobar', 'unknown → exe basename');
ok(canonicalProc(null) === '', 'no front app → empty');
const vl = parseVoiceList('Eddy (한국어(한국))      ko_KR    # 안녕하세요.\nYuna                ko_KR    # 안녕하세요.\nAlex                en_US    # Hello\nbad line');
ok(chooseVoice(vl) === 'Yuna', 'prefers Yuna among ko_KR');
ok(chooseVoice(vl, 'alex') === 'Alex', 'requested installed voice wins');
ok(chooseVoice(vl, 'Nobody') === 'Yuna', 'unknown requested voice → Korean default');
ok(chooseVoice([{ name: 'Alex', locale: 'en_US' }]) === null, 'no Korean voice → null (system default)');
ok(!/[\[\]]/.test(neutralizeSpeechCommands('hi [[slnc 99999]] there [[[cmnt x]]] [[volm 0]]')), 'speech command brackets fully neutralized');
ok(vl.length === 3 && vl[0].name === 'Eddy (한국어(한국))' && vl[1].name === 'Yuna' && vl[2].locale === 'en_US', 'voice list parse', vl);

console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
