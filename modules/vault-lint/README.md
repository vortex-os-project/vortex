# @vortex-os/vault-lint

Pluggable linter for markdown directories.

This module provides a rule engine and a small set of built-in rules for checking markdown content. Hosts assemble rules to fit their conventions and run the linter against any directory. Rules are pure functions over a file's content; new rules are easy to add.

This module **detects** issues — it does not fix them. Auto-fix and report-formatting belong to separate modules.

## Built-in rules

- `requireFrontmatter({ required })` — frontmatter must contain the listed keys, non-empty.
- `privacyValid()` — if `privacy` is present in frontmatter, its value must be one of `public`, `internal`, `personal`.
- `wikiLinkResolves({ searchRoot })` — `[[link]]` must resolve to an existing file (by basename, recursive) under `searchRoot`. Aliases (`[[target|alias]]`) and anchors (`[[target#section]]`) are stripped before lookup.

## Usage

```ts
import {
  lintDirectory,
  requireFrontmatter,
  privacyValid,
  wikiLinkResolves,
} from "@vortex-os/vault-lint";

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
import type { LintRule } from "@vortex-os/vault-lint";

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

```bash
npm install @vortex-os/vault-lint
```

> 2026-05-25 현재 npm registry에는 `@vortex-os/placeholder@0.0.1` 한 패키지만 publish된 상태입니다 (scope 점유 marker). 본 패키지의 본격 publish는 Phase 10 시점에 진행됩니다. 그 전까지는 framework monorepo 워크스페이스로 사용합니다.
>
> As of 2026-05-25, only `@vortex-os/placeholder@0.0.1` is on the npm registry (scope marker). This package will be published from Phase 10 onward; until then it is used as a workspace inside the framework monorepo.

framework 저장소를 Claude Code plugin marketplace로 등록하면 단독 설치도 가능합니다 (Phase 10부터):

```
/plugin marketplace add https://github.com/dydan77/vortex
/plugin install @vortex-os/vault-lint
```
