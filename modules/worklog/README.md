# @vortex-os/worklog

Daily work-log store.

This module manages a directory of daily markdown logs organized by year and month, with helpers for session continuity (loading the most recent entry, appending follow-up sections to today's entry, recording cross-day continuations).

## Layout convention

```
<rootDir>/
└── YYYY/
    └── MM/
        └── YYYY-MM-DD-keyword.md
```

One or more entries per day — one per topic/session is fine and encouraged (each its own `YYYY-MM-DD-keyword.md`). Multiple files with the same date but different keywords are allowed and all surfaced. To continue the *same* entry, append a `## 🔄 Update — <topic>` section to it rather than starting a new file. Work that crosses midnight starts a new file the next day and opens with a `## 🔄 Continued` section referencing the previous entry.

## Frontmatter

```markdown
---
type: worklog
status: active
privacy: internal
created: 2026-05-25
updated: 2026-05-25
tags: [keyword1, keyword2]
related:
  - "[[2026-05-24-previous-entry]]"
---
```

`type: worklog` is required. The other fields are conventional.

## Usage

```ts
import { WorklogStore } from "@vortex-os/worklog";

const store = new WorklogStore("/path/to/worklog");

// Most recent entry — used at session start to restore context
const latest = await store.getLatest();
if (latest) {
  console.log(`Last work: ${latest.date} (${latest.keyword})`);
}

// Specific date
const yesterday = await store.get("2026-05-24");

// Listing
const allInMay = await store.listByMonth(2026, 5);
const everything = await store.list();

// Path resolution for a new entry
const path = store.pathFor("2026-05-25", "phase-7b-worklog-module");

// Append a section to an existing entry — used by `vortex log` (plugins/session-rituals).
// Reads the file, appends "\n\n## <sectionTitle>\n\n<bodyLines>\n", writes back.
// Throws if the entry does not exist.
import { appendSection } from "@vortex-os/worklog";
if (latest) {
  await appendSection(latest, "Afternoon work", "Wrapped up the refactor.");
}
```

## API summary

| Member | Purpose |
|---|---|
| `new WorklogStore(rootDir)` | Construct a store rooted at a directory holding `YYYY/MM/` subtrees |
| `store.getLatest()` | Return the most recent entry by date+keyword, or `undefined` if none |
| `store.get(date)` | Return the entry for `date` (`YYYY-MM-DD`), or `undefined` |
| `store.list()` | Return every entry, sorted by date ascending |
| `store.listByMonth(year, month)` | Return entries in one calendar month |
| `appendSection(entry, sectionTitle, body)` | Standalone helper — append `## <sectionTitle>` + body to an entry file. Used by `vortex log` in `plugins/session-rituals`. |
| `store.pathFor(date, keyword)` | Resolve the absolute file path for a (date, keyword) pair, creating no files |

Each `WorklogEntry` exposes `date`, `keyword`, `path`, `frontmatter`, and `body`.

## What this module does not do

- It does not enforce a single keyword per date — multiple files with the same date but different keywords are allowed and surfaced.
- It does not auto-create entries. Hosts (or slash commands) write entries; this module reads them.
- It does not parse the `## 🔄 Update` / `## 🔄 Continued` sections semantically. Body is returned as-is.


## Install

Shipped inside `@vortex-os/base`; not published on its own. Install `@vortex-os/base` and import this module through its namespace:

```ts
import { worklog } from "@vortex-os/base";
```

The examples above import from the workspace name `@vortex-os/worklog`, which resolves only inside this repository.
