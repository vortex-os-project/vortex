# Architecture — Module Discipline

> Detailed module structure, dependency rules, and split procedure.
> Load this document when adding a module or evaluating whether a module is ready to split into its own repository.

## Monorepo-first, split-when-ready

VortEX stays a single repository through Phase 9. Individual modules graduate into their own public repositories at Phase 10. Each module must be authored as if it were already split.

## Per-module structure

Every `modules/<name>/` must be self-contained:

```
modules/<name>/
├── README.md            standalone description (assumes no knowledge of vortex)
├── .claude-plugin/      marketplace.json + plugin.json (if Claude Code plugin)
│   ├── marketplace.json
│   └── plugin.json
├── package.json         bin/exports declaration (if npm-distributable)
├── src/                 implementation
└── ...
```

## Dependency rules

- A module may depend on `vortex-core` (the only shared API surface).
- A module **must not** import from another module directly. Inter-module communication goes through `vortex-core` interfaces or events.
- A module **must not** depend on the surrounding `vortex/` directory layout or on `data/` content. It must work when extracted in isolation.

## Distribution depths (post-Phase 10)

| Depth | Mechanism | Use case |
|---|---|---|
| Plugin only | `/plugin marketplace add` + `/plugin install` | Claude Code users adopting a single module |
| Library | `npm install <module>` | Developers integrating into their own code |
| Source fork | `git clone <module-repo>` | Full customization with upstream sync responsibility |

## Phase 10 split procedure

When a module graduates, extract with `git subtree split --prefix=modules/<name> -b <name>-split` to preserve history, then push to a new public repository. The original `modules/<name>/` in this monorepo is then either replaced with a thin `package.json` dependency or kept frozen as documentation.

## Acceptance test for "ready to split"

A module is split-ready when its `README.md` makes sense to a reader who has never seen the rest of VortEX, and the only `from vortex` imports left are from `vortex-core`.
