# @vortex-os/core

Shared types, utilities, and conventions used by all VortEX modules.

This package is the **only allowed dependency** for VortEX modules. Modules must not import from each other directly — all inter-module communication flows through `@vortex-os/core`.

## What's here

- **`types`** — shared TypeScript interfaces and the `Privacy` enum.
- **`frontmatter`** — parse and serialize YAML frontmatter in markdown files.
- **`privacy`** — three-tier privacy filtering (public / internal / personal).
- **`paths`** — convention-based path resolution within a VortEX repository.

## Usage

```ts
import {
  parseFrontmatter,
  isVisibleAt,
  makeContext,
} from "@vortex-os/core";

const { frontmatter, body } = parseFrontmatter(rawMarkdown);
const docPrivacy = frontmatter.privacy ?? "internal";

if (isVisibleAt(docPrivacy, "public")) {
  // safe to include in public share
}

const ctx = makeContext(process.cwd());
// ctx.dataDir, ctx.modulesDir, ctx.agentDir, ctx.pluginsDir
```

## Stability

Pre-1.0. The API surface is shaped to match Phase 1 needs and will expand only when a downstream module requires it.
