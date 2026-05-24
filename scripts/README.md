# scripts/

Repository-level utility scripts that span multiple workspaces or operate on the repository as a whole.

## What lives here

Cross-cutting scripts only — those that touch more than one module or perform a repository-wide operation. Examples (none yet, listed as candidates):

- `release.mjs` — bump versions across all workspaces in one go.
- `audit-data.mjs` — call every module's `verify` in sequence and aggregate the report.
- `migrate-from-vault.mjs` — one-shot imports from a specific external system.

## What does not live here

Per-module scripts belong inside that module: `modules/<name>/scripts/`. The module owns its tooling and ships with it. When a module is split into its own repository at Phase 10, its scripts travel with it untouched.

For example, the memory store validator lives at `modules/memory-system/scripts/verify.mjs` and is invoked via:

```
npm run verify --workspace=@vortex-os/memory-system
```

Or to run every workspace's `verify` in sequence:

```
npm run verify
```

This is wired through the root `package.json`'s `verify` script, which delegates to `npm run verify --workspaces --if-present`.

## Convention for any new script here

- ESM (`.mjs`), no top-level subdirectories unless the script grows.
- Resolve `repoRoot` via `dirname(fileURLToPath(import.meta.url))` plus `..` so the script works from any cwd.
- Tolerate empty stores and missing optional inputs — output is informational, not red.
- Exit `0` on success or no-op, `1` on actual failure.
- Single `[script-name]` log prefix.
