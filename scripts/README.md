# scripts/

Repository-level utility scripts. Each script is a small ESM Node program that consumes one or more VortEX modules to validate or operate on the contents of `data/`.

Scripts here are **template content** — they ship with the framework and are inherited by every instance created from this repository. Run them from the repo root:

```
node scripts/verify-memory.mjs
node scripts/verify-til.mjs
```

## What belongs here

- **Generic data validators** that work on any instance's `data/` (count entries, parse frontmatter, regenerate indexes, exercise module APIs). These should be safe to run on an empty store — they exit cleanly with an informational message rather than failing.
- **Small operational helpers** that any instance might want (e.g. a future `export-shared-output.mjs`, `lint-all.mjs`, `regenerate-indexes.mjs`).

## What does not belong here

- **One-shot migration scripts** specific to a particular instance's history. Those live in that instance's `scripts/` only — they are not promoted into the framework.
- **Module logic.** If logic is reused across scripts, lift it into a module (`vortex-core` or a new module) and import it; do not duplicate inside `scripts/`.

## Convention for new scripts

- ESM (`.mjs`) at the top level, no subdirectories unless a script grows into multiple files.
- Resolve `repoRoot` via `dirname(fileURLToPath(import.meta.url))` plus `..` so the script works from any cwd.
- Tolerate empty stores — a fresh template clone should still pass with informational output, not red errors.
- Exit `0` on success or empty store, `1` on actual failure.
- Print a single `[script-name]` prefix on every log line so output stays scannable when scripts are chained.
