# Changelog — @vortex-os/code-map

## Unreleased

### Changed

- **`impact <symbol>` answers instead of listing.** It used to print a flat set of
  candidate file names, every line tagged `(file-level, over-approximate)` — a list you
  still had to work through, with no way to tell how much of the answer was missing.
  A symbol query now leads with:
  - **confirmed use** — exact `file:line` sites (calls *and* references), grouped by file
    and ranked by site count, each carrying its resolution grade;
  - **areas touched** — the parts of the tree the change reaches;
  - **blind spots** — other definitions sharing the name, sites the index could not pin to
    any definition (with reasons and counts), and whether the symbol is re-exported;
  - **a verdict line** — `N confirmed / M unknown`, stating plainly when the list is a
    **lower bound** and must not be read as "nothing else is affected".

  The 2-hop file-level expansion is unchanged and still printed, now labelled as the
  wider net rather than mixed in with the precise part.

- **An ambiguous symbol name no longer reports a missing file.** `impact parseFrontmatter`
  (three definitions) used to fall through to the file branch and answer
  `no file matching 'parseFrontmatter'` — which reads as *not indexed* when the real
  answer is *say which one*. It now lists the candidate definitions, like `callers` does.

- The declaration site is no longer counted as a use of itself. A recursive call elsewhere
  in the body still counts; only the exact declaration position is excluded.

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
