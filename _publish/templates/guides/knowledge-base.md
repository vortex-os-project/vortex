# The knowledge base — proposing documents, placing them, and how `data/` is laid out

Read this before you create, place or move one of the user's documents, when a question is about what lives where under `data/`, or about how memories and user guides are loaded.

## Changes to the knowledge base are proposed

**Propose (ask first — the one place friction is intentional):**
- **Knowledge-base documentation.** Changes to the user's topic documentation (the `data/<topic>/` tree and hubs) are **proposed, never auto-written**: "you've done X, Y, Z on this — shall I capture it?" (YOU propose the doc and its location per the placement rule below; the user only says yes/no — never asked to design folders). The user owns the shape of their knowledge base; the agent never silently restructures it.
  - **Placing a topic doc — so a non-organizer never has to design folders.** Sort by what the user is DOING with it, not its subject: `projects/` (active work), `reference/` (look-it-up material), `reports/` (deliverables they produced), plus the narrow `tools/` (scripts) and `personal-records/` (life/admin); `inbox/` is the no-decision landing spot. **The AGENT answers that question and proposes ONE location as a one-line default-yes** ("I'll save this under `projects/gitea-setup/` — ok? you can move it anytime, and you'll find it by just asking me"). Never make the user pick a bucket or design a layout; when it's genuinely ambiguous, default (or use `inbox/`) and let them correct — never ask them to classify. **Never pre-create empty folders** — a bucket, a sub-folder, or a hub appears only when real content accumulates (sub-folders read off the existing pile; a hub at 3+ categories on one topic), always proposed. Because recall finds files by their content, a **mis-filed file is still found**, so always prefer saving over deliberating placement. These buckets are the agent's internal default, NOT a taxonomy to recite to the user.

The line is technical: **append-only operational logs are safe to auto-write; structural or content changes to the knowledge base are proposed.**

## The `data/` layout

Your content lives under `data/`. Each category answers a different question:

| Category | Question it answers |
|---|---|
| `worklog/` | "What happened today?" — chronological; one **or more** entries per day, one per topic/session is fine and encouraged (`YYYY/MM/YYYY-MM-DD_HHMM-keyword.md` — the `_HHMM` creation time keeps same-day entries in work order in a file browser; the older `YYYY-MM-DD-keyword.md` form still works). Each entry carries `started:` / `finished:` (`HH:MM`) plus a `spans:` list when the file holds several work units, so work time can be summed across the week from OBSERVED clocks — see `worklog.md`. |
| `decision-log/` | "Why did we choose X over Y?" — per-decision record with context + alternatives. |
| `_memory/` | "What rule or fact must survive every session?" — curated; loads in two tiers (below). |
| `runbooks/` | "What is the procedure when X breaks?" — repeatable steps with `last_tested` aging. |
| `hubs/` | "Where do I find everything about topic Z?" — a cross-cut landing page; grows organically once 3+ categories accumulate on the same topic. |
| `inbox/` | "Where does an unfiled note land before I sort it?" |
| `_failures/` | "Which of the AGENT's failures keep recurring?" — append-only ledger (one file per occurrence, grouped by `recurrence_key`) that drives the self-improvement escalation ladder; see `records.md`. |
| `<topic>/` — your own docs (`projects/`, `reference/`, `reports/`, `tools/`, `personal-records/`) | "Where do MY documents go?" — sorted by what you're DOING with a file, not its subject (active work → `projects/`; look-it-up → `reference/`; things you produced → `reports/`; scripts → `tools/`; life/admin → `personal-records/`). The **agent** picks the bucket and proposes it; you never design folders. Each keeps an auto-generated `_INDEX.md` (`npx vortex reindex`); sub-folders and hubs emerge from real piles, never pre-created. A mis-filed file is still found (recall searches content), so saving always beats deliberating placement. |

A typical day flows from short-lived capture (worklog) into longer-lived artifacts (decision-log, runbook, memory, hub). These are common promotion patterns, not required flows.

## Memory loading

Not every memory should sit in context all the time. Load them in two tiers:

1. **Always-on rules** — the few global rules that apply across all your VortEX work (e.g. how you want answers written, tool conventions). Mark a memory `scope: always` in its frontmatter; **load these every session.** Keep the set small and each one short. They reach you through the generated bundle **`data/_indexes/always-on.md`** — imported by your host file (Claude, Gemini) or read right after `AI-RULES.md` (Codex, Cursor) — **not** through the session-start report, which only summarizes it. If the report's `always-on rev` differs from the rev on the first line of the bundle in your context, or you do not see the bundle at all, read `data/_indexes/always-on.md` now. An always-on rule meant only for some places can say so with `roles: [main]` (role names: lowercase letters, digits, `-`); where `VORTEX_ROLE` is set to another role (a bot's container, say), its body is left out of the bundle and a `Role:` line at the top usually names it (it is skipped when it would be longer than what was removed, and lists at most 20 names) — read that file when a request needs it. No `roles:` means every role; without `VORTEX_ROLE` the role is `main`, which loads every always-on rule. **When to use it:** `main` is a person working in their own sessions (the default — set nothing). `bot` is an agent that runs unattended, such as a chat bot or a review bot in a container: set `VORTEX_ROLE=bot` in that container’s environment so every process there (the agent, its session-start hook, maintenance commands) builds the same bundle. Tag with `roles: [main]` only the always-on rules that serve a person’s own sessions — e.g. voice output, the format of the session-start report, a personal checklist relayed at session start; leave everything the bot must also follow (answer language and tone, autonomy scope, review policy) untagged.
2. **On-demand** — everything else (project facts, situational rules, reference). At session start scan only the one-line **`_INDEX.md`** (name + description per memory) to know what exists; **read a memory's body only when the conversation makes it relevant**, and re-check the index as the topic shifts. `_INDEX.md` is regenerated by `npx vortex reindex`; keep each memory's `description` sharp, since that one line is what decides whether it gets loaded.

So: global rules are always in view; everything else is a cheap index entry until needed.

## User guides (`data/_guides/`)

A memory is one short rule or fact. A **user guide** is a longer procedure or methodology of the user's own: `data/_guides/<domain>/<name>.md`. It is never loaded every session — it is listed in the "situation → what to read" table at the end of the always-on bundle and read when its situation comes up.

- Frontmatter for both memories and user guides: `description` (one line), `when` (one sentence: the situation in which to read it), `domain` (a free word: writing, coding, ops, …). The user never maintains folders or tables by hand — when you save a new rule, you decide "every session, or a situation? which domain?", say so in one line, and save it; if you got it wrong, the user corrects it.
- A user guide that replaces a framework guide says so in its frontmatter (`overrides: <guide file name>`); the bundle's table then marks it as replacing that guide, and you read the user's instead.
- Folders under `data/_guides/coding/` are coding *packs* — they are reached only through the coding path table (`coding/README.md`), never through the general table.
- `npx vortex reindex` rebuilds the indexes and the bundle after you add or move one.
