# CLAUDE.md

This is the first file Claude Code reads when working in this VortEX instance.

## Shared rules (required — auto-loaded)

The rules shared by every agent in this instance live in `AI-RULES.md`, imported here so Claude Code loads it automatically at launch:

@AI-RULES.md

Your own always-on rules (the `scope: always` memories in `data/_memory`, gathered into one generated file) load the same way:

@data/_indexes/always-on.md

This `CLAUDE.md` holds only Claude Code-specific supplements; everything shared is in `AI-RULES.md` (above), and the procedures it points to are in `.agent/guides/`.

## Claude Code-specific config

- Dedicated dir: `.claude/`
- Shared dir: `.agent/`

`.claude/settings.json` and `.claude/commands/` are populated by `vortex init` — it wires the SessionStart / SessionEnd hooks (`npx --no-install vortex session-start` / `… session-end`) and installs the agent-mediated slash-commands.

## Reasoning effort

Claude Code exposes a reasoning/effort level you cannot read as a value. When the core rule "Match reasoning effort to the task" calls for a change, recommend a *target* ("this looks like high-effort work — raise it if you're below that") rather than asserting the current setting. The user changes it on their side; it takes effect from the next turn, not the current one.

## Claude Code's tools for the guides

- **Delegating** (the Agent tool, the Explore agent, custom agents, workflows): `.agent/guides/delegation.md` → Claude Code.
- **Cross-check and security review** (a clean-context sub-agent, `codex exec`, the privacy notice to give *before* the first Codex call, `/security-review`): `.agent/guides/cross-check.md` → Claude Code.

Read the guide before you use the tool for that purpose — the details (what to pass, what never to skip) are there, not here.
