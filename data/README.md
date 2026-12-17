# `data/`

> **This folder in the framework repository is only a skeleton.** It holds empty folders (`.gitkeep`), starter templates, and this README so the modules and their checks run from a fresh clone. Your real content lives in the `data/` folder of your own instance, which `npx vortex init` creates.

`data/` is your content: notes, logs, decisions, rules. Framework updates (`npx vortex update` / `upgrade`) refresh framework files, not your content in `data/`.

## Operating model — how the categories fit together

A typical day flows from short-lived capture into longer-lived records. Each category answers a different question:

```
            (today's work)              (one-time choice)         (durable rule)
              worklog  ─ promotes →    decision-log    ─ promotes →    memory
                 │                                                       │
                 │   (repeatable procedure)                              │
                 └─── promotes →     runbook                             │
                                                                         │
                                                  (topic spans 3+ cats)  │
                                                       hub  ◀────────────┘
```

> These arrows are **common patterns, not required flows**. Nothing moves an entry along an arrow automatically — promotion is always your call. Skip the path when a category fits directly (a one-off decision recorded without a worklog entry, a hub built from scratch for an obviously cross-cutting topic, etc.).
>
> The `/curate` command offers to save the current work as a document; it writes only after you say yes.

| Category | Question it answers | Handled by |
|---|---|---|
| `worklog/` | "What happened today?" — chronological log, one or more entries per day. | the bundled worklog module in `@vortex-os/base` |
| `decision-log/` | "Why did we choose X over Y?" — per-decision record with context and alternatives. | the bundled decision-log module in `@vortex-os/base` |
| `_memory/` | "What rule or fact must survive every session?" — curated facts the agent reloads at session start. | the bundled memory module in `@vortex-os/base` |
| `runbooks/` | "What is the procedure when X breaks?" — repeatable incident or maintenance steps, with `last_tested` aging. | the bundled runbooks module in `@vortex-os/base` |
| `hubs/` | "Where do I find everything about topic Z?" — a landing page linking related entries across categories. | plain files you write |
| `inbox/` | "Where does an unfiled note land before I sort it?" | plain files |
| `_templates/` | "What is the starting skeleton for a new entry?" (in this repository's skeleton; not created by `vortex init`) | plain files |
| `secrets/` | "Where do tokens, keys and passwords live?" — kept out of git by the default `.gitignore` (see below). | plain files |

`vortex init` creates `_memory/`, `worklog/`, `decision-log/`, `runbooks/`, `hubs/` and `inbox/`. Other folders appear as you use VortEX (`_handoff/`, `_failures/`, `_guides/`, generated `_indexes/`) or are yours to add (`projects/`, `reference/`, `reports/`, `personal-records/`, etc.).

## Promotion patterns

- **worklog → decision-log** — when a worklog entry contains a non-trivial choice you will want to cite later, record the choice as a decision-log entry. The worklog still records the day; the decision-log records *why*.
- **worklog → runbook** — when a worklog entry contains a procedure you expect to run again (incident response, periodic maintenance), lift the steps into a runbook. Set `last_tested` to today.
- **decision-log → memory** — when a decision encodes a rule that should change agent behavior every session, add a memory. Memories are the smallest, most durable layer; promote only when the rule is stable.
- **topic → hub** — when same-topic entries pile up across categories, create `hubs/_HUB-<topic>.md` to cross-link them. You create hubs yourself; the agent may suggest one when a topic clearly spans several categories.

Demotion is allowed too: if a memory turns out to be situational, retire it to a decision-log entry that records "we tried this rule, it was too narrow, we now do X instead."

## Creating a new entry

1. **Pick the category** using the questions in the table above.
2. **Start from a skeleton** — copy `_templates/<category>.md` if you have one (do not edit `_templates/` in place). Each skeleton carries the expected frontmatter and explains its filename rule in an HTML comment. For decisions and worklog sections, the commands below create the file for you.
3. **Name it by the category's convention** (the skeleton's comment and the module `README.md` give the rule).
4. **Fill in** the frontmatter (especially `created` / `updated` / `tags`) and body.
5. **Reindex** — `npx vortex reindex` rebuilds every `_INDEX.md`; `npx vortex reindex <category>` (for example `_memory` or `worklog`) does one. It is idempotent; session start also refreshes a stale memory index (`_memory/_INDEX.md`).

## Commands that act on `data/`

All are subcommands of the `vortex` CLI that ships with `@vortex-os/base` (run `npx vortex --list` for the full list):

| Command | Acts on | What it does |
|---|---|---|
| `npx vortex session-start` | `_memory/`, `worklog/`, … | Start-of-session report: recent work, open hand-offs, warnings. Normally run by the session-start hook. |
| `npx vortex reindex [category]` | any indexable category | Rebuild `_INDEX.md` for one category, or all of them with no argument. |
| `npx vortex decision <slug> <title>` | `decision-log/` | Create a decision entry from the template; refuses to overwrite an existing one. |
| `npx vortex log <section-title>` | `worklog/` (today's file) | Append a `## <section-title>` section to today's worklog entry, creating the file if needed. |

Inside an agent session you can also use the five slash commands `vortex init` installs: `/agenda`, `/curate`, `/handoff`, `/recall`, `/resume`.

## Secrets

`data/secrets/` is kept out of git by the default `.gitignore`: `vortex init` writes a `.gitignore` that excludes it only when the folder has no `.gitignore` yet; an existing `.gitignore` is never changed, so check with `git check-ignore -v data/secrets/<file>`. Tracking it is an explicit opt-in, meant only for a private repository on a server you control: set `"secrets": { "trackInGit": true }` in `.agent/vortex.json` and uncomment the `!data/secrets/` lines in your `.gitignore`.

## What this skeleton contains

```
data/                                  (this directory)
├── README.md                          this file
├── _templates/                        starter skeletons
│   ├── _INDEX.md
│   ├── worklog.md
│   ├── decision.md
│   ├── memory.md
│   ├── runbook.md
│   └── hub.md
├── _vortex-framework-maintenance/     notes area for people who maintain the framework itself
│   └── README.md
├── _memory/                .gitkeep
├── worklog/                .gitkeep   (YYYY/MM/YYYY-MM-DD-keyword.md)
├── decision-log/           .gitkeep   (YYYY-MM-DD-<slug>.md)
├── runbooks/               .gitkeep
├── hubs/                   .gitkeep   (_HUB-<topic>.md)
├── inbox/                  .gitkeep
└── secrets/                .gitkeep   (contents ignored by git)
```
