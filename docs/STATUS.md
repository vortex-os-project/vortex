# VortEX — STATUS (living tracker)

> **Read this first when resuming framework work.** This is the live "where are
> we now" tracker: current state, what's done, what's pending, open issues, and
> the decision log. Companion docs: `roadmap.md` (forward design + principles),
> `architecture.md` (structure + the verified dependency model). Keep this
> feature-level; detailed per-session rationale lives in the maintainer's work
> log (dated TILs), not here.
>
> **Last updated: 2026-06-01 (morning) — base 0.4.0 + memory-extended 0.5.1 PUBLISHED & verified.**

## What VortEX is

A multi-agent personal AI work OS, distributed as the published package
`@vortex-os/base` plus an optional `@vortex-os/memory-extended` add-on. An
instance is a folder: `npm i @vortex-os/base` → `npx vortex init` → run a CLI
agent host (Claude Code / Codex / Gemini / Cursor) in it. Commands are
agent-mediated: a router/prompt tells the agent to run the thin `vortex` CLI and
present the JSON result.

## Publish state (verified 2026-06-01)

| Package | Version | npm | Notes |
|---|---|---|---|
| `@vortex-os/base` | 0.4.0 | **published 2026-06-01 (public, latest)** | tsup bundle; bin `vortex` verified working. 0.4.0 ships /curate + path-safety hardening + AGENTS.md routing. |
| `@vortex-os/memory-extended` | 0.5.1 | **published 2026-06-01 (public, latest)** | Self-contained add-on; peer `@vortex-os/base ^0.3.0 \|\| ^0.4.0`. (First republish attempt hit npm E409 from the post-unpublish name hold; a retry succeeded.) |
| `@vortex-os/core` | 0.1.1 | **private (intentional)** | bundled into base; never needs publishing. |
| `@vortex-os/proactive-curator` | 0.0.1 | not published | bundled into base; never needs publishing. |
| all other modules + session-rituals | 0.1.0 | not published | bundled into base. |

## Dependency model (one-liner — full detail in `architecture.md`)

- **base bundles everything except memory-extended** (tsup `noExternal: /^@vortex-os\/(?!memory-extended)/`). So base ships with `dependencies: { yaml }` only and is self-sufficient.
- **memory-extended is fully self-contained**: ZERO `@vortex-os/*` runtime imports (it inlines the small surfaces of core/proactive-curator it needs under `src/internal/`). Runtime dep: `yaml`. Peers: `@vortex-os/base ^0.3.0`, `better-sqlite3`; optional: `classic-level`, `@huggingface/transformers`, `@modelcontextprotocol/sdk`.
- **Consequence:** publishing base + memory-extended needs **no other `@vortex-os` package published**. core can stay private; proactive-curator can stay unpublished.

## Done (recent — newest first, with framework commit refs)

- `1bda6a4` memory-extended security: consolidate + mcp model-derived write paths validated (shared inline `assertSafeBasename`).
- `bdb0078` init seeds `AGENTS.md` so Codex CLI auto-loads the router (Codex auto-reads `AGENTS.md`, not `CODEX.md`).
- `fd3820e` proactive-curator hardening: hub/insight write paths (traversal/ADS/overwrite); `:`/NTFS-ADS denylist; exclusive create.
- `1fdba88` `/curate` preview enforces path-safety at preview time (layer 2).
- `e6579f2` `/curate` accept refusal hint routes path-safety vs overwrite correctly.
- `8b6bbf7` (earlier) `/curate` value loop v1: create-file/append-section, decline + 30-day coarse-fingerprint suppression, safe-fs gate. Agent smoke verified.
- base 0.3.0 published; first security review (7 fixes); CLI-ization (`npx vortex init`); catch-up engine; session rituals + hooks.

## Release gate

> **✅ RELEASED 2026-06-01:** base 0.4.0 + memory-extended 0.5.1 are live and verified. Clean-room install of both resolves with no peer conflicts (the widened `^0.3.0 || ^0.4.0` peer works), `npx vortex init` installs /agenda + /curate + /recall, better-sqlite3 installs prebuilt. **Remaining = host-layer e2e only:** run a real CLI agent in a fresh instance and exercise `/recall` (first use downloads the e5 model, ~470MB) and `/curate`. Steps 1-2 below are done; step 3's engine layer is done, host layer pending.

1. **base 0.4.0** — rebuild (picks up /curate + all hardening + AGENTS.md routing), bump, publish. Self-sufficient (bundles everything).
2. **memory-extended republish** — 24h npm cooldown (~2026-06-01 early AM) + bump + **widen peer `@vortex-os/base` from `^0.3.0` to include `^0.4.0`** so it accepts the new base. (No dependency-graph work needed — it's self-contained.)
3. **Clean-room e2e** — fresh `npm i` in a throwaway dir → `init` → session → catch-up → recall → curate, one loop. Engine layer is headless-verifiable; the host layer (a real CLI agent typing `/recall`, `/curate`) is the remaining manual gate.

## Open issues / deferred (do not block release)

- **Security (deferred, lower-risk):** symlink/realpath ancestor check in `validateDataRelativePath` (core left it as a deliberate async TODO).
- **Features (need their own design round):** hubs (`create-hub` in the curate loop), `update-file` (whole-file replace — highest data-loss risk, deliberately excluded from v1).
- **Codex-native surface:** Codex has no `.claude/commands`/hooks analog; baseline integration is "`AGENTS.md` tells the agent to run `npx vortex`". Richer = a Codex plugin (`.codex-plugin/`) or MCP server (memory-extended already ships an MCP slice). Future.
- **init robustness:** if a user already has their own `AGENTS.md`, init skips it (non-destructive) → that user never sees VortEX on Codex. Add a `nextActions` snippet to paste.
- **Tests:** a consolidate-`onAccept` hostile-filename test (the shared `assertSafeBasename` is currently covered via the mcp tests).
- **Chore:** `.gitattributes` to settle CRLF/LF diff noise on Windows.

## Decision log (key, with rationale)

- **Agent-mediated commands** — the agent (host LLM) makes the judgment; the thin `vortex` CLI does deterministic work. No API key / programmatic LLM invoker, since target hosts are already agents.
- **Filename denylist, not ASCII allowlist** — an ASCII allowlist would break non-Latin (e.g. Korean) document/hub names; reject only path-significant + Windows-reserved chars (incl `:` for NTFS ADS).
- **Codex router = `AGENTS.md`** — Codex CLI auto-loads `AGENTS.md` (verified empirically + with Codex); `CODEX.md` is kept as a legacy/manual supplement.
- **memory-extended is a self-contained add-on** — it inlines the core/proactive-curator surfaces it needs (under `src/internal/`) rather than depending on those packages, so `core`/`proactive-curator` can stay private/unpublished.
- **base bundles via tsup** — every `@vortex-os/*` except memory-extended is inlined; memory-extended + native deps stay external (reached via lazy `import()`), so base works standalone and the add-on is opt-in.
- **Path safety = structural containment for system dirs** — `validateDataRelativePath` rejects reserved system dirs (`hubs`, `_memory`, …); writes INTO those (hub generator, consolidate) instead pin a constant folder + enforce a safe basename.
- **Derived caches (sqlite) are not committed** — sync is by text (normalized transcripts); each machine rebuilds its index. Vectorization is lazy (first recall).
- **Public docs are feature-level** — added/fixed features only; detailed reasoning stays in the maintainer's dated work log.

## Corrections

- **2026-06-01:** An earlier claim that "memory-extended's published bundle requires `@vortex-os/core`/`proactive-curator` but doesn't declare them, blocking install" was **wrong** — those strings in `dist/` are JSDoc comments, not imports. memory-extended is self-contained. The release gate has no dependency-graph work.
