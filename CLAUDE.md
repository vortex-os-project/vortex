# CLAUDE.md

This is the first file Claude Code reads when working in VortEX.

## Route to Unified Entry

Read [`AGENT.md`](./AGENT.md) first — it is the single source of truth.

This `CLAUDE.md` holds only Claude Code-specific supplements. For everything else, refer to `AGENT.md`.

## Claude Code-Specific Config

- Dedicated dir: `.claude/`
- Shared dir: `.agent/`

`.claude/settings.json` and `commands/` are populated by `/vortex init` — it wires the SessionStart/End hooks and installs the agent-mediated slash commands.

## Status

**Current phase: Phase 11 shipped** — `@vortex-os/memory-extended@0.5.0` + session catch-up (auto-archive at session start) + agent-mediated commands. Next: Phase 12 (dev-toolkit). See `AGENT.md` → "Current Phase".
