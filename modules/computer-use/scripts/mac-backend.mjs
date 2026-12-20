// computer-use — macOS backend (in-process, no resident worker). Phase 1: probe, classify_activity raw signals,
// capture_screen, poll_change, beep, speak renderer. Mirrors the JSON contracts of the Windows lib.ps1 functions
// (Get-AxProbe / Get-AxClassifyActivity / Invoke-AxCapture / Invoke-AxPollChange / Invoke-AxBeep) so mcp-stdio.mjs
// and activity.mjs treat both platforms the same.
//
// Uses only in-box macOS tools — no install, no native build:
//   osascript -l JavaScript (JXA + ObjC bridge): screens, cursor, frontmost app, CGWindowList, Screen Recording preflight
//   ps : the executable path of every window owner (independent of NSRunningApplication, so daemons resolve too)
//   screencapture -x -R x,y,w,h : the pixel grab (needs the host app to hold Screen Recording permission)
//   sips : resize + a 32x32 BMP for the change signature (parsed here, no image library)
//   afplay / say : alert sounds and speech
// Coordinates are macOS global POINTS with a top-left origin (the same space as CGWindowBounds and screencapture -R).
//
// Denylist (redaction), stricter than a straight port of lib.ps1 because screencapture grabs the COMPOSITED desktop
// from a separate process (codex r1 BLOCKERs):
//   - every on-screen window of every layer is checked (floating panels, sheets, palettes — not just layer 0);
//   - process rules match the owner name, bundle id AND executable path; a window whose name/bundle/exe can't all be
//     read while a process rule is active fails closed (a path rule must never silently miss);
//   - titles are trustworthy only when CGPreflightScreenCaptureAccess() is true; without it a title rule fails closed;
//   - the window list is read BEFORE and AFTER the grab; a denial on either side discards the pixels (residual gap: a
//     window that appears and disappears entirely inside the ~100ms grab — documented).

import { execFile, spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, readFileSync, statSync, existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { randomInt } from 'node:crypto';
import { acquireSpeakLock, reapLater } from './mac-audio.mjs';

const pexec = promisify(execFile);
// Absolute system paths: an inherited PATH (e.g. a writable workspace dir first) must not substitute a helper that
// would see the server's environment or falsify the window state used for redaction (codex security review).
const BIN = { osascript: '/usr/bin/osascript', screencapture: '/usr/sbin/screencapture', sips: '/usr/bin/sips', ps: '/bin/ps',
  afplay: '/usr/bin/afplay', say: '/usr/bin/say', sw_vers: '/usr/bin/sw_vers' };
// SIGKILL on timeout: a suspended helper ignores SIGTERM and would hang the caller (codex r8).
const run = (cmd, args, timeout = 10000) => pexec(BIN[cmd] || cmd, args, { timeout, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' });

// ── temp-dir registry: removed on normal completion AND on process exit (SIGTERM mid-request, codex r1) ──
const liveWork = new Set();
function newWork() { const d = mkdtempSync(join(tmpdir(), 'vortex-cu-mac-')); liveWork.add(d); return d; }
function dropWork(d) { try { rmSync(d, { recursive: true, force: true }); } catch {} liveWork.delete(d); }
// The server's per-request output dir (holds the final PNG until it is inlined) — tracked so exit cleanup removes it.
export function trackDir(d) { if (d) liveWork.add(d); return d; }
export function untrackDir(d) { if (d) liveWork.delete(d); }
// Startup sweep: request dirs a previous server left behind after SIGKILL/crash (older than 10 minutes — never a live one).
try {
  const cut = Date.now() - 10 * 60000;
  for (const n of readdirSync(tmpdir())) if (/^vortex-cu-(mac-|tts-)?[A-Za-z0-9]{6}$/.test(n)) {
    const p = join(tmpdir(), n); try { if (statSync(p).mtimeMs < cut) rmSync(p, { recursive: true, force: true }); } catch {}
  }
} catch {}
// On server exit: stop `say` children with SIGKILL and WAIT (bounded) until they are really gone before the process
// exits and the kernel frees our speak port — otherwise another host could take the lock while `say` still sounds
// (codex r5). A zombie (exited, not yet reaped) is silent, so 'Z' counts as gone.
export function cleanupAll() {
  for (const d of [...liveWork]) dropWork(d);
  const pids = [];
  for (const c of [...liveSay]) { if (c.pid) pids.push(c.pid); try { c.kill(); } catch {} }
  const until = Date.now() + 500;
  for (const pid of pids) {
    while (Date.now() < until) {
      const r = spawnSync(BIN.ps, ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', timeout: 200, killSignal: 'SIGKILL' });
      if (r.error || r.signal || String(r.stderr || '').trim()) continue;   // ps failed — not proof of exit; keep waiting (bounded)
      const st = String(r.stdout || '').trim();
      if (!st || st.startsWith('Z')) break;
    }
  }
}

// ── JXA state read ────────────────────────────────────────────────────────────
const JXA_STATE = `
ObjC.import('AppKit'); ObjC.import('CoreGraphics');
ObjC.bindFunction('CGPreflightScreenCaptureAccess', ['bool', []]);
function run() {
  const out = { screens: [], windows: [], offscreen: [], cursor: null, front: null, screenRecording: null, dock: { orientation: 'bottom', minimizeToApp: false } };
  try {
    const d = $.NSUserDefaults.alloc.initWithSuiteName('com.apple.dock');
    const o = d.objectForKey('orientation'); if (o && !o.isNil()) out.dock.orientation = o.js;
    out.dock.minimizeToApp = !!d.boolForKey('minimize-to-application');
  } catch (e) {}
  try { out.screenRecording = !!$.CGPreflightScreenCaptureAccess(); } catch (e) {}
  const ss = $.NSScreen.screens; const n = ss.count;
  for (let i = 0; i < n; i++) {
    const s = ss.objectAtIndex(i); const f = s.frame;
    out.screens.push({ index: i + 1, x: f.origin.x, y: f.origin.y, w: f.size.width, h: f.size.height, scale: s.backingScaleFactor,
      name: (s.localizedName && s.localizedName.js) || ('display ' + (i + 1)) });
  }
  const m = $.NSEvent.mouseLocation; out.cursor = { x: m.x, y: m.y };
  const a = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  if (a && !a.isNil()) {
    let x = null; try { if (a.executableURL && !a.executableURL.isNil()) x = a.executableURL.path.js; } catch (e) {}
    out.front = { name: (a.localizedName && a.localizedName.js) || '', bundle: (a.bundleIdentifier && a.bundleIdentifier.js) || '', pid: a.processIdentifier, appExe: x };
  }
  // kCGWindowListOptionOnScreenOnly(1), front-to-back order, ALL layers INCLUDING desktop elements (Finder's desktop
  // icons and file names are composited into every grab, so they must be checked too — codex security review).
  const wl = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0))) || [];
  const bundles = {};
  for (const w of wl) {
    const pid = w.kCGWindowOwnerPID;
    if (!(pid in bundles)) {
      let b = null, x = null;
      try {
        const ra = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
        if (ra && !ra.isNil()) {
          if (ra.bundleIdentifier && !ra.bundleIdentifier.isNil()) b = ra.bundleIdentifier.js;
          if (ra.executableURL && !ra.executableURL.isNil()) x = ra.executableURL.path.js;
        }
      } catch (e) {}
      bundles[pid] = { b, x };
    }
    const bb = w.kCGWindowBounds || {};
    out.windows.push({ pid, owner: w.kCGWindowOwnerName || '', title: ('kCGWindowName' in w) ? String(w.kCGWindowName) : null,
      layer: w.kCGWindowLayer, alpha: w.kCGWindowAlpha, x: bb.X, y: bb.Y, w: bb.Width, h: bb.Height, bundle: bundles[pid].b, appExe: bundles[pid].x });
  }
  // Off-screen normal windows (minimized, hidden, other Space): a minimized one leaves a live thumbnail in the Dock.
  const all = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(0, 0))) || [];
  for (const w of all) {
    if (w.kCGWindowIsOnscreen) continue;   // any layer: an app's floating window can be minimized too
    const pid = w.kCGWindowOwnerPID;
    if (!(pid in bundles)) {
      let b = null, x = null;
      try { const ra = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid); if (ra && !ra.isNil()) { if (ra.bundleIdentifier && !ra.bundleIdentifier.isNil()) b = ra.bundleIdentifier.js; if (ra.executableURL && !ra.executableURL.isNil()) x = ra.executableURL.path.js; } } catch (e) {}
      bundles[pid] = { b, x };
    }
    // Only apps (NSRunningApplication) have Dock tiles, so only their off-screen windows can leave a Dock thumbnail.
    if (!bundles[pid].x) continue;
    out.offscreen.push({ pid, owner: w.kCGWindowOwnerName || '', title: ('kCGWindowName' in w) ? String(w.kCGWindowName) : null, bundle: bundles[pid].b, appExe: bundles[pid].x });
  }
  return JSON.stringify(out);
}`;

// pid → executable path via ps (one call for all pids). Missing pid → no entry (caller fails closed when it matters).
async function exePaths(pids) {
  const uniq = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
  if (!uniq.length) return {};
  try {
    const { stdout } = await run('ps', ['-o', 'pid=,comm=', '-p', uniq.join(',')], 5000);
    const map = {};
    for (const line of stdout.split('\n')) { const m = /^\s*(\d+)\s+(.+)$/.exec(line); if (m) map[Number(m[1])] = m[2].trim(); }
    return map;
  } catch (e) {
    // ps exits 1 when SOME pid vanished but still prints the others
    const out = (e && e.stdout) || '';
    const map = {};
    for (const line of String(out).split('\n')) { const m = /^\s*(\d+)\s+(.+)$/.exec(line); if (m) map[Number(m[1])] = m[2].trim(); }
    return map;
  }
}

export async function readState() {
  const { stdout } = await run('osascript', ['-l', 'JavaScript', '-e', JXA_STATE], 10000);
  const st = JSON.parse(stdout);
  // NSScreen frames are bottom-left origin relative to the MAIN screen (screens[0]); convert to top-left points.
  const mainH = st.screens.length ? st.screens[0].h : 0;
  st.screens = st.screens.map((s) => ({ ...s, y: mainH - (s.y + s.h) }));
  if (st.cursor) st.cursor = { x: Math.round(st.cursor.x), y: Math.round(mainH - st.cursor.y) };
  const exes = await exePaths([...st.windows.map((w) => w.pid), ...st.offscreen.map((w) => w.pid), st.front ? st.front.pid : 0]);
  // Executable path must be ABSOLUTE to be trusted: NSRunningApplication's URL first, then `ps comm` (which can be a
  // relative argv[0] — codex r2); a relative/missing path is "unresolved" and fails closed under a process rule.
  const absExe = (appExe, pid) => (appExe && appExe.startsWith('/') ? appExe : (exes[pid] && exes[pid].startsWith('/') ? exes[pid] : null));
  for (const w of st.windows) {
    w.exe = absExe(w.appExe, w.pid);
    // A missing kCGWindowName stays null ("unknown") even with permission: an app can draw a title it doesn't publish,
    // so a title rule must fail closed on it (measured on macOS 27: with permission every on-screen window, desktop
    // elements included, carries the key — so this doesn't over-block in practice).
  }
  for (const w of st.offscreen) w.exe = absExe(w.appExe, w.pid);
  if (st.front) st.front.exe = absExe(st.front.appExe, st.front.pid);
  st.dockStrips = dockStrips(st.screens, st.dock);
  return st;
}

// Union of all screens (top-left points) — the macOS analogue of the Windows virtual screen.
export function virtualScreen(screens) {
  if (!screens.length) return { x: 0, y: 0, w: 0, h: 0 };
  const l = Math.min(...screens.map((s) => s.x)), t = Math.min(...screens.map((s) => s.y));
  const r = Math.max(...screens.map((s) => s.x + s.w)), b = Math.max(...screens.map((s) => s.y + s.h));
  return { x: l, y: t, w: r - l, h: b - t };
}
const fmtRect = (r) => `${Math.round(r.w)}x${Math.round(r.h)} @ (${Math.round(r.x)},${Math.round(r.y)})`;

// ── denylist ─────────────────────────────────────────────────────────────────
let denyCache = null;
export function getDenylist(env = process.env) {
  if (denyCache && env === process.env) return denyCache;
  let titles = [], procs = [];
  try { if (env.VORTEX_CU_DENY_TITLES) titles = JSON.parse(env.VORTEX_CU_DENY_TITLES); } catch {}
  try { if (env.VORTEX_CU_DENY_PROCS) procs = JSON.parse(env.VORTEX_CU_DENY_PROCS); } catch {}
  const dl = { titles: (Array.isArray(titles) ? titles : []).map(String).filter(Boolean), procs: (Array.isArray(procs) ? procs : []).map(String).filter(Boolean) };
  if (env === process.env) denyCache = dl;
  return dl;
}
export const denyActive = (dl = getDenylist()) => dl.titles.length > 0 || dl.procs.length > 0;
// Case-insensitive containment, checked in BOTH case foldings so context-sensitive lowercasing (final sigma etc.)
// can't make a rule miss where Windows OrdinalIgnoreCase would match.
export function ci(hay, needle) {
  if (typeof hay !== 'string' || !hay) return false;
  const h = hay.normalize('NFC'), n = String(needle).normalize('NFC');   // canonically equivalent spellings match
  return h.toLowerCase().includes(n.toLowerCase()) || h.toUpperCase().includes(n.toUpperCase());
}
const intersects = (a, b) => !((a.x + a.w) <= b.x || (b.x + b.w) <= a.x || (a.y + a.h) <= b.y || (b.y + b.h) <= a.y);
const visible = (w) => (w.alpha == null || w.alpha > 0) && w.w > 0 && w.h > 0;
// Normal app windows (layer 0) — used for TARGETING (window match, frontmost title), never for the denylist.
const appWindows = (windows) => windows.filter((w) => w.layer === 0 && visible(w));

function procDeny(owner, bundle, exe, dl, where) {
  if (!dl.procs.length) return null;
  if (!owner || !exe || !exe.startsWith('/')) return { reason: `denylisted-process rule active but ${where} has an unresolvable process identity -- fail-closed`, match: '' };
  // An app-bundle executable whose bundle id couldn't be read could be the target of a bundle-id rule → fail-closed.
  if (!bundle && /\.app\//i.test(exe)) return { reason: `denylisted-process rule active but ${where} has an unreadable bundle id -- fail-closed`, match: '' };
  for (const p of dl.procs) {
    if (ci(owner, p) || ci(bundle, p)) return { reason: `denylisted process${where === 'target' ? '' : ' in capture region'}`, match: p };
    if (ci(exe, p)) return { reason: `denylisted process path${where === 'target' ? '' : ' in capture region'}`, match: p };
  }
  return null;
}

// The Dock's edge band on every display (it can follow the cursor between displays). 160pt covers the largest tile
// size plus magnification. Empty when minimized windows go into the app icon (no separate thumbnails).
const DOCK_BAND = 160;
export function dockStrips(screens, dock = {}) {
  // Applied even with "minimize into application icon" on: windows minimized BEFORE the setting changed keep their
  // separate thumbnails until restored (codex final review).
  const o = dock.orientation || 'bottom';
  return screens.map((s) => (o === 'left' ? { x: s.x, y: s.y, w: DOCK_BAND, h: s.h }
    : o === 'right' ? { x: s.x + s.w - DOCK_BAND, y: s.y, w: DOCK_BAND, h: s.h }
    : { x: s.x, y: s.y + s.h - DOCK_BAND, w: s.w, h: DOCK_BAND }));
}

// Rect-based check (pixel captures): every visible on-screen window of ANY layer overlapping the rect. z-order
// ignored (an occluded denylisted window still blocks — safe side), same as lib.ps1::Test-AxDenylist.
// `front` (optional): the menu bar is drawn by the Window Server but shows the FRONTMOST app's name and menus, so a
// rect touching it inherits the frontmost app's denial.
export function checkDenyRect(rect, windows, dl = getDenylist(), front = undefined, ctx = {}) {
  if (!denyActive(dl)) return null;
  if (!Array.isArray(windows)) return { reason: 'denylist cannot be verified (window enumeration failed) -- fail-closed', match: '' };
  // Minimized windows of a denylisted app leave a live thumbnail in the Dock that the on-screen list attributes to
  // the Dock — so a rect touching the Dock band is blocked while such an app has any off-screen window.
  if (Array.isArray(ctx.offscreen) && Array.isArray(ctx.dockStrips) && ctx.dockStrips.some((d) => intersects(rect, d))) {
    for (const w of ctx.offscreen) {
      const hit = (dl.titles.length && (w.title === null || dl.titles.some((t) => ci(w.title, t)))) || procDeny(w.owner, w.bundle, w.exe, dl, 'an off-screen window');
      if (hit) return { reason: 'a denylisted app has an off-screen (possibly minimized) window whose Dock thumbnail may be in the capture region', match: (hit && hit.match) || '' };
    }
  }
  if (front !== undefined && windows.some((w) => visible(w) && w.layer >= 24 && w.owner === 'Window Server' && intersects(rect, w))) {
    const fd = front ? checkDenyTarget(front, [], { titles: [], procs: dl.procs }) : { reason: 'menu bar in capture region but the frontmost app is unknown -- fail-closed', match: '' };
    if (fd) return { reason: 'menu bar shows a denylisted frontmost app', match: fd.match };
  }
  for (const w of windows) {
    if (!visible(w) || !intersects(rect, w)) continue;
    if (dl.titles.length) {
      if (w.title === null) return { reason: 'title-deny rule active but window titles are unavailable (grant Screen Recording permission) -- fail-closed', match: '' };
      for (const t of dl.titles) if (ci(w.title, t)) return { reason: 'denylisted window title in capture region', match: t };
    }
    const pd = procDeny(w.owner, w.bundle, w.exe, dl, 'a visible window in the capture region');
    if (pd) return pd;
  }
  return null;
}

// Element-style check (classify): the foreground app and ALL its on-screen windows (any layer — a denied app's
// panel can't be dodged by picking its other window). Fail-closed when a rule can't be evaluated.
export function checkDenyTarget(front, frontWindows, dl = getDenylist()) {
  if (!denyActive(dl)) return null;
  if (!front) return { reason: 'denylist active but the foreground app is unavailable -- fail-closed', match: '' };
  const pd = procDeny(front.name, front.bundle, front.exe, dl, 'target');
  if (pd) return pd;
  if (dl.titles.length) {
    if (!frontWindows.length) return { reason: 'title-deny rule active but target window title is unavailable -- fail-closed', match: '' };
    for (const w of frontWindows) {
      if (w.title === null) return { reason: 'title-deny rule active but target window title is unavailable -- fail-closed', match: '' };
      for (const t of dl.titles) if (ci(w.title, t)) return { reason: 'denylisted window title', match: t };
    }
  }
  return null;
}

// ── activity raw signals ─────────────────────────────────────────────────────
// activity.mjs keys its app tables on Windows-style lowercase process names; map well-known macOS bundle ids onto
// those canonical names (localizedName is locale-dependent — "터미널" — so it can't be the key). Unknown apps fall back
// to the executable's file name, lowercased.
const BUNDLE_TO_PROC = {
  'com.apple.Terminal': 'terminal', 'com.googlecode.iterm2': 'iterm2', 'dev.warp.Warp-Stable': 'warp', 'com.mitchellh.ghostty': 'ghostty',
  'net.kovidgoyal.kitty': 'kitty', 'org.alacritty': 'alacritty', 'com.github.wez.wezterm': 'wezterm',
  'com.microsoft.VSCode': 'code', 'com.todesktop.230313mzl4w4u92': 'cursor', 'com.sublimetext.4': 'sublime_text', 'com.apple.dt.Xcode': 'xcode',
  'com.jetbrains.intellij': 'idea64', 'com.jetbrains.pycharm': 'pycharm64', 'com.jetbrains.WebStorm': 'webstorm64',
  'com.google.Chrome': 'chrome', 'com.apple.Safari': 'safari', 'org.mozilla.firefox': 'firefox', 'com.microsoft.edgemac': 'msedge',
  'company.thebrowser.Browser': 'arc', 'com.brave.Browser': 'brave', 'com.vivaldi.Vivaldi': 'vivaldi', 'com.operasoftware.Opera': 'opera',
  'com.colliderli.iina': 'iina', 'org.videolan.vlc': 'vlc', 'com.apple.QuickTimePlayerX': 'quicktime', 'com.apple.TV': 'tv', 'io.mpv': 'mpv',
  'com.microsoft.Word': 'winword', 'com.microsoft.Excel': 'excel', 'com.microsoft.Powerpoint': 'powerpnt', 'com.microsoft.onenote.mac': 'onenote',
  'com.apple.Preview': 'preview', 'com.apple.iWork.Pages': 'pages', 'com.apple.iWork.Numbers': 'numbers', 'com.apple.iWork.Keynote': 'keynote',
  'com.apple.Notes': 'notes', 'md.obsidian': 'obsidian', 'notion.id': 'notion', 'com.apple.TextEdit': 'textedit',
};
export function canonicalProc(front) {
  if (!front) return '';
  if (front.bundle && BUNDLE_TO_PROC[front.bundle]) return BUNDLE_TO_PROC[front.bundle];
  const base = (front.exe || '').split('/').pop();
  return (base || front.name || '').toLowerCase();
}

export async function classifyRaw() {
  let st;
  try { st = await readState(); } catch (e) { return { error: 'state read failed', detail: String((e && e.message) || e) }; }
  const front = st.front;
  const frontWins = front ? st.windows.filter((w) => w.pid === front.pid && visible(w)) : [];
  const fw = appWindows(frontWins)[0] || null;   // front-to-back order → first = its topmost normal window
  const title = fw ? fw.title : null;
  let fullscreen = false;
  if (fw) {
    const scr = st.screens.find((s) => intersects(s, fw)) || st.screens[0];
    if (scr && fw.w >= scr.w && fw.h >= scr.h) fullscreen = true;
  }
  const deny = checkDenyTarget(front, frontWins);
  // uiaCount stays null on macOS (no accessibility walk in phase 1) — activity.mjs reads null as "couldn't walk",
  // never as an empty game canvas, so an unknown app classifies UNKNOWN rather than GAME.
  if (deny) return { redacted: true, reason: deny.reason, process: '', procId: front ? front.pid : 0, title: '', hwnd: null, notificationState: 0, uiaCount: null, uiaOk: false, uiaCapped: false, fullscreen };
  return { redacted: false, process: canonicalProc(front), app: front ? front.name : '', bundle: front ? front.bundle : '', procId: front ? front.pid : 0,
    title: title || '', titleAvailable: title !== null, hwnd: null, notificationState: 0, uiaCount: null, uiaOk: false, uiaCapped: false, fullscreen };
}

// ── probe ────────────────────────────────────────────────────────────────────
// Like Get-AxProbe: environment + timings, and NO real screen content before a consented perception call. The
// permission state comes from CGPreflightScreenCaptureAccess (no prompt, grabs nothing).
export async function probe() {
  const t0 = Date.now();
  let st = null, err = null;
  try { st = await readState(); } catch (e) { err = String((e && e.message) || e); }
  const stateMs = Date.now() - t0;
  const { stdout: ver } = await run('sw_vers', ['-productVersion']).catch(() => ({ stdout: '' }));
  const out = { os: `macOS ${ver.trim()}`, arch: process.arch, backend: 'darwin (osascript + screencapture + sips)' };
  if (!st) { out.error = err; out.verdict = { hasDisplay: false, grade: 'fall back to P0 (manual paste)' }; return out; }
  out.displayCount = st.screens.length;
  out.displays = st.screens.map((s) => ({ index: s.index, name: s.name, primary: s.index === 1, bounds: fmtRect(s), scale: s.scale }));
  out.virtualScreen = fmtRect(virtualScreen(st.screens));
  out.cursor = st.cursor ? `${st.cursor.x},${st.cursor.y}` : null;
  out.stateReadMs = stateMs;
  const sr = st.screenRecording === true ? 'granted' : st.screenRecording === false ? 'missing' : 'unknown';
  out.permissions = { screenRecording: sr };
  if (sr !== 'granted') out.permissions.note = 'Grant Screen Recording to the app hosting this agent (System Settings > Privacy & Security > Screen & System Audio Recording), then restart it. Until then capture_screen / poll_change fail and window titles are hidden.';
  out.verdict = { hasDisplay: st.screens.length > 0, captureAllowed: sr === 'granted',
    grade: st.screens.length > 0 && sr === 'granted' ? 'perception available (OK to proceed to P1)' : 'fall back to P0 (manual paste)' };
  out.notImplementedOnMac = ['read_ui', 'watch_capture', 'start_watch', 'get_events', 'stop_watch', 'ocr'];
  return out;
}

// ── capture ──────────────────────────────────────────────────────────────────
const PRESETS = { gist: { scale: 1.0, maxSide: 768 }, text: { scale: 3.0, maxSide: 1920 }, normal: { scale: 2.0, maxSide: 1280 } };

export function resolveTarget(st, { region = '', window = '', monitor = '', boxW = 600, boxH = 400 } = {}, dl = getDenylist()) {
  if (region) {
    const p = String(region).split(/[,x× ]+/).filter(Boolean).map(Number);
    if (p.length < 4 || p.some((v) => !Number.isFinite(v))) throw new Error(`Region must be in 'x,y,w,h' format: '${region}'`);
    return { target: 'region', x: p[0], y: p[1], w: p[2], h: p[3] };
  }
  if (window) {
    const wins = appWindows(st.windows);
    const generic = () => new Error(`window not available: '${window}' (not found, ambiguous, or protected -- denylist active)`);
    if (!wins.some((w) => w.title !== null)) {
      if (denyActive(dl)) throw generic();   // same answer whether or not a protected window exists (codex r3)
      throw new Error('window titles are unavailable (grant Screen Recording permission) -- cannot match a window');
    }
    let c = wins.filter((w) => ci(w.title, window));
    // With a denylist active, protected windows are invisible to matching (they neither match nor make an allowed
    // match ambiguous), and not-found / ambiguous / covered-by-protected share one message — so a caller can't
    // probe whether a guessed private title is open (codex r1/r2).
    if (denyActive(dl)) c = c.filter((w) => !checkDenyRect(w, [w], dl));
    const exact = c.filter((w) => w.title === window); if (exact.length) c = exact;
    if (denyActive(dl)) {
      if (c.length !== 1 || checkDenyRect(c[0], st.windows, dl)) throw generic();
    } else {
      if (!c.length) throw new Error(`window not found: '${window}'`);
      if (c.length > 1) throw new Error(`multiple windows matched ('${window}') -- specify a more precise title: ${[...new Set(c.map((w) => w.title))].join(' | ')}`);
    }
    const w = c[0];
    return { target: 'window', x: w.x, y: w.y, w: w.w, h: w.h, winTitle: w.title };
  }
  if (monitor) {
    let s;
    if (String(monitor) === 'primary') s = st.screens[0];
    else {
      const i = Number(monitor) - 1;
      if (!Number.isInteger(i) || i < 0 || i >= st.screens.length) throw new Error(`monitor index out of range (1..${st.screens.length}): '${monitor}'`);
      s = st.screens[i];
    }
    return { target: 'monitor', x: s.x, y: s.y, w: s.w, h: s.h, monDevice: s.name };
  }
  const bw = Number(boxW), bh = Number(boxH);
  if (!Number.isFinite(bw) || !Number.isFinite(bh) || bw < 1 || bh < 1) throw new Error('boxW/boxH must be positive finite numbers');
  const cur = st.cursor || { x: 0, y: 0 };
  return { target: 'cursor', x: cur.x - Math.floor(bw / 2), y: cur.y - Math.floor(bh / 2), w: Math.floor(bw), h: Math.floor(bh) };
}

const interArea = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

// Clamp to the screens' bounding box, then require the rect to be FULLY on real displays (no gap between displays —
// screencapture clips those and the resize would silently stretch). The pixel cap counts backing pixels.
export function clampRect(t, screens, maxPixels) {
  if (![t.x, t.y, t.w, t.h].every(Number.isFinite)) throw new Error('capture rect must be finite numbers');   // NaN slips past every comparison below
  const vs = virtualScreen(screens);
  const left = Math.max(t.x, vs.x), top = Math.max(t.y, vs.y);
  const right = Math.min(t.x + t.w, vs.x + vs.w), bottom = Math.min(t.y + t.h, vs.y + vs.h);
  const w = Math.round(right - left), h = Math.round(bottom - top);
  if (w < 1 || h < 1) throw new Error(`capture region does not overlap the screen (virtual screen ${fmtRect(vs)}): requested ${fmtRect(t)}`);
  const r = { ...t, x: Math.round(left), y: Math.round(top), w, h };
  const uniq = screens.filter((s, i) => screens.findIndex((o) => o.x === s.x && o.y === s.y && o.w === s.w && o.h === s.h) === i);   // mirrored displays share a frame
  const covered = uniq.reduce((sum, s) => sum + interArea(r, s), 0);
  if (covered < w * h) throw new Error(`capture region ${fmtRect(r)} is not fully on a display (it spans a gap between displays) -- pick a region within the displays`);
  const maxScale = Math.max(1, ...screens.filter((s) => interArea(r, s) > 0).map((s) => s.scale || 1));
  const px = w * h * maxScale * maxScale;   // -R renders the whole rect at the highest backing scale it touches
  if (px > maxPixels) throw new Error(`capture region too large: ${fmtRect(r)} = ${Math.round(px)}px (backing) > cap ${maxPixels}px`);
  return r;
}

// 24/32-bit BMP (what `sips -s format bmp` writes — measured on macOS 27: 32-bit BI_BITFIELDS, V5 header, top-down,
// masks R=ff0000 G=ff00 B=ff) → luminance signature, same weights as lib.ps1. BI_RGB and 32-bit BI_BITFIELDS are
// decoded (masks honoured); anything else, a wrong size, or a short pixel array is rejected rather than misread.
function maskInfo(m) {
  if (!m) throw new Error('empty BMP channel mask');
  m = m >>> 0;
  if (m === 0xffffffff) throw new Error('unsupported BMP channel mask');
  let shift = 0; while (shift < 32 && ((m >>> shift) & 1) === 0) shift++;
  let bits = 0; while (shift + bits < 32 && ((m >>> (shift + bits)) & 1) === 1) bits++;
  if (bits === 0 || bits > 16) throw new Error('unsupported BMP channel mask');
  if ((m >>> 0) !== (((2 ** bits - 1) * 2 ** shift) >>> 0)) throw new Error('non-contiguous BMP channel mask');
  return { shift, max: 2 ** bits - 1 };
}
export function bmpSignature(buf, expect = 32) {
  if (buf.length < 54 || buf.toString('latin1', 0, 2) !== 'BM') throw new Error('not a BMP');
  const off = buf.readUInt32LE(10), w = buf.readInt32LE(18), hRaw = buf.readInt32LE(22), bpp = buf.readUInt16LE(28), comp = buf.readUInt32LE(30);
  if (bpp !== 24 && bpp !== 32) throw new Error(`unsupported BMP depth ${bpp}`);
  let chan = null;
  if (comp === 3) {
    if (bpp !== 32 || buf.length < 66) throw new Error('unsupported BI_BITFIELDS layout');
    chan = [maskInfo(buf.readUInt32LE(54)), maskInfo(buf.readUInt32LE(58)), maskInfo(buf.readUInt32LE(62))];   // R, G, B
  } else if (comp !== 0) throw new Error(`unsupported BMP compression ${comp}`);
  const h = Math.abs(hRaw), bottomUp = hRaw > 0, bytes = bpp / 8, stride = Math.ceil((w * bytes) / 4) * 4;
  if (expect && (w !== expect || h !== expect)) throw new Error(`unexpected BMP size ${w}x${h} (want ${expect}x${expect})`);
  const dib = buf.readUInt32LE(14);
  const headerEnd = 14 + dib + (comp === 3 && dib === 40 ? 12 : 0);   // a 40-byte header keeps its masks after it
  if (off < headerEnd || off + stride * h > buf.length) throw new Error('truncated BMP pixel data');
  const sig = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = off + (bottomUp ? h - 1 - y : y) * stride;
    for (let x = 0; x < w; x++) {
      const i = row + x * bytes;
      let r, g, b;
      if (chan) {
        const v = buf.readUInt32LE(i);
        [r, g, b] = chan.map((c) => Math.round((((v >>> c.shift) & c.max) * 255) / c.max));
      } else { b = buf[i]; g = buf[i + 1]; r = buf[i + 2]; }
      sig[y * w + x] = Math.floor((r * 30 + g * 59 + b * 11) / 100);
    }
  }
  return sig;
}
export function sigDiffPct(a, b) {
  if (!a || !b || a.length !== b.length) return 100.0;
  let sum = 0; for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return Math.round((sum / a.length / 255) * 100 * 100) / 100;
}

function removeStale(outDir, maxAgeMin = 5) {
  try {
    const cut = Date.now() - maxAgeMin * 60000;
    for (const n of readdirSync(outDir)) if (/^pta_.*\.png$/.test(n)) { const p = join(outDir, n); try { if (statSync(p).mtimeMs < cut) unlinkSync(p); } catch {} }
  } catch {}
}
const outPath = (outDir) => join(outDir, `pta_${process.pid}_${Date.now()}_${randomInt(1000000)}.png`);

// Grab rect → temp PNG (pixel size = points × display scale). Throws a permission hint when macOS refuses.
async function grab(rect, file) {
  try { await run('screencapture', ['-x', '-t', 'png', '-R', `${rect.x},${rect.y},${rect.w},${rect.h}`, file], 15000); }
  catch (e) { const msg = String((e && (e.stderr || e.message)) || e).trim(); throw new Error(`screencapture failed: ${msg}`); }
  if (!existsSync(file) || statSync(file).size === 0) throw new Error('screencapture produced no image (Screen Recording permission missing for the host app? System Settings > Privacy & Security > Screen & System Audio Recording)');
}
async function signatureOf(file, work) {
  const bmp = join(work, 'sig.bmp');
  await run('sips', ['-z', '32', '32', '-s', 'format', 'bmp', file, '--out', bmp]);
  return bmpSignature(readFileSync(bmp));
}
// Output size from the rect in POINTS (the scale preset means "× logical size", as on Windows at 100% DPI).
function outSize(rect, scale, maxSide) {
  let eff = Math.min(scale, Math.min(maxSide / rect.w, maxSide / rect.h));
  if (!(eff > 0)) eff = 1.0;
  return { eff, w: Math.max(1, Math.floor(rect.w * eff)), h: Math.max(1, Math.floor(rect.h * eff)) };
}
async function resizeTo(src, dst, w, h) { await run('sips', ['-z', String(h), String(w), src, '--out', dst]); }

async function prepare(o) {
  const preset = Object.hasOwn(PRESETS, String(o.detail)) ? PRESETS[o.detail] : PRESETS.normal;
  const scale = o.scale > 0 ? o.scale : preset.scale, maxSide = o.maxSide > 0 ? o.maxSide : preset.maxSide;
  const st = await readState();
  const t = clampRect(resolveTarget(st, o), st.screens, o.maxPixels || 40000000);
  return { st, vs: virtualScreen(st.screens), t, scale, maxSide };
}

// Bracketed grab: deny-check → grab → fresh deny-check. Returns { deny } or { raw }.
async function guardedGrab(t, st, work) {
  const pre = checkDenyRect(t, st.windows, getDenylist(), st.front, st);
  if (pre) return { deny: pre };
  const raw = join(work, 'raw.png');
  await grab(t, raw);
  if (denyActive()) {
    let post;
    try { const st2 = await readState(); post = checkDenyRect(t, st2.windows, getDenylist(), st2.front, st2); }
    catch { post = { reason: 'denylist cannot be re-verified after the grab -- fail-closed', match: '' }; }
    if (post) { try { unlinkSync(raw); } catch {} return { deny: post }; }
  }
  return { raw };
}

// Shared admission limits (captures + polls): bounded concurrent native work, bounded per-id poll queue.
const MAX_PENDING_PER_ID = 4, MAX_PENDING_TOTAL = 16;
const pendingPerId = new Map();
let pendingTotal = 0;
export async function capture(o = {}) {
  if (pendingTotal >= MAX_PENDING_TOTAL) throw new Error('too many capture calls in flight -- wait for earlier calls to return');
  pendingTotal++;
  try { return await captureOnce(o); } finally { pendingTotal--; }
}
async function captureOnce(o) {
  const outDir = o.outDir || join(tmpdir(), 'vortex-ax-poc');
  mkdirSync(outDir, { recursive: true }); removeStale(outDir);
  const t0 = Date.now();
  const { st, vs, t, scale, maxSide } = await prepare(o);
  const work = newWork();
  try {
    const g = await guardedGrab(t, st, work);
    if (g.deny) return { target: t.target, redacted: true, reason: g.deny.reason, dpiMode: 'points', captureRect: fmtRect(t), elapsedMs: Date.now() - t0 };
    const sz = outSize(t, scale, maxSide);
    const path = outPath(outDir);
    await resizeTo(g.raw, path, sz.w, sz.h);
    const meta = { target: t.target, path, dpiMode: 'points', cursor: st.cursor ? `${st.cursor.x},${st.cursor.y}` : null, virtualScreen: fmtRect(vs),
      captureRect: fmtRect(t), scale: Math.round(sz.eff * 1000) / 1000, outputSize: `${sz.w}x${sz.h}`, approxTokens: Math.floor((sz.w * sz.h) / 750),
      elapsedMs: Date.now() - t0, bytes: statSync(path).size };
    if (t.winTitle) meta.window = t.winTitle;
    if (t.monDevice) meta.monitor = t.monDevice;
    return meta;
  } finally { dropWork(work); }
}

// Per-watchId state lives in the server process (the macOS "worker"). Polls on the same watchId are serialized so a
// slow older frame can't overwrite a newer baseline; the map evicts its oldest entry instead of clearing everything.
const pollState = new Map();
const pollChains = new Map();
const evicted = new Set();   // watchIds whose baseline was evicted → next baseline is flagged as a reset, never "no change"
let evictionOverflow = false; // once the eviction record itself overflowed, every unknown-id baseline is flagged
const MAX_WATCH_IDS = 1000;
export function pollChange(o = {}) {
  const watchId = String(o.watchId || 'default');
  if (watchId.length > 128) return Promise.reject(new Error('watchId too long (max 128 chars)'));
  // Admission control before any file or child is created: bounded per-id queue and bounded concurrent native work.
  if ((pendingPerId.get(watchId) || 0) >= MAX_PENDING_PER_ID || pendingTotal >= MAX_PENDING_TOTAL) {
    return Promise.reject(new Error('too many poll_change calls in flight -- wait for earlier calls to return'));
  }
  pendingPerId.set(watchId, (pendingPerId.get(watchId) || 0) + 1); pendingTotal++;
  const release = () => { const n = (pendingPerId.get(watchId) || 1) - 1; if (n > 0) pendingPerId.set(watchId, n); else pendingPerId.delete(watchId); pendingTotal--; };
  const prev = pollChains.get(watchId) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => pollOnce({ ...o, watchId })).finally(release);
  pollChains.set(watchId, next);
  next.finally(() => { if (pollChains.get(watchId) === next) pollChains.delete(watchId); }).catch(() => {});
  return next;
}
async function pollOnce(o) {
  const watchId = o.watchId, threshold = o.changeThreshold != null ? Number(o.changeThreshold) : 2.0;
  const outDir = o.outDir || join(tmpdir(), 'vortex-ax-poc');
  if (o.includeImage) { mkdirSync(outDir, { recursive: true }); removeStale(outDir); }
  const t0 = Date.now();
  const { st, t, scale, maxSide } = await prepare(o);
  const work = newWork();
  try {
    const g = await guardedGrab(t, st, work);
    if (g.deny) return { target: t.target, watchId, redacted: true, reason: g.deny.reason, captureRect: fmtRect(t), dpiMode: 'points', elapsedMs: Date.now() - t0 };
    const sig = await signatureOf(g.raw, work);
    const before = o.reset ? null : pollState.get(watchId);
    const baseline = !before;
    const diffPct = baseline ? 0.0 : sigDiffPct(before, sig);
    const changed = !baseline && diffPct >= threshold;
    const meta = { target: t.target, watchId, baseline, changed, changePct: diffPct, threshold, captureRect: fmtRect(t), dpiMode: 'points' };
    if (baseline && !o.reset && (evicted.has(watchId) || evictionOverflow)) {
      meta.stateReset = true;
      meta.warning = 'watch state may have been evicted (more than 1000 watchIds in use) -- this is a fresh baseline, not a "no change" result; a change during the gap may have been missed.';
    }
    if (o.includeImage && (baseline || changed)) {
      const sz = outSize(t, scale, maxSide);
      const path = outPath(outDir);
      await resizeTo(g.raw, path, sz.w, sz.h);
      Object.assign(meta, { path, outputSize: `${sz.w}x${sz.h}`, approxTokens: Math.floor((sz.w * sz.h) / 750), bytes: statSync(path).size });
    }
    // Commit the new baseline only now — a failure above (resize, stat) leaves the previous state and any pending
    // reset warning intact for the retry (codex r3).
    pollState.delete(watchId);
    if (pollState.size >= MAX_WATCH_IDS) {
      const old = pollState.keys().next().value; pollState.delete(old);
      if (evicted.size >= 2000) { evicted.clear(); evictionOverflow = true; }
      evicted.add(old);
    }
    pollState.set(watchId, sig);
    evicted.delete(watchId);
    meta.elapsedMs = Date.now() - t0;
    if (t.winTitle) meta.window = t.winTitle;
    if (t.monDevice) meta.monitor = t.monDevice;
    return meta;
  } finally { dropWork(work); }
}

// ── beep ─────────────────────────────────────────────────────────────────────
// macOS has no tone generator in the box, so patterns map to system alert sounds. frequency/durationMs are
// accepted for contract parity but don't change the sound (reported as ignored).
const BEEP = { info: { count: 1, sound: 'Tink' }, warn: { count: 2, sound: 'Pop' }, urgent: { count: 3, sound: 'Sosumi' } };
export async function beep(o = {}) {
  const pattern = Object.hasOwn(BEEP, String(o.pattern)) ? String(o.pattern) : 'info';
  const p = BEEP[pattern];
  const count = Math.max(1, Math.min(10, o.count > 0 ? Math.floor(o.count) : p.count));
  // o.sound: the per-window signature sound (beep-signature.mjs MAC_SOUNDS) — same sound for every pattern of this
  // window, the pattern still sets the count. Only a plain sound name is accepted (it becomes a file path).
  const sound = typeof o.sound === 'string' && /^[A-Za-z]+$/.test(o.sound) ? o.sound : p.sound;
  const file = `/System/Library/Sounds/${sound}.aiff`;
  let played = 0;
  for (let i = 0; i < count; i++) { try { await run('afplay', [file], 5000); played++; } catch {} }
  const r = { ok: played > 0, pattern, count, played, sound };
  if (o.frequency != null || o.durationMs != null) r.ignored = 'frequency/durationMs are not supported on macOS (system alert sounds)';
  return r;
}

// ── speech renderer ──────────────────────────────────────────────────────────
// The SAFETY layer (provenance, shaping, budget) stays in mcp-stdio.mjs; this renders one finalized utterance.
// Voice: VORTEX_CU_TTS_VOICE when it names an installed macOS voice, else the first ko_KR voice (Yuna preferred).
// One set of ears per server: utterances are serialized here ('agent' waits its turn, anything else is skipped when
// busy — the Windows lock semantics within one server). Hosts take turns through the per-user speak lock in mac-audio.mjs (shared with the neural voice).
export function parseVoiceList(text) {
  const out = [];
  for (const l of String(text).split('\n')) {
    const m = /^(.+?)\s+([a-z]{2,3}_[A-Za-z0-9]+)\s+#/.exec(l);
    if (m) out.push({ name: m[1].trim(), locale: m[2] });
  }
  return out;
}
export function chooseVoice(voices, requested = '') {
  if (requested) { const hit = voices.find((v) => v.name.toLowerCase() === requested.toLowerCase()); if (hit) return hit.name; }
  const ko = voices.filter((v) => v.locale === 'ko_KR');
  const pick = ko.find((v) => /^yuna\b/i.test(v.name)) || ko[0];
  return pick ? pick.name : null;
}
let voicePromise = null;
function voiceReady() {
  if (!voicePromise) voicePromise = run('say', ['-v', '?'], 5000).then(({ stdout }) => chooseVoice(parseVoiceList(stdout), process.env.VORTEX_CU_TTS_VOICE || '')).catch(() => null);
  return voicePromise;
}
// `say` interprets embedded speech commands ([[slnc 9999]], [[volm 0]] …); neutralize the delimiter so text quoted
// from anywhere can't silence or stall playback.
export const neutralizeSpeechCommands = (text) => String(text).replace(/\[/g, '(').replace(/\]/g, ')');

const liveSay = new Set();
let sayTail = Promise.resolve();
let sayBusy = false;
// Returns a child-like handle (EventEmitter with kill(); emits 'exit' exactly once) or null when skipped (busy reflex).
// maxMs bounds PLAYBACK only (the timer starts when this utterance actually starts, not while it waits in the queue).
const MAX_SAY_QUEUE = 4;   // at most this many utterances speaking+waiting; more are refused as busy (no stale backlog)
// waitMs: how long an agent line may wait for the shared speakers (default 60 s); `h.played` turns true once `say` runs.
export function spawnSay(text, { toFile = '', priority = 'agent', maxMs = 30000, waitMs = 60000 } = {}) {
  if (priority !== 'agent' && liveSay.size > 0) return null;   // reflex: skip if anything is speaking or queued
  if (liveSay.size >= MAX_SAY_QUEUE) return null;
  const h = new EventEmitter();
  h.played = false;
  let child = null, cancelled = false, exited = false;
  const finish = () => { if (exited) return; exited = true; liveSay.delete(h); h.emit('exit'); };
  h.kill = () => { cancelled = true; if (child) { try { child.kill('SIGKILL'); } catch {} } else finish(); };
  Object.defineProperty(h, 'pid', { get: () => (child && child.pid) || 0 });
  liveSay.add(h);
  sayTail = sayTail.then(() => new Promise((resolve) => {
    if (cancelled) { finish(); return resolve(); }
    sayBusy = true;
    // Cross-host turn-taking: the same per-user speak lock the neural voice uses (agent waits, reflex skips).
    // Rendering to a file (tests) uses no speakers, so it takes no lock.
    // Resolve the voice FIRST (bounded), then take the lock — never hold the shared speakers while probing voices.
    voiceReady().then((v) => Promise.all([v, toFile ? (() => {}) : acquireSpeakLock(priority, { waitMs })])).then(([v, release]) => {
      if (!release) { sayBusy = false; finish(); return resolve(); }   // another host is speaking — reflex line skipped
      if (cancelled) { release(); sayBusy = false; finish(); return resolve(); }
      const args = [];
      if (v) args.push('-v', v);
      if (toFile) args.push('-o', toFile);
      args.push('-f', '-');   // text via stdin, not argv — other same-user processes can read a process's arguments
      let ended = false, timer = null;   // 'exit' and 'error' can both fire — release the lock exactly once
      const done = () => { if (ended) return; ended = true; if (timer) clearTimeout(timer); release(); sayBusy = false; finish(); resolve(); };
      // A spawn can throw synchronously, or (EMFILE) return a child without streams and emit 'error' later — handle
      // both without crashing the server, and attach the error listener before touching any stream (codex r5).
      // `say` inherits the lock socket (fd 3): the port stays bound until `say` itself exits, even if this server is
      // SIGKILLed mid-sentence (codex r6 BLOCKER).
      const lockFd = typeof release.fd === 'number' ? release.fd : -1;
      try { child = spawn(BIN.say, args, { stdio: lockFd >= 0 ? ['pipe', 'ignore', 'ignore', lockFd] : ['pipe', 'ignore', 'ignore'] }); } catch { child = null; }
      if (!child) return done();
      h.played = true;
      child.on('error', done); child.on('exit', done);
      const cancelReaper = reapLater(child.pid, maxMs + 3000);   // survives this server's death (SIGKILL) — a suspended `say` can't keep the lock
      child.once('exit', () => cancelReaper());
      if (lockFd >= 0 && child.pid) { try { release(); } catch {} }   // `say` holds the lock now; drop our copy (codex r10)
      if (child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(neutralizeSpeechCommands(text)); }
      // Escalate: a stopped/suspended `say` ignores SIGTERM and would keep the inherited lock forever (codex r7).
      timer = setTimeout(() => { try { child.kill(); } catch {} const k = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2000); if (k.unref) k.unref(); }, maxMs);
      if (timer.unref) timer.unref();
    });
  }));
  return h;
}
