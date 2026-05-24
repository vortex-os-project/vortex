# CLAUDE.md

Claude Code가 VortEX에서 작업할 때 가장 먼저 읽는 파일입니다.
This is the first file Claude Code reads when working in VortEX.

## Route to Unified Entry

즉시 [`AGENT.md`](./AGENT.md)를 읽으시기 바랍니다. `AGENT.md`가 본 시스템의 SoT입니다.

Read [`AGENT.md`](./AGENT.md) first — it is the single source of truth.

본 `CLAUDE.md`는 Claude Code 고유의 보완 규칙만을 담습니다. 시스템 전반의 규칙은 모두 `AGENT.md`를 참조하시기 바랍니다.

This `CLAUDE.md` holds only Claude Code-specific supplements. For everything else, refer to `AGENT.md`.

## Claude Code-Specific Config

- 전용 설정 디렉토리 / Dedicated dir: `.claude/`
- 공통 에이전트 설정 / Shared dir: `.agent/`

Phase 1 이후 `.claude/settings.json`, `.claude/commands/`, `.claude/skills/`이 본격적으로 작성됩니다.

`.claude/settings.json`, `commands/`, `skills/` will be populated from Phase 1 onward.

## Status

**Phase 0 — Bootstrap.** 본 파일은 라우터 placeholder입니다. Phase 1에서 본격적으로 작성됩니다.

**Phase 0 — Bootstrap.** This is a router placeholder; expanded in Phase 1.
