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

```bash
npm install @vortex-os/tool-rules
```

> 2026-05-25 현재 npm registry에는 `@vortex-os/placeholder@0.0.1` 한 패키지만 publish된 상태입니다 (scope 점유 marker). 본 패키지의 본격 publish는 Phase 10 시점에 진행됩니다. 그 전까지는 framework monorepo 워크스페이스로 사용합니다.
>
> As of 2026-05-25, only `@vortex-os/placeholder@0.0.1` is on the npm registry (scope marker). This package will be published from Phase 10 onward; until then it is used as a workspace inside the framework monorepo.

framework 저장소를 Claude Code plugin marketplace로 등록하면 단독 설치도 가능합니다 (Phase 10부터):

```
/plugin marketplace add https://github.com/dydan77/vortex
/plugin install @vortex-os/tool-rules
```
