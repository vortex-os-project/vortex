# `.claude/` — Claude Code config

Per-instance Claude Code configuration. The framework repo ships only an
**example**; an instance opts in by copying it.

## SessionStart report hook

`settings.example.json` registers a `SessionStart` hook that runs the
**read-only** start-of-session report (`plugins/session-rituals/scripts/session-start-hook.mjs`):
fast-forward `git pull` (conflicts reported, never resolved; push never run),
an optional environment label, and the data-tree report injected as session
context. This is the operational session ritual — auto, not proposed (see
`AGENT.md` → "Default behaviors").

To enable it in your instance:

```sh
cp .claude/settings.example.json .claude/settings.json
# requires a built workspace so @vortex-os/* resolve:
npm run build
```

Environment label (optional): set `VORTEX_ENV=home` (or `work`, …), or put the
label on the first line of `.agent/environment`. Signal-based auto-detection
is a later slice. Disable per-behavior auto-records via `vortex.autoRecord.*`
(forthcoming).

## SessionEnd worklog net

`session-end-hook.mjs` is the worklog safety net. The in-session agent is the
primary path — it writes the rich worklog at wind-down (it has the
conversation and can summarize). This hook only catches the gap: if the
session did **persistent work** (uncommitted changes, or a commit dated today)
and the day has **no** worklog, it creates one — at most one entry per day.
Trivial chat-only sessions (clean tree, no commits) create nothing; a non-git
instance skips the net entirely (agent-only).

Still later slices: historical backfill from the session archive, signal-based
environment auto-detection, and `vortex.autoRecord.*` config to toggle each
auto-behavior.
