# AGENTS.md

This is the file Codex CLI (and other `AGENTS.md`-aware agents) auto-loads when
working in this VortEX instance.

## Route to unified entry

Read [`AGENT.md`](./AGENT.md) first — it is the single source of truth for how
this instance behaves. This `AGENTS.md` is only the auto-load entry point; the
full, host-agnostic behavior contract lives in `AGENT.md`.

## Working in a VortEX instance (summary)

VortEX rituals are agent-mediated: run the thin `vortex` CLI and present its JSON
result to the user in plain language — e.g. `npx vortex status`,
`npx vortex agenda`, `npx vortex recall "<query>"`, `npx vortex log "<update>"`.
Never hand-write into the reserved system directories under `data/`
(`worklog`, `decision-log`, `runbooks`, `hubs`, any `_*`) — go through the CLI.
