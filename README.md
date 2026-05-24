# VortEX

> **Multi-Agent Personal AI Work OS**
> 정적 지식을 흡수하는 Vortex이자, 에이전트를 통해 실행으로 옮기는 Vort-EX.
> A vortex that absorbs context, an executable runtime that runs it through agents.

## 개요 / Overview

**VortEX**는 모듈식 멀티 에이전트 개인 AI 작업 OS다. Claude Code·Codex·Cursor 등 어떤 에이전트도 동일 SoT(`AGENT.md`)를 공유하면서, 각 에이전트의 특성을 살리는 분기 구조를 가진다.

**VortEX** is a modular multi-agent personal AI work OS. All agents (Claude Code, Codex, Cursor, …) share a single source of truth (`AGENT.md`) while branching for per-agent specialization.

## 핵심 특징 / Key Features

- 🧭 **단일 SoT, 다중 에이전트 / Single SoT, multiple agents** — `AGENT.md` 하나가 모든 에이전트의 진입점
- 📦 **모듈 분리 가능 / Modular** — 각 모듈이 독립 추출되어 별도 repo로 공유 가능
- 🎨 **사람 가독성 우선 / Human-readable first** — 자동화는 보조, 마크다운 직접 편집 자유도 보존
- 🔒 **3단계 프라이버시 / Three-tier privacy** — public / internal / personal frontmatter로 자동 필터링

## 시작하기 / Getting Started

본 단계는 Phase 0 (Bootstrap). 자세한 구조와 로드맵은 [`AGENT.md`](./AGENT.md) 참조.
This is currently Phase 0 (Bootstrap). See [`AGENT.md`](./AGENT.md) for full structure and roadmap.

## 라이선스 / License

미정 (Phase 10 모듈 분리 시점에 모듈별 결정).
TBD (per-module decision at Phase 10 split).
