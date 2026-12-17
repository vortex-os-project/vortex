# scripts/

Repository-level scripts for developing the framework: they span several workspaces or act on the repository as a whole. None of them ship in the npm packages.

## What lives here

| File | Purpose |
|---|---|
| `pii-guard.mjs` | Commit-time privacy and secret guard for contributors. `--install-hooks` wires it into git hooks; `--text <file>` checks text before you post it publicly. See `CONTRIBUTING.md`. |
| `pii-semantic.mjs` | Optional second layer of `pii-guard.mjs` that asks a model whether text reveals private information. Off unless a local, gitignored config exists. |
| `pr-checks.mjs` | Decides which CI jobs a pull request needs, from the paths it changes. Used by `.github/workflows/pr-checks.yml`; replay locally with `node scripts/pr-checks.mjs plan <base> <head>`. |
| `dashboard-*.test.mjs` | Tests for the local status dashboard (`dashboard/`). |
| `*.test.mjs` (others) | Tests for the scripts above. |
| `lib/` | Shared test helpers (free ports, a throw-away test certificate authority). |

Run the tests here with:

```
npm run test:tooling
```

## What does not live here

Per-module scripts belong inside that module: `modules/<name>/scripts/`. The module owns its tooling.

For example, the memory store validator lives at `modules/memory-system/scripts/verify.mjs` and is invoked via:

```
npm run verify --workspace=@vortex-os/memory-system
```

Or to run every workspace's `verify` in sequence (`npm test` is an alias):

```
npm run verify
```

This is wired through the root `package.json`'s `verify` script, which delegates to `npm run verify --workspaces --if-present`.

## Convention for any new script here

- ESM (`.mjs`). Put shared helpers in `lib/`; no other subdirectories unless a script grows.
- Resolve `repoRoot` via `dirname(fileURLToPath(import.meta.url))` plus `..` so the script works from any cwd.
- Tolerate empty stores and missing optional inputs — output is informational, not red.
- Exit `0` on success or no-op, `1` on actual failure.
- Single `[script-name]` log prefix.
