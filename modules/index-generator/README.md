# @vortex-os/index-generator

Scan a directory of markdown notes, then render a consistent `_INDEX.md` page describing what is inside. Read-only scan; the renderer never touches the filesystem.

## Scope

This module owns **directory index generation**. It is the obvious-but-tedious half of "keeping `_INDEX.md` files current" — finding all notes, extracting titles/descriptions/dates, and laying them out in one canonical shape. It does **not** decide which directories should have indexes, nor does it write to disk on its own; both belong to the caller (typically a slash command or a session ritual).

## Layout assumptions

- Notes are `.md` files.
- `README.md` and `_INDEX.md` are always skipped (never indexed, never overwritten by accident).
- Hidden directories (`.foo`) and meta directories (`_foo`) are not descended into when scanning recursively.
- Frontmatter is a YAML block delimited by `---` (parsed by `@vortex-os/core`).
- Title = body `# H1` if present, otherwise the filename without `.md`.
- Description = frontmatter `description`, otherwise the first non-heading non-blockquote paragraph (truncated to 160 chars).
- Updated = frontmatter `updated`, falling back to `created`.

## API

```ts
import { scanDirectory, renderIndex } from "@vortex-os/index-generator";

const entries = await scanDirectory("/path/to/decision-log", {
  skipPrefixes: ["_TEMPLATE"],
});

const body = renderIndex({
  title: "Decision Log",
  description: "Personal record of decisions — capturing why each one was chosen.",
  entries,
  privacy: "personal",
});
// caller writes `body` to `<dir>/_INDEX.md`
```

For trees with year/month subdirectories (worklog), pass `recursive: true`:

```ts
const all = await scanDirectory("/path/to/worklog", { recursive: true });
// entries' relPath includes the subdirs, e.g. "2026/05/2026-05-25-vortex.md"
```

## Output shape

```markdown
---
type: index
status: active
privacy: internal
updated: 2026-05-25
tags: ["index"]
---

# Decision Log

> Personal record of decisions — capturing why each one was chosen.

## Items (33)

| File | Description | Updated |
|---|---|---|
| [[2026-04-13-adopt-postgres]] | Settled on adopting Postgres. | 2026-04-13 |
| ...                              | ...                              | ...        |
```

When `entries` is empty the table is replaced with `(empty)` so the index still parses as valid frontmatter+markdown.

## Verification

```
npm run verify --workspace=@vortex-os/index-generator
```

Scans `data/_memory`, `data/worklog`, `data/decision-log` (whichever exist), renders sample indexes in memory, asserts the output contains the expected frontmatter and entry count. Safe on an empty repo — exits cleanly when no data dirs exist.


## Install

Shipped inside `@vortex-os/base`; not published on its own. Install `@vortex-os/base` and import this module through its namespace:

```ts
import { indexGenerator } from "@vortex-os/base";
```

The examples above import from the workspace name `@vortex-os/index-generator`, which resolves only inside this repository.
