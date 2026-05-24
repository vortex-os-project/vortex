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

현재 단계는 Phase 0 (Bootstrap)입니다. 자세한 구조와 로드맵은 [`AGENT.md`](./AGENT.md)를 참조하시기 바랍니다.

Currently in Phase 0 (Bootstrap). See [`AGENT.md`](./AGENT.md) for the full structure and roadmap.

## License

미정입니다. Phase 10에서 각 모듈을 별도 저장소로 분리하는 시점에 모듈별로 결정합니다.
TBD — per-module decision when modules are split into separate repositories at Phase 10.
