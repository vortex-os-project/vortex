# Adaptive context-aware companion — design

Status: design (computer-use 0.7.0). Author: agent build, 2026-06-15.

The companion watches the screen (read-only) and **speaks help**. Today the agent must be told what the user is doing and how to help. This design makes it **detect the activity from the first screenshot, pick a help profile, and adapt cadence + triggers + speech style to it** — and be honest when it can't help (e.g. a too-fast action game, DRM media). The user can always layer explicit requests on top.

## Principles

1. **Detect, don't ask.** Classify the activity from cheap signals on the first capture; re-detect on context switch. Only ask the user when genuinely ambiguous.
2. **Right help for the activity.** A strategy game wants periodic strategic nudges; an IDE wants silence until an error; a movie wants silence. One size does not fit all — branch into profiles.
3. **Protect attention.** Speak at *breakpoints*, never on a blind wall-clock timer during focused work. Default to silence where proactivity isn't wanted; the global interruptibility gate + speech budget bound it.
4. **Be honest about limits.** If the screen changes too fast to coach, or it's protected media, say so once and offer what *is* possible (pause-screen help, on-request answers) — don't pretend.
5. **User override wins.** Explicit requests ("tell me when X", "watch the minimap", "be quieter") always take precedence over the auto-profile, and become reflex triggers / cadence overrides.

## Detection pipeline (cheapest-first)

Evaluated top-down, short-circuit when confident. Implemented by the new `classify_activity` primitive (one call returns all of these + a derived class).

| Order | Signal | Cost | Tells us |
|---|---|---|---|
| 1 | **Foreground process name** (`Code.exe`, `chrome.exe`, `mpv.exe`, game exe) | trivial | Strongest single prior — a known-app table resolves most cases |
| 2 | **Window title** | trivial | Content inside a generic host (browser tab, IDE file/error, "Paused"/"Menu") |
| 3 | **Notification state** (`SHQueryUserNotificationState`) | trivial (1 Win32 call) | "Is it OK to interrupt right now?" — the global gate |
| 4 | **UIA element count** of the fg window | moderate | Rich tree = normal app; near-empty on a screen-filling window = **game/video canvas** |
| 5 | **Recent change-rate** (poll_change `changePct` over a few samples) | higher | Separates fast-game vs video vs static; drives the too-fast gate |

**macOS (phase 1, 0.10.0):** signals 1, 2 and 5 are available — the frontmost app (bundle id mapped onto the same process-name tables: Terminal/VS Code → DEV, Chrome/Safari → BROWSING, IINA/QuickTime → MEDIA, Preview/Pages → PRODUCTIVITY), its top window title, and `poll_change`. Signals 3 and 4 are not reported yet (no notification-state API, no accessibility-tree count), so an unknown app classifies `UNKNOWN` rather than `GAME`, and `interruptible` stays false.

**Notes / caveats (from research):**
- Windows 10/11 *Fullscreen Optimizations* make a true fullscreen game often report `QUNS_BUSY` instead of `QUNS_RUNNING_D3D_FULL_SCREEN`. So treat the notification state as a coarse "interrupt OK?" gate, NOT as a game/video discriminator — let process + UIA-emptiness + motion do that.
- Browsers (Chrome/Edge) expose a **rich** UIA tree via IAccessible2, so distinguish browser-vs-game by **process name first**, not tree emptiness alone.
- A video player's motion is **localized** to the video rect with the UI static; a fast game's motion is **full-frame**. (Region-of-change is a future refinement; v1 uses whole-frame change-rate + UIA-emptiness + process.)
- All numeric thresholds below are **starting points to calibrate**, not measured constants.

### Derived class (v1)

```
process in {known IDEs/terminals}                      -> DEV
process in {known players} OR (canvas AND localized*)  -> MEDIA          (*localized = future; v1: player process or QUNS_BUSY+canvas+steady)
process in {known browsers} AND not video tab          -> BROWSING
canvas (UIA<~5) AND change high/full-frame             -> GAME (sub-type by change pattern, below)
rich UIA AND mostly static                             -> PRODUCTIVITY/READING
else                                                   -> UNKNOWN (ask once, or default to low-intrusion)
```

Game sub-type from change pattern over ~3–5 s at 2–5 fps sampling:
- **fast-action**: >~40% blocks/frame change, full-frame, sustained > 3–5 s → *hard to coach live*.
- **strategy/turn-based/sim**: bursty — short high-change bursts separated by > 5–10 s of low change → *coachable in the quiet stretches*.

## Activity profiles (the routes)

Each profile = `{ mode, speakWhen, cadence, triggers, style, degradation }`. Defaults; overridable by config + user request.

| Activity | Mode | Speak when | Cadence | Reflex triggers | Style |
|---|---|---|---|---|---|
| **Strategy / turn-based / sim game** | periodic | a quiet stretch (your turn) + risk/opportunity | ~30 s during quiet phases (adaptive back-off when static/paused) | optional user "say"/"ocr" alerts | concrete next-move, terse |
| **Fast-action game** | break-gated | a break opens (menu/pause/death/scoreboard) — change-rate collapses ≥ 2–3 s | one short cue per break, re-arm after next burst | beep/say on user-named events | one line; *up front: "too fast to coach mid-fight; I'll help on menus/pauses"* |
| **Software dev** | event-driven (silent) | an error appears (failed build, stack trace, red error text, exception) | none periodic | `ocr`/`say` watch on terminal/error region | fix-oriented; early-stage scaffolding help on request |
| **Media / video** | silent | only on explicit request | never proactive | none (don't talk over media) | answer-only; note DRM audio can't be ducked |
| **Browsing / reading** | silent | on request (summarize/translate/explain) | never proactive | none | on-demand |
| **Productivity (docs/sheets)** | quiet | on request; optional gentle risk flags | rare | none | on-demand |
| **Unknown** | low-intrusion | after one clarifying offer | long | none | ask what they want |

**Global gate (all profiles):** before any utterance, require `notificationState == ACCEPTS_NOTIFICATIONS` **OR** an independently-detected breakpoint (the game-pause case). `QUNS_BUSY / D3D_FULL_SCREEN / PRESENTATION / QUIET_TIME / NOT_PRESENT` → hold. The existing speech budget (8 utt/min, 20 s/min, no-overlap, auto-mute) still bounds everything.

**Too-fast-to-coach honesty:** when a GAME classifies as fast-action, the companion says ONE upfront line (its limitation + what it can do), then stays silent until a break window opens. It never spams a fast game.

**Break-window detection (fast games):** class==fast-game AND change-rate drops below the static threshold for ≥ ~2–3 s ⇒ permit one short utterance; re-arm only after the next high-change burst. A title/OCR hint ("Paused"/"Defeat") raises confidence.

## Cadence

- The companion loop is **agent-driven** (the agent re-checks on a schedule it sets). Per-profile default cadence above; the game default of ~30 s during active play is the recorded preference. **Adaptive back-off**: if a frame is ~identical to the last (paused/AFK), skip speaking, widen the interval (e.g. 150–270 s), snap back when motion resumes.
- Event-driven profiles (dev, fast-game breaks) lean on **reflex triggers** (`start_watch`) for the "something happened" signal instead of polling.

## User-request layering

Explicit requests compose over the auto-profile:
- "tell me when **X** happens / watch the **minimap/chat**" → a `start_watch` trigger (`say` fixed phrase, or `ocr`/`vision` on a region) — instant, additive to the profile.
- "be quieter / chattier" → cadence + duck/budget override.
- "help me with this code / summarize this" → one-shot, regardless of profile's default silence.

## Architecture — new vs existing

**New (this change):**
- **`classify_activity` MCP tool** (read-only): one call → `{ process, windowTitle, uiaElementCount, changePct (recent), notificationState, class, gameSubtype?, coachable, interruptible }`. Fills the inventory gap (foreground process name + notification state weren't exposed). PowerShell backend (fg-window→PID→process via Win32; `SHQueryUserNotificationState` via P/Invoke; UIA count via existing lib; change-rate via a couple of quick captures or a passed-in recent `changePct`).
- **`companion` config section** (defaults: per-profile cadence, whether proactive, duck, etc.) — file + env, like the `tts` section.
- **Companion playbook** (`docs/` + optionally a host skill): the agent-followable procedure — classify → pick profile → run loop → re-classify on switch → honesty lines.

**Reused (already in the addon):** `capture_screen`, `read_ui` (UIA tree), `poll_change`/`start_watch` + noise filter (change-rate, reflex triggers), `speak` + speech-safety budget + provenance, TTS engine/voice/ducking, optional local VLM (`vision` trigger), denylist redaction.

## Re-detection

Re-run `classify_activity` cheaply when the **foreground window/process changes** (the cheap signals 1–2), not on a constant timer. A class change → switch profile (and announce only if useful, e.g. "looks like you switched to the game — coaching on").

## Safety

- `classify_activity` is read-only perception; same denylist/redaction path as other captures. Process enumeration returns only name/title of the foreground window (no arbitrary process listing in output).
- All speech still flows through provenance + shaping + budget. Screen-derived text is never voiced raw.
- Honesty over coverage: never imply it's coaching a fast game it can't see.

## Phasing

- **v0.7.0 (this build):** `classify_activity` primitive + `companion` config + playbook + the profile table wired as agent guidance. Game (strategy/fast), dev-error, media/reading as first-class.
- **Later:** region-of-change (localized motion → robust video detection, minimap watching), per-game telemetry hooks, learned thresholds, push-based fullscreen ETW events instead of polling.

## Calibration TODO (thresholds are estimates)

UIA "canvas" cutoff (~<5 descendants), fast-game change threshold (~>40% sustained >3–5 s), break-window dwell (~2–3 s), strategy burst gap (~5–10 s), the ~30 s strategy cadence. Tune on real captures; expose as config so they're adjustable without code.
