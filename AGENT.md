---
type: agent-entry
version: 0.0.1
created: 2026-05-24
updated: 2026-05-24
status: bootstrap
---

# VortEX — Multi-Agent Personal AI Work OS

> 컨텍스트와 에이전트를 흡수하는 Vortex, 이를 실행으로 옮기는 Vort-EX.
> A vortex absorbing context, an executable runtime running it through agents.

본 문서(`AGENT.md`)는 VortEX의 단일 진입점(Single Source of Truth)입니다. Claude Code, Codex CLI, Cursor 등 모든 에이전트는 작업을 시작할 때 본 문서를 가장 먼저 읽습니다. 에이전트별 파일(`CLAUDE.md`, `CODEX.md`, `.cursorrules`)은 본 문서로 라우팅하며, 에이전트 고유의 보완 규칙만 추가로 담습니다.

`AGENT.md` is the unified entry point for all agents (Claude Code, Codex CLI, Cursor, etc). Per-agent files route here and add only agent-specific supplements.

## Layout

```
vortex/
├── AGENT.md                            unified entry / 통합 진입점
├── CLAUDE.md  CODEX.md  .cursorrules   per-agent routers / 에이전트별 라우터
├── README.md                           project overview / 프로젝트 개요
├── .agent/                             shared agent config / 공통 에이전트 설정
├── .claude/  .codex/  .cursor/         per-agent config / 에이전트 전용 설정
├── core/                               shared logic / 공통 로직
├── modules/                            pluggable modules / 플러그형 모듈
├── plugins/                            external plugins / 외부 플러그인
└── data/                               vault content (Phase 7+)
```

## Agent Routing

| Agent | Entry | Shared | Dedicated |
|---|---|---|---|
| Claude Code | `CLAUDE.md` → `AGENT.md` | `.agent/` | `.claude/` |
| Codex CLI | `CODEX.md` → `AGENT.md` | `.agent/` | `.codex/` |
| Cursor | `.cursorrules` → `AGENT.md` | `.agent/` | `.cursor/` |

에이전트별 파일은 `AGENT.md`를 SoT로 참조하며, 자체 규칙은 최소화합니다.
Per-agent files refer to `AGENT.md` as SoT and keep their own rules minimal.

## Module System

VortEX는 모듈 분리 및 공유 가능성을 핵심 가치로 합니다. `modules/<name>/`은 각각 독립적으로 추출되어 별도 GitHub 저장소로 공유될 수 있어야 합니다.

VortEX prizes module separability and shareability. Each `modules/<name>/` should be extractable into a standalone GitHub repository.

### Planned modules (Phase 2-6)

- `modules/slash-commands/` — 사용자 명령어 시스템 / user slash commands.
- `modules/memory-system/` — Claude 메모리 2층 체계 / two-layer memory.
- `modules/vault-lint/` — vault 정합성 점검 / vault lint.
- `modules/ai-coding-pitfalls/` — AI 코딩 실수 패턴 가이드 / AI coding pitfalls.
- `modules/tool-rules/` — 에이전트 도구 사용 규칙 / agent tool rules.
- `modules/report-generator/` — 보고서 자동 생성(md → html/docx/pdf) / report generator.

### Plugins (Phase 8+)

- `modules/memory-extended/` — 선택적 SQLite/Vector 백엔드 / optional SQLite/Vector backend.
- `modules/programming-toolkit/`, `qa-pipeline/`, `cicd-integration/`, `auto-merge/`.

## Current Phase

**Phase 0 — Bootstrap.** 완료 (2026-05-24) / Completed (2026-05-24).

- [x] 디렉토리 구조 생성 / directory layout.
- [x] 진입 파일 작성 / entry files (AGENT.md, CLAUDE.md, CODEX.md, .cursorrules, README.md).
- [x] `.gitignore` 작성.
- [x] git init + 첫 commit / first commit (`65431d9`).
- [x] GitHub private repo 생성 및 연결 / GitHub private repo wired ([dydan77/vortex](https://github.com/dydan77/vortex)).

다음 단계는 Phase 1 (`core/` + AGENT.md 통합 진입점의 본격적 구현)입니다.
Next: Phase 1 — `core/` + full implementation of the unified entry point.

## Roadmap

| Phase | Content | Est. |
|---|---|---|
| **0** | 프로젝트 골격 / Bootstrap | 1-2h |
| 1 | `core/` + AGENT.md 통합 진입점 본격화 / full implementation | 2-4h |
| 2 | `modules/slash-commands` | 2h |
| 3 | `modules/memory-system` | 2-4h |
| 4 | `modules/vault-lint` | 2h |
| 5 | `modules/ai-coding-pitfalls` + `tool-rules` | 2h |
| 6 | `modules/report-generator` | 4h |
| 7 | `data/` + obsidian-vault 점진 이관 / gradual migration | gradual |
| 8 | `modules/memory-extended` (선택적 SQLite/Vector) | 4h |
| 9 | `programming-toolkit` + `qa-pipeline` + `cicd-integration` + `auto-merge` | per-cycle |
| 10 | 모듈별 별도 public 저장소 분리 / split into per-module repositories | gradual |

## Design Principles

1. **Modular & shareable** — 각 모듈은 독립적으로 추출될 수 있어야 합니다.
2. **Agent-neutral** — 어떤 에이전트도 동일한 SoT를 사용합니다.
3. **Human readability first** — 자동화는 보조 수단이며, 마크다운 직접 편집 자유도를 보존합니다.
4. **Gradual migration** — 기존 obsidian-vault는 유지하며, `data/`로 점진적으로 이관합니다.
5. **Three-tier privacy** — public, internal, personal frontmatter 기반(obsidian-vault 정책 계승).

