# `.claude/` — Claude Code config

Claude Code configuration for a VortEX instance. This repository ships only an
**example** (`settings.example.json`). In a normal install you do not copy it by
hand: `npx vortex init` writes `.claude/settings.json` for you, with the session
hooks, the guard hooks and the slash commands in `.claude/commands/`, and
`vortex update` keeps that wiring current (merge-safe: your own entries stay).

## The session hooks

`settings.example.json` shows the two session hooks. Both call the `vortex` CLI
from `@vortex-os/base`, and each falls back to `npx --no-install` and finally to
`$(exit 0)` (a bare `exit 0` is not a valid last leg in PowerShell 7), so a
missing install never breaks Claude Code.

- **SessionStart → `vortex session-start`.** The start-of-session ritual:
  fast-forward `git pull` (conflicts are reported, never resolved; it does not
  push unless you turned on `sync.autoPush`), the environment label, a reindex of a stale memory index, catch-up of
  finished conversations into the archive (needs `@vortex-os/memory-extended`), and the session report injected as
  context for the agent, which relays it in its first reply.
- **SessionEnd → `vortex session-end`.** With `@vortex-os/memory-extended`
  installed, saves the ending conversation into the archive and commits it (unless
  `autoRecord.archiveCommit` is off); it pushes only if you turned on `sync.autoPush`. It
  never blocks shutdown, and anything it misses is picked up at the next session
  start. Turn it off with `autoRecord.archive` or `autoRecord.archiveAtEnd`.

Days that had commits but no worklog are flagged at session start, and the
agent backfills them from the archive or the git history.

## Config (`.agent/vortex.json`)

Optional tuning of the automatic behaviors; start from
`.agent/vortex.example.json`. A missing file means the built-in defaults apply
(automatic records on, `sync.autoPush` off); the environment label can still come
from `VORTEX_ENV` or `.agent/environment`.

- `autoRecord.*` — set a key to `false` to turn that behavior off. The common
  ones are `sessionStart`, `worklog`, `decision`, `ambientRecall`, `archive`,
  `archiveAtEnd`, `handoff`, `reindex` and `vectorize`; the full list with
  defaults is in `core/src/config.ts`.
- `updates.check` — `"session"` (default) checks npm once per session; `"off"`
  turns the check off.
- `sync.autoPush` — after the archive commit at session start and end, push the
  branch: every unpushed commit goes, not only the archive (off by default). The
  optional mid-session tick pushes only when every unpushed commit is archive-only.
- `environments[]` — ordered rules; the first match sets the environment label.
  Each rule has a `label` plus one signal: `pathExists` (an absolute path that
  exists only on that machine), `hostname`, or `envVar` (a bare name, or
  `{ name, equals }`). Resolution order: these rules, then `VORTEX_ENV`, then the
  first line of `.agent/environment`.

What runs automatically and what the agent only proposes is described in
`AI-RULES.md` ("Default behaviors").
