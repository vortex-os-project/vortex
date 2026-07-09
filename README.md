# VortEX

```
 __   __       _   _____  __
 \ \ / ___ _ _| |_| __\ \/ /
  \ V / _ | '_|  _| _| >  <
   \_/\___|_|  \__|___/_/\_\
  Vortex absorbs context · EX executes it
```

> Multi-Agent Personal AI Work OS.

VortEX is a modular multi-agent personal AI work OS. All agents (Claude Code, Codex, Gemini, Cursor) share a single source of truth (`AI-RULES.md`) while branching for per-agent specialization.

## Name

- **Vortex** — a vortex absorbing context and agents.
- **EX (Executable)** — an executable runtime, beyond a static document store.
- **EX (Extension / Ecosystem)** — an extensible modular ecosystem.

Packaging: a single base (`@vortex-os/base` — 14 workspaces aggregated, proactive-curator included) plus capability add-ons (`@vortex-os/memory-extended`, `@vortex-os/dev-toolkit`, `@vortex-os/vision`).

## Features

- **Single SoT, multiple agents** — one `AI-RULES.md` is the single source of truth every agent reads; each agent auto-loads its own thin entry file that points back to it.
- **Modular (capability-cluster)** — the base skeleton is bundled as a single package (`@vortex-os/base`); capability add-ons ship as separate packages and repos.
- **Human-readable first** — automation is a helper, not a gatekeeper; you keep full freedom to edit the Markdown directly.
- **Three-tier privacy** — public, internal, and personal frontmatter automatically filter what gets shared.
- **Two-tier memory + action-trigger catalog** — `scope: always` rules load in full every session, while on-demand memories stay one-line index entries; action-trigger ones surface as a compact hint catalog at session start (see [`docs/memory-tiers-design.md`](docs/memory-tiers-design.md)).

## Layout

```
vortex/
├── AI-RULES.md                         shared rules — single source of truth
├── AGENTS.md                           Codex entry (auto-loaded) → AI-RULES.md
├── CLAUDE.md  GEMINI.md  .cursorrules   per-agent entries → AI-RULES.md
├── README.md                           project overview
├── .agent/                             shared agent config
├── .claude/  .codex/  .gemini/  .cursor/   per-agent config
├── core/                               shared logic
├── modules/                            pluggable feature modules
├── plugins/                            external plugin integration
└── data/                               instance content (Phase 7+)
```

## Status

Two packages are on npm:

- **`@vortex-os/base@0.9.0`** — 14-workspace aggregate. Capability-cluster shell + **proactive-curator** module (in-session insight capture + hub auto-curation + Claude Code `LLMJudge` adapter), the update lifecycle, the action-trigger memory catalog, a dedicated `data/_handoff/` session hand-off store (one file per session, auto-archived by age) with the `/handoff` command, and time-stamped worklog filenames so same-day entries sort in order.
- **`@vortex-os/memory-extended@0.5.3`** — add-on that peer-depends on base (`>=0.3.0 <1.0.0`, any 0.x). **All six namespaces shipped** — `sqlite` (structured index + drift), `vector` (brute-force cosine, local `multilingual-e5-small` embedder), `recall` (two-stage hybrid + `/recall`), `sessionArchive` (four host adapters), `consolidate` (post-session memory proposer), and `mcp` (the `vortex-mcp-recall` MCP server). Conversation sessions are vectorized at turn granularity and searchable via `recall`.

On the instance side, Markdown content can be migrated in and the Proactive-Suggestion-First UX principle is settled. A developer workflow command, `/vortex sync`, is also available. Phase 11 (11a–d + 11c) all landed and published. Next candidates: Phase 12 (dev-toolkit), embedder-quality upgrade (`bge-m3` via remote GPU `EmbedFn`). See [`AI-RULES.md`](./AI-RULES.md) and [`docs/roadmap.md`](./docs/roadmap.md).

## How to use VortEX — pick the shape that fits

Pick whichever shape matches your environment. All six shapes let you start with a single `/vortex init` command.

| # | Shape | Uses git | `data/` location | Framework update | When it fits |
|---|---|---|---|---|---|
| **0** | npm single-install (simplest) | optional | `data/` in the install folder | `npm update @vortex-os/base` | start with no clone, no build |
| **A** | GitHub instance (recommended) | ✅ | `data/` in the instance repo | `git fetch upstream && git cherry-pick` | keep your data on your own GitHub while tracking framework changes |
| **B** | Local clone (no GitHub) | ✅ | `data/` in the clone folder | `git pull origin main` | you don't want to push your data to GitHub, or you run a single PC |
| **C** | ZIP download | ❌ | `data/` in the unzipped folder | re-download manually | you don't use git, or you just want to try it once |
| **D** | USB-portable (a variant of A/B/C) | follows the shape | `data/` on the USB drive | follows the environment you plug into | move between work, home, and other environments with one USB drive |
| **E** | Claude Code plugin install (Phase 10+) | ❌ (plugin code) | a separate folder you choose | `/plugin update @vortex-os/<name>` | you want only the framework code inside Claude Code and keep `data/` wherever you like |

> Shape **E** is *not* a full instance. Plugin install only fetches the framework code; you place `data/` wherever you like (e.g. `~/Documents/my-vortex-data/`). That folder is effectively a lightweight instance.

### 0. npm single-install (simplest)

No clone, no build. `@vortex-os/base` ships a `vortex` CLI. Two ways:

**Easiest — let your agent do it.** In a new folder, open your coding agent (Claude Code, Codex, …) and tell it — **keep the literal `vortex init`, don't translate or paraphrase it**: *"install `@vortex-os/base` and `@vortex-os/memory-extended`, then run `vortex init`."* (Before the rule files exist the agent has no VortEX context, so a paraphrase like "initialize vortex" can be misread as a generic project setup; the exact `vortex init` avoids that.) The agent installs the packages and runs `init` (it asks you for your name and role; a first task is optional). **Then restart the agent in that folder** so it loads the freshly created rule files (`CLAUDE.md`, `AGENTS.md`, …) and session hooks — agents read those only at startup. The agent runs npm in its own shell, so the Windows PowerShell gotcha below never comes up.

**Manual:**

```bash
# 1) install the framework + the semantic-recall add-on into a new folder
mkdir my-vortex && cd my-vortex
npm install @vortex-os/base @vortex-os/memory-extended

# 2) initialize the instance (asks for name + role; a first task is optional)
npx vortex init
#  or inline:
#    npx vortex init --name "Alex" --role "engineer" --task "set up my work notes"

# 3) open your agent in that folder (e.g. `claude`) — a fresh start loads the rules init just created
```

> **On Windows PowerShell?** If `npm` fails with a script-execution / `UnauthorizedAccess` error, that's PowerShell's default policy blocking npm's wrapper script (it blocks *every* npm command, not just VortEX). Use `npm.cmd install …` instead of `npm install …`, or run it in `cmd.exe`, or enable scripts once with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned -Force` and retry. (Or just use the agent route above, which sidesteps it.)

`npx vortex init` is non-destructive (skips existing files) and creates, in the current folder:

- the per-agent files — `AGENTS.md` (Codex auto-loads), `CLAUDE.md`, `GEMINI.md`, `.cursorrules` — all pointing at `AI-RULES.md` (the single source of truth);
- the `data/` skeleton + user-profile memory + today's first worklog;
- `.claude/settings.json` (session hooks wired to `npx vortex session-start` / `npx vortex session-end`, plus the write-guard hook that denies literal control bytes in file writes) + the slash-commands in `.claude/commands/`;
- `.agent/vortex.json` + a minimal `package.json` with `"type":"module"` (only when missing).

`/recall` lights up only when the optional `@vortex-os/memory-extended` add-on is installed alongside base; every other command works base-only.

CLI entry points: `npx vortex --list`, `npx vortex status`, `npx vortex session-start`, `npx vortex doctor`. Code-aware lookups: `npx vortex source-map index|find|stats` maps your OWN programs (any repo — targets in `.agent/vortex.json` → `sourceMap.targets`, zero-config default = the instance's code folders) into a queryable symbol index with generic `solution/system/feature/kind` columns, so "does my X do Y? where?" is an indexed `find` with a file:line + doc-summary answer instead of a grep (needs Node ≥ 22.5 for the built-in sqlite). Eye-candy included by default since 0.14.0: `init`/`update` wire a colored Claude Code status bar (model + effort meter, context gauge, rate limits, git, VortEX version) into `.claude/settings.json` — non-destructive (an existing bar is kept) and one-shot (delete the `statusLine` entry and it stays deleted). `npx vortex statusline install [--lite|--force]` still wires/switches it by hand.

### A. GitHub instance (recommended)

```bash
# 1) copy the framework template into a new repo on your GitHub (GitHub UI "Use this template")
# 2) clone your instance locally
git clone https://github.com/<your-handle>/<your-instance>.git
cd <your-instance>

# 3) register the framework as an upstream remote (to track changes)
git remote add upstream https://github.com/vortex-os-project/vortex.git

# 4) install dependencies + build
npm install && npm run build

# 5) first run through the wizard
# inside Claude Code:
#   /vortex init
```

To pull new framework features into your instance:

```bash
git fetch upstream
git cherry-pick <commit-sha>     # apply only the framework commits you want
npm run build && npm run verify --workspaces
```

### B. Local clone (no GitHub)

```bash
git clone https://github.com/vortex-os-project/vortex.git my-vortex
cd my-vortex
npm install && npm run build
# inside Claude Code: /vortex init
```

To get new framework features: `git pull origin main && npm run build`.

Your `data/` lives only on your local machine. It is not pushed to GitHub.

### C. ZIP download (no git)

On the GitHub page `https://github.com/vortex-os-project/vortex`, use **Code → Download ZIP** or download a release tarball. From the unzipped folder, run `npm install && npm run build`, then use it. For a framework update, download a new ZIP and copy over just your own `data/` folder.

### D. USB-portable

Create a folder with one of shapes A/B/C, then copy the whole thing onto a USB drive. At work, home, or another environment, plug in the USB and either reinstall `node_modules` or use it as-is if `node_modules` is included on the drive.

Recommended: shape A + USB. That way you also get an automatic backup to your own GitHub.

### E. Claude Code plugin install (official from Phase 10+)

```
/plugin marketplace add https://github.com/vortex-os-project/vortex
/plugin install @vortex-os/session-rituals
```

Then create a folder of your choosing, set up the skeleton (`data/_memory`, `data/worklog`, etc.) there, and start your Claude Code session from that folder (`ModuleContext.dataDir` points at it). For the skeleton, refer to the framework template's `data/` area, or let `/vortex init` create it automatically.

Framework update: `/plugin update @vortex-os/session-rituals`.

### npm

```bash
# base — for everyday use
npm install @vortex-os/base

# optional add-on — session archive + post-session memory proposals
npm install @vortex-os/memory-extended @vortex-os/base better-sqlite3
```

> `@vortex-os/base@0.8.0` is on npm (a single package bundling 14 internal modules — core, slash-commands, proactive-curator, session-rituals, etc.). `@vortex-os/memory-extended@0.5.3` is a separately-published add-on that peer-depends on base; `npm install @vortex-os/memory-extended` brings base along automatically (the local semantic-search embedder `multilingual-e5-small` installs as an optional dependency, downloading its model once on first use). Further capability add-ons (`@vortex-os/dev-toolkit`, etc.) follow in later phases.

## Quick Start

Installing the `@vortex-os/session-rituals` plugin gives you the everyday session-loop commands.

```
/vortex init                # first-run wizard — auto-creates user_profile + first worklog (hubs created via active proposal)
/vortex global-setup        # use VortEX from ANY folder — merges an instance pointer + session hooks into your global ~/.claude (merge-safe; --decline to dismiss)
/vortex help                # subcommand list (init/status/import/doctor/update/sync/global-setup/help)
/vortex sync                # developer workflow — git pull → npm install → npm run build → npm run verify in one go
/session-start              # reports the time + counts under data/{_memory,worklog,decision-log,runbooks,hubs}
/reindex                    # regenerate all _INDEX.md files (10 categories)
/reindex _memory            # regenerate a single category
/decision <slug> <title>    # new Decision Log entry (auto renderTemplate)
/log <section-title>        # append a ## section to today's worklog
/handoff                    # leave a hand-off under data/_handoff/ (one file per session) so the next session resumes cleanly
/agenda                     # what to focus on — open tasks + decisions + what's queued next
/resume                     # after a crash/abrupt close: reconstruct what the previous session was doing
/curate [--insight|--hub|--reset-declined]   # surface proactive-curator proposals (registered when the LLMJudge adapter is injected)
```

Right after you first clone an instance, start with a single `/vortex init`. The wizard asks for your name and role (a first task is optional — it defaults if you skip it) and creates the first worklog; from there, hubs and curated artifacts are created by proactive-curator through active proposal + user consent (the Proactive-Suggestion-First principle).

To use VortEX from **any** folder — not just the instance directory — run `/vortex global-setup` once. It merges an instance pointer + the session hooks into your global `~/.claude` (`settings.json`, `vortex-global.json`, and a small pointer block in `CLAUDE.md`); all writes are merge-safe and idempotent, and `vortex global-setup --decline` dismisses the one-time offer. (The global session hook fires wherever `@vortex-os/base` resolves; if a folder has no local install, `npm i -g @vortex-os/base` makes it resolve everywhere — the `CLAUDE.md` pointer works regardless.)

For detailed command behavior, see [`plugins/session-rituals/README.md`](./plugins/session-rituals/README.md). For how `/curate` is wired, see the "Opt-in /curate surface" section on the [`@vortex-os/base` npm page](https://www.npmjs.com/package/@vortex-os/base).

## License

MIT — applied uniformly to base and every capability add-on.
