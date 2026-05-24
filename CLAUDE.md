# CLAUDE.md — Claude Code 진입점 / Claude Code Entry Point

> 본 파일은 Claude Code가 VortEX에서 작업할 때 첫 번째로 읽는 파일이다.
> This file is what Claude Code reads first when working in VortEX.

## 🔀 통합 진입점으로 라우팅 / Route to Unified Entry

**즉시 [`AGENT.md`](./AGENT.md)를 읽어라. 그것이 본 시스템의 SoT다.**
**Read [`AGENT.md`](./AGENT.md) first — it is the single source of truth.**

본 `CLAUDE.md`는 Claude Code 고유의 보완 규칙만 담는다. 시스템 전반은 모두 `AGENT.md` 참조.
This `CLAUDE.md` holds only Claude Code-specific supplements. For everything else, see `AGENT.md`.

## 🛠️ Claude Code 전용 설정 / Claude Code-Specific Config

- 전용 설정 디렉토리 / dedicated dir: `.claude/`
- 공통 에이전트 설정 / shared dir: `.agent/`

(Phase 1 이후 `.claude/settings.json`·`.claude/commands/`·`.claude/skills/` 본격 작성 예정)
(`.claude/settings.json`·`commands/`·`skills/` to be populated from Phase 1 onward.)

## 📍 현재 상태 / Current Status

**Phase 0 — Bootstrap.** 본 파일은 라우터 placeholder. Phase 1에서 본격 작성.
**Phase 0 — Bootstrap.** This is a router placeholder; expanded in Phase 1.
