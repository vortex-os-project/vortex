# @vortex-os/ai-coding-pitfalls

Typed catalog of AI coding pitfalls and their mitigations.

This module reads a directory of pitfall files and exposes them as a strongly-typed catalog with filtering and lookup. The catalog itself ships no content — it is the structure into which the operator (or the operator's instance repository) loads pitfall entries.

## Pitfall file format

One pitfall per markdown file. Filename without `.md` is the id by default; the `id` frontmatter field overrides it.

```markdown
---
id: L-1
title: Confusing PowerShell and Bash tooling
category: shell
severity: warning
signal: Trying the same command in both shells and getting mismatched results
cause: Mixing the two shells' syntax and environment-variable differences within one cycle
mitigation: Fix on one shell at the start of the work, and keep tool calls consistent with it
---

Add any extra examples or quotes in the body, free-form.
```

## Usage

```ts
import { PitfallCatalog } from "@vortex-os/ai-coding-pitfalls";

const catalog = new PitfallCatalog("/path/to/pitfalls");
const all = await catalog.list();
const one = await catalog.get("L-1");
const shellOnly = await catalog.filterByCategory("shell");
```

## Severity

`info`, `warning`, `error` — applied to the seriousness of falling into the pitfall, not to detection. Hosts may color or sort findings accordingly.

## What this module does not do

- It does not detect occurrences of pitfalls in code or logs. It is the catalog only.
- It does not enforce; integration with a runner (e.g. `data-lint`) is the host's responsibility.
- It does not curate content. Pitfall files come from the operator's repository.


## Install

Shipped inside `@vortex-os/base`; not published on its own. Install `@vortex-os/base` and import this module through its namespace:

```ts
import { aiCodingPitfalls } from "@vortex-os/base";
```

The examples above import from the workspace name `@vortex-os/ai-coding-pitfalls`, which resolves only inside this repository.
