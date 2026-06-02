# VortEX

```
 __   __       _   _____  __
 \ \ / ___ _ _| |_| __\ \/ /
  \ V / _ | '_|  _| _| >  <
   \_/\___|_|  \__|___/_/\_\
  Vortex absorbs context · EX executes it
```

> Multi-Agent Personal AI Work OS.
> 컨텍스트와 에이전트를 흡수하는 Vortex, 이를 실행으로 옮기는 Vort-EX.

VortEX는 모듈식 멀티 에이전트 개인 AI 작업 OS입니다. Claude Code, Codex, Gemini, Cursor 등 모든 에이전트가 동일한 단일 진입점(`AGENTS.md`)을 공유하며, 각 에이전트의 특성을 살리는 분기 구조를 가집니다.

VortEX is a modular multi-agent personal AI work OS. All agents (Claude Code, Codex, Gemini, Cursor) share a single source of truth (`AI-RULES.md`) while branching for per-agent specialization.

## Name

- **Vortex** — 컨텍스트와 에이전트를 흡수하는 소용돌이 / a vortex absorbing context and agents.
- **EX (Executable)** — 단순 문서 저장소를 넘어 실제 실행되는 런타임 / an executable runtime, beyond a static document store.
- **EX (Extension / Ecosystem)** — 확장되는 모듈형 생태계 / an extensible modular ecosystem.

패키지는 단일 base(`@vortex-os/base` — 14 workspace 통합, proactive-curator 포함)와 capability add-on(`@vortex-os/memory-extended`, `@vortex-os/dev-toolkit`, `@vortex-os/vision`)으로 구성됩니다.
Packaging: a single base (`@vortex-os/base` — 14 workspaces aggregated, proactive-curator included) plus capability add-ons (`@vortex-os/memory-extended`, `@vortex-os/dev-toolkit`, `@vortex-os/vision`).

## Features

- **Single SoT, multiple agents** — `AGENTS.md` 하나가 모든 에이전트의 진입점 역할을 합니다(Codex가 기본 자동 로드하는 표준 파일).
- **Modular (capability-cluster)** — 기본 골격은 `@vortex-os/base` 한 패키지로 묶이고, 능력을 더하는 add-on만 별도 패키지·저장소로 분리됩니다.
- **Human-readable first** — 자동화는 보조 수단이며, 마크다운 직접 편집 자유도를 보존합니다.
- **Three-tier privacy** — public, internal, personal frontmatter로 공유 자료를 자동 필터링합니다.

## Layout

```
vortex/
├── AI-RULES.md                         shared rules — single source of truth / 공통 규칙(단일 진본)
├── AGENTS.md                           Codex entry (auto-loaded) → AI-RULES.md / 코덱스 진입점
├── CLAUDE.md  GEMINI.md  .cursorrules   per-agent entries → AI-RULES.md / 에이전트별 진입점
├── README.md                           project overview / 프로젝트 개요
├── .agent/                             shared agent config / 공통 에이전트 설정
├── .claude/  .codex/  .gemini/  .cursor/   per-agent config / 에이전트 전용 설정
├── core/                               shared logic / 공통 로직
├── modules/                            pluggable feature modules / 플러그형 기능 모듈
├── plugins/                            external plugin integration / 외부 플러그인 통합
└── data/                               instance content (Phase 7+)
```

## Status

두 패키지가 npm에 publish되어 있습니다 (2026-05-29 갱신):

- **`@vortex-os/base@0.2.1`** — 14 workspace 통합 합본. Phase 10a(v2) capability-cluster 골격 + **proactive-curator 모듈** (in-session insight capture + hub auto-curation + Claude Code LLMJudge 어댑터).
- **`@vortex-os/memory-extended@0.5.0`** — base를 peer로 요구하는 add-on. **5개 namespace 전부 shipped** — `sqlite`(구조 인덱스 + drift) · `vector`(brute-force 코사인, multilingual-e5-small 로컬 임베더) · `recall`(2단 하이브리드 + `/recall`) · `sessionArchive`(4 host adapters) · `consolidate`(후-세션 memory 제안). 대화 세션도 turn 단위로 벡터화돼 recall 검색 대상에 포함.

instance 사이드(`vortex-instance`)에 462개 마크다운 콘텐츠 이관 + Proactive-Suggestion-First UX 원칙 정착. 개발자 워크플로용 `/vortex sync` 명령도 5/29 신설. Phase 11(a~d + 11c)는 2026-05-29~30에 전부 완료·publish됨. 다음 후보는 Phase 12(dev-toolkit) · 임베더 품질 업그레이드(bge-m3 GPU 원격). 자세한 구조와 로드맵은 [`AGENTS.md`](./AGENTS.md)와 [`docs/roadmap.md`](./docs/roadmap.md)를 참조하시기 바랍니다.

Two packages are on npm (updated 2026-05-30):

- **`@vortex-os/base@0.2.1`** — 14-workspace aggregate. Phase 10a(v2) capability-cluster shell + **proactive-curator** module (in-session insight capture + hub auto-curation + Claude Code `LLMJudge` adapter).
- **`@vortex-os/memory-extended@0.5.0`** — add-on that peer-depends on base. **All five namespaces shipped** — `sqlite` (structured index + drift), `vector` (brute-force cosine, local `multilingual-e5-small` embedder), `recall` (two-stage hybrid + `/recall`), `sessionArchive` (four host adapters), `consolidate` (post-session memory proposer). Conversation sessions are vectorized at turn granularity and searchable via `recall`.

462 markdown notes migrated to the instance side, with the Proactive-Suggestion-First UX principle settled. A developer workflow command `/vortex sync` shipped on 5/29 too. Phase 11 (11a–d + 11c) all landed and published over 2026-05-29~30. Next candidates: Phase 12 (dev-toolkit), embedder-quality upgrade (`bge-m3` via remote GPU `EmbedFn`). See [`AGENTS.md`](./AGENTS.md) and [`docs/roadmap.md`](./docs/roadmap.md).

## How to use VortEX — pick the shape that fits

본인 환경에 맞는 사용 양식을 골라 시작하면 됩니다. 5 양식 중 어느 것을 골라도 `/vortex init` 한 줄로 시작 가능합니다.
Pick whichever shape matches your environment. All five shapes let you start with a single `/vortex init` command.

| # | 양식 / Shape | git 사용 | data/ 위치 | framework update 양식 | 적합한 상황 |
|---|---|---|---|---|---|
| **0** | npm single-install (가장 간단 / simplest) | 선택 / optional | install 폴더 내 `data/` | `npm update @vortex-os/base` | clone·빌드 없이 한 번에 시작하고 싶을 때 / start with no clone, no build |
| **A** | GitHub instance (권장 / recommended) | ✅ | instance repo 내 `data/` | `git fetch upstream && git cherry-pick` | 본인 데이터를 본인 GitHub에 두고 framework 변경도 추적하고 싶을 때 |
| **B** | 로컬 clone (GitHub 미사용) | ✅ | clone 폴더 내 `data/` | `git pull origin main` | GitHub에 본인 데이터를 push하기 싫거나 단독 PC 운용 |
| **C** | ZIP 다운로드 | ❌ | 압축 푼 폴더 내 `data/` | 수동 재다운로드 | git을 안 쓰거나 한 번만 받아 시도해 보고 싶을 때 |
| **D** | USB 휴대 (A·B·C의 변형) | 양식에 따름 | USB 내 `data/` | 폴더 가져간 환경에 따름 | 회사·집 등 여러 환경을 USB 하나로 오가며 사용 |
| **E** | Claude Code plugin install (Phase 10 이후) | ❌ (plugin 코드) | 사용자가 직접 지정하는 별도 폴더 | `/plugin update @vortex-os/<name>` | Claude Code 안에서 framework code만 받고 data/는 본인이 원하는 위치에 따로 두고 싶을 때 |

> 양식 **E**는 instance 화하지 않습니다. plugin install은 framework code만 가져오고, `data/`는 본인이 원하는 위치(예: `~/Documents/my-vortex-data/`)에 직접 둡니다. 본 폴더가 사실상의 lightweight instance 역할을 합니다.
>
> Shape **E** is *not* a full instance. Plugin install only fetches the framework code; you place `data/` wherever you like (e.g. `~/Documents/my-vortex-data/`). That folder is effectively a lightweight instance.

### 0. npm single-install (가장 간단 / simplest)

clone도 빌드도 없이 한 번에 시작합니다. `@vortex-os/base`가 `vortex` CLI를 함께 ship하므로, 설치 → `init` → 에이전트 실행 세 단계로 동작하는 instance가 만들어집니다.
No clone, no build. `@vortex-os/base` ships a `vortex` CLI, so a working instance is just install → `init` → open your agent.

```bash
# 1) 새 폴더에 framework 설치 / install the framework into a new folder
mkdir my-vortex && cd my-vortex
npm install @vortex-os/base

# 2) instance 초기화 (name / role / task를 물어봅니다)
#    initialize the instance (asks for name / role / task)
npx vortex init
#  또는 한 줄로 / or inline:
#    npx vortex init --name "Alex" --role "engineer" --task "set up my work notes"

# 3) 같은 폴더에서 에이전트 실행 / open your agent in that folder
#    e.g. `claude`
```

`npx vortex init`은 비파괴적(이미 있는 파일은 건너뜀)이며 현재 폴더에 다음을 생성합니다 / `init` is non-destructive (skips existing files) and creates, in the current folder:

- 에이전트 진입 파일 / the per-agent files — `AGENTS.md` (Codex 자동 로드 / Codex auto-loads), `CLAUDE.md`, `GEMINI.md`, `.cursorrules` — 모두 `AI-RULES.md`(단일 진본 / the single source of truth)를 가리킴;
- `data/` 골격 + user-profile memory + 오늘의 첫 worklog / the `data/` skeleton + user-profile memory + today's first worklog;
- `.claude/settings.json` (session hooks가 `npx vortex session-start` / `npx vortex session-end`로 배선됨) + `.claude/commands/`의 slash-commands;
- `.agent/vortex.json` + `"type":"module"`이 들어간 최소 `package.json` (없을 때만).

`/recall`은 선택 add-on(`@vortex-os/memory-extended`)을 함께 설치할 때만 켜집니다. base만으로도 나머지 모든 명령은 동작합니다.
`/recall` lights up only when the optional `@vortex-os/memory-extended` add-on is installed alongside base; every other command works base-only.

CLI 진입점 / CLI entry points: `npx vortex --list`, `npx vortex status`, `npx vortex session-start`, `npx vortex doctor`.

### A. GitHub instance (권장)

```bash
# 1) framework template을 본인 GitHub 새 저장소로 복사 (GitHub UI "Use this template")
# 2) 본인 instance를 로컬에 clone
git clone https://github.com/<your-handle>/<your-instance>.git
cd <your-instance>

# 3) framework을 upstream remote로 등록 (변경 추적용)
git remote add upstream https://github.com/vortex-os-project/vortex.git

# 4) 의존성 설치 + 빌드
npm install && npm run build

# 5) wizard로 첫 진입
# Claude Code 안에서:
#   /vortex init
```

framework 신기능을 instance에 가져올 때:

```bash
git fetch upstream
git cherry-pick <commit-sha>     # 원하는 framework commit만 골라서 적용
npm run build && npm run verify --workspaces
```

### B. 로컬 clone (GitHub 미사용)

```bash
git clone https://github.com/vortex-os-project/vortex.git my-vortex
cd my-vortex
npm install && npm run build
# Claude Code 안에서: /vortex init
```

framework 신기능 받기: `git pull origin main && npm run build`.

본인 data/는 본인 로컬에만 존재합니다. GitHub에 push 안 함.

### C. ZIP 다운로드 (git 미사용)

GitHub `https://github.com/vortex-os-project/vortex` 페이지의 **Code → Download ZIP** 또는 release tarball 다운로드. 압축 푼 폴더에서 `npm install && npm run build` 후 사용. framework update는 새 ZIP을 다시 받아 본인 `data/` 폴더만 옮겨 붙이는 양식.

### D. USB 휴대

양식 A·B·C 중 하나로 폴더를 만든 뒤 통째로 USB에 복사. 회사·집·다른 환경에서 USB를 꽂고 `node_modules` 새로 깔거나 USB에 포함시킨 상태로 그대로 사용.

권장: A 양식 + USB. 본인 GitHub에 백업까지 자동으로 가게 됩니다.

### E. Claude Code plugin install (Phase 10 이후 정식)

```
/plugin marketplace add https://github.com/vortex-os-project/vortex
/plugin install @vortex-os/session-rituals
```

이후 본인이 원하는 폴더를 만들어 `data/_memory`, `data/worklog` 등 골격을 두고 그 폴더에서 Claude Code 세션을 시작합니다 (`ModuleContext.dataDir`이 본 폴더를 가리킴). 골격 작성은 framework template `data/` 영역을 참고하거나 `/vortex init`이 자동으로 만들어 줍니다.

framework update: `/plugin update @vortex-os/session-rituals`.

### npm

```bash
# 기본 — 일상 작업 / for everyday use
npm install @vortex-os/base

# 선택 — 세션 아카이브 + 후-세션 memory 제안이 필요하면 추가 / optional add-on
npm install @vortex-os/memory-extended @vortex-os/base better-sqlite3
```

> `@vortex-os/base@0.2.1`이 npm에 publish되어 있습니다 (14개 내부 모듈을 하나로 묶은 단일 패키지 — core, slash-commands, proactive-curator, session-rituals 등 모두 포함). `@vortex-os/memory-extended@0.5.0`은 add-on으로 별도 publish — base를 peer-dep로 요구합니다. 사용자가 `npm install @vortex-os/memory-extended`만 입력해도 base가 자동으로 같이 install됩니다. (의미 검색용 로컬 임베더 `multilingual-e5-small`는 optionalDependency로 함께 설치되고 첫 사용 시 모델만 1회 다운로드.) 다른 능력 add-on(`@vortex-os/dev-toolkit` 등)은 후속 Phase에 publish 예정.
>
> `@vortex-os/base@0.2.1` is on npm (a single package bundling 14 internal modules — core, slash-commands, proactive-curator, session-rituals, etc.). `@vortex-os/memory-extended@0.5.0` is a separately-published add-on that peer-depends on base; `npm install @vortex-os/memory-extended` brings base along automatically (the local semantic-search embedder `multilingual-e5-small` installs as an optional dependency, downloading its model once on first use). Further capability add-ons (`@vortex-os/dev-toolkit`, etc.) follow in later phases.

## Quick Start

`@vortex-os/session-rituals` 플러그인을 설치하면 일상 세션 루프 명령 5종을 사용할 수 있습니다.

```
/vortex init                # 첫 진입 wizard — user_profile + 첫 worklog 자동 생성 (hub은 능동 제안 후 생성)
/vortex help                # 서브명령 목록 (init/status/import/doctor/sync/help)
/vortex sync                # 개발자 워크플로 — git pull → npm install → npm run build → npm run verify 일괄
/session-start              # 시각 + data/{_memory,worklog,decision-log,runbooks,hubs} 카운트 보고
/reindex                    # 모든 _INDEX.md 재생성 (10 카테고리)
/reindex _memory            # 특정 카테고리만 재생성
/decision <slug> <title>    # Decision Log 신규 항목 (renderTemplate 자동)
/log <section-title>        # 오늘자 worklog에 ## 섹션 append
/curate [--insight|--hub|--reset-declined]   # proactive-curator 제안 surface (LLMJudge 어댑터 주입 시 등록)
```

처음 instance를 clone한 직후라면 `/vortex init` 한 줄로 시작합니다. wizard가 이름·역할·현재 작업을 물어 첫 worklog를 생성하고, 그 이후의 hub·정리물은 proactive-curator가 능동 제안 + 사용자 동의 양식으로 만들어집니다 (Proactive-Suggestion-First 원칙).

자세한 명령 동작은 [`plugins/session-rituals/README.md`](./plugins/session-rituals/README.md)를 참조하시기 바랍니다. `/curate` 명령 wiring 양식은 [`@vortex-os/base` npm 페이지](https://www.npmjs.com/package/@vortex-os/base) "Opt-in /curate surface" 섹션 참조.

## License

MIT. base와 모든 capability add-on에 일괄 적용됩니다.
MIT — applied uniformly to base and every capability add-on.
