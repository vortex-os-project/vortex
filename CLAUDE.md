# CLAUDE.md

This is the first file Claude Code reads when working in VortEX.

## Route to Unified Entry

Read [`AGENTS.md`](./AGENTS.md) first — it is the single source of truth.

This `CLAUDE.md` holds only Claude Code-specific supplements. For everything else, refer to `AGENTS.md`.

## Claude Code-Specific Config

- Dedicated dir: `.claude/`
- Shared dir: `.agent/`

`.claude/settings.json` and `commands/` are populated by `/vortex init` — it wires the SessionStart/End hooks and installs the agent-mediated slash commands.

## Reasoning effort

Claude Code exposes a reasoning/effort level you cannot read as a value. When `AGENTS.md` → "Working style" calls for an effort change, recommend a *target* ("this looks like high-effort work — raise it if you're below that") rather than asserting the current setting. The user changes it on their side; it takes effect from the next turn, not the current one.

## Status

**Current phase: Phase 11 shipped** — `@vortex-os/memory-extended@0.5.0` + session catch-up (auto-archive at session start) + agent-mediated commands. Next: Phase 12 (dev-toolkit). See `AGENTS.md` → "Current Phase".
