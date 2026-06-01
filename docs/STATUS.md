# VortEX — STATUS (living tracker)

> **Read this first when resuming framework work.** This is the live "where are
> we now" tracker: current state, what's done, what's pending, open issues, and
> the decision log. Companion docs: `roadmap.md` (forward design + principles),
> `architecture.md` (structure + the verified dependency model). Keep this
> feature-level; detailed per-session rationale lives in the maintainer's work
> log (dated TILs), not here.
>
> **Last updated: 2026-06-01 — base 0.4.0 + memory-extended 0.5.1 PUBLISHED & verified; session-archive Windows fix + multi-host catch-up landed in source (pending a patch release).**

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

- **Update lifecycle — MVP + doctor/adoption built** (pending release): `vortex init` writes an ownership manifest (`data/.vortex/ownership.json`); `vortex update [--templates-only] [--dry-run]` refreshes framework-owned templates (routers, slash-command prompts, config) from the installed package, hash-guarded — a file you edited is never overwritten (the new template is parked at `<file>.new`), pristine copies are replaced atomically (prior backed up under `data/.vortex/backups/`), and the manifest stays in agreement with disk even on a partial run. `vortex doctor` now reports the manifest's health and a `--repair-manifest` flag adopts an instance that predates the feature (conservative — never rewrites an existing or corrupt manifest). `data/.vortex/` is reserved framework metadata (curate can't write there). Three adversarial Codex review rounds across the two steps. See build order below for what's next.
- **Session archive — multi-host catch-up** (pending release): start-of-session catch-up now archives transcripts from every detected CLI host — **Claude Code, Codex, and Gemini** — not just Claude Code. One session-start folds in the sessions you ran with any of those agents in the same project, into a single searchable archive. Hosts that aren't installed are skipped automatically, so it's ~free on a single-agent machine. (Claude Desktop stays opt-in — it needs the `classic-level` dependency.) Hardening that landed with it (adversarial review): normalized transcript files are now **host-segregated** (`normalized/YYYY/MM/<host>/<id>.jsonl`, matching the raw copy) so two hosts can't collide on a shared session id; the Claude Code adapter isolates a single unreadable project dir instead of dropping the whole host; and the cwd slug trims a trailing separator.
- **Session archive — Windows fix** (pending release): the Claude Code adapter now reproduces Claude Code's project-dir slug exactly (every non-alphanumeric char → `-`, e.g. `C:\…` → `C--…`). Previously the drive colon was dropped (`C-…`), so the per-project match never resolved on Windows and the archive stayed empty there. Regression tests cover the Windows and POSIX slug forms.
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

- **Patch release pending (batched)** — accumulated, verified-in-source, not yet published:
  - session-archive Windows fix (memory-extended) — Claude Code project-dir slug encoding.
  - multi-host catch-up (base, via bundled session-rituals) — default adapters now Claude Code + Codex + Gemini.
  - automatic session/memory vectorization (base + memory-extended) — see below.
  - shipped agent guidance (templates, base): sub-agent/context-economy delegation (AGENT.md principle + CLAUDE.md tools) and the framework-owned-vs-`data/` separation convention (so updates never clobber user rules) — see "Update lifecycle" below.

  Maintainer policy (2026-06-01): **don't publish per fix** — keep accumulating verified changes and ship `base` + `memory-extended` together in one patch republish. Until then these reach a given instance only via a local `node_modules` bridge.

- **Security (deferred, lower-risk):** symlink/realpath ancestor check in `validateDataRelativePath` (core left it as a deliberate async TODO).
- **Update lifecycle — version awareness + `vortex update` (designed, not built):** instances have no way to learn a newer `@vortex-os/base` exists or to refresh their installed templates. Code updates via `npm update` (commands call `npx vortex`), but the install-once templates (routers, command prompts) never refresh — improvements are stranded. **Shipped now (the safe foundation):** a framework-owned-vs-`data/` separation convention in the templates — user rules live in `data/` (untouched by updates), routers/prompts are framework-owned and refreshable. **To build:** (1) a session-start version check (installed base vs npm latest, cached ~daily) that surfaces "vX.Y available — <highlights>; run `npx vortex update`"; (2) `vortex update` that refreshes only framework-owned templates, never `data/`. Open design questions: network check vs package-metadata-only (start-up latency / offline); changelog source (bundled CHANGELOG vs GitHub releases); template merge semantics (replace vs 3-way when the user edited a framework file). Adversarial design review (Codex) added concrete must-haves: **ownership manifest** (path + template id + version + hash; update replaces only on hash match, else conflict report + `.new`/`.local`, and `doctor` flags locally-modified framework files); **data-format migrations** (separate from "never clobber content" — schema version + backup/rollback/dry-run); **version check default offline/opt-in** (`updates.check: off|manual|daily`, disclose host, hard timeout); **`vortex update` self-diagnoses** (current/latest version + package manager + exact command — don't assume npm literacy). See decision-log `2026-06-01-update-lifecycle` (maintainer's instance).
- **Update lifecycle — pre-build Codex review done; refined design + build order:** The single most important thing is the **manifest/update transaction model** — never overwrite a user-edited framework file, never record a manifest state that disagrees with disk. Refinements: `vortex update` is the **one** command (detect package manager → show exact install command → confirm → install → **re-exec the new binary** → apply templates; avoid "npm update then vortex update"); manifest stores **both** `sourceSha256` (shipped template) and `installedSha256` (copied file), compare current file to `installedSha256`; **atomic** apply (stage to temp → rename → write manifest last; `doctor` detects partial state); back up replaced files under `data/.vortex/backups/` before replacing; conflicts → `<file>.new` only; reserve **`data/.vortex/`** as framework metadata (explicit carve-out from "data/ is yours"); ship a build-time **template index** (`templateId` stable across path moves, path, version, sha256) + machine-readable **`release-notes.json`** (no npm scraping); version check **defaults `off`** (`updates.check: off|manual|daily`, host disclosed, hard timeout, cached); migrations are **dry-run-first, explicit-confirm, scoped backups** (never auto-mutate `data/` on a plain update); `init` writes the manifest from day one, existing instances `--adopt`/`doctor --repair-manifest`. **Build order:** (1) MVP — template index + `init` manifest + `vortex update --templates-only` (local, conflict `.new`, backups, manifest-last); (2) `doctor` checks + adoption; (3) one-command package update with re-exec; (4) version awareness (default off); (5) migrations (dry-run). **(1) is BUILT** (pending release): `init` writes `data/.vortex/ownership.json` (per file: `sourceSha256` + `installedSha256`, `null` = diverged/foreign → never auto-replaced); `vortex update [--templates-only] [--dry-run]` reconciles instance copies against the installed package — pristine → atomic replace (prior backed up under `data/.vortex/backups/`), user-edited → `<file>.new` (file untouched), missing → restore, new → install, removed-upstream → kept + untracked. Transaction model verified: per-file try/catch records the real on-disk post-state so the manifest always matches disk (no phantom conflicts on a partial run), apply-time re-checks close the plan→apply TOCTOU window for replace/install/restore, `.new` writes never clobber a user's in-progress merge (backed up first), dry-run writes nothing. Two adversarial Codex rounds folded in. **(2) is BUILT** (pending release): `vortex doctor` gained an `ownership-manifest` check (present? consistent? counts stock / you-edited / your-own / missing) and a `--repair-manifest` flag that adopts an instance lacking a manifest — conservative: it never rewrites an existing manifest (would downgrade an edited file to foreign) and refuses to silently rebuild a *corrupt* one (reports it for manual restore). `inspectOwnership`/`repairOwnershipManifest` are read-only/idempotent; doctor never crashes on a locked/corrupt file. One adversarial Codex round folded in (corrupt-manifest non-rewrite, locked-file safety, entry-shape validation). **Next: (3) one-command package update with re-exec; (4) version awareness (default off); (5) migrations (dry-run).**
- **Memory two-tier loading — implemented:** `data/_memory/` loads as **always-on rules** (`scope: always` frontmatter — session start now **injects their bodies**, so they actually load, not just get named) + **on-demand** (scan the one-line `_INDEX.md`, read a body only when relevant). `reindex` emits a `범위`(scope) column in `_INDEX.md` (only when some entry sets scope); session-start lists the always-on rules, injects their bodies (capped at 16 rules / 4k chars each), and flags a stale index (missing `_INDEX.md` with memories present, or a memory newer than it → run `reindex`). Tests in index-generator + session-rituals verify. Marker = frontmatter `scope` (filename-prefix alternative left open). Deferred refinement: detect *deleted* memories by diffing `_INDEX` wiki-links vs current slugs; split machine-context from the user-facing banner if always-on bodies grow.
- **Automatic session/memory vectorization (implemented in source; in the batch):** session start now vectorizes after catch-up so recall — including the ambient "did we discuss this?" path — stays current without a manual `/recall`. Design as decided: the ~470 MB model is acquired only once, behind a plain-language opt-in driven by the agent (`/recall` + AGENT.md templates); the automatic path can **never** trigger a download because it uses a `localFilesOnly` embedder (cache miss → fails in ~90 ms, no network — verified) and is additionally gated on the index db existing + `autoRecord.vectorize` (default on). Both passes are **incremental** (`onlyMissing`): only new sessions and newly-added memories are embedded. Adversarially reviewed (Codex) — the original db-exists-only gate would have allowed an unprompted blocking download; fixed with `localFilesOnly`. **Caveat:** a memory *edited in place* keeps its prior vector until a full `npx rebuild-memory-vector` (presence, not content-hash, is the incremental skip test); its sqlite hard-filter row is always current. A content-hash skip (precise edit detection) is the follow-up if it matters.
- **Catch-up cost on large histories (deferred):** start-of-session catch-up passes no `since` bound, so a host with years of transcripts is fully enumerated each start (the Codex adapter also peeks each candidate's first line for its cwd). Correctness is fine (already-ingested sessions are skipped), but the enumeration is wasted work. Needs its own design round — a `since` bound derived from archive metadata, or an adapter-side cwd index/cache. Cheap today (new instance, little history); revisit if a host's history grows large.
- **Features (need their own design round):** hubs (`create-hub` in the curate loop), `update-file` (whole-file replace — highest data-loss risk, deliberately excluded from v1).
- **Codex-native surface:** Codex has no `.claude/commands`/hooks analog; baseline integration is "`AGENTS.md` tells the agent to run `npx vortex`". Richer = a Codex plugin (`.codex-plugin/`) or MCP server (memory-extended already ships an MCP slice). Future.
- **init robustness:** if a user already has their own `AGENTS.md`, init skips it (non-destructive) → that user never sees VortEX on Codex. Add a `nextActions` snippet to paste.
- **Tests:** a consolidate-`onAccept` hostile-filename test (the shared `assertSafeBasename` is currently covered via the mcp tests).
- **Chore:** `.gitattributes` to settle CRLF/LF diff noise on Windows.

## Decision log (key, with rationale)

- **Catch-up sweeps all CLI hosts by default** — start-of-session catch-up registers the Claude Code, Codex, and Gemini adapters (not just the running host), so the one host with a reliable session-start hook (Claude Code) also archives the other agents' same-project sessions. Absent hosts cost nothing (`detect()` returns false). Claude Desktop is excluded from the default because it requires the optional `classic-level` dependency.
- **Adapter cwd slug must mirror the host exactly** — the Claude Code adapter encodes a cwd the same way Claude Code does (every non-alphanumeric → `-`) because the result is compared against real on-disk directory names; dropping the drive colon silently broke the match on Windows.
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
