# vortex-memory-system

File-based memory store with two-layer sync.

This module reads and writes memory documents in a directory, generates a `MEMORY.md` index from them, and computes the difference between two stores so a host can decide how to reconcile them.

It does not decide where the directories live (shared vs. local), and it does not perform the sync itself — it only reports what is different. Hosts wire that up based on their own trust and update policies.

## Concepts

- **Memory** — a markdown file with frontmatter declaring `name`, `description`, and `metadata.type`.
- **MemoryStore** — a directory of memory files, addressed by `id` (filename without `.md`).
- **Memory index** — a generated `MEMORY.md` listing all memories with their descriptions.
- **Sync diff** — the difference between two stores: present only in A, present only in B, or present in both with different content.

## Memory file format

```markdown
---
name: user-profile
description: Working context and preferences for the user.
metadata:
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
} from "vortex-memory-system";

// Single store
const store = new MemoryStore("/path/to/memory");
await store.ensure();

await store.write({
  id: "user-profile",
  frontmatter: {
    name: "user-profile",
    description: "Working context and preferences.",
    metadata: { type: "user" },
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
- It does not provide semantic search or embeddings. That belongs to a later module.
