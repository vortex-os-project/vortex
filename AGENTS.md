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

## Dashboard pages and READMEs change with their code

A pull request that changes a file mapped in `_publish/scripts/dashboard-page-sources.json` must update the mapped page in the same pull request. Pages are the dashboard explainer pages and the root `README.md`, which lists commands. Package READMEs that ship to npm are checked at release instead, by their `docs-version` stamp. If the page is still accurate, update its `<!-- reviewed: ... -->` comment with a one-line reason (what you compared). The `docs-pages` check enforces that the page changed; reviewers compare the reason with the code diff. The reason is a review claim, not a proof that the page is correct.

## Codex-specific config

- Dedicated dir: `.codex/`
- Shared dir: `.agent/`
