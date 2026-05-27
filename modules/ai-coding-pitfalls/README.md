# @vortex-os/ai-coding-pitfalls

Typed catalog of AI coding pitfalls and their mitigations.

This module reads a directory of pitfall files and exposes them as a strongly-typed catalog with filtering and lookup. The catalog itself ships no content — it is the structure into which the operator (or the operator's instance repository) loads pitfall entries.

## Pitfall file format

One pitfall per markdown file. Filename without `.md` is the id by default; the `id` frontmatter field overrides it.

```markdown
---
id: L-1
title: PowerShell·Bash 도구 혼동
category: shell
severity: warning
signal: 같은 명령을 둘 다로 시도해 결과가 어긋남
cause: 두 셸의 문법·환경 변수 차이를 한 사이클 안에서 혼용
mitigation: 작업 시작 시 한 셸을 고정하고, 도구 호출도 그것으로 일관
---

추가 예시나 인용은 본문에 자유 형식으로 작성합니다.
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

Currently bundled inside the VortEX framework monorepo. Will be published as part of the planned `@vortex-os/base` package (see [phase-10-split-plan.md](../../docs/phase-10-split-plan.md) for the revised packaging plan — capability-cluster shape, not per-module).
