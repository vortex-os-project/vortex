# `.claude/` — Claude Code config

Per-instance Claude Code configuration. The framework repo ships only an
**example**; an instance opts in by copying it.

## SessionStart report hook

`settings.example.json` registers a `SessionStart` hook that runs the
**read-only** start-of-session report (`plugins/session-rituals/scripts/session-start-hook.mjs`):
fast-forward `git pull` (conflicts reported, never resolved; push never run),
an optional environment label, and the data-tree report injected as session
context. This is the operational session ritual — auto, not proposed (see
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

## SessionEnd worklog net

`session-end-hook.mjs` is the worklog safety net. The in-session agent is the
primary path — it writes the rich worklog at wind-down (it has the
conversation and can summarize). This hook only catches the gap: if the
session did **persistent work** (uncommitted changes, or a commit dated today)
and the day has **no** worklog, it creates one — at most one entry per day.
Trivial chat-only sessions (clean tree, no commits) create nothing; a non-git
instance skips the net entirely (agent-only).

Still later: historical backfill from the session archive (summarizing past
archived sessions into worklogs).

## Config (`.agent/vortex.json`)

Optional per-instance tuning of the auto-behaviors — copy `.agent/vortex.example.json`
to `.agent/vortex.json`. A missing file means all auto-records on, no environment.

- `autoRecord.{sessionStart,worklog,decision,ambientRecall}` — set any to
  `false` to turn that auto-behavior off.
- `environments[]` — ordered rules; the first match sets the environment label
  (generalizes the home/work `Test-Path` pattern). Each rule has a `label` plus
  one signal: `pathExists` (an absolute path present only on that machine),
  `hostname`, or `envVar` (a bare name, or `{ name, equals }`).
