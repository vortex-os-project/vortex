# @vortex-os/base

Base entry point for **VortEX** — a Multi-Agent Personal AI Work OS framework.

`@vortex-os/base` bundles the framework's 13 internal workspaces (core utilities, slash-command runtime, memory store, daily-log store, decision-log store, runbook store, link-rewriter, index-generator, data-linter, report-generator, two catalog modules, and the session-rituals plugin) into a single installable package. Install once, get the whole framework.

## Install

```bash
npm install @vortex-os/base
```

## Usage

```ts
import {
  core,
  slashCommands,
  memorySystem,
  worklog,
  decisionLog,
  sessionRituals,
} from "@vortex-os/base";

// Use the slash-rituals registry against your own data directory
const registry = sessionRituals.createRitualRegistry();
const ctx = core.makeContext(process.cwd());

await slashCommands.runSlash("/session-start", { registry, context: ctx });
```

## Exported namespaces

Each internal workspace is exposed as a top-level namespace on the package:

| Namespace | Source workspace | Role |
|---|---|---|
| `core` | `@vortex-os/core` | Frontmatter parser (BOM-safe), three-tier privacy filter, `ModuleContext` path resolver, shared types |
| `slashCommands` | `@vortex-os/slash-commands` | `Command`, `CommandRegistry`, `runSlash` primitives |
| `memorySystem` | `@vortex-os/memory-system` | Markdown-frontmatter memory store + `MEMORY.md` index writer + diff helpers |
| `dataLint` | `@vortex-os/data-lint` | Pluggable linter for markdown directories (frontmatter / privacy / wiki-link checks) |
| `aiCodingPitfalls` | `@vortex-os/ai-coding-pitfalls` | Typed catalog of AI coding pitfall patterns |
| `toolRules` | `@vortex-os/tool-rules` | Typed catalog of tool usage rules |
| `reportGenerator` | `@vortex-os/report-generator` | HTML reports with privacy-marker section filtering |
| `worklog` | `@vortex-os/worklog` | Daily work-log store with year/month layout |
| `decisionLog` | `@vortex-os/decision-log` | Decision-log store with template-driven entry creation |
| `indexGenerator` | `@vortex-os/index-generator` | `_INDEX.md` rendering (flat + nested modes) |
| `runbooks` | `@vortex-os/runbooks` | Runbook store with `last_tested`-based stale detection |
| `linkRewriter` | `@vortex-os/link-rewriter` | Wiki-link extract / resolve / check / rewrite |
| `sessionRituals` | `@vortex-os/session-rituals` | Daily session-loop slash commands: `/session-start`, `/reindex`, `/decision`, `/log`, `/vortex` |

## Capability add-ons (Phase 11+)

Future capability clusters publish as siblings under the `@vortex-os` scope and install alongside the base. The base auto-detects installed add-ons at session-start:

- `@vortex-os/memory-extended` (Phase 11) — sqlite + vector + recall for scale and semantic search. Peer-depends on this base. See [memory-extended-design.md](https://github.com/vortex-os-project/vortex/blob/main/docs/memory-extended-design.md).
- `@vortex-os/dev-toolkit` (Phase 12) — vibe coding + self-QA + CI/CD assistance.
- `@vortex-os/vision` (Phase 14, under review) — screen context + visual reasoning.

Each add-on installs alongside the base and extends what the agent can do without forcing a base upgrade.

## Packaging notes

- **Bundled**: all 13 workspaces are bundled into the published artifact via `tsup`. Consumers do not need to install workspace packages individually.
- **External dependency**: `yaml` is left as a runtime dependency (npm resolves it on install).
- **Format**: ESM only. `"type": "module"` in your consumer is required (or set up `.mjs`).
- **Types**: a single `dist/index.d.ts` exposes all namespace types.

## Related

- [VortEX framework repository](https://github.com/vortex-os-project/vortex) — source, design docs, integration template for instances
- [Phase 10 split plan v2](https://github.com/vortex-os-project/vortex/blob/main/docs/phase-10-split-plan.md) — capability-cluster packaging design
- [Memory-extended design](https://github.com/vortex-os-project/vortex/blob/main/docs/memory-extended-design.md) — Phase 11 (memory-extended add-on) reference

## License

MIT — see [LICENSE](./LICENSE).
