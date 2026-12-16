---
type: agent-entry
status: active
---

# VortEX Instance — Codex CLI entry

This is the file Codex CLI auto-loads in this VortEX instance. It holds only Codex-specific supplements; the rules shared by **every** agent live in `AI-RULES.md`.

## CRITICAL — load the shared rules first

The shared rules for every agent in this instance are defined in **`AI-RULES.md`** (the core) and the guides it points to under `.agent/guides/`. You MUST read and follow `./AI-RULES.md` **before responding to any request** — it is required reading, not optional.

👉 Read now: `./AI-RULES.md`

👉 Then read: `./data/_indexes/always-on.md` — this user's own always-on rules (a generated file; if it is missing, run `npx vortex session-start` once, which builds it).

> Codex CLI has no auto-import directive, so this instruction *is* the load mechanism — do not skip it. Any other `AGENTS.md`-aware tool that reads this file must do the same: treat `AI-RULES.md` as the shared source of truth.

## Codex-specific supplements

- Dedicated dir: `.codex/`
- Shared dir: `.agent/`
- When setting up Codex CLI or discussing context and usage limits, offer the optional VortEX footer if the user has no custom footer. Explain that it changes Codex user settings for all projects on this machine. Only on acceptance, run `npx vortex statusline install --codex` from the trusted instance root and ask the user to restart Codex.

## Guides

`AI-RULES.md` is the core: it carries a table that says which guide under `.agent/guides/` to read in each situation. Read that guide **before acting** — the procedures are there, not in the core. Codex's own tools for the cross-check and the security review (`claude -p` for a cross-model check, a clean-context sub-task otherwise) are in `.agent/guides/cross-check.md` → Codex CLI.
