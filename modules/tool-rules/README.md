# @vortex-os/tool-rules

Typed catalog of agent tool-usage rules.

This module reads a directory of tool-rule files and exposes them as a strongly-typed catalog with filtering and lookup. It is the structure into which an operator loads the rules that govern how their agents must use specific tools.

## Tool-rule file format

One rule per markdown file. Filename without `.md` is the id by default; the `id` frontmatter field overrides it.

```markdown
---
id: A-8
title: Safe procedure for writes outside the working directory
scope: file-write
severity: absolute
condition: When the edit target is a directory outside the active working directory
action: Confirm the path with the user, advise closing any editor or sync tools on both sides, then proceed
---

Add any extra background or examples in the body, free-form.
```

## Usage

```ts
import { ToolRuleCatalog } from "@vortex-os/tool-rules";

const catalog = new ToolRuleCatalog("/path/to/tool-rules");
const all = await catalog.list();
const rule = await catalog.get("A-8");
const writeRules = await catalog.filterByScope("file-write");
const absoluteRules = await catalog.filterBySeverity("absolute");
```

## Severity

- `advisory` — recommendation; deviation should be noted.
- `strict` — must be followed unless explicitly authorized.
- `absolute` — must be followed under all circumstances; no override path.

## Scope

Free-form string identifying which tool or class of operations the rule applies to (e.g. `file-write`, `git`, `shell`, `all`). Hosts choose conventions.

## What this module does not do

- It does not enforce rules. Hosts decide how to act on the catalog.
- It does not detect violations in agent traces. That is a separate concern.
- It does not curate content. Rule files come from the operator's repository.


## Install

Shipped inside `@vortex-os/base`; not published on its own. Install `@vortex-os/base` and import this module through its namespace:

```ts
import { toolRules } from "@vortex-os/base";
```

The examples above import from the workspace name `@vortex-os/tool-rules`, which resolves only inside this repository.
