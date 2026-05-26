# VortEX

> Multi-Agent Personal AI Work OS.
> 컨텍스트와 에이전트를 흡수하는 Vortex, 이를 실행으로 옮기는 Vort-EX.

VortEX는 모듈식 멀티 에이전트 개인 AI 작업 OS입니다. Claude Code, Codex, Gemini, Cursor 등 모든 에이전트가 동일한 단일 진입점(`AGENT.md`)을 공유하며, 각 에이전트의 특성을 살리는 분기 구조를 가집니다.

VortEX is a modular multi-agent personal AI work OS. All agents (Claude Code, Codex, Gemini, Cursor) share a single source of truth (`AGENT.md`) while branching for per-agent specialization.

## Name

- **Vortex** — 컨텍스트와 에이전트를 흡수하는 소용돌이 / a vortex absorbing context and agents.
- **EX (Executable)** — 단순 문서 저장소를 넘어 실제 실행되는 런타임 / an executable runtime, beyond a static document store.
- **EX (Extension / Ecosystem)** — 확장되는 모듈형 생태계 / an extensible modular ecosystem.

패키지 라인업은 `@vortex-os/core`, `vortex-hub`, `vortex-memory`로 이어집니다.
Package lineup: `@vortex-os/core`, `vortex-hub`, `vortex-memory`.

## Features

- **Single SoT, multiple agents** — `AGENT.md` 하나가 모든 에이전트의 진입점 역할을 합니다.
- **Modular** — 각 모듈은 독립적으로 추출되어 별도 저장소로 공유될 수 있습니다.
- **Human-readable first** — 자동화는 보조 수단이며, 마크다운 직접 편집 자유도를 보존합니다.
- **Three-tier privacy** — public, internal, personal frontmatter로 공유 자료를 자동 필터링합니다.

## Layout

```
vortex/
├── AGENT.md                            unified entry / 통합 진입점
├── CLAUDE.md  CODEX.md  GEMINI.md  .cursorrules   per-agent routers / 에이전트별 라우터
├── README.md                           project overview / 프로젝트 개요
├── .agent/                             shared agent config / 공통 에이전트 설정
├── .claude/  .codex/  .gemini/  .cursor/   per-agent config / 에이전트 전용 설정
├── core/                               shared logic / 공통 로직
├── modules/                            pluggable feature modules / 플러그형 기능 모듈
├── plugins/                            external plugin integration / 외부 플러그인 통합
└── data/                               vault content (Phase 7+)
```

## Status

현재 Phase 8 시점입니다 (2026-05-26). 11개 모듈 + 1개 플러그인이 active이며, instance 사이드(`vortex-instance`)에 462개 마크다운 콘텐츠가 이관되어 운영 가능 상태입니다. Phase 8에서 `/vortex init` 진입 wizard가 추가되어 fresh-cloned instance의 첫 5분 진입장벽을 해소했습니다. 자세한 구조와 로드맵은 [`AGENT.md`](./AGENT.md)와 [`docs/roadmap.md`](./docs/roadmap.md)를 참조하시기 바랍니다.

Currently at Phase 8 (2026-05-26): 11 modules + 1 plugin active, 462 markdown notes migrated to the instance side. Phase 8 added `/vortex init` onboarding wizard to flatten the first-5-minute entry curve. See [`AGENT.md`](./AGENT.md) and [`docs/roadmap.md`](./docs/roadmap.md).

## Install

### Claude Code plugin marketplace

```
/plugin marketplace add https://github.com/dydan77/vortex
```

이후 개별 플러그인을 설치합니다:

```
/plugin install @vortex-os/session-rituals
```

After registering the marketplace, install individual plugins as shown above.

### npm (Phase 10부터)

```bash
npm install @vortex-os/<package-name>
```

> 2026-05-25 현재 npm registry에는 `@vortex-os/placeholder@0.0.1` 한 패키지만 publish된 상태입니다 (scope 점유 marker). 각 모듈의 본격 publish는 Phase 10 시점에 안정성이 확보된 모듈부터 순차 진행됩니다.
>
> As of 2026-05-25, only `@vortex-os/placeholder@0.0.1` is published (scope marker). Individual modules will be published from Phase 10 onward, stabilized modules first.

### Update

```
/plugin update @vortex-os/<package-name>
```

## Quick Start

`@vortex-os/session-rituals` 플러그인을 설치하면 일상 세션 루프 명령 5종을 사용할 수 있습니다.

```
/vortex init                # 첫 진입 wizard — user_profile/첫 TIL/첫 hub 자동 생성
/vortex help                # 서브명령 목록 (init/status/import/doctor/help)
/session-start              # 시각 + data/{memory,til,decision-log,runbooks,hubs} 카운트 보고
/reindex                    # 모든 _INDEX.md 재생성 (10 카테고리)
/reindex memory             # 특정 카테고리만 재생성
/decision <slug> <title>    # Decision Log 신규 항목 (renderTemplate 자동)
/til <section-title>        # 오늘자 TIL에 ## 섹션 append
```

처음 instance를 clone한 직후라면 `/vortex init` 한 줄로 시작합니다. wizard가 이름·역할·현재 작업을 물어 첫 TIL과 첫 hub를 자동 생성합니다.

자세한 명령 동작은 [`plugins/session-rituals/README.md`](./plugins/session-rituals/README.md)를 참조하시기 바랍니다.

## License

미정입니다. Phase 10에서 각 모듈을 별도 저장소로 분리하는 시점에 모듈별로 결정합니다.
TBD — per-module decision when modules are split into separate repositories at Phase 10.
