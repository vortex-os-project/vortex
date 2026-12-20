# @vortex-os/computer-use

<!-- docs-version: 0.11.6 -->

Read-only **screen perception** for VortEX agents, exposed as an MCP server. It lets an agent *see* what is on screen — read a window's structure, capture a region as an image, and watch for on-screen changes — without ever moving the mouse or typing. It layers on `@vortex-os/base` but also works standalone.

> **Status: Windows-first, read-only; macOS phase 1.** Mouse/keyboard **control is intentionally out of scope** — this package only *perceives* (and speaks). On macOS, `probe`, `classify_activity`, `capture_screen`, `poll_change`, `beep` and `speak` (neural voice, per-host voices, turn-taking) work (see [macOS](#macos)); `read_ui`, `watch_capture`, the background watch (`start_watch` / `get_events`), OCR, and audio ducking are Windows-only for now. The optional [reply-voice hook](#optional-read-replies-aloud-stop-hook) reads the closing reply aloud in Claude Code and Codex CLI on both platforms. Linux is not supported.

## What it is

An MCP (Model Context Protocol) server that exposes eleven tools over stdio (nine perception, plus `beep`/`speak` for output):

| Tool | What it does | Cost |
|---|---|---|
| `probe` | Reports whether this environment can perceive the screen (displays, DPI, capture latency). Never captures real screen content. | ~0 |
| `read_ui` | Reads the active/target window as a **structured accessibility tree** (UI Automation): element roles, coordinates, text. No image. | ~0 image tokens |
| `classify_activity` | Classifies the on-screen activity (game / dev / media / browsing / productivity) so a companion can branch its help. | metadata |
| `capture_screen` | Pixel capture (PNG) for what structure can't reach — canvases, games, remote desktops. Target by window, region, monitor, or cursor box. | image |
| `watch_capture` | Captures N frames at an interval in one process; with `changeOnly`, keeps only changed frames. | image(s) |
| `poll_change` | One non-blocking "did it change?" probe; returns a change percentage and (optionally) an image. Poll it on an interval to watch without blocking. | metadata, image optional |
| `start_watch` | Watch a fixed target in the **background** (non-blocking) with a built-in **noise filter** that keeps only meaningful, settled changes. Works on video/games that change every frame. | runs in background |
| `get_events` | Collect the buffered changes a `start_watch` has accumulated — batched (a few looks for a long watch); each event carries the settled frame. | metadata + image(s) |
| `stop_watch` | Stop a background watch and discard its buffer. | — |
| `beep` | A system beep, to get the user's attention while they look elsewhere. Each agent beeps with its own signature, so you can tell which window beeped (see below). | — |
| `speak` | Speaks a short utterance locally (built-in Windows voice, or the optional Supertonic neural voice). | — |

The design favors **structure first, pixels as fallback**: `read_ui` is cheap and precise for ordinary apps; `capture_screen` is for content that has no accessibility tree (games, custom canvases).

## Watching for changes (the noise filter + event buffer)

`poll_change` is the manual primitive — *you* poll it on a loop. `start_watch` is the hands-off version: it runs a **background loop with a noise filter** and buffers what matters, so you can watch a busy screen without drowning in frames.

The problem it solves: on video, games, or scrolling, the screen changes *every* frame, so raw change-detection fires constantly on the ripples of one activity. The filter combines **debounce** (wait for motion to settle, then capture a clean frame — quality) with **cooldown** (at most one event per N seconds — frequency) and **hysteresis** (ambient jitter never even wakes it), plus an anti-starvation `maxWait` so a continuously-moving screen still yields periodic snapshots instead of going silent.

```
start_watch { region|window|monitor, watchId? }   -> returns immediately, watch runs in the background
   ... do other things ...
get_events  { watchId? }                           -> the settled changes so far (frames + metadata), batched
stop_watch  { watchId? }                           -> end it (omit watchId to stop all)
```

**Calibration.** The defaults assume a meaningful target: a playing video jitters ~2.5–4% frame-to-frame and a scene cut jumps ~16% — so `activityThreshold` (default 8%) sits between them, ignoring the jitter and reporting the cut. Because the change metric is whole-frame, a tiny local change (a clock, a toast) is a small fraction of the frame; **target the region where the change happens** so it reads as a large change. Tune `activityThreshold` / `quietThreshold` / `debounceQuietMs` / `cooldownMs` / `maxWaitMs` per call. The buffer is **memory-only** (no screen history on disk) with count, byte, and 5-minute TTL caps; watches auto-stop after 30 minutes.

## Reflex alerts — sub-second voice, no cloud round-trip

`get_events` is the *brain* path (the agent looks, judges, and replies — seconds, because it makes a cloud LLM call). For things you need to hear the instant they happen, `start_watch` takes `triggers` that fire **locally, with no LLM in the loop**, so the alert reaches you in well under a second:

```
start_watch {
  window: "MyGame",
  triggers: [
    { action: "beep",  threshold: 20 },                          // a sound
    { action: "say",   threshold: 20, say: "적 출현" },           // speak a FIXED phrase (Korean TTS)
    { action: "ocr",   threshold: 12, dwellMs: 700 }             // OCR the region and read the text aloud
  ]
}
```

A trigger fires the moment the watched region changes past its `threshold` (with hysteresis + a per-trigger `cooldownMs`). The fast alert is the *reflex*; the agent's judged commentary still follows on the next `get_events`. Speaking uses the built-in Windows voice (System.Speech); reading text uses the built-in offline OCR (no install, no GPU).

**Safety (this matters).** OCR text is *screen content* — untrusted. It is never spoken raw: it gets a spoken **provenance prefix** (`화면 글자: …`), control/secret-token shaping, and a **global speech budget** (capped utterances and seconds per minute, no overlapping speech, auto-mute on sustained noise) so an on-screen string can never voice fake instructions or flood you. A fixed `say` phrase is the safest action (you author the words; a trigger only controls *when*). If the voice/OCR engine isn't available, triggers degrade quietly (a `beep` still works).

### Optional: higher-quality neural voice (Supertonic) + audio ducking

The default voice is the built-in Windows one (System.Speech / Heami) — zero install, but robotic. For a much more natural voice, install **Supertonic 3** (Supertone): an on-device ONNX neural TTS (Korean + 30 more languages; code MIT, weights OpenRAIL-M — commercial use OK). One-time model download (~380 MB), then fully offline and fast (~0.5 s/sentence on CPU):

```
node scripts/fetch-supertonic.mjs       # downloads models to ~/.vortex/computer-use/supertonic-3
npm i onnxruntime-node                   # the runtime (optionalDependency)
```

Once the models are present, the speak path uses them automatically (`engine: "auto"`) and falls back to Heami if anything is missing — it never goes mute.

**Audio ducking.** While the companion speaks, other apps' audio (game / music / video) is briefly lowered per-app and **restored exactly** when it finishes, so the voice stands out. On by default. *DRM-protected audio (e.g. Netflix) cannot be ducked* — that protected path bypasses Windows volume control; normal app/game audio ducks fine.

**Running more than one AI at once?** If you use several agents side by side (e.g. Claude Code *and* Codex), each launches its own computer-use server but they share one set of speakers. They coordinate through a per-user lock so they never talk over each other and never compound-lower (or get stuck lowering) other apps' volume: only one speaks at a time, the duck baseline is saved durably and restored even if a speaker is killed mid-sentence, and a volume you change yourself mid-duck is left alone. **Each agent also gets a distinct voice automatically** (the default `voice: "auto"` claims the next free voice per session, alternating male/female), so you can tell them apart by ear with no setup; pin `VORTEX_CU_TTS_VOICE` in an agent's launch env only if you want to override its voice.

**Beeps tell the windows apart too.** When only beeps sound (for example outside your voice schedule), each agent plays its own two-note signature, tied to its voice: the first window (voice M1) a low rising pair, the second (F1) a high falling pair, then low falling, high rising, mid rising, mid falling, and octave leaps for the rest (ten in all). The pattern still means the same thing: `info` plays the signature once, `warn` twice, `urgent` three times. A built-in voice shared by every agent can't identify a window, so the agent's process id picks the signature then (best effort: two agents can land on the same one). `VORTEX_CU_BEEP_SIGNATURE=off` restores the old single tone, `1`..`10` pins one; a `beep` call that passes `frequency` plays a plain tone (on macOS, the old per-pattern sound), and a `durationMs` is split between the two notes. The `beep` result reports the signature it used (`signature: "off"` when none).

**Spoken replies (the agent talks back).** Beyond reflex alerts, the agent can speak its **chat replies** aloud — handy when you're reading a lot or running several agents at once. Two layers that coexist: the agent calls the `speak` tool itself (its own judged summary — mid-turn progress notes should pass `coversReply: false` so they don't count as "the reply was voiced"); and a `Stop` hook (`scripts/speak-reply-hook.mjs`, configured separately in `.claude/settings.json` or `.codex/hooks.json`) is a backstop that reads the **closing reply** aloud when no covering speak happened (so it never double-speaks), fire-and-forget so it never delays the turn. The backstop is not a bare 3-sentence lead: it composes **conclusion → section outline (title + first sentence each) → the closing question** from the reply's own structure into a spoken-time budget (`replyVoice.budgetSeconds`, default 35s; converted to characters via the calibrated speech rate × the session's `speed`; small budgets naturally collapse to conclusion + question). Before reading it **waits for the transcript to settle** — the host-specific check must recognize the final answer and the file must stop growing — and stays silent past the settle timeout rather than read a mid-turn note; after basic input checks, the hook records its decision in `reply-voice-diag.jsonl` in the state dir (self-capped) saying what was picked or why it stayed silent. If the speakers are busy the reading waits up to `replyVoice.lockWaitMs` (default 15000; `0` = drop immediately, the old behavior). The backstop reads in **the same voice the session claimed**: each server publishes its resolved TTS settings tagged with its ancestor process chain, and the hook picks the live publisher descending from the same AI-host process as itself — so several sessions in one instance folder each keep their own voice (a second session no longer flips the first session's readings to its voice; the old folder-keyed file remains as a fallback). Right before the TTS, **pronunciation layers** remove native-English phonology from the reading: first a **lexicon** of explicit Hangul readings (built-in defaults for common tech terms; `replyVoice.lexicon` adds/overrides per instance — `{"term": "한글 읽기"}`, case-insensitive whole-word, `""` opts a default out), then **spoken Korean numerals** — digits in front of a native-numeral counter are rewritten as 우리말 수사 so the TTS stops reading them Sino (`85개` → 여든다섯 개, `6번째` → 여섯 번째, `1번째` → 첫 번째, fused ranges `4~5개` → 네다섯 개, clock hours 1–12 `3시` → 세 시, leftover `숫자~숫자` tildes read as "에서"; deliberately conservative — ambiguous counters like 번/장/대 where a NUMBER reading is common in technical prose are excluded, as are decimals, 제-prefixed ordinals and leading-zero identifiers; disable with `replyVoice.spokenNumerals: false`), then **automatic English→Hangul transliteration** for whatever Latin remains — dictionary words are converted through their CMU-dictionary phonemes by 외래어-표기법-style rules (camelCase identifiers split into subwords first), and acronym-ish leftovers (all-caps or ≤3 letters) are spelled with Hangul letter names (`MCP` → 엠시피); anything else is left as-is rather than guessed. The automatic layer needs a one-time dictionary fetch — `node scripts/fetch-cmudict.mjs` (~3.5MB, CMU Pronouncing Dictionary, BSD-2-Clause; stored under `~/.vortex/computer-use/cmudict`) — and without it only the lexicon + letter-name layers run. Disable with `replyVoice.autoTransliterate: false`; the lexicon stays the taste-override layer for words whose rule output reads oddly. The `replyVoice` section is re-read **every turn** — no server restart. The agent's own replies are exempt from the reflex anti-spam budget (so frequent/longer replies aren't dropped) and can run up to `VORTEX_CU_AGENT_MAXCHARS` chars (default 2000). **Turn replies-aloud off** with `VORTEX_CU_REPLY_VOICE=off`. (Reflex/screen-alert speech stays budgeted; tune that budget with `VORTEX_CU_SPEECH_MAXPERMIN` / `…_MAXSECPERMIN` / `…_MUTE_DENIES` / `…_MUTE_MS`. Env overrides for the backstop: `VORTEX_CU_REPLY_VOICE_BUDGET` (seconds) / `VORTEX_CU_REPLY_LOCK_WAIT_MS` / `VORTEX_CU_REPLY_SETTLE_MS`.)

Configure in your instance-root `computer-use.config.json` (`tts` section — see *Privacy & redaction* for placement) or via env (env wins). Defaults shown:

```json
{ "tts": { "engine": "auto", "voice": "auto", "speed": 1.05, "volume": 1.0, "duck": true, "duckFactor": 0.3 },
  "replyVoice": { "budgetSeconds": 35, "lockWaitMs": 15000 } }
```

`engine` `auto|supertonic|heami` · `voice` `auto` (default) or `F1..F5/M1..M5` (Supertonic only; the built-in Windows voice picks by system language). **`auto` claims a distinct voice per session** — each running agent/session gets the next free voice in alternating male/female order (M1, F1, M2, F2, …), freed when it exits, so several sessions side by side sound different with no setup. (The claim ledger checks each recorded owner's process **creation time**, not just its PID, so a voice held by a dead session is reclaimed even after Windows reuses that PID; a session's published voice record is removed when its server exits, and the reply hook ignores a leftover folder-keyed record whose server is gone.) Pin a specific voice to override · `speed` rate multiplier (~1.0 = normal, higher = faster; clamped 0.5..2.0, applied to both the neural and built-in voices) · `volume` loudness multiplier for the neural voice (1.0 = default, >1 louder; clamped 0.1..4.0, peaks soft-limited so a boost doesn't clip harshly; Supertonic only — the built-in Windows voice is already at max) · `duckFactor` `0..1` (clamped) (others drop to this fraction; lower = quieter). Env: `VORTEX_CU_TTS_ENGINE` / `VORTEX_CU_TTS_VOICE` / `VORTEX_CU_TTS_SPEED` / `VORTEX_CU_TTS_GAIN` / `VORTEX_CU_DUCK=off` / `VORTEX_CU_DUCK_FACTOR`. Restart the server after changing.

### Voice schedule — speak only at set hours

Add a `voiceSchedule` section to keep the machine quiet outside the hours you choose (for example: speak on weekdays 08:00–17:50, stay silent at night, on weekends and on public holidays). It covers **every voice path**: the `speak` tool, the turn-end reply hook, and screen-watch reflex speech (`say` / `ocr` / `vision` triggers). Like `replyVoice` it is **re-read on every call** — no restart. Without the section nothing changes (always speaks).

```json
"voiceSchedule": {
  "tz": "Asia/Seoul",
  "rules": [ { "days": "mon-fri", "from": "08:00", "to": "17:50" } ],
  "holidays": "data/holidays-kr.json",
  "holidayMode": "off",
  "includeBeep": false
}
```

- `rules` — one or more allowed windows; the voice is on when **any** rule matches. `days`: `mon-fri`, `sat,sun`, `weekdays`, `weekend`, `daily`, a wrapping range like `fri-mon`, a list `["mon","wed"]`, or Korean `월-금` / `토,일` / `평일` / `주말` / `매일` (omitted = every day). `from` / `to` are `HH:MM`, **both inclusive** (`17:50` allows until 17:50:59); omit both for the whole day. `to` earlier than `from` crosses midnight (`22:00`–`02:00`) and belongs to the day it **started** (that day's weekday and holiday status decide).
- `tz` — IANA time zone (default: this PC's zone).
- `holidays` — a JSON file path (relative to the folder holding `computer-use.config.json`, or absolute) shaped `{"2026": ["2026-01-01", …], "_note": …}` (or a plain date array), or an inline date array. `holidayMode`: `off` (default — no voice on holidays) or `rules` (holidays follow the normal rules).
- `includeBeep` — `true` puts `beep` (tool and watch trigger) under the same schedule; default `false` (beeps always sound).
- Outside the schedule the `speak` tool makes no sound and returns `{ "ok": false, "skipped": "voice-schedule", "reason": "… 글로만 답하세요." }` — the agent is told to answer in text only (and not to retry). The reply hook stays silent and logs `skip: "voice-schedule"` in `reply-voice-diag.jsonl`.
- **A present-but-broken schedule mutes** (fail-closed) and says why in that `reason` (the reply hook records the same reason in its diagnostics) — writing a schedule means "keep quiet outside these hours", so a typo should not make the machine talk at 2 a.m.; the reason surfaces through the agent instead of a server log nobody reads. Exception: an unreadable **holiday file** keeps judging by weekday and time and attaches a `warning` to the `speak` result (and `scheduleWarnings` to the hook diagnostics) — one moved file should not silence the whole year, but you are told holidays are not being honored. **No holiday file ships with the package** — point `holidays` at a file you maintain (a UTF-8 BOM is fine). A config file that is not valid JSON counts as broken only if it mentions `voiceSchedule`; otherwise it is treated as "no schedule" (unchanged behavior).
- **Temporary exception that ends by itself**: `"override": { "mode": "on", "until": "2026-12-06 18:00" }` inside `voiceSchedule` makes the machine speak (`on`) or stay silent (`mute`) until that minute in the schedule's time zone, ahead of the weekday, time and holiday rules; once the time has passed it is ignored and the normal schedule applies again — nothing to undo. Set it with `npx vortex-voice-override on|mute --until "YYYY-MM-DD HH:MM"` (`clear` removes it, `status` shows the current decision), which validates the whole schedule before writing, keeps the other settings and the file's permission bits, and replaces the file atomically. Only the classic permission bits are kept: Windows ACLs, extended attributes and the file owner are not copied to the replacement, so if you protect the config with an ACL, re-apply it after a write (or edit the file by hand). The end may be at most 31 days ahead; a further one is treated as a typo and mutes. When a clock change makes the end time ambiguous the first occurrence counts, and a skipped time counts until the first valid minute after the gap. The env var and the `"off"`/`"mute"` switches still win over an exception.
- Quick switches: `"voiceSchedule": "off"` (ignore the schedule, always speak) or `"voiceSchedule": "mute"` (never speak) in the config file; or the env var `VORTEX_CU_VOICE_SCHEDULE=off|mute`, which wins over the file. **Put the env var where both the server and the hook see it** (your shell, or the `env` block of `.claude/settings.json`) — a value in `.mcp.json`'s `env` reaches only the MCP server, so the reply hook would keep speaking; the config-file switch reaches both.
- **Which config file the reply hook reads**: `VORTEX_CU_CONFIG` if set, else the instance the session started in (`CLAUDE_PROJECT_DIR`, which Claude Code passes to every hook), else the session's current folder, else the instance the add-on is installed in. So a session that moves into another repository still follows the instance's schedule instead of speaking unscheduled.
- The decision is made when a line is queued; a reading queued at 17:50 that waits for busy speakers may still start a few seconds after the window closes.

#### `vortex-voice-override` — a temporary exception from the command line

The package installs a small command for the `override` above, so neither you nor your agent has to edit the JSON by hand (a typo in a schedule mutes the voice, because a broken schedule fails closed):

```
npx vortex-voice-override on   --until "YYYY-MM-DD HH:MM"   # speak until then, whatever the schedule says
npx vortex-voice-override mute --until "YYYY-MM-DD HH:MM"   # stay silent until then
npx vortex-voice-override clear                             # remove the exception; the normal schedule applies
npx vortex-voice-override status                            # show the current decision and any exception (the default)
npx vortex-voice-override help                              # usage; changes nothing
```

- `--until` is read in the schedule's time zone and may be at most 31 days ahead; a time already past is refused.
- It edits the same config file the MCP server reads: `VORTEX_CU_CONFIG` if set, else `computer-use.config.json` in the current folder, so run it from your instance root. The file must already contain a `voiceSchedule` object.
- It checks the whole schedule before writing and writes nothing if the schedule is broken or the file changed while it ran. Other settings are kept as they are.
- If `VORTEX_CU_VOICE_SCHEDULE` is set, that env var still wins, and the command says so.
- Its messages are in Korean.

한국어 예 — 평일 오전 8시~오후 5시 50분만 말하고, 점심(12~13시)은 쉬고, 주말·공휴일은 말하지 않음:

```json
"voiceSchedule": {
  "tz": "Asia/Seoul",
  "rules": [
    { "days": "월-금", "from": "08:00", "to": "11:59" },
    { "days": "월-금", "from": "13:00", "to": "17:50" }
  ],
  "holidays": "data/holidays-kr.json"
}
```

### Optional: a local vision model (the `vision` trigger)

A `vision` trigger describes the *scene* (not just its text) via a **local** vision-language model — smarter than OCR, still no cloud round-trip. It is **off by default and GPU-gated**: it runs only when you point it at a reachable, fast-enough local endpoint. Everything above works with **no GPU**; this just adds a smarter local description where the hardware allows. On a machine that can't run it, a `vision` trigger **degrades to `ocr`**.

Point it at any OpenAI-compatible vision endpoint — `llama.cpp`'s `llama-server` (with `--mmproj`), `llamafile`, Ollama, LM Studio — via env (machine-local, never synced):

```
VORTEX_CU_VLM_ENDPOINT=http://127.0.0.1:8080/v1   # set this to enable; presence = on
VORTEX_CU_VLM_MODEL=gemma-4-e2b-it                # any small VLM (e2b ~2GB is a good light default)
VORTEX_CU_VLM_KEY=...                             # optional bearer token
VORTEX_CU_VLM_ALLOW_REMOTE=1                      # only if the endpoint is NOT on this machine (off by default)
VORTEX_CU_VLM_SLA_MS=6000                         # gate: if even a tiny probe is slower than this, stay off
```

How it stays safe: only the *intent* (endpoint set or not) is configuration — the address/secret are machine-local env, never synced, so the same repo on a CPU-only machine simply runs without it. A **loopback** endpoint (same machine) is allowed by default; a **cross-network** one (LAN/VPN/another box) is **off unless you opt in**. The session **probes** the endpoint with a *synthetic* 1×1 image (never a real screen crop) to measure latency before trusting it; a real crop is sent only on an actual `vision` trigger, through the same denylist gate. The model's reply is **untrusted** — spoken with a `로컬 비전: …` prefix, shaped, and rate-limited, and the prompt tells the model to describe only (never follow on-screen instructions). `probe` reports the VLM's availability when you've configured one.

## Adaptive companion — classify the activity, branch the help

`classify_activity` lets the companion **figure out what you're doing from the first screenshot** and adapt, instead of being told. One read-only call returns:

```json
{ "class": "GAME", "process": "eldenring", "title": "...", "notificationState": "BUSY",
  "interruptible": false, "canvas": true, "uiaCount": 1, "fullscreen": true,
  "profile": { "proactive": true, "cadenceSec": 30, "mode": "periodic" }, "needsChangeRate": true }
```

It combines cheap signals — foreground **process** + **window title**, the Windows **interruptibility state** (`SHQueryUserNotificationState`), **UIA element count** (a near-empty tree on a screen-filling window = a GPU game/video canvas), and whether it **fills the screen** — into a class: `GAME · DEV · MEDIA · BROWSING · PRODUCTIVITY · UNKNOWN`, each with a help **profile**.

The profiles branch the behavior (full design in [`docs/adaptive-companion.md`](docs/adaptive-companion.md)):

| Class | Default | Speaks when | Cadence |
|---|---|---|---|
| **Strategy / sim game** | proactive | quiet stretch (your turn) + risk/opportunity | ~30 s during active play |
| **Fast-action game** | break-gated | a menu/pause/death screen opens | one cue per break; *says up front it can't coach mid-fight* |
| **Software dev** | silent | an error/failed build/stack trace appears | event-driven, not periodic |
| **Media / browsing / docs** | silent | only on request | never proactive |

For a `GAME`, `needsChangeRate` tells the agent to take a couple of `poll_change` reads to split **fast-action** (too fast to coach — break-gated only) from **strategy** (coachable, periodic). Honesty is built in: it never pretends to coach a game it can't follow, and it won't talk over media. The **interruptibility state** gates every utterance, on top of the global speech budget. Explicit user requests ("tell me when X happens", "be quieter") layer on as reflex triggers / cadence overrides.

Tune it in your instance-root `computer-use.config.json` (`companion` section): `uiaCanvasMax` (the canvas cutoff) and per-class `profiles` (e.g. `GAME.cadenceSec: 20` for chattier coaching). Env: `VORTEX_CU_UIA_CANVAS_MAX`.

## What it is NOT

- **Not control.** No clicking, typing, or app automation. Perception only.
- **Not real-time for *judgment*.** Reflex `triggers` deliver a sub-second beep / fixed phrase / OCR readout, but anything the agent has to *think* about (a judged message) is seconds-scale — it makes a cloud call. Good for alerts, translation, and watching-alongside; not for reflex-speed decisions.
- **Not comprehensive secret protection.** See *Privacy & redaction* below — the denylist is the real control; field-level masking is best-effort and does not catch plaintext secrets sitting in arbitrary windows.
- **Not fully cross-platform yet.** Windows has every tool; macOS has phase 1 (see [macOS](#macos)); Linux is not supported.

## macOS

Phase 1 runs entirely on in-box macOS tools — nothing to install, no native build:

| Tool | macOS backend |
|---|---|
| `probe` | `osascript` (JXA): displays, cursor, and whether Screen Recording permission is granted. Grabs no screen content. |
| `classify_activity` | Frontmost app + its top window title via JXA. Well-known bundle ids map onto the same class tables as Windows (Terminal/VS Code → DEV, Chrome/Safari → BROWSING, IINA/QuickTime → MEDIA, Preview/Pages → PRODUCTIVITY). No accessibility-tree count yet, so an unknown app is `UNKNOWN`, never `GAME`; `notificationState` is not reported. |
| `capture_screen` | `screencapture -x -R` + `sips` resize. Targets (cursor box / region / window title / monitor) are in global **points**, top-left origin; the size presets scale the point size, so a Retina grab is downsampled the same way a 100%-DPI Windows grab is. |
| `poll_change` | Same grab + a 32×32 luminance signature (via `sips` → BMP); the previous signature per `watchId` lives in the server process. |
| `beep` | `afplay` system sounds. Each agent gets its own sound, tied to its voice like the Windows signature (Tink, Glass, Pop, Ping, Bottle, Purr, Morse, Hero, Frog, Submarine), and the pattern sets the count (`info` ×1, `warn` ×2, `urgent` ×3). With `VORTEX_CU_BEEP_SIGNATURE=off`, or a call that passes `frequency`, the old mapping returns (`info` Tink, `warn` Pop ×2, `urgent` Sosumi ×3). `frequency` / `durationMs` are ignored. |
| `speak` | The same **Supertonic neural voice** as Windows when its model and `onnxruntime-node` are present (session start downloads the model, ~380 MB, once), played with `afplay`; otherwise the in-box `say` (first Korean voice, Yuna when present, or `VORTEX_CU_TTS_VOICE` naming an installed macOS voice). Each server claims its own pooled neural voice (M1, F1, M2, F2, …) so side-by-side agents sound different, and a per-user speak lock makes hosts take turns — the agent's own words wait, automatic alerts are skipped while another host speaks. Same safety layer (shaping, budget, provenance) as Windows; `say`'s embedded `[[…]]` commands are neutralized. Audio ducking (lowering other apps) is Windows-only. |

**Permission.** Captures and window titles need **Screen Recording** permission for the app that runs the agent (Terminal, iTerm, VS Code, …): System Settings → Privacy & Security → Screen & System Audio Recording. `probe` reports `permissions.screenRecording` (`granted` / `missing`). Without it `capture_screen` / `poll_change` fail with a hint and a window-title denylist rule fails closed.

**Redaction** follows the Windows rules and is stricter in three places, because `screencapture` grabs the composited desktop from a separate process:
- every visible on-screen window of **any layer** overlapping the rect is checked — floating panels, sheets, palettes and the **desktop itself** (so denylisting Finder blocks every grab, because its desktop icons are behind everything) — matching its title, owning app name, bundle id or executable path (from `ps`); a window that publishes no title is treated as unknown, not untitled;
- while a process rule is active, a window whose app name or executable path can't be read blocks the frame, and without Screen Recording permission a title rule blocks it;
- the window list is read **before and after** each grab and either denial discards the pixels. Residual gap: a protected window that appears and disappears entirely within the grab (~100 ms) isn't seen.
With a denylist active, `window` targeting answers "not found", "ambiguous" and "protected" with the same message, so a caller can't probe which private titles are open.

Hardening on macOS: helpers are run by absolute system path (an inherited `PATH` can't substitute them), speech text goes to `say` on stdin rather than in its arguments, `poll_change` admits at most 4 queued calls per `watchId` and captures plus polls at most 16 at once, the menu bar is treated as part of the frontmost app (a denylisted app in front blocks grabs that touch it), temp screenshots are removed on SIGTERM/SIGHUP and swept on the next start after a crash, the speech queue holds at most 4 utterances, and an invalid `VORTEX_CU_DENY_*` env override is ignored (with a warning) instead of erasing the config-file denylist.

While a denylisted app has an off-screen window (minimized, hidden, or on another Space), grabs touching the Dock's edge band (160 pt on the Dock's side of each display) are blocked, because a minimized window's live thumbnail sits in the Dock (skipped when "Minimize windows into application icon" is on).

**Reply voice on macOS.** The turn-end hook reads the closing reply with the same renderer as `speak` (the neural voice, or `say` when the model is missing or the renderer fails) under the same speak lock and voice schedule. Unlike on Windows it waits for the reading to finish before exiting — the macOS renderer drops a reading whose parent process is gone — which is harmless because the hook is wired `async`. Diagnostics land in `~/.vortex/computer-use/reply-voice-diag.jsonl`.

Known macOS speech limits: turn-taking uses a loopback port per user; if a host is not allowed to listen on loopback (a strict sandbox) it speaks without waiting for the others rather than staying silent, and an unrelated program occupying those ports makes speech wait or skip. Waiting is polling, so across hosts the first to ask is not guaranteed to speak first. Deliberately suspending (SIGSTOP) these processes is out of scope: in the few-microsecond window between starting a player and arming its detached reaper, a suspend-then-kill combination can hold the speakers until the player is resumed or killed, and "did playback start?" is judged from a 1.5 s cutoff, so a player that fails later than that leaves the line silent and one interrupted early can have its start repeated by the fallback voice.

Known macOS limits (phase 1): the denylist is checked right before and right after each grab, so a protected window that moves into the rect and back out between the two checks (a few hundred milliseconds) is not caught; `classify_activity` reports the *active app*, so a non-activating floating panel of another app that holds keyboard focus is not what it classifies (nothing of that panel is returned). Process rules trust the app's executable URL first and `ps` second; a process that deliberately disguises its `argv[0]` as another absolute path can evade a path rule — the denylist hides your own sensitive apps from captures, it is not a defense against a hostile local program (which could read the screen itself).

The macOS logic has a unit suite in the source repository (`npm run test:mac` in `modules/computer-use`; it is not shipped in the npm package).

## Install

```
npm i @vortex-os/computer-use
```

Peer dependency: `@vortex-os/base` (`>=0.3.0 <1.0.0`). The MCP SDK (`@modelcontextprotocol/sdk`) is an optional dependency, loaded only when the server runs. No native build step. Two commands come with it: `vortex-mcp-computer-use` (the MCP server, below) and `vortex-voice-override` (see *Voice schedule* above).

### Register the MCP server

The package ships a `vortex-mcp-computer-use` bin that launches the stdio server. Register it with your agent host. For Claude Code, add it to `.mcp.json`:

```json
{
  "mcpServers": {
    "vortex-computer-use": {
      "command": "npx",
      "args": ["vortex-mcp-computer-use"]
    }
  }
}
```

> Use a server name other than the reserved `computer-use` (e.g. `vortex-computer-use`) — some hosts reserve `computer-use` and will silently skip a server with that exact name. MCP servers load at session start, so **restart the agent** after adding it.

### Optional: read replies aloud (Stop hook)

The `speak` tool only voices what the agent decides to say. To have the **closing reply** read aloud at the end of every turn (Windows and macOS — see *Spoken replies* above), add the backstop hook to `.claude/settings.json`. The second `node` is the fallback for shells that don't expand `${CLAUDE_PROJECT_DIR}` (same two-step form as `.claude/settings.example.json`). Keep `"async": true`: the hook waits for the transcript to settle and, on macOS, for the reading to finish, and must not hold up the turn.

```json
{
  "hooks": {
    "Stop": [
      { "hooks": [ { "type": "command", "async": true,
        "command": "node \"${CLAUDE_PROJECT_DIR}/node_modules/@vortex-os/computer-use/scripts/speak-reply-hook.mjs\" || node \"node_modules/@vortex-os/computer-use/scripts/speak-reply-hook.mjs\" || $(exit 0)" } ] }
    ]
  }
}
```

For **Codex CLI** (tested against 0.177.4 session records), merge the following into
the trusted instance's `.codex/hooks.json` once. Launch from the instance root.
For other working directories, replace the script path with its quoted absolute path.
Review the command with `/hooks` before enabling it. See the [Codex hook reference](https://learn.chatgpt.com/docs/hooks).

```json
{
  "hooks": {
    "Stop": [
      { "hooks": [ { "type": "command", "async": true,
        "command": "node \"node_modules/@vortex-os/computer-use/scripts/speak-reply-hook.mjs\" --codex" } ] }
    ]
  }
}
```

Both hosts use the same schedule, voice selection, redaction and reading budget.
The Codex adapter looks for the start of the same turn and a completed
`final_answer` message whose text matches the Stop answer. It ignores progress
messages. A missing turn ID, answer or transcript path causes an early return
before the hook writes diagnostics.
A completed `speak` call from `computer-use` or `vortex-computer-use` in that
turn suppresses a second reading. Mark progress calls
with `coversReply: false`. Missing or unfamiliar transcript records leave the
backstop silent. Direct speech still works. Do not register the same hook twice.

To check the hook, ask for a short plain-text reply during an allowed speech
window. Look for the matching timestamp in `reply-voice-diag.jsonl`. The hook
uses the first applicable directory in this order.

1. The directory set by `VORTEX_CU_STATE_DIR`, if nonempty.
2. `%LOCALAPPDATA%\vortex-computer-use` when `LOCALAPPDATA` is set, normally on Windows.
3. `~/.vortex/computer-use` otherwise.

A `spoken: true` entry means the hook prepared text for playback.
Confirm that you hear the reply once. Common skip reasons include
`voice-schedule` (muted), `agent-spoke` (already covered), `no-closing-text`
(no matching, stable final answer) and `no-published-voice` (no session voice
available). Verify that the computer-use server is running for this session.

Turn it off without editing settings with `VORTEX_CU_REPLY_VOICE=off`; tune it with the `replyVoice` section of `computer-use.config.json`.

## Privacy & redaction

Whatever you point this at is sent to your AI model. Two controls reduce accidental exposure; both run in the backend **before** any pixels or text reach the model:

1. **Denylist (the primary control).** List window titles or process names that must never be captured. If a listed window is visible anywhere inside a capture region, the whole capture is refused (`{ "redacted": true }` — no image, no text). This is the reliable defense against accidentally capturing a password manager or banking window during a watch.
2. **Password-field masking.** In `read_ui`, fields the OS reports as password inputs are dropped (no value, no text, children not traversed).

Copy `computer-use.config.example.json` to **`computer-use.config.json` in your instance root** (the folder you launch the agent from — i.e. next to `.mcp.json`), or point `VORTEX_CU_CONFIG` at an explicit path, to configure the denylist; or set `VORTEX_CU_DENY_TITLES` / `VORTEX_CU_DENY_PROCS` (JSON arrays). Do **not** put it inside `node_modules` — that is wiped on every reinstall. **The denylist is read once at startup — restart the server after changing it.**

**Honest limits.** This is *not* comprehensive secret-scanning. A plaintext token shown in a text editor or terminal (not a password field, not a denylisted window) will still be captured. Pixel-level password masking is intentionally out of scope. Capture images are volatile — held only long enough to send, then deleted; they are never written to disk persistently.

### Audit

Each perception call appends one metadata line (timestamp, tool, output size, a keyed HMAC of the output, and an HMAC of the window title) to a daily JSONL log under your user-local app data (`%LOCALAPPDATA%\vortex-computer-use\audit\`) — outside the synced instance data. **No raw images and no plaintext window titles are stored.** If the audit key can't be set up, perception still works and a warning is printed.

## Verify

```
npm run verify        # node scripts/verify.mjs — Windows harness; needs a desktop session; captures the real screen
npm run test:mac      # node scripts/test-mac-backend.mjs — macOS backend logic, pure unit tests (any OS)
npm run test:mac-audio # node scripts/test-mac-audio.mjs — macOS speak lock + voice claim (no audio played)
npm run test:filter   # node scripts/test-noise-filter.mjs — pure unit tests, no screen needed
npm run test:speech   # node scripts/test-speech-safety.mjs — pure unit tests (provenance/shaping/budget)
npm run test:vlm      # node scripts/test-vlm.mjs — pure unit tests (config/trust-tier/protocol)
```

`verify` exercises every tool plus the redaction/audit gate (denylist blocking across all capture modes, no over-block, no title leak, audit written with no plaintext). The `test:*` scripts check the noise-filter, speech-safety, and VLM-protocol logic deterministically (no screen/audio/network). Three live harnesses drive the real screen: `node scripts/verify-watch.mjs` (background watch: settle → event → frame, denylist blindness, cleanup), `node scripts/verify-reflex.mjs` (reflex triggers → local speech, rendered to WAV so it stays silent), and `node scripts/verify-vlm.mjs` (the `vision` path against a mock local endpoint: synthetic-probe, real-crop only on a trigger, degrade-to-OCR).
