// computer-use — unit tests for the activity classifier (pure). Run: node scripts/test-activity.mjs
import { classifyActivity } from './activity.mjs';

let pass = 0, fail = 0;
function check(name, cond) { if (cond) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}`); } }
function eq(name, got, want) { check(`${name} (got ${JSON.stringify(got)})`, got === want); }

// process-name priors
eq('VS Code → DEV', classifyActivity({ process: 'Code', uiaCount: 60, notificationState: 5 }).class, 'DEV');
eq('Windows Terminal → DEV', classifyActivity({ process: 'WindowsTerminal', uiaCount: 12 }).class, 'DEV');
eq('mpv → MEDIA', classifyActivity({ process: 'mpv', uiaCount: 1, fullscreen: true, notificationState: 2 }).class, 'MEDIA');
eq('vlc → MEDIA', classifyActivity({ process: 'vlc', uiaCount: 3 }).class, 'MEDIA');
eq('Word → PRODUCTIVITY', classifyActivity({ process: 'WINWORD', uiaCount: 80 }).class, 'PRODUCTIVITY');

// browser: video tab vs reading (title hint)
eq('chrome + YouTube title → MEDIA', classifyActivity({ process: 'chrome', title: 'lofi beats - YouTube', uiaCount: 200 }).class, 'MEDIA');
eq('chrome + Netflix title → MEDIA', classifyActivity({ process: 'chrome', title: 'Stranger Things | Netflix', uiaCount: 200 }).class, 'MEDIA');
eq('chrome + article title → BROWSING', classifyActivity({ process: 'msedge', title: 'How async works - MDN', uiaCount: 200 }).class, 'BROWSING');

// game: canvas (empty UIA) on an unknown process
const game = classifyActivity({ process: 'eldenring', uiaCount: 1, fullscreen: true, notificationState: 2 });
eq('canvas unknown process → GAME', game.class, 'GAME');
check('GAME needsChangeRate', game.needsChangeRate === true);
check('GAME not interruptible under BUSY', game.interruptible === false);
check('GAME profile is periodic+proactive', game.profile.mode === 'periodic' && game.profile.proactive === true);

// rich UIA on an unknown process → productivity/reading, NOT game
eq('rich-UIA unknown → PRODUCTIVITY', classifyActivity({ process: 'someapp', uiaCount: 40 }).class, 'PRODUCTIVITY');
eq('explorer (rich UIA) → PRODUCTIVITY', classifyActivity({ process: 'explorer', uiaCount: 60, uiaCapped: true, notificationState: 5 }).class, 'PRODUCTIVITY');

// unknown: no process / no uia signal
eq('empty → UNKNOWN', classifyActivity({}).class, 'UNKNOWN');
eq('no-uia unknown process → UNKNOWN', classifyActivity({ process: 'mysteryapp' }).class, 'UNKNOWN');

// interruptibility gate
check('ns=5 ACCEPTS → interruptible', classifyActivity({ process: 'Code', uiaCount: 30, notificationState: 5 }).interruptible === true);
check('ns=3 D3D fullscreen → not interruptible', classifyActivity({ process: 'game', uiaCount: 1, notificationState: 3 }).interruptible === false);
check('notificationState mapped to name', classifyActivity({ process: 'Code', uiaCount: 30, notificationState: 5 }).notificationState === 'ACCEPTS');

// canvas threshold is configurable
eq('uiaCanvasMax override flips classification', classifyActivity({ process: 'weirdgame', uiaCount: 8 }, { uiaCanvasMax: 10 }).class, 'GAME');

// custom app table extends DEV
eq('opts.apps.dev extends DEV set', classifyActivity({ process: 'myeditor', uiaCount: 20 }, { apps: { dev: ['myeditor'] } }).class, 'DEV');

// per-class profile override (companion config)
eq('profile cadence override applies', classifyActivity({ process: 'eldenring', uiaCount: 1 }, { profiles: { GAME: { cadenceSec: 20 } } }).profile.cadenceSec, 20);
check('profile override keeps unset defaults', classifyActivity({ process: 'eldenring', uiaCount: 1 }, { profiles: { GAME: { cadenceSec: 20 } } }).profile.proactive === true);

// codex-review fixes:
// UIA walk failed (uiaCount null) on an unknown process → UNKNOWN, NOT a false GAME
eq('uiaCount null (UIA failed) + unknown proc → UNKNOWN', classifyActivity({ process: 'weirdapp', uiaCount: null }).class, 'UNKNOWN');
check('uiaCount null → canvas false', classifyActivity({ process: 'weirdapp', uiaCount: null }).canvas === false);
// a CAPPED count is never a canvas, even if uiaCanvasMax is set above the cap
check('capped count is not canvas (even with high uiaCanvasMax)',
  classifyActivity({ process: 'weirdapp', uiaCount: 60, uiaCapped: true }, { uiaCanvasMax: 100 }).class !== 'GAME');
// known game process still GAME even if UIA empty count is real (uiaCapped false)
eq('redacted-style empty process → UNKNOWN', classifyActivity({ process: '', uiaCount: null }).class, 'UNKNOWN');

console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
