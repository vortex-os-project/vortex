---
name: Natural-language label
description: One-line summary surfaced in MEMORY.md
type: feedback
---

<!--
Memory skeleton for @vortex-os/memory-system.

VortEX 컨벤션 위치: data/_memory/<type>_<topic>.md
  · 모듈 README의 `<dir>` = data/_memory/ (VortEX instance default)
  · 모듈 자체는 임의 dir로 동작; 본 컨벤션은 instance 측 정착
  · filename: snake_case, ASCII
  · type prefix: user | feedback | project | reference  (built-in MemoryType)
  · 인스턴스가 자체 union으로 infra·work 등 확장 가능 (architecture.md 참조)

Frontmatter (3 top-level fields required by verify.mjs):
  · name        — rendered as link label in MEMORY.md (자연어 OK, 어떤 언어든)
  · description — one-liner surfaced in the index entry
  · type        — top-level, NOT nested under metadata

본문은 자유 양식이지만 feedback·project 메모리는 아래 골격을 권장합니다 —
"규칙·사실 → Why → How to apply → 관련" 4부 구조가 후일 자기·다른 에이전트가
판단 근거를 추적하기 쉽습니다.
-->

The rule (or fact) in one or two sentences.

**Why:** The reason this was made into a memory — the incident, the strong preference, or the constraint that motivated it.

**How to apply:** When and where this kicks in. Triggers, scope, edge cases.

관련: [[related-memory-1]] · [[related-memory-2]]
