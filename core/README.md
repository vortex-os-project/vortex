# @vortex-os/core

> Bundled inside [`@vortex-os/base`](https://www.npmjs.com/package/@vortex-os/base) (exported as `core`); this workspace is private and not published on npm.

Shared types, utilities, and conventions used by all VortEX modules.

This package is the **only allowed dependency** for VortEX modules. Modules must not import from each other directly — all inter-module communication flows through `@vortex-os/core`.

## What's here

- **`types`** — shared TypeScript interfaces and the `Privacy` enum.
- **`frontmatter`** — parse and serialize YAML frontmatter in markdown files.
- **`privacy`** — three-tier privacy filtering (public / internal / personal).
- **`paths`** — convention-based path resolution within a VortEX repository.
- **`config`** — load `.agent/vortex.json` with defaults filled in (`loadVortexConfig`, `vortexConfigPath`) and pick the matching environment rule (`resolveEnvironment`).
- **`safe-fs`** — safe file writes: `atomicWriteFile` (write to a temp file, then rename), `exclusiveCreateFile` (create only if absent), and `validateDataRelativePath` (reject paths that escape `data/`).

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

Pre-1.0. The API stays small and grows only when another VortEX module needs something new.

## Install

`@vortex-os/core` is not published on its own (`"private": true`); it ships inside `@vortex-os/base`:

```sh
npm install @vortex-os/base
```

The original packaging plan is kept for history in [phase-10-split-plan.md](../docs/phase-10-split-plan.md).
