# CLAUDE.md

This is the first file Claude Code reads when working on the VortEX framework monorepo.

## Shared rules (required — auto-loaded)

The shared contributor rules live in `AI-RULES.md`, imported here so Claude Code loads it automatically at launch:

@AI-RULES.md

This `CLAUDE.md` holds only Claude Code-specific supplements; everything shared is in `AI-RULES.md` (above).

## Claude Code-Specific Config

- Dedicated dir: `.claude/`
- Shared dir: `.agent/`

`.claude/settings.json` and `commands/` are populated by `/vortex init` — it wires the SessionStart/End hooks and installs the agent-mediated slash commands.

## Reasoning effort

Claude Code exposes a reasoning/effort level you cannot read as a value. When `AI-RULES.md` → "Working style" calls for an effort change, recommend a *target* ("this looks like high-effort work — raise it if you're below that") rather than asserting the current setting. The user changes it on their side; it takes effect from the next turn, not the current one.

## Status

The framework ships as `@vortex-os/base` (see `docs/STATUS.md` for the current published versions) plus its optional add-ons. For the current milestone and what's next, see `AI-RULES.md` → "Current Phase" and `docs/roadmap.md`.
