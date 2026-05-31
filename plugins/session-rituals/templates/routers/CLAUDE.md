# CLAUDE.md

This is the first file Claude Code reads when working in this VortEX instance.

## Route to unified entry

Read [`AGENT.md`](./AGENT.md) first — it is the single source of truth for how this instance behaves.

This `CLAUDE.md` holds only Claude Code-specific supplements. For everything else, refer to `AGENT.md`.

## Claude Code-specific config

- Dedicated dir: `.claude/`
- Shared dir: `.agent/`

`.claude/settings.json` and `.claude/commands/` are populated by `vortex init` — it wires the SessionStart / SessionEnd hooks (`npx --no-install -p @vortex-os/base vortex session-start` / `… session-end`) and installs the agent-mediated slash-commands.

## Reasoning effort

Claude Code exposes a reasoning/effort level you cannot read as a value. When `AGENT.md` → "Working style" calls for an effort change, recommend a *target* ("this looks like high-effort work — raise it if you're below that") rather than asserting the current setting. The user changes it on their side; it takes effect from the next turn, not the current one.
