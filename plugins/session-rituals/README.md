# @vortex-os/session-rituals

Slash commands for the daily session loop. This is a **plugin**, not a module — it composes several `@vortex-os/*` modules (`slash-commands`, `til`, `decision-log`, `index-generator`, `memory-system`) into a small set of user-facing commands. Plugins are allowed to depend on multiple modules; modules themselves stay single-purpose.

## Commands

| Command | What it does |
|---|---|
| `/session-start` | Emit a start-of-session report: timestamp + entry counts in `data/{memory,til,decision-log}`. Pure read; no side effects. |
| `/reindex [dir]` | Regenerate `_INDEX.md` for one or all known data directories. Unchanged indexes are skipped. |
| `/decision <slug> <title...>` | Create a new Decision Log entry from the template at `data/decision-log/<today>-<slug>.md`. Refuses to overwrite. |
| `/til <section-title>` | Append a `## <section-title>` section to today's TIL entry. Errors if no entry exists for today (entry creation is the host's job). |
| `/vortex <sub>` | Root command with subcommands. `init` = first-time setup wizard. `help` = list subcommands. `status`/`import`/`doctor` reserved (planned). |

### `/vortex init` — first-time setup wizard

Lowers the entry barrier for fresh instances. Creates three files in one shot:

- `data/_memory/user_profile.md` — operator profile memory (name, role, current focus)
- `data/til/<YYYY>/<MM>/<YYYY-MM-DD>-vortex-init.md` — first TIL seeded with the user's current focus
- `data/hubs/_HUB-<role>.md` — first topic hub keyed off the user's role

Two call shapes:

```
/vortex init                                                   # returns needs-input with 3 prompts (host asks user, re-calls)
/vortex init --name "Alex" --role "engineer" --task "..."      # runs to completion immediately
/vortex init --name ... --role ... --task ... --force          # overwrite an already-initialized instance
```

When called with no input args, the command returns `status: "needs-input"` and a list of prompts. The host (Claude Code or another agent) is expected to ask the user those prompts and re-invoke `/vortex init` with the answers as flags. Hosts that already have the information can supply all three flags up front.

A repeat call without `--force` returns `already-initialized` instead of overwriting.

## Usage

```ts
import { runSlash } from "@vortex-os/slash-commands";
import { makeContext } from "@vortex-os/core";
import { createRitualRegistry } from "@vortex-os/session-rituals";

const registry = createRitualRegistry();
const context = makeContext(process.cwd());

await runSlash("/session-start", { registry, context });
await runSlash("/reindex", { registry, context });
await runSlash("/decision longhorn-도입 Longhorn 도입 확정", { registry, context });
await runSlash("/til Phase 8 진입", { registry, context });
await runSlash('/vortex init --name "Alex" --role "engineer" --task "초기 셋업"', { registry, context });
```

To register only a subset, import the individual command exports and add them to your own registry.

## Design notes

- **Returns structured results, not side effects.** Each command returns data the host displays. `session-start` returns a report object; `reindex` returns a per-directory `written | unchanged | missing` status. This keeps commands usable from CLI hosts, test suites, and non-terminal UIs alike.
- **No filesystem assumptions beyond `ModuleContext.dataDir`.** Hosts pass in the context; commands derive paths from it. No env-var reads, no `process.cwd()` calls inside handlers.
- **Refuses to overwrite.** `/decision` errors rather than clobbering an existing entry. Reindexing writes only when content differs.

## Verification

```
npm run verify --workspace=@vortex-os/session-rituals
```

Constructs a registry, runs `/session-start` and `/reindex` against a temporary in-memory data tree, asserts the structured results. Does not touch the real `data/` directory.


## Install

```bash
npm install @vortex-os/session-rituals
```

> 2026-05-25 현재 npm registry에는 `@vortex-os/placeholder@0.0.1` 한 패키지만 publish된 상태입니다 (scope 점유 marker). 본 패키지의 본격 publish는 Phase 10 시점에 진행됩니다. 그 전까지는 framework monorepo 워크스페이스로 사용합니다.
>
> As of 2026-05-25, only `@vortex-os/placeholder@0.0.1` is on the npm registry (scope marker). This package will be published from Phase 10 onward; until then it is used as a workspace inside the framework monorepo.

framework 저장소를 Claude Code plugin marketplace로 등록하면 단독 설치도 가능합니다 (Phase 10부터):

```
/plugin marketplace add https://github.com/dydan77/vortex
/plugin install @vortex-os/session-rituals
```
