# @vortex-os/memory-system

File-based memory store with two-layer sync.

## Scope

This module handles **one specific layer**: curated markdown files with YAML frontmatter, organized as a directory of named memories and a generated `MEMORY.md` index. It is the source-of-truth layer for human-curated memory.

> In a VortEX instance, the memory index you see is `data/_memory/_INDEX.md`, built by `npx vortex reindex`; the instance does not call `writeMemoryIndex`.

It does **not** handle:

- Session transcripts or input history (JSONL) — separate module.
- Configuration files (JSON, TOML) — separate module.
- Runtime state databases (SQLite) — separate module.
- Semantic search indexes (vector DB) — derived index, separate module.

See `docs/architecture.md` "Multi-layer memory architecture" for the full layer map and the source-of-truth policy that governs how derived indexes relate to this layer.

## What it does

This module reads and writes memory documents in a directory, generates a `MEMORY.md` index from them, and computes the difference between two stores so a host can decide how to reconcile them.

It does not decide where the directories live (shared vs. local), and it does not perform the sync itself — it only reports what is different. Hosts wire that up based on their own trust and update policies.

## Concepts

- **Memory** — a markdown file with frontmatter declaring top-level `name`, `description`, and `type`.
- **MemoryStore** — a directory of memory files, addressed by `id` (filename without `.md`).
- **Memory index** — a generated `MEMORY.md` listing all memories with their descriptions.
- **Sync diff** — the difference between two stores: present only in A, present only in B, or present in both with different content.

## Memory file format

```markdown
---
name: user-profile
description: Working context and preferences for the user.
type: user
---

(memory body here — free-form markdown)
```

The four canonical memory types are `user`, `feedback`, `project`, `reference`. Hosts may extend the set, but the recommended convention is to keep types small and stable.

## Usage

```ts
import {
  MemoryStore,
  writeMemoryIndex,
  diffStores,
} from "@vortex-os/memory-system";

// Single store
const store = new MemoryStore("/path/to/memory");
await store.ensure();

await store.write({
  id: "user-profile",
  frontmatter: {
    name: "user-profile",
    description: "Working context and preferences.",
    type: "user",
  },
  body: "User prefers concise, formal responses.",
});

await writeMemoryIndex(store);
// → writes /path/to/memory/MEMORY.md

// Two-layer comparison
const shared = new MemoryStore("/vault/memory");
const local = new MemoryStore("/home/user/.cache/memory");
const diff = await diffStores(shared, local);

// diff.onlyInA  — ids present only in shared
// diff.onlyInB  — ids present only in local
// diff.changed  — ids present in both but with different content
```

## What this module does not do

- It does not move files between stores. A host examines `diff` and decides whether to copy, merge, or warn.
- It does not enforce frontmatter validation beyond TypeScript types. Malformed input is the caller's responsibility.
- It does not provide semantic search or embeddings. That is the optional `@vortex-os/memory-extended` add-on.


## Install

Shipped inside `@vortex-os/base`; not published on its own. Install `@vortex-os/base` and import this module through its namespace:

```ts
import { memorySystem } from "@vortex-os/base";
```

The examples above import from the workspace name `@vortex-os/memory-system`, which resolves only inside this repository.
