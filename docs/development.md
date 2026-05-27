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
| Capability add-on repo (Phase 11+) | org + name | `vortex-os-project/memory-extended` |

**Rule** — brand prefix where the namespace is global (npm registry, GitHub), bare concept where the brand is implicit (already inside `vortex/`). This matches the pattern used by Vue, pnpm, and Astro monorepos.

When creating a new module (a workspace bundled into `@vortex-os/base`):
- Directory: `modules/<concept-name>/` (no `vortex-` prefix).
- `package.json` `name`: `"@vortex-os/<concept-name>"`.
- README title: matches the package name, `# @vortex-os/<concept-name>`.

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
npm run test           run tests on every workspace (when defined)
npm run verify         run each workspace's `verify` script (data validators)
```

## Adding a module

Every new module under `modules/<name>/` is created as a workspace and must:

1. Have its own `package.json` declaring `@vortex-os/core` as a dependency:
   `"@vortex-os/core": "workspace:*"`.
2. Have its own `tsconfig.json` extending `../../tsconfig.base.json`.
3. Expose its public API through `src/index.ts`.
4. Provide a top-level `README.md` written as if the rest of VortEX did not exist.
5. Import from `@vortex-os/core` only — never from another module directly.

For the underlying rules behind these requirements, see `architecture.md`.

## Scripts — per-module ownership

Each module owns the scripts that operate on its data, under `modules/<name>/scripts/`. A `verify.mjs` per module is the conventional validator; it is exposed via the module's `package.json` as `npm run verify` and aggregated at the root via `npm run verify` (which delegates to `npm run verify --workspaces --if-present`).

This module-owned pattern keeps scripts traveling with their module when modules graduate into their own repositories at Phase 10. See `modules/memory-system/scripts/verify.mjs` and `modules/worklog/scripts/verify.mjs` for reference implementations.

Repository-root `scripts/` is reserved for **cross-cutting** scripts that span multiple modules or operate on the repo as a whole (releases, audits, one-shot imports). See `scripts/README.md` for that convention.

Instance-specific one-shot scripts (e.g. a migration from a prior system) belong only in that instance's `scripts/` and are not promoted upstream.

## `@vortex-os/core` API surface (Phase 1)

| Export | Kind | Purpose |
|---|---|---|
| `Privacy` | value + type | Three-tier privacy enum (`public` / `internal` / `personal`) |
| `FrontmatterDoc` | type | Parsed markdown document (frontmatter + body) |
| `ModuleContext` | type | Resolved repository paths handed to modules |
| `parseFrontmatter`, `serializeFrontmatter` | function | YAML frontmatter parser and serializer (round-trip safe) |
| `isVisibleAt`, `maxPrivacy`, `normalizePrivacy` | function | Privacy filter helpers |
| `makeContext`, `moduleDir` | function | Path resolution by convention |

The surface expands only when a downstream module requires it. No speculative API.
