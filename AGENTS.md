---
type: agent-entry
version: 0.1.0
created: 2026-05-24
updated: 2026-06-03
status: active
---

# VortEX (monorepo) — Codex CLI entry

This is the file Codex CLI auto-loads when working on the VortEX framework monorepo. It holds only Codex-specific notes; the shared contributor rules for **every** agent live in `AI-RULES.md`.

## CRITICAL — load the shared rules first

The shared contributor rules — loading chain, repo layout, default behaviors, working style, current phase, quick start — live in **`AI-RULES.md`**. You MUST read and follow `./AI-RULES.md` **before responding to any request** — it is required reading, not optional.

👉 Read now: `./AI-RULES.md`

> Codex CLI has no auto-import directive, so this instruction *is* the load mechanism — do not skip it. Any other `AGENTS.md`-aware tool that reads this file must do the same: treat `AI-RULES.md` as the shared source of truth.

## Codex-specific config

- Dedicated dir: `.codex/`
- Shared dir: `.agent/`
