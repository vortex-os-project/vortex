---
type: runbook
status: active
privacy: internal
last_tested: 2026-05-26
incident-type: <e.g. network-outage | data-corruption | maintenance>
tags: [runbook]
related: []
---

<!--
Runbook skeleton for @vortex-os/runbooks.

VortEX 컨벤션 위치: data/runbooks/<slug>.md
  · 모듈 README의 `<rootDir>` = data/runbooks/ (VortEX instance default)
  · 모듈 자체는 임의 rootDir로 동작; 본 컨벤션은 instance 측 정착
  · flat layout — nested directories 안 씀
  · slug: kebab-case-or-한글-단어로-된-슬러그
  · 이름은 "무엇을 하는지" 기준 (사건 발생 시기·날짜 prefix 없음)
  · 예) "network-outage-response.md", "service-restart-procedure.md"

Frontmatter:
  · type: runbook  (required)
  · last_tested: ISO date of the most recent successful end-to-end dry-run
    · missing or stale `last_tested` triggers `getStaleByLastTested(N)` —
      treat absence as "never verified" (the most overdue case)
  · incident-type: 자유 텍스트 (incident triage 검색용)

본 양식은 4 섹션 구조 — Symptom·Prerequisites·Procedure·Verification.
"이 절차를 따라하면 누구든지 같은 결과에 도달" 검증 가능성이 핵심.
-->

# Runbook — short descriptive title

## Symptom

How the operator recognizes that this runbook applies. Concrete signals: log line patterns, metric thresholds, user-visible behavior. If the symptom is ambiguous, link to a triage runbook that fans out into more specific ones.

## Prerequisites

- Access requirements (SSH, kubeconfig context, console credentials).
- Tools the operator must have installed.
- Conditions that must hold before starting (e.g. "confirm the cluster is otherwise healthy via `kubectl get nodes`").

## Procedure

Numbered, atomic steps. Each step is a single observable command or action; nothing implicit.

1. **Step name** — `command --with-flags`. Expected output / state after this step.
2. **Step name** — …

Branch points are explicit:

> **If** the previous command returns non-zero, jump to "Recovery" below.

## Recovery / rollback

What to do if the procedure fails partway. The runbook is not done until rollback is documented.

## Verification

How to confirm the issue is resolved. Specific checks (metric returned to baseline, request succeeded end-to-end, etc.).

## Last tested

- **YYYY-MM-DD** — operator initials. Notes on environment differences from last verification, if any.

## Related

- [[other-runbook]] — when to use this one instead
- [[upstream-incident-notes]]
