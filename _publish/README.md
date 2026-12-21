# @vortex-os/base

<!-- docs-version: 0.18.65 -->

```
 __   __       _   _____  __
 \ \ / ___ _ _| |_| __\ \/ /
  \ V / _ | '_|  _| _| >  <
   \_/\___|_|  \__|___/_/\_\
  Vortex absorbs context · EX executes it
```

Base entry point for **VortEX** — a Multi-Agent Personal AI Work OS framework.

**Website:** [vortex.dydan.ai](https://vortex.dydan.ai), a guided tour in English and Korean.

`@vortex-os/base` bundles the framework's 14 internal workspaces (core utilities, slash-command runtime, memory store, daily-log store, decision-log store, runbook store, link-rewriter, index-generator, data-linter, report-generator, two catalog modules, the proactive-curator proposal engine, and the session-rituals plugin) into a single installable package. Install once, get the whole framework.

## Install

Install the framework, plus the optional `@vortex-os/memory-extended` add-on for semantic recall and the conversation archive (drop it only if you want neither):

```bash
npm install @vortex-os/base @vortex-os/memory-extended
```

> **On Windows PowerShell?** If `npm` fails with a script-execution / `UnauthorizedAccess` error, that's PowerShell's default policy blocking npm's wrapper script — not a VortEX problem (it blocks *every* npm command). Fix it one of these ways: run `npm.cmd install …` instead of `npm install …`, or use `cmd.exe`, or enable scripts once with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned -Force` and retry.

## Quick start

`@vortex-os/base` ships a `vortex` CLI. Two ways to a working instance:

**Easiest — let your agent do it.** In a new folder, open your coding agent (Claude Code, Codex, …) and tell it — **keep the literal `vortex init`, don't translate or paraphrase it**: *"install `@vortex-os/base` and `@vortex-os/memory-extended`, then run `vortex init`."* (Before the rule files exist the agent has no VortEX context, so a paraphrase like "initialize vortex" can be misread as a generic project setup; the exact `vortex init` avoids that.) The agent installs the packages and runs `init` (which asks for your name and role; what you're working on is optional). **Then restart the agent in that folder** so it loads the freshly created rule files (`CLAUDE.md`, `AGENTS.md`, …) and session hooks — agents read those only at startup. Bonus: the agent runs npm in its own shell, so the Windows PowerShell issue above never comes up.

**Manual — three steps:**

```bash
npm install @vortex-os/base @vortex-os/memory-extended   # framework + semantic-recall add-on
npx vortex init                                          # scaffold the instance (asks name + role; task optional)
# then open your agent (e.g. `claude`) in that folder — a fresh start loads the rules init just created
```

`npx vortex init` is non-destructive and creates, in the current folder:

- the per-agent files — `AGENTS.md` (the thin Codex-CLI entry, auto-loaded by Codex and other `AGENTS.md`-aware tools) plus thin routers `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, all pointing at `AI-RULES.md` (the single source of truth for shared rules: a core of under 16,000 characters, with a table that says which on-demand guide under `.agent/guides/` to read in which situation) — so any agent host finds VortEX's behavior contract. These are framework templates that `vortex update` refreshes; your own rules go in `data/_memory/` (short rules) and `data/_guides/` (longer procedures), which an update never touches;
- the `data/` skeleton (`_memory/`, `worklog/`, `decision-log/`, `runbooks/`, `hubs/`, `inbox/`), your user-profile memory, and today's first worklog;
- `.claude/settings.json` with the session hooks wired (`session-start` / `session-end`). Every VortEX hook command first runs the copy in the folder the session started in (`node "${CLAUDE_PROJECT_DIR}/node_modules/@vortex-os/base/bin/vortex.mjs" …`), so the hooks keep acting on this instance after the agent moves into another folder; it then falls back to the relative path and to `npx --no-install vortex …` (the `--no-install` flag makes the auto-firing hook fail closed rather than install on a cache miss; resolving the bare `vortex` bin — local `node_modules/.bin` first, then PATH — lets the `global-setup` hook fire from any folder). The chain works in sh, Git Bash and PowerShell. Also wired: the write-guard hook (`vortex guard write` — denies literal control bytes in file writes; remove its `PreToolUse` group to opt out), plus the agent-mediated slash-commands in `.claude/commands/`;
- `.agent/vortex.json` (auto-record config) and a minimal `package.json` with `"type":"module"` if none exists.

`vortex import --from <folder>` brings an existing notes folder in — markdown is auto-classified (worklog / decision-log / …) and **attachments (PDFs, images, …) are copied byte-for-byte** into the same layout; credential files (`*.key`, `.env`, `secrets/` …) and oversized files are skipped and reported. As the framework improves, `vortex update` refreshes the installed templates **without ever overwriting a file you edited** (your edit is parked at `<file>.new`); `vortex doctor` checks instance health.

Pass the answers inline to skip the prompts:

```bash
npx vortex init --name "Alex" --role "engineer" --task "set up my work notes"
```

Other CLI entry points (all run base-only; `/recall` and the conversation archive behind `session-start`, `session-end` and `catch-up` need the optional `@vortex-os/memory-extended`):

```bash
npx vortex --list           # list available commands
npx vortex status           # instance state report
npx vortex import --from X  # bring an existing notes folder into data/
npx vortex session-start    # start-of-session boot report (git pull + counts + catch-up)
npx vortex session-end      # wind-down: archive the ending conversation and sync (session-start repeats it if missed)
npx vortex catch-up         # archive closed conversations and sync now (run before a manual sync)
npx vortex doctor           # health diagnosis
npx vortex check-updates    # is a newer @vortex-os/base published? (read-only; prints the update command)
npx vortex upgrade          # update base + every installed add-on in one step (backup, rollback on failure)
npx vortex update           # refresh framework templates (never clobbers your edits)
npx vortex check-rules      # compare your personal rules with the framework guides (overlaps, placement)
npx vortex check-rules --candidate data/_memory/<name>.md < draft.md  # preview a draft rule before saving it
npx vortex vectorize        # first-time setup of the conversation search index (needs memory-extended; add --refresh to update an existing one)
npx vortex global-setup     # use VortEX from any folder (adds an instance pointer and hooks to ~/.claude)
npx vortex statusline       # Claude Code status-bar renderer (see below)
npx vortex statusline install --codex  # optional user-wide Codex CLI footer (see below)
npx vortex failure          # failure ledger: record / list (the self-improvement loop)
npx vortex source-map       # queryable map of your own source code: index / find / add-target / note / stats
npx vortex dashboard        # local status dashboard (viewing never changes your records) (see below)
```

`session-end` runs as a hook when a session closes. With `@vortex-os/memory-extended`
installed, and unless the conversation archive is turned off (`autoRecord.archive` / `autoRecord.archiveAtEnd`), it
saves the ending conversation into the archive, commits it (unless `autoRecord.archiveCommit` is off), and pushes only if
you opted in (`sync.autoPush`; the push carries every unpushed commit on the branch, not only the archive). It never blocks shutdown; anything it misses is picked up at the
next session start.

**Using one instance on several machines (synced through git)?** Session start
pulls with `--ff-only` and stops on a real divergence rather than guessing. Two
kinds of local-only commits are reconciled on their own: conversation-archive
commits, and commits whose content the remote already has identically — the
usual case when both machines ran `vortex update` to the same version. A
`backup/vortex-reconcile-<time>` branch is created first, and anything else on
the local side is left for you to decide.

**Which instance do these record to?** In order: `VORTEX_REPO_ROOT` if set, else the
current folder when it is itself an instance, else the **nearest enclosing
instance** — the closest ancestor carrying `.agent/vortex.json` — else the global
pointer from `vortex global-setup`, else the current folder. The enclosing-instance
step is what makes a command (or a session hook) run from a
project folder *inside* an instance record to that instance; before it, such a run
treated the project folder as a root of its own and created a nested `data/` tree
there. **Behavior change to know about:** if you use `global-setup` and work inside
a *second* instance's subfolder, that work now records to the instance you are
standing in rather than to the global one — set `VORTEX_REPO_ROOT` if you want the
global instance everywhere.

## Self-improvement loop (failure ledger)

Rules saved in `data/_memory/` are loaded at session start — but at action time
the model's attention is on the task, and a registered rule can still slip.
VortEX therefore counts: when the agent's own failure becomes visible (you
correct it, a test disproves it, a cross-check catches it), the agent records
it with `vortex failure record --key <root-cause-key> --what "<one line>"`
into `data/_failures/` (append-only, one file per occurrence). Recurrence is
machine-counted per key and escalates on a ladder:

1. **1st occurrence** — recorded.
2. **2nd, while a rule already covers it** — that rule's write-time gate
   becomes mandatory.
3. **3rd+** — the agent must **propose** a deterministic defense (a hook, a
   pre-commit check, a wrapper) — proposals only, nothing self-installs.

A `guard_denied` entry — an installed guard *blocking* the mistake — stays
visible in the counts (shown as `×N (+M guard-blocked)`) but no longer drives
the ladder: escalation runs on unblocked occurrences only, so a working
defense doesn't re-trigger "propose a defense" for the class it already
covers.

The session-start report surfaces recurring keys automatically, and promoting
a lesson into `_memory/` requires evidence links, a replay check ("would this
rule have prevented the recorded cases?") and your approval. Disable with
`autoRecord.failures: false` in `.agent/vortex.json`.

Guards ship in the box — `vortex init` wires them as Claude Code hooks:

- **`vortex guard write`** (PreToolUse) **denies file writes containing literal
  control bytes** (escape notation always works instead) — a denial also
  records itself into the ledger.
- **`vortex guard risky-action`** (PreToolUse/Bash) turns `npm/pnpm/yarn
  publish` and `git push` into a **user-confirmation prompt** carrying the
  instance's related failure-ledger counts plus a checklist — it asks, never
  denies. With the `@vortex-os/ontos` add-on installed, the prompt also reads
  the knowledge graph and says **"this failure class recurred ×N — covering
  rule: X / defense: Y"**, so accumulated lessons are consumed at the decision
  point (read-only, best-effort; absent add-on changes nothing). Turn a rule
  off with `guards.publishAsk` / `guards.pushAsk: false`, the graph lines with
  `guards.graphContext: false`, in `.agent/vortex.json`.
- **`vortex guard memory-router`** (UserPromptSubmit) spots a decision-why /
  recurrence-why / past-record question and nudges the agent to **ground the
  answer in your records** (decision chain, failure ledger, `/recall`) before
  replying.
- **`vortex guard failure-admission`** and **`vortex guard unverified-assertion`**
  (Stop) hold the end of a turn once, with a short reminder, when the agent's
  reply admits a mistake without recording it in the failure ledger, or firmly
  states a checkable fact in a turn where it ran no tool to check it.
- **`vortex now-record`** (several events, asynchronous) feeds the dashboard's
  Active Workloads list (see below); it only records and never blocks anything.

All are fail-open (a guard bug never blocks your work) and opt-out by removing
their hook group in `.claude/settings.json`.

## Source map (your code, queryable)

"Does my X do Y? Where is it implemented?" should be an indexed lookup, not a
fresh grep — or worse, an unverified assertion. `vortex source-map index`
scans the repos listed in `.agent/vortex.json` → `sourceMap.targets`
(zero-config default: the instance's own code folders) into a disposable,
machine-local SQLite index (`data/_indexes/source-map.sqlite`; needs Node ≥
22.5 for the built-in sqlite — older runtimes get a clear error and nothing
else is affected). Generic columns (`solution` · `system` · `feature` ·
`kind`) let one DB serve many programs; every row carries file:line, the
signature, and the preceding doc comment as a primary-source pointer.

- `find <term>` answers from the index (`--json` for agents) and marks stale
  targets; freshness is automatic — each target's git HEAD is fingerprinted at
  index time, and `find`/session-start kick a detached background reindex when
  the code moved.
- `add-target <repo-root>` registers a repo mechanically (atomic write, dedup)
  — agents propose it the moment code work touches an unmapped repo.
- `note --feature --claim` records a capability answer the agent just verified
  from code into a separate overlay DB, stamped with the repo fingerprint and
  marked STALE once the code moves — LLM output never lands in the canonical
  index.

The regex indexer is an honest 80%: a symbol it misses is still a grep away,
and an important claim still closes by reading the pointed-at file.

## Status dashboard (`vortex dashboard`)

A LOCAL web page over the instance's `data/` — record counts, active
handoffs, recurring failures, the ontos knowledge graph, code-map visualization,
health checks. Loopback only (127.0.0.1), no extra installs (Node built-ins).
Viewing never changes your records; only explicit buttons act (health fixes,
knowledge-graph extraction runs, code-map register / analyze / remove), and
with extraction sync on, opening the extraction view may start a background
rebuild. See `dashboard/README.md` for exactly what each button writes.

Its first section, **Active Workloads** (formerly "running now"), shows what is running at this moment, so a
progress check is a glance instead of a question to the agent: each Claude Code
session on this machine with its sub-agents, background commands, `codex exec`
cross-checks and scheduled prompts (recorded by an asynchronous hook into
machine-local files), local Codex sessions and their sub-agents (read from
the project's logs under `~/.codex/sessions` without extra hooks), the
knowledge-graph extraction batch started from the dashboard's extraction page
(read from its run marker; needs the ontos add-on), plus any status
services you list in `dashboard.now.sources` that publish the same JSON shape —
the only network calls it makes. A source that needs a credential is listed under
`dashboard.now.feeds`: https only, header values come from environment variables
(so the config file holds no credential; on Windows, a variable saved for the user after
the dashboard's window was opened is read from `HKCU\Environment`), and nothing is sent
to it until you approve
that exact request on this machine (`npx vortex dashboard feeds approve <id>`; `revoke`
stops it). Four views of the same data (machines and queues, a
conveyor, a pixel shop, a list) switch from the top-right buttons.

Set `dashboard.nowBoard: false` to disable Claude recording and Codex session
discovery for Active Workloads. Other dashboard features, including indexing
status and usage reporting, can still read local session logs.
On Windows, the board uses activity timestamps inside the
Codex log even when the file modification time lags. Large logs may take
several refreshes to show the current turn.

```bash
npx vortex dashboard            # start (or confirm) this instance's dashboard
npx vortex dashboard status     # running? whose? which version?
npx vortex dashboard stop       # stop THIS instance's server (never another's)
npx vortex dashboard enable     # auto-launch at session start (recorded in .agent/vortex.json)
npx vortex dashboard disable    # never auto-launch, never re-offer
npx vortex dashboard runtimes   # opt-in: per-model GPU memory from a local runtime (enable|disable ollama)
```

Nothing starts without a yes: until you decide, the session-start report carries
a one-time offer; `enable`/`disable` records the answer (`dashboard.autoLaunch`)
so it is never re-asked. Auto-launched servers stop on their own when the last
AI session closes. Two instances on one machine never touch each other's server
(identity is checked before any restart/stop); use `dashboard.port` to run them
side by side. The internal-structure pipeline docs (session lifecycle, transcript
flow, extraction tiers, …) ship with the package and appear in the drawer menu on
every install; an optional `dashboard.pagesDir` serves your own docs/diagram pages
from inside the instance and overrides the shipped copies per file. The
knowledge-graph pages (`/graph`, per-item mining on `/extraction`) light up when
the `@vortex-os/ontos` add-on is installed — without it they show a plain install
notice instead of an error. On `/extraction`, a worklog that is probably still being
written (dated today, or modified within `dashboard.worklogWritingWindowMinutes`,
default 60) is marked 작성 중 ("being written") and left out of select-all, because every
append would send an extracted entry back to pending. When the add-on's opt-in
extraction sync is on (`ontos.sync.enabled`, which shares extraction results and verdicts
between machines through git), the page shows when the shared projection was last built
and refreshes it in the background at most once a minute, and session start rebuilds the
graph from the shared files on every start; the ontos README describes the feature.

Two of those pages answer different questions and are deliberately separate.
`/graph` draws the instance's own facts — every object and typed relation it knows.
`/ontology` draws the SCHEMA instead: the object types with their live counts, the
relations as nodes between them, and the domain/range rule table with each rule's
actual usage, so a relation that is allowed but has never been used shows up as an
unconnected node rather than a zero buried in a table. Because a schema holds no
individual facts, clicking a type or a relation lists its real instances and jumps
straight into `/graph` focused on the one you pick — the two layers stay separate
but never disconnected. Items with no relations are marked in that list before you
click, since the graph only draws what is connected.

## Claude Code status bar (on by default)

`vortex statusline` renders a colored status bar for Claude Code's `statusLine` setting — model + a reasoning-effort meter (one bar whose height/color encode `low`→`ultracode`), a context-window gauge with used/total tokens, a clock, session cost, the 5-hour/7-day rate-limit gauges with time-to-reset, cache hit-rate, project + git branch/commit, session duration, lines changed, the number of open Claude Code sessions (best-effort process count) — and, inside a VortEX instance, the framework version and the latest worklog file:

```
🧠 Fable 5 │ █ max │ █░░░░░░░░░ 12% · 120K/1M │ 🕐 22:25 │ 💰 $9.22
5h ██████░░ 75%(1h9m) │ 7d ███████░ 96%(7h30m) │ 📦 cache 99%
📁 my-project │ ⎇ main 2b0949d │ ⏱ 1h26m │ +90 -49 │ ⧉ 1
🌀 VortEX │ last: 2026-06-10_0452-notes.md
```

When a newer `@vortex-os/base` (or an installed add-on) is published, a bold yellow badge appears next to the version — `🌀 VortEX v… ⬆ … available · 1 add-on` — so the update is visible even if the agent never relays the session report. The bar reads the result of the session-start check from a local file and never contacts the network itself; updating clears the badge immediately. If the registry check fails (offline, a blocked proxy) a dim `? update check failed` hint shows for two days. `updates.check: "off"` hides it entirely.

The bar is **wired automatically** by `vortex init` (new instances) and `vortex update` (existing instances) — merge-safe: a bar you already configured is kept untouched, and it is offered only **once** (delete the `statusLine` entry from `.claude/settings.json` and it stays deleted). To wire it by hand, switch forms, or replace a foreign bar:

```bash
npx vortex statusline install          # full bar (4 lines inside an instance, 3 outside)
npx vortex statusline install --lite   # compact 1-line bar
npx vortex statusline install --force  # replace a non-VortEX bar explicitly
```

## Codex CLI status bar (opt-in)

In a **trusted instance** with `@vortex-os/base` installed locally, run this once per machine and restart Codex CLI.

```bash
npx vortex statusline install --codex
```

This enables Codex's experimental status line extension for **all projects under the current Codex home**. It uses `$CODEX_HOME/config.toml` or `~/.codex/config.toml`. The installer adds the feature flag, selects the footer and registers a local MCP server. Codex launches the installed base CLI directly with Node. Its absolute paths stay in this machine's user settings. Base upgrades at the same path take effect on restart. If you move Node or the instance, remove the entries below and reinstall.

The installer keeps existing providers, explicit opt-outs and conflicting server entries. It stops if it cannot safely extend the file. Your built-in `status_line` list stays in place. Neither `vortex init` nor `vortex update` enables this feature.

The footer shows up to four rows, depending on the terminal and the fields Codex supplies.

1. Model, reasoning level, context used, local time and cost when available.
2. Remaining five-hour and weekly allowances, reset times and input cache percentage. Inside the chosen instance, this row also shows the base and add-on versions. With add-ons and both allowances, the five-hour allowance moves to the first row. With add-ons and fewer allowances, the cache percentage moves there instead. A dash means no matching allowance was reported outside an instance.
3. Project folder and thread age when available. Inside the chosen instance, including its subfolders, the folder label stays on the instance root alongside its Git branch and short commit ID. Elsewhere it follows the current folder.
4. Inside that instance, the latest worklog filename.

Each row stays on one line, so a narrow terminal cuts off the end of a long row. The footer uses the current Codex snapshot and caches local project details in memory for 15 seconds. It makes no network requests, reads no login files and saves no snapshots. Consider the visible names before sharing your screen. Tested with Codex CLI 0.177.4 on Windows. The shortcut hints can hide the last row, so the versions sit on the second row. `--no-alt-screen` may show only the first.

To disable it, remove `status_line_provider` under `[tui]` and the `[mcp_servers.vortex-codex-footer]` table from your Codex user settings. Remove `tui_extensions_statusline` under `[features]` if this install added it and no other provider needs it. Restart Codex.

## Library usage

```ts
import {
  core,
  slashCommands,
  memorySystem,
  worklog,
  decisionLog,
  proactiveCurator,
  sessionRituals,
} from "@vortex-os/base";

// Use the slash-rituals registry against your own data directory
const registry = sessionRituals.createRitualRegistry();
const ctx = core.makeContext(process.cwd());

await slashCommands.runSlash("/session-start", { registry, context: ctx });
```

### Opt-in `/curate` surface

`/curate` offers to save the current work as a document in your knowledge base; it writes only after you say yes. In an instance, `vortex init` installs it as an agent prompt in `.claude/commands/`. In the library registry it is opt-in because it needs a host-supplied LLM adapter. To enable it on Claude Code, wire a sub-agent invoker:

```ts
import { proactiveCurator, sessionRituals } from "@vortex-os/base";

const llm = new proactiveCurator.ClaudeCodeLLMJudge(async ({ prompt }) => {
  // Host-specific sub-agent invocation; return the sub-agent's raw answer.
  return await invokeMySubAgent(prompt);
});

const registry = sessionRituals.createRitualRegistry({
  curate: {
    llm,
    // Optional — supply the in-session insight surface with recent turns.
    insightInputProvider: () => ({
      recentTurns: myTurnBuffer.recent(20),
      accumulatedTokens: myTurnBuffer.tokenCount(),
    }),
  },
});
```

Without an `LLMJudge`, `/curate` is simply absent (graceful degradation); the rest of the rituals work unchanged.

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
| `worklog` | `@vortex-os/worklog` | Daily work-log store with year/month layout. Entries carry `started:` / `finished:` (`HH:MM`) plus a `spans:` list for multi-unit days, so work time can be summed from observed clocks |
| `decisionLog` | `@vortex-os/decision-log` | Decision-log store with template-driven entry creation |
| `indexGenerator` | `@vortex-os/index-generator` | `_INDEX.md` rendering (flat + nested modes) |
| `runbooks` | `@vortex-os/runbooks` | Runbook store with `last_tested`-based stale detection |
| `linkRewriter` | `@vortex-os/link-rewriter` | Wiki-link extract / resolve / check / rewrite |
| `proactiveCurator` | `@vortex-os/proactive-curator` | Topic-aware proposal engine — in-session insight capture + hub auto-curation with 4-action active placement (`create-folder` / `create-file` / `append-section` / `update-file`). Asymmetric LLM gate for hub thresholds (3 weak / 5 strong). Decline durability + Claude Code `LLMJudge` adapter. |
| `sessionRituals` | `@vortex-os/session-rituals` | Daily session-loop slash commands: `/session-start`, `/log`, `/handoff`, `/decision`, `/agenda`, `/reindex`, `/vortex`, plus `/curate` and `/recall` when their adapters are supplied. (`/resume` is an agent prompt installed into `.claude/commands/`, not a registry command.) |

## Capability add-ons

Capability add-ons publish as siblings under the `@vortex-os` scope and install alongside the base. The base auto-detects installed add-ons at session start; each one is optional and independent:

- **[`@vortex-os/memory-extended`](https://www.npmjs.com/package/@vortex-os/memory-extended)** — keyword + semantic recall. Namespaces: `sqlite` (structured index + drift detection), `vector` (brute-force cosine, local `multilingual-e5-small` embedder), `recall` (two-stage hybrid `/recall` over memories *and* conversation sessions), `sessionArchive` (host adapters for Claude Code, Codex, Gemini, Claude Desktop), `consolidate` (post-session memory-candidate proposer), and `mcp` (the `vortex-mcp-recall` MCP server). See [memory-extended-design.md](https://github.com/vortex-os-project/vortex/blob/main/docs/memory-extended-design.md).
- **[`@vortex-os/ontos`](https://www.npmjs.com/package/@vortex-os/ontos)** — a lightweight knowledge graph built from your records (decision log, failure ledger, memories, runbooks): `why` chains, recurring-failure guards, and opt-in conversation extraction kept as proposals separate from the trusted graph.
- **[`@vortex-os/computer-use`](https://www.npmjs.com/package/@vortex-os/computer-use)** — read-only screen perception and local speech as an MCP server (Windows first; macOS partial). No mouse or keyboard control.
- **[`@vortex-os/code-map`](https://www.npmjs.com/package/@vortex-os/code-map)** — a multi-language code graph of your own repositories (symbols, callers, references, impact) in a local SQLite database.

Each add-on installs alongside the base and extends what the agent can do without forcing a base upgrade.

## Privacy & network behavior

- **`vortex init` folder scan.** To suggest content you might want to import, `init` does a read-only scan for common notes-folder names (e.g. an Obsidian vault, a `notes/` directory) under your home directory. It only reads directory listings to count Markdown files and surface a hint — it never copies, modifies, or transmits anything. Import happens only when you explicitly run `vortex import --from <path>`.
- **One optional update check.** By default base runs a single npm-registry version check once per session at session start (`npm view @vortex-os/base version`) to tell you whether a newer version is published — nothing is installed automatically. Offline → silent skip; disable entirely with `updates: { check: "off" }` in `.agent/vortex.json`. Base makes no other outbound network requests. With the optional `@vortex-os/memory-extended` add-on installed, base sets semantic recall up the first time by downloading an embedding model (~470 MB once, read-only `GET` from `huggingface.co`) — in the **background**, so it never blocks session start. This is on by default (installing the add-on is the opt-in); to keep that download manual on a metered line or in CI, set `autoRecord.vectorizeAutoDownload: false` in `.agent/vortex.json` (or env `VORTEX_VECTORIZE_AUTO_DOWNLOAD=0`) and set it up yourself with `vortex vectorize` / `/recall`. Once downloaded, the model is cached per user and works offline. The add-on also feeds transcript excerpts to whatever LLM adapter you wire into its consolidation step. See that package's README for details.

- **Secrets are not tracked by default.** The `.gitignore` that `vortex init` writes excludes `data/secrets/` (and any `secrets/` or `credentials/` folder); `init` writes it only when the folder has none, so with an existing `.gitignore` add those lines yourself and check with `git check-ignore -v data/secrets/<file>`. If your instance's git remote is a private, self-hosted server you control and you deliberately want secrets versioned with everything else, opt in with `"secrets": { "trackInGit": true }` in `.agent/vortex.json` and re-include `data/secrets/` in your own `.gitignore`. The session-start report warns when tracked secret files and that option disagree, and when tracked secrets sit behind a public git host (github.com, gitlab.com, bitbucket.org, codeberg.org).

## Packaging notes

- **Bundled**: all 14 workspaces are bundled into the published artifact via `tsup`. Consumers do not need to install workspace packages individually.
- **External dependency**: `yaml` is left as a runtime dependency (npm resolves it on install).
- **Format**: ESM only. `"type": "module"` in your consumer is required (or set up `.mjs`).
- **Types**: a single `dist/index.d.ts` exposes all namespace types.

## Related

- [VortEX website](https://vortex.dydan.ai) — a guided tour of the framework and its add-ons, in English and Korean
- [VortEX framework repository](https://github.com/vortex-os-project/vortex) — source, design docs, issues, security policy
- [Phase 10 split plan (historical)](https://github.com/vortex-os-project/vortex/blob/main/docs/phase-10-split-plan.md) — the original plan for splitting the framework into installable packages; see the CHANGELOG for what actually ships
- [Memory-extended design](https://github.com/vortex-os-project/vortex/blob/main/docs/memory-extended-design.md) — memory-extended add-on design reference

## License

MIT — see [LICENSE](./LICENSE).
