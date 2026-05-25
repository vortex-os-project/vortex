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


## Install

```bash
npm install @vortex-os/core
```

> 2026-05-25 현재 npm registry에는 `@vortex-os/placeholder@0.0.1` 한 패키지만 publish된 상태입니다 (scope 점유 marker). 본 패키지의 본격 publish는 Phase 10 시점에 진행됩니다. 그 전까지는 framework monorepo 워크스페이스로 사용합니다.
>
> As of 2026-05-25, only `@vortex-os/placeholder@0.0.1` is on the npm registry (scope marker). This package will be published from Phase 10 onward; until then it is used as a workspace inside the framework monorepo.

framework 저장소를 Claude Code plugin marketplace로 등록하면 단독 설치도 가능합니다 (Phase 10부터):

```
/plugin marketplace add https://github.com/dydan77/vortex
/plugin install @vortex-os/core
```
