# @vortex-os/session-rituals

Slash commands for the daily session loop. This is a **plugin**, not a module — it composes several `@vortex-os/*` modules (`slash-commands`, `til`, `decision-log`, `index-generator`, `memory-system`) into a small set of user-facing commands. Plugins are allowed to depend on multiple modules; modules themselves stay single-purpose.

## Commands

| Command | What it does |
|---|---|
| `/session-start` | Emit a start-of-session report: timestamp + entry counts in `data/{memory,til,decision-log}`. Pure read; no side effects. |
| `/reindex [dir]` | Regenerate `_INDEX.md` for one or all known data directories. Unchanged indexes are skipped. |
| `/decision <slug> <title...>` | Create a new Decision Log entry from the template at `data/decision-log/<today>-<slug>.md`. Refuses to overwrite. |
| `/til <section-title>` | Append a `## <section-title>` section to today's TIL entry. Errors if no entry exists for today (entry creation is the host's job). |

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
