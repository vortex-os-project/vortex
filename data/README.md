# `data/`

> Instance content lives here. The framework template ships **empty directory skeletons** (`.gitkeep`) so the included modules and plugins run from a fresh clone; you fill them as you work.

`data/` is the only directory in this repository that diverges between framework and instance. Framework keeps it bare; each instance grows its own shape. Cherry-picking framework changes into an instance does not touch `data/` (per Design Principle #4 — gradual migration).

## Operating model — how the categories fit together

A typical day flows from short-lived capture into longer-lived artifacts. Each category answers a different question:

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

> These arrows represent **common promotion patterns, not required flows**. Nothing in the framework forces an entry to move along an arrow — promotion is always the operator's call. Skip the path entirely when a category fits directly (a one-off decision recorded as a decision-log without a worklog entry, a hub built from scratch when a topic is obviously cross-cutting, etc.).
>
> When the optional `proactive-curator` module is enabled, it surfaces promotion proposals at the moment conditions look right — an in-session insight worth capturing as `data/work/<topic>.md`, or same-topic docs crossing the 3-/5-doc thresholds becoming a hub. The operator still accepts or declines each proposal; the curator never writes silently. See [`docs/proactive-curator-design.md`](../docs/proactive-curator-design.md).

| Category | Question it answers | Module owner |
|---|---|---|
| `worklog/` | "What happened today?" — chronological scratchpad, one entry per day. | `@vortex-os/worklog` |
| `decision-log/` | "Why did we choose X over Y?" — per-decision record with context + alternatives. | `@vortex-os/decision-log` |
| `_memory/` | "What rule or fact must survive every session?" — curated facts the agent reloads on session start. | `@vortex-os/memory-system` |
| `runbooks/` | "What is the procedure when X breaks?" — repeatable incident-response or maintenance steps with `last_tested` aging. | `@vortex-os/runbooks` |
| `hubs/` | "Where do I find everything about topic Z?" — cross-cut landing page linking related entries across categories. Operator-authored, optionally surfaced by `proactive-curator` proposals when same-topic docs accumulate. | data-only |
| `_templates/` | "What is the starting skeleton for a new entry?" | data-only |
| `_shared-output/` | "What did I compile for external sharing this cycle?" | data-only |
| `_meta/` | "Where do I keep instance-specific operational notes?" | data-only |
| `secrets/` | "Where do tokens / keys / passwords live (private-by-policy)?" | data-only |
| `inbox/` | "Where does an unfiled note land before I sort it?" | data-only |

Other directories an instance might add (`projects/`, `reference/`, `reports/`, `personal-records/`, etc.) are entirely instance-specific.

## Promotion patterns

The arrows in the diagram above are the typical promotion path:

- **worklog → decision-log** — when a worklog entry contains a non-trivial choice that you will want to cite later, extract the choice as a decision-log entry. The worklog still records the day; the decision-log records *why* the decision was made.
- **worklog → runbook** — when a worklog entry contains a procedure you ran (incident response, periodic maintenance) and you suspect you'll run it again, lift the steps into a runbook. Set `last_tested` to today.
- **decision-log → memory** — when a decision encodes a rule that should change agent behavior every session (not just inform a one-time action), add a memory. Memories are the smallest, most durable layer; promote only when the rule is stable.
- **topic → hub** — when same-topic entries accumulate across categories and start being hard to track, create a hub under `hubs/_HUB-<topic>.md` to cross-link them. If `proactive-curator` is enabled, it proposes a hub at 3+ same-topic docs (weak signal — the LLM judges quality before surfacing) or 5+ docs (strong signal — proposed unless the LLM actively suppresses); the operator accepts or declines. Hubs can also be created directly when the topic is obviously cross-cutting and you want the index now.

Demotion is allowed too: if a memory turns out to be situational rather than durable, retire it back to a decision-log entry that records "we tried this rule, it was too narrow, we are now doing X instead."

## Creating a new entry — the workflow

1. **Pick the category** using the questions in the table above.
2. **Copy the skeleton** from `_templates/<category>.md` — do not edit `_templates/` in place. Each skeleton carries the frontmatter your module expects and explains its filename rule in an HTML comment.
3. **Rename to the category's naming convention** (per-module `README.md` is authoritative; the skeleton's comment cites the rule too).
4. **Fill in** the frontmatter (especially `created` / `updated` / `tags`) and body.
5. **Reindex** if the category uses a generated index — `_INDEX.md` (per-folder, via `index-generator`) or `MEMORY.md` (the memory store's own writer). The `plugins/session-rituals` `/reindex [dir]` command runs this idempotently.

## Plugin commands that act on `data/`

If you have the `plugins/session-rituals` plugin enabled, four data-focused commands map directly onto the categories above, plus the root `/vortex` command for instance-level operations (init / status / import / doctor / help):

| Command | Acts on | What it does |
|---|---|---|
| `/session-start` | `_memory/`, `worklog/` | Start-of-session report — most recent worklog, current memory count, suggested context for the new session (plus an idempotent reindex of a stale memory index). |
| `/reindex [dir]` | Any indexable category | Regenerate `_INDEX.md` for one directory (or all configured `TARGETS` if no arg). Idempotent. |
| `/decision <slug> <title>` | `decision-log/` | Create a new decision entry from the template; refuses to overwrite an existing slug. |
| `/log <section-title>` | `worklog/` (today's file) | Append a `## <section>` section to today's worklog entry, creating the file if needed. |

If you do not enable `session-rituals`, you can still use the modules directly — these commands are conveniences, not requirements.

## What the framework ships vs what you create

```
data/                                  (this directory)
├── README.md                          this file — overview + workflows
├── _templates/                        starter skeletons (framework-shipped)
│   ├── _INDEX.md
│   ├── worklog.md
│   ├── decision.md
│   ├── memory.md
│   ├── runbook.md
│   └── hub.md
├── _vortex-framework-maintenance/     framework asset (instance fills its own docs)
│   └── README.md
├── _memory/                .gitkeep   filled by you as memories accumulate
├── worklog/                .gitkeep   filled by you (YYYY/MM/YYYY-MM-DD-keyword.md)
├── decision-log/           .gitkeep   filled by you (YYYY-MM-DD-<slug>.md)
├── runbooks/               .gitkeep   filled by you
├── hubs/                   .gitkeep   filled when you accept a proactive-curator hub proposal, or directly when a topic is obviously cross-cutting
├── inbox/                  .gitkeep   unfiled notes; sort them out periodically
└── secrets/                .gitkeep   private-by-policy (`!data/secrets/` in .gitignore)
```

Anything beyond this list is instance-specific.
