# Development

> Stack, commands, module-authoring contract, and the `@vortex-os/core` API surface.
> Load this document when actively writing or modifying code in the repository.
> For module structural rules (dependency policy, split criteria), load `architecture.md` instead.

## Naming convention

The repository uses two coordinated naming styles depending on scope:

| Context | Style | Example |
|---|---|---|
| npm package name | brand prefix | `@vortex-os/base`, `@vortex-os/memory-extended` |
| Workspace directory | bare concept | `core/`, `modules/memory-system/` |
| Published add-on | brand prefix, same monorepo | `@vortex-os/ontos` in `modules/ontos/` |

**Rule** — brand prefix where the namespace is global (npm registry), bare concept where the brand is implicit (already inside `vortex/`). This matches the pattern used by Vue, pnpm, and Astro monorepos.

Add-ons published on their own (`memory-extended`, `ontos`, `computer-use`, `code-map`) also live in this repository under `modules/`; each one's `package.json` sets `repository.directory` to its folder. There are no separate add-on repositories.

When creating a new module (a workspace bundled into `@vortex-os/base`):
- Directory: `modules/<concept-name>/` (no `vortex-` prefix).
- `package.json` `name`: `"@vortex-os/<concept-name>"`.
- README title: matches the package name, `# @vortex-os/<concept-name>`.

## Versioning (SemVer, strict 0.x)

All `@vortex-os/*` packages are pre-1.0, so follow the **0.x reading of SemVer**, not the 1.x one:

- **Backward-compatible change (a feature OR a fix) → bump the PATCH** (`0.18.0 → 0.18.1`).
- **Breaking change (public API or a behavior consumers rely on) → bump the MINOR** (`0.18.x → 0.19.0`).

In 0.x the **minor digit is the "breaking" line**, because that is exactly where the npm caret stops: `^0.18.0` resolves to `>=0.18.0 <0.19.0`, and `^0.2.1` to `>=0.2.1 <0.3.0`. So a *compatible* change shipped as a patch is auto-picked-up by a caret-pinned consumer on a plain `npm install`, while a *minor* bump is held back until the pin is raised deliberately — which is the signal we want a breaking change to send. (Releasing compatible work as a minor would wrongly signal "breaking" AND block the caret auto-update; releasing breaking work as a patch would silently push an incompatible change onto pinned consumers. Neither is acceptable.)

`base` is updated via `npm i @vortex-os/base@latest` (explicit `@latest` ignores the caret), but **add-ons are pulled through their `package.json` caret pin**, so honoring this rule is what lets a compatible add-on release reach existing instances. Decided 2026-06-16 after a stale `^0.2.1` pin reinstalled an old add-on while a compatible `0.7.0` sat unreachable.

## Stack

- **Runtime**: Node.js >= 22.
- **Language**: TypeScript (ES2022, ESM, `"type": "module"`).
- **Repository layout**: npm workspaces. `core/` and every `modules/<name>/` is its own workspace.
- **Compiler**: `tsc` per workspace; each workspace emits to its own `dist/`.

## Commands

Run from the repository root:

```
npm install            install all workspace dependencies
npm run build          build every workspace that defines a build script
npm run typecheck      run tsc --noEmit on every workspace
npm test               same as `npm run verify`
npm run verify         run each workspace's `verify` script (its scripts/verify.mjs suite)
npm run test:tooling   run the tests for repository tooling in scripts/ (PR checks, privacy guard, dashboard)
```

## `/vortex sync` — one-command developer pull-and-rebuild

After `git pull` brings in upstream changes, the checkout is **not** ready to use until `npm install` (lock changes) + `npm run build` (compile TypeScript to `dist/`) have been re-run. `dist/` is gitignored, so an unrebuilt checkout produces stale-dist verify failures.

`/vortex sync` chains the four steps and stops on the first failure:

```
git pull → npm install → npm run build → npm run verify
```

Flags:

| Flag | Behavior |
|---|---|
| `--dry-run` | Print the plan; do not execute any step. |
| `--skip-pull` | Skip `git pull` (already pulled by hand). |
| `--skip-install` | Skip `npm install` (lock file unchanged). |
| `--skip-build` | Skip `npm run build` (no source touched). |
| `--skip-verify` | Skip `npm run verify` (you want a fast rebuild only). |

On failure, the result carries `failedAt` (which step) plus `stdoutTail` / `stderrTail` so the host can surface the underlying error without re-running anything.

End users who consume VortEX from the npm registry do not need `/vortex sync` — `npm install @vortex-os/*` ships the pre-built `dist/` from the published package. Sync is the framework-developer path only.

## Adding a module

Every new module under `modules/<name>/` is created as a workspace and must:

1. Have its own `package.json` declaring `@vortex-os/core` as a dependency:
   `"@vortex-os/core": "*"` (npm workspaces link it to the local `core/`).
2. Have its own `tsconfig.json` extending `../../tsconfig.base.json`.
3. Expose its public API through `src/index.ts`.
4. Provide a top-level `README.md` written as if the rest of VortEX did not exist.
5. Import from `@vortex-os/core` only — never from another module directly.

For the underlying rules behind these requirements, see `architecture.md`.

## Scripts — per-module ownership

Each module owns the scripts that operate on its data, under `modules/<name>/scripts/`. A `verify.mjs` per module is the conventional validator; it is exposed via the module's `package.json` as `npm run verify` and aggregated at the root via `npm run verify` (which delegates to `npm run verify --workspaces --if-present`).

This module-owned pattern keeps each module's scripts next to the code they test. See `modules/memory-system/scripts/verify.mjs` and `modules/worklog/scripts/verify.mjs` for reference implementations.

Repository-root `scripts/` is reserved for **cross-cutting** scripts that span multiple modules or operate on the repo as a whole (releases, audits, one-shot imports). See `scripts/README.md` for that convention.

Instance-specific one-shot scripts (e.g. a migration from a prior system) belong only in that instance's `scripts/` and are not promoted upstream.

## Authoring under Proactive-Suggestion-First

When writing a module or command that produces user-facing structure (a file, a directory, a memory entry, a hub, an index), the following code-side rules apply. They translate the **Proactive-Suggestion-First** UX principle from `architecture.md` into authoring conventions.

1. **Propose, do not auto-create.** If a module decides *"this conversation looks like a worth-capturing insight"* or *"5 docs about topic X have accumulated"*, the code emits a **proposal object** — never silently writes the file. The host surfaces the proposal to the user; only on accept does the code write. A proposal carries enough preview content that the user can decide without further round-trips (e.g. the proposed filename, the first paragraph, the categories that will be cross-linked).

2. **Threshold + judgment, not threshold alone.** When wiring an automatic trigger, expose two layers:
   - A configurable count threshold (e.g. `hub.weakSignalAt = 3`, `hub.strongSignalAt = 5`) — the safety net so quantitative accumulation is never missed.
   - An LLM-judgment gate above it — the model decides whether the *quality* of accumulation warrants the proposal, even when the count is met. Below the strong-signal threshold, the LLM may still propose if quality is high. Above the threshold, the LLM may suppress if quality is thin.

   The threshold catches what the LLM misses; the LLM catches what counts miss. Neither is sufficient alone.

3. **Decline is durable.** Track declined proposals (`consolidate-rejected/`, `hub-declined.json`, etc.) — the same proposal does not resurface on the next session. Re-surfacing requires a clear change in inputs: new docs added to the cluster, time window elapsed, user explicitly resets the decline list.

4. **No pre-seeded structure.** `/vortex init` and any onboarding-path command must avoid creating files the user did not explicitly name in their request. Empty `.gitkeep` directories are acceptable (modules need them for bootstrapping); `_HUB-*`, sample worklogs, example decisions, "starter" memories are not. The user fills these directories through accepted proposals, not by stepping into pre-laid placeholders.

5. **Surface the next action in plain language.** After a successful command, the next-step hint says what the *user* could do next, not what *the framework* offers. *"Try `/log` when you have something to record today"* — yes. *"Available commands: /log, /decision, /reindex, ..."* — no. The framework is invisible scaffolding; only the user's next move is named.

These rules apply to: any command in `plugins/session-rituals` that creates files; the `proactive-curator` module (bundled into `@vortex-os/base`); the `consolidate` namespace in `memory-extended`; any external module that proposes structure.

The reference implementation under this discipline is `modules/proactive-curator/` (design record: `docs/proactive-curator-design.md`) — the first module fully built proposal-first.

## `@vortex-os/core` API surface

| Export | Kind | Purpose |
|---|---|---|
| `Privacy` | value + type | Three-tier privacy enum (`public` / `internal` / `personal`) |
| `FrontmatterDoc` | type | Parsed markdown document (frontmatter + body) |
| `ModuleContext` | type | Resolved repository paths handed to modules |
| `parseFrontmatter`, `serializeFrontmatter` | function | YAML frontmatter parser and serializer (round-trip safe) |
| `isVisibleAt`, `maxPrivacy`, `normalizePrivacy` | function | Privacy filter helpers |
| `makeContext`, `moduleDir` | function | Path resolution by convention |
| `loadVortexConfig`, `vortexConfigPath` | function | Read the instance config (`.agent/vortex.json`), falling back to defaults |
| `resolveEnvironment` | function | Pick the active environment label from the config rules |
| `VortexConfig`, `AutoRecordConfig`, `UpdatesConfig`, `EnvironmentRule` | type | Shapes of that config |
| `atomicWriteFile`, `exclusiveCreateFile` | function | Safe writes: atomic replace, and create-only (never overwrites) |
| `validateDataRelativePath` (+ `ValidateDataRelativePathOptions`) | function + type | Check a path before writing under `data/` (no traversal, no reserved names) |

The surface expands only when a downstream module requires it. No speculative API.
