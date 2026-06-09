# `.claude/` — Claude Code config

Per-instance Claude Code configuration. The framework repo ships only an
**example**; an instance opts in by copying it.

## SessionStart report hook

`settings.example.json` registers a `SessionStart` hook that runs the
start-of-session ritual (`plugins/session-rituals/scripts/session-start-hook.mjs`):
fast-forward `git pull` (conflicts reported, never resolved; push never run),
an optional environment label, an idempotent reindex of a stale memory index
(the one write here, gated by `autoRecord.reindex`), session catch-up, and the
data-tree report injected as session context. This is the operational session ritual — auto, not proposed (see
`AGENTS.md` → "Default behaviors").

To enable it in your instance:

```sh
cp .claude/settings.example.json .claude/settings.json
# requires a built workspace so @vortex-os/* resolve:
npm run build
```

Configuration lives in `.agent/vortex.json` (see "Config" below) — toggle any
auto-behavior off, and declare how this machine's environment is detected.
Environment label resolution order: config `environments` signal rules →
`VORTEX_ENV` → the first line of `.agent/environment`.

## SessionEnd is a no-op; the worklog net is at SessionStart

`session-end-hook.mjs` (and `vortex session-end`) do nothing. An earlier version
dropped an empty placeholder worklog here as a "net," but an empty stub is still
a worklog file *by date*, so SessionStart's gap detection (`detectWorklogGaps`)
treated the day as logged and never surfaced it — the stub masked the very gap
it was meant to flag, and left empty files to clean up. The script and command
are kept (no-op) so an existing instance's SessionEnd wiring still resolves.

The net now lives solely at **SessionStart**: it flags days that had commits but
no worklog (git-based, over the gap window), and the in-session agent backfills
them — reconstructing from the session archive when present, or from git history
otherwise. The agent remains the primary path, writing the rich worklog at
wind-down.

## Config (`.agent/vortex.json`)

Optional per-instance tuning of the auto-behaviors — copy `.agent/vortex.example.json`
to `.agent/vortex.json`. A missing file means all auto-records on, no environment.

- `autoRecord.{sessionStart,worklog,decision,ambientRecall}` — set any to
  `false` to turn that auto-behavior off.
- `environments[]` — ordered rules; the first match sets the environment label
  (generalizes the home/work `Test-Path` pattern). Each rule has a `label` plus
  one signal: `pathExists` (an absolute path present only on that machine),
  `hostname`, or `envVar` (a bare name, or `{ name, equals }`).
