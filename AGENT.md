---
type: agent-entry
version: 0.0.1
created: 2026-05-24
updated: 2026-05-24
status: bootstrap
---

# VortEX — Multi-Agent Personal AI Work OS

> **VortEX** = **Vort**ex(컨텍스트·에이전트를 흡수하는 소용돌이) + **EX**(Executable / Extension — 실행되는 런타임 + 확장 생태계)
> 정적 지식을 흡수하는 Vortex이자, 에이전트를 통해 실행으로 옮기는 Vort-EX.

A multi-agent personal AI work OS that absorbs context like a vortex and executes it through agents. Modular by design, shareable by module.

## 🎯 이 문서의 역할 / Purpose

본 문서(`AGENT.md`)는 **모든 에이전트의 통합 진입점**이다. Claude Code·Codex CLI·Cursor 등 어떤 에이전트도 본 시스템에서 작업을 시작할 때 먼저 본 문서를 읽는다. 에이전트별 특화 파일(`CLAUDE.md`·`CODEX.md`·`.cursorrules`)은 본 문서로 라우팅하고, 에이전트 고유의 보완 규칙만 추가한다.

`AGENT.md` is the **unified entry point for all agents** (Claude Code, Codex CLI, Cursor, etc). Per-agent files route to this document and add only agent-specific supplements.

## 🗂️ 디렉토리 구조 / Layout

```
vortex/
├── AGENT.md                                통합 진입점 / unified entry
├── CLAUDE.md  CODEX.md  .cursorrules       에이전트별 라우터 + 특화
├── README.md                               프로젝트 개요 (외부 공개용)
│
├── .agent/                                 모든 에이전트 공통 설정
├── .claude/  .codex/  .cursor/             에이전트 전용 설정
│
├── core/                                   공통 로직 (모듈이 공유)
├── modules/                                플러그형 기능 모듈
├── plugins/                                외부 플러그인 통합
└── data/                                   vault 콘텐츠 (Phase 7~ 점진 이관)
```

## 🔀 에이전트 라우팅 / Agent Routing

| 에이전트 / Agent | 진입 파일 / Entry | 공통 설정 / Shared | 전용 설정 / Dedicated |
|---|---|---|---|
| Claude Code | `CLAUDE.md` → `AGENT.md` | `.agent/` | `.claude/` |
| Codex CLI | `CODEX.md` → `AGENT.md` | `.agent/` | `.codex/` |
| Cursor | `.cursorrules` → `AGENT.md` | `.agent/` | `.cursor/` |

각 에이전트별 파일은 본 `AGENT.md`를 SoT로 참조하고, 자체 규칙은 최소화한다.
Per-agent files refer to `AGENT.md` as SoT and keep their own rules minimal.

## 📦 모듈 시스템 / Module System

VortEX는 **모듈 분리·공유 가능성**을 핵심 가치로 한다. 각 `modules/<이름>/`은 독립적으로 추출되어 별도 GitHub repo로 공유 가능해야 한다.
VortEX prizes **module separability and shareability**. Each `modules/<name>/` should be extractable into a standalone GitHub repo.

**예정 모듈 / Planned modules (Phase 2~6)**:
- `modules/slash-commands/` — 사용자 명령어 시스템 / user slash commands
- `modules/memory-system/` — Claude 메모리 2층 체계 / two-layer memory
- `modules/vault-lint/` — vault 정합성 점검 / vault lint
- `modules/ai-coding-pitfalls/` — AI 코딩 실수 패턴 가이드 / AI coding pitfalls
- `modules/tool-rules/` — 에이전트 도구 사용 규칙 / agent tool rules
- `modules/report-generator/` — 보고서 자동 생성 (md → html/docx/pdf) / report generator

**플러그인 / Plugins (Phase 8~)**:
- `modules/memory-bank-bridge/` — Hugh Kim memory-bank 통합 (옵션 SQLite/Vector)
- `modules/programming-toolkit/` + `qa-pipeline/` + `cicd-integration/` + `auto-merge/`

## 📍 현재 단계 / Current Phase

**Phase 0 — 프로젝트 골격 / Bootstrap** ✅ 완료 (2026-05-24)
- [x] 디렉토리 구조 생성 / directory layout
- [x] 진입 파일 작성 / entry files (AGENT.md·CLAUDE.md·CODEX.md·.cursorrules·README.md)
- [x] `.gitignore` 작성
- [x] git init + 첫 commit / first commit (`65431d9`)
- [x] GitHub private repo 생성 + 연결 / GitHub private repo wired ([dydan77/vortex](https://github.com/dydan77/vortex))

**다음 / Next: Phase 1 — `core/` + AGENT.md 통합 진입점 본격화**

## 🛣️ 로드맵 / Roadmap

| Phase | 내용 / Content | 추정 / Est. |
|---|---|---|
| **0** | 프로젝트 골격 / Bootstrap | 1~2h |
| 1 | `core/` + AGENT.md 통합 진입점 본격화 / core + unified entry | 2~4h |
| 2 | `modules/slash-commands` | 2h |
| 3 | `modules/memory-system` | 2~4h |
| 4 | `modules/vault-lint` | 2h |
| 5 | `modules/ai-coding-pitfalls` + `tool-rules` | 2h |
| 6 | `modules/report-generator` | 4h |
| 7 | `data/` 폴더 + obsidian-vault 점진 이관 / gradual migration | 점진 / gradual |
| 8 | `modules/memory-bank-bridge` (옵션 SQLite/Vector) | 4h |
| 9 | `modules/programming-toolkit` + `qa-pipeline` + `cicd-integration` + `auto-merge` | 사이클별 / per-cycle |
| 10 | 각 모듈 별도 GitHub public repo 분리 / split per-module | 점진 / gradual |

## 🎨 설계 원칙 / Design Principles

1. **모듈 분리·공유 가능성 / Modular & shareable** — 각 모듈은 독립 추출 가능
2. **에이전트 중립 / Agent-neutral** — 어느 에이전트도 동일 SoT 사용
3. **사람 가독성 우선 / Human readability first** — 자동화는 보조, 마크다운 직접 편집 자유도 보존
4. **점진 이관 / Gradual migration** — 기존 obsidian-vault는 유지, data/로 점진 이관
5. **프라이버시 3단계 / Three-tier privacy** — public / internal / personal frontmatter (obsidian-vault 정책 계승)

## 🔗 관련 / References

- 기존 시스템 / existing system: `~/Documents/obsidian-vault/` (PKB SoT, 점진 이관 대상)
- 영감 / inspiration: Karpathy LKB · Hugh Kim Conceptual Ontology / memory-bank / cc-sync / Loopy-Era
- 본 프로젝트 brief 출처 / brief origin: `obsidian-vault/TIL/2026/05/2026-05-24-seapower튜토리얼3-대잠전.md` `🔄 추가` 섹션 D
