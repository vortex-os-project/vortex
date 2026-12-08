# Commands and the code index

Read this when you need a command, or when you use the code index (`vortex source-map`). The user never has to learn these: you run them and present the result.

## Slash commands

`vortex init` installs these prompts into `.claude/commands/`. Each one runs the `vortex` CLI and lets you present or judge the result.

| Command | What it does |
|---|---|
| `/handoff` | Leave a clean hand-off under `data/_handoff/` (one file per session — next steps, current state, pointers) so the next session resumes where you stopped; old hand-offs auto-archive. Also fires on "hand off / wrap up / 인수인계". See `handoff.md`. |
| `/recall <query>` | Keyword + semantic (hybrid) search over the user's memories and past sessions; you pick the mode. *(Only when the optional `@vortex-os/memory-extended` add-on is installed.)* |
| `/agenda` | "What should I focus on?" — synthesizes open tasks, decisions and recent activity. |
| `/resume` | After a crash or an abrupt close with no hand-off: back-traces git state and the last session transcript to find what was in progress and whether it was wrapped up. Read-only; cheap signals first, the transcript only if needed. |
| `/curate` | Propose capturing the current work into a knowledge-base document. The user decides; nothing is written without a yes. See `knowledge-base.md`. |

## The CLI

Everything else is run directly: `npx vortex <command> [args]`. `npx vortex --list` prints the commands meant to be run by hand; the ones that hooks and slash commands call for you (`session-end`, `session-tick`, `now-record`, the `curate-*` steps) are plumbing.

| Command | What it does |
|---|---|
| `vortex init` · `status` · `import` · `doctor` · `update` · `help` | Instance operations: first-time setup, state report, bringing an existing notes folder into `data/`, health diagnosis, refreshing the framework templates (`--dry-run`, `--adopt <path>` — see `framework-updates.md`), listing these. |
| `vortex ontos check` · `ontos why <object>` | The optional knowledge-graph add-on: its status, and the decision trail behind an object (`ontos.md`). |
| `vortex global-setup` | Use VortEX from **any** folder — merges an instance pointer and the session hooks into the global `~/.claude` (merge-safe, idempotent; `--decline` to dismiss the offer). |
| `vortex session-start [--full]` | The start-of-session report — recent work, current counts, the time. `--full` prints it without the size budget. |
| `vortex log <section>` | Append a section to today's worklog (creates the entry if needed). The body is read from stdin (pipe it in); without one only the heading is added, and you write the body into the file. |
| `vortex handoff "<title>"` | Create a hand-off file under `data/_handoff/` and return its path to fill in. |
| `vortex decision <slug> <title>` | Create a new decision-log entry from the template. |
| `vortex agenda` | The synthesis behind `/agenda`. |
| `vortex reindex [dir]` | Regenerate `_INDEX.md` for a category (or all). The always-on bundle is rebuilt too when no category is given, or when it is `_memory` or `_guides`. Idempotent. |
| `vortex check-updates` | Ask the npm registry whether a newer `@vortex-os/base` exists (read-only; prints the exact update command). |
| `vortex upgrade [--dry-run]` | Install the newest `@vortex-os/base` and add-ons, then apply their templates: backs up first, stops and restarts the dashboard, and restores the previous version if the install fails. Ask the user before running it (`framework-updates.md`). |
| `vortex vectorize` | Build or refresh the conversation search index now (normally the session-start background worker does it; needs the `memory-extended` add-on). |
| `vortex dashboard` | A local read-only status dashboard on 127.0.0.1 (`status` / `stop`; `enable` / `disable` for auto-launch at session start). |

Also CLI-only:

- `vortex catch-up` — archive the day's closed conversations now (auto-commit included; run it before a manual sync/push, see `archive-sync.md`)
- `vortex failure record|list` — the failure ledger behind the self-improvement loop (see `records.md`)
- `vortex statusline install [--lite]` — optional colored Claude Code status bar
- `vortex guard write` — the write-guard hook body `vortex init` wires (denies literal control bytes in file writes; remove the PreToolUse group in `.claude/settings.json` to opt out)
- `vortex source-map index|find|add-target|note|stats` — a queryable map of the user's OWN source code (their programs, scripts, tools). Before asserting what the user's code does or where something is implemented, try `find` here first when the index exists (`vortex source-map find <name>` → name · kind · package · feature · file:line · doc summary — a primary-source pointer, cheaper than an ad-hoc grep; no index or no hit → grep as usual). **It self-activates — never wait for the user to discover it** (they won't; design principle 2026-07-10): (1) the moment code work or a capability question ("does my X do Y?") touches a repo that is NOT mapped yet, propose registering it as a one-line default-yes, in the user's language ("shall I register this repository in the code index?" / "이 저장소를 코드 색인에 등록할까요?") and on yes run `vortex source-map add-target <repo-root>` — a repo you yourself just edited is a high-confidence candidate; (2) freshness is automatic (`find` and session start detect a moved git HEAD and refresh in the background) — you never need to run `index` by hand; (3) after you ANSWER a capability question by actually reading the code, record the answer for reuse: `vortex source-map note --feature <f> --claim "<one line>" --file <path> --line <n>` — notes are an auxiliary overlay shown after the machine-derived rows and marked STALE once the code moves; never present a stale note as current fact; (4) when worklog/conversation mining surfaces programming or implementation content that names a code repo, treat it as a SIGNAL to propose `add-target` — never write mined claims into the code index itself (narrative/causal knowledge belongs to the knowledge graph; the index stays machine-derived from source). The regex indexer is an honest 80% — a symbol it misses is still a grep away, and an important claim still closes by reading the pointed-at file.
