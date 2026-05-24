# Development

> Stack, commands, module-authoring contract, and the `vortex-core` API surface.
> Load this document when actively writing or modifying code in the repository.
> For module structural rules (dependency policy, split criteria), load `architecture.md` instead.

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
```

## Adding a module

Every new module under `modules/<name>/` is created as a workspace and must:

1. Have its own `package.json` declaring `vortex-core` as a dependency:
   `"vortex-core": "workspace:*"`.
2. Have its own `tsconfig.json` extending `../../tsconfig.base.json`.
3. Expose its public API through `src/index.ts`.
4. Provide a top-level `README.md` written as if the rest of VortEX did not exist.
5. Import from `vortex-core` only — never from another module directly.

For the underlying rules behind these requirements, see `architecture.md`.

## `vortex-core` API surface (Phase 1)

| Export | Kind | Purpose |
|---|---|---|
| `Privacy` | value + type | Three-tier privacy enum (`public` / `internal` / `personal`) |
| `FrontmatterDoc` | type | Parsed markdown document (frontmatter + body) |
| `ModuleContext` | type | Resolved repository paths handed to modules |
| `parseFrontmatter`, `serializeFrontmatter` | function | YAML frontmatter parser and serializer (round-trip safe) |
| `isVisibleAt`, `maxPrivacy`, `normalizePrivacy` | function | Privacy filter helpers |
| `makeContext`, `moduleDir` | function | Path resolution by convention |

The surface expands only when a downstream module requires it. No speculative API.
