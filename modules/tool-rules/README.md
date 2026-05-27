# @vortex-os/tool-rules

Typed catalog of agent tool-usage rules.

This module reads a directory of tool-rule files and exposes them as a strongly-typed catalog with filtering and lookup. It is the structure into which an operator loads the rules that govern how their agents must use specific tools.

## Tool-rule file format

One rule per markdown file. Filename without `.md` is the id by default; the `id` frontmatter field overrides it.

```markdown
---
id: A-8
title: vault 외부 쓰기 작업 안전 절차
scope: file-write
severity: absolute
condition: 편집 대상이 활성 vault 외부 디렉토리일 때
action: 사용자에게 경로 확인 + 양쪽 에디터·sync 도구 종료 안내 후 진행
---

추가 배경이나 예시는 본문에 자유 형식으로 작성합니다.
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

Currently bundled inside the VortEX framework monorepo. Will be published as part of the planned `@vortex-os/base` package (see [phase-10-split-plan.md](../../docs/phase-10-split-plan.md) for the revised packaging plan — capability-cluster shape, not per-module).
