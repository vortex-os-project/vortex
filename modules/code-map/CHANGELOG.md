# Changelog — @vortex-os/code-map

## Unreleased

### Added

- **`code-map remove-target <name|root>`** — drop an analysis. Until now a repo could be
  registered and indexed but never removed, so a repo you tried once stayed in the target
  list and in the index forever.
  - Destructive, so it is a **dry run unless `--yes`**: without the flag it only reports
    what would go (registration, and files/symbols/edges in the index).
  - `--keep-index` unregisters but leaves the rows; `--vacuum` returns the freed pages to
    disk (a plain delete leaves them on SQLite's free list for the next index to reuse).
  - The registry entry and the indexed rows are looked up **independently** — an analysis
    can outlive its registration, and a target can exist with nothing indexed. Both cases
    are reported rather than assumed to travel together.
  - A vacuum that loses the race against another reader is **not** fatal: the DELETE has
    already committed by then, so failing there would report a successful delete as failed.

### API

- `store.ts` — `projectFootprint(store, solution)` and `deleteProjectRows(store, solution, opts)`.
  Deletion is a single `DELETE FROM projects`; files/symbols/imports/edges/effective_exports
  follow through `ON DELETE CASCADE` (`PRAGMA foreign_keys = ON` is set at open).
- `scan.ts` — `removeTarget(instanceRoot, selector)`. The selector is matched as a solution
  **name** first and treated as a path only when it looks like one, so a bare name can never
  be path-resolved against the instance root and hit an unrelated target.
