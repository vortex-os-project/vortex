# @vortex-os/data-lint

Pluggable linter for markdown directories.

This module provides a rule engine and a small set of built-in rules for checking markdown content. Hosts assemble rules to fit their conventions and run the linter against any directory. Rules are pure functions over a file's content; new rules are easy to add.

This module **detects** issues — it does not fix them. Auto-fix and report-formatting belong to separate modules.

> Renamed from `@vortex-os/vault-lint` in Phase 10 (2026-05-27). "vault" was Obsidian-specific terminology; "data" matches the framework's `data/` directory convention and is the conventional term in this category.

## Built-in rules

- `requireFrontmatter({ required })` — frontmatter must contain the listed keys, non-empty.
- `privacyValid()` — if `privacy` is present in frontmatter, its value must be one of `public`, `internal`, `personal`.
- `wikiLinkResolves({ searchRoot })` — `[[link]]` must resolve to an existing file (by basename, recursive) under `searchRoot`. Aliases (`[[target|alias]]`) and anchors (`[[target#section]]`) are stripped before lookup.
- `memoryFrontmatter()` — files under a `_memory/` directory must declare a top-level memory `type` (not nested under `metadata`, not the generic `note`).

## Usage

```ts
import {
  lintDirectory,
  requireFrontmatter,
  privacyValid,
  wikiLinkResolves,
} from "@vortex-os/data-lint";

const report = await lintDirectory({
  dir: "/path/to/content",
  rules: [
    requireFrontmatter({ required: ["title", "privacy"] }),
    privacyValid(),
    wikiLinkResolves({ searchRoot: "/path/to/content" }),
  ],
});

console.log(
  `${report.findings.length} findings in ${report.filesScanned} files (${report.durationMs}ms)`,
);
for (const f of report.findings) {
  const where = `${f.file}${f.line !== undefined ? `:${f.line}` : ""}`;
  console.log(`${f.severity.toUpperCase()} ${where} — ${f.message}`);
}
```

## Writing a custom rule

```ts
import type { LintRule } from "@vortex-os/data-lint";

const myRule: LintRule = {
  id: "my-rule",
  description: "What this rule checks",
  check({ file, content }) {
    // return findings, possibly empty
    return [];
  },
};
```

Rules are pure: same input produces the same findings, no side effects. Rules may be async (for I/O such as resolving links). Findings include rule id, severity (`error` / `warning` / `info`), file path, optional line number, and a human-readable message.

## What this module does not do

- It does not fix issues automatically.
- It does not format reports (plain text, HTML, etc.) — that belongs to a separate report-generator module.
- It does not enforce file naming conventions out of the box — write a custom rule.

## Install

Shipped inside `@vortex-os/base`; not published on its own. Install `@vortex-os/base` and import this module through its namespace:

```ts
import { dataLint } from "@vortex-os/base";
```

The examples above import from the workspace name `@vortex-os/data-lint`, which resolves only inside this repository.
