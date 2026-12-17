# @vortex-os/session-rituals

> Bundled inside `@vortex-os/base` (exported as `sessionRituals`); not published on its own. The tables below describe the registry commands this plugin provides to a host, and they come in three kinds. (1) CLI subcommands: in an instance, `session-start`, `reindex`, `decision`, `log` and the `vortex` subcommands run as `npx vortex <name>` (for example `npx vortex log "<title>"`). (2) Library-only commands: `/curate` and `/recall` exist in the registry only when the host supplies their adapters (an `LLMJudge`, an embedder); they are not `npx vortex` commands. (3) Agent prompts: `vortex init` installs `/agenda`, `/curate`, `/handoff`, `/recall` and `/resume` into `.claude/commands/` as prompts for the agent, separate from this registry.

Slash commands for the daily session loop. This is a **plugin**, not a module — it composes several `@vortex-os/*` modules (`slash-commands`, `worklog`, `decision-log`, `index-generator`, `memory-system`) into a small set of user-facing commands. Plugins are allowed to depend on multiple modules; modules themselves stay single-purpose.

## Rule checks

Run `vortex check-rules` locally for file-level findings and placement in the active role bundle (`VORTEX_ROLE`, default `main`). Preview a complete UTF-8 draft (up to 256 KiB) with `vortex check-rules --candidate data/_memory/example.md < draft.md` from the instance root. Direct guides under `data/_guides/<domain>/` and coding recipes under `data/_guides/coding/<pack>/<kind>.md` also work. No rule is saved. The preview compares the actual before and after budgets, including displaced rows.

Exit 1 means format errors in the proposed file (any file for a full scan), 2 means invalid input or incomplete execution. Review findings require judgment. The checker compares rule bodies, optional string `rule_key` and `rule_value` pairs, short similar clauses and explicit rule links. A draft additionally retrieves up to eight related documents for the agent. The scan includes the shared core and shipped guides, direct memories, direct user guides and selected user coding recipes. Inactive coding packs and project notes need separate review. Run `vortex doctor` for vault-wide links. Diagnostics contain local paths. Keep them private.

Session start, reindex and template refresh summarize findings during bundle generation. Edits made outside the agent workflow are checked at the next refresh. Any rule that fits the existing loader continues to load until the owner resolves a finding.

## Commands

| Command | What it does |
|---|---|
| `/session-start` | Emit a start-of-session report: timestamp + entry counts in `data/{_memory,worklog,decision-log}`, plus a one-line summary of the always-on bundle. The memory tiers themselves — `scope: always` rule bodies and the on-demand "situation → what to read" table — are generated into `data/_indexes/always-on.md`, which the host file imports (see [memory-tiers-design.md](../../docs/memory-tiers-design.md)). The report is capped at 9,000 characters (`--full` prints everything). Also auto-reindexes a stale `_memory/_INDEX.md` (idempotent, gated by `autoRecord.reindex`) and rebuilds the bundle; otherwise read-only. (The full `vortex session-start` hook does more around this command: git pull, archive catch-up and the background vectorize worker.) |
| `/reindex [dir]` | Regenerate `_INDEX.md` for one or all known data directories. Unchanged indexes are skipped. |
| `/decision <slug> <title...>` | Create a new Decision Log entry from the template at `data/decision-log/<today>-<slug>.md`. Refuses to overwrite. |
| `/log <section-title>` | Append a `## <section-title>` section to today's worklog entry, creating the entry first if none exists yet today. An optional body can be piped in on stdin. |
| `/vortex <sub>` | Root command with subcommands. `init` = first-time setup wizard. `global-setup` = use VortEX from any folder. `help` = list subcommands. `status`/`import`/`doctor`/`update`/`sync`. |
| `/curate [--insight\|--hub\|--reset-declined]` | Surface proactive-curator proposals (insight capture + hub curation). Opt-in: registered only when an `LLMJudge` is supplied to `createRitualRegistry`. |
| `/recall <query> [--k N] [--source memory] [--no-filter]` | Hybrid semantic search over memories (`@vortex-os/memory-extended`). Returns structured hits, not a report. Opt-in: registered only when an embedder is supplied. |

CLI-only (not a slash command): `vortex statusline [lite]` renders a colored Claude Code status bar from the statusLine stdin JSON (model + reasoning-effort meter, context gauge, rate limits, cache, project/git/session segments, and a VortEX version line inside an instance); `vortex statusline install [--lite] [--force]` wires it into the current project's `.claude/settings.json` non-destructively (an existing bar is kept unless `--force`); since 0.14.0 `vortex init`/`vortex update` wire it by default, one-shot (state in `data/.vortex/statusline.json` — a deleted `statusLine` entry stays deleted). Hot path: it dispatches before the registry is built, and a render never exits non-zero — bad input draws a blank bar instead of an error. See `src/statusline.ts`.

Also CLI-only — the self-improvement loop: `vortex failure record --key <root-cause-key> --what "<one line>" [--signal …] [--severity …] [--rule <memory-slug>] [--evidence <p>]…` appends one occurrence to the append-only ledger `data/_failures/` and returns the open count + escalation-ladder stage (1st = recorded, 2nd with a covering rule = the rule's gate is mandatory, 3rd+ = propose a deterministic guard — proposal only); `vortex failure list` prints the grouped open ledger. The session-start report surfaces keys at 2+ open occurrences (gated by `autoRecord.failures`). `vortex guard write` is the PreToolUse hook body `vortex init` wires: it denies Write/Edit/MultiEdit/NotebookEdit calls whose NEW text contains a literal control character (old_string exempt; unparseable payloads fail open) and self-records the denial into the ledger with a 10-minute incident dedup. See `src/failures.ts` / `src/guard.ts`.

### `/vortex init` — first-time setup wizard

Lowers the entry barrier for fresh instances. Creates two files in one shot:

- `data/_memory/user_profile.md` — operator profile memory (name, role, and an optional first focus)
- `data/worklog/<YYYY>/<MM>/<YYYY-MM-DD>-vortex-init.md` — first worklog seeded with the user's focus (or a default when none is given)

Hubs are **not** seeded. A `_HUB-<topic>.md` is a cross-cut landing page for a topic that spans several categories; you write it yourself. A host that registers `/curate` with an `LLMJudge` can also have `/curate --hub` propose one; the `/curate` prompt that `vortex init` installs covers documents only, not hubs. `init` keeps to onboarding essentials.

Two call shapes:

```
/vortex init                                                   # returns needs-input with 2 prompts: name + role (host asks user, re-calls)
/vortex init --name "Alex" --role "engineer"                   # runs to completion (task optional → defaults to a first-focus seed)
/vortex init --name "Alex" --role "engineer" --task "..."      # optionally seed the first worklog focus
/vortex init --name ... --role ... --force                     # overwrite an already-initialized instance
```

When called with no input args, the command returns `status: "needs-input"` and a list of prompts. The host (Claude Code or another agent) is expected to ask the user those prompts and re-invoke `/vortex init` with the answers as flags. Hosts that already have the information can supply name + role (and optionally `--task`) up front.

A repeat call without `--force` returns `already-initialized` instead of overwriting.

### `/vortex global-setup [--decline]` — use VortEX from any folder

By default VortEX runs from the instance folder (where `init` wired the per-instance hooks). `global-setup` makes one instance reachable from **any** folder by merging into the user's global `~/.claude` (every write merge-safe and idempotent):

- `~/.claude/settings.json` — the SessionStart/SessionEnd hooks, using the **same command string** as the per-instance hook so Claude Code's identical-hook dedup means the instance folder never double-fires.
- `~/.claude/vortex-global.json` — an `{ instanceRoot }` pointer. `resolveRepoRoot()` reads it (precedence: `VORTEX_REPO_ROOT` env → cwd if it is itself an instance → this pointer → cwd), so commands run from any folder record to the one instance. With no pointer, resolution is unchanged (`env || cwd`).
- `~/.claude/CLAUDE.md` — a marker-delimited pointer block (regenerated in place; other content preserved).

The target must be an initialized instance (absolute path with `.agent/vortex.json` or `data/_memory/user_profile.md`) or the command refuses. `init` offers this on completion, and the session-start report offers it once to existing instances; `--decline` records a dismissal so it stops asking. The global hook fires wherever `@vortex-os/base` resolves — run `npm i -g @vortex-os/base` if a folder has no local install (the `CLAUDE.md` pointer works regardless). Returns `{ status: "completed" | "declined" | "error", created, modified, skipped, nextActions }`.

## Usage

```ts
import { core, slashCommands, sessionRituals } from "@vortex-os/base";

const { runSlash } = slashCommands;
const registry = sessionRituals.createRitualRegistry();
const context = core.makeContext(process.cwd());

await runSlash("/session-start", { registry, context });
await runSlash("/reindex", { registry, context });
await runSlash("/decision adopt-postgres Adopt Postgres", { registry, context });
await runSlash("/log Phase 8 kickoff", { registry, context });
await runSlash('/vortex init --name "Alex" --role "engineer" --task "initial setup"', { registry, context });
```

To register only a subset, import the individual command exports and add them to your own registry.

## Design notes

- **Returns structured results, not side effects.** Each command returns data the host displays. `session-start` returns a report object; `reindex` returns a per-directory `written | unchanged | missing` status. This keeps commands usable from CLI hosts, test suites, and non-terminal UIs alike.
- **No filesystem assumptions beyond `ModuleContext.dataDir`.** Hosts pass in the context; commands derive paths from it. No env-var reads, no `process.cwd()` calls inside handlers.
- **Refuses to overwrite.** `/decision` errors rather than clobbering an existing entry. Reindexing writes only when content differs.

## Error handling

Commands throw a plain `Error` (or return a structured `status: "needs-input"` etc. — see `/vortex` subcommands) on the conditions below. Hosts should catch and surface the message to the user.

### `/log <section-title>`

- **No section title** — `\`/log\` requires a section title.` Pass any non-empty token after `/log`.

### `/decision <slug> <title>`

- **No slug** — `\`/decision\` requires a slug argument.` Pass a kebab-case identifier (e.g. `memory-store-shape`).
- **No title** — `\`/decision\` requires a title after the slug.` Title can be multi-word; everything after the slug becomes the title.
- **Slug collision** — `Refusing to overwrite existing entry: <path>.` Pick a different slug or remove the existing file first.

### `/reindex [dir]`

- **Unknown target** — `Unknown reindex target: <name>. Configured targets: <list>.` Pass one of the configured target directory names, or omit the argument to regenerate all.

### `/vortex <sub>`

Returns structured `{ subcommand, status, ... }` shapes instead of throwing. See subcommand-specific descriptions above and the `VortexResult` union in `vortex.ts` for full type definitions. The unknown-subcommand path returns `{ status: "not-implemented", subcommand: "unknown", message }` rather than throwing, so the host can suggest `/vortex help`.

## Verification

The optional Codex CLI footer uses the same dispatcher. `vortex statusline install --codex` adds a provider to the user's Codex settings. Codex then runs `vortex statusline codex` over stdio using the local base package. The [setup and removal instructions](../../_publish/README.md#codex-cli-status-bar-opt-in) describe its scope and limitations. Run `node --test scripts/codex-statusline.test.mjs` after building to exercise it in isolation.

```
npm run verify --workspace=@vortex-os/session-rituals
```

Constructs a registry, runs `/session-start` and `/reindex` against a temporary in-memory data tree, asserts the structured results. Does not touch the real `data/` directory.


## Install

Bundled inside the VortEX framework monorepo and shipped as part of `@vortex-os/base` (see [phase-10-split-plan.md](../../docs/phase-10-split-plan.md) — capability-cluster shape, not per-module). It is not published on its own; install the base package and initialize an instance:

```
npm install @vortex-os/base
npx vortex init
```
