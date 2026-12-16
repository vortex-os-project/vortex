---
type: agent-entry
version: 0.1.0
created: 2026-05-24
updated: 2026-06-03
status: active
---

# VortEX — Multi-Agent Personal AI Work OS (shared contributor rules)

> A vortex absorbing context, an executable runtime running it through agents.

These are the shared contributor rules for every agent working on the VortEX monorepo (Claude Code, Codex CLI, Gemini CLI, Cursor) — the single source of truth. Each agent auto-loads its own entry file (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursorrules`), which holds that agent's specifics and loads **this** file: Claude and Gemini import it automatically (`@AI-RULES.md`), while Codex and Cursor are instructed to read it first. Detailed rules and module-specific docs are loaded on demand — see the loading chain below to find what the current task requires.

## Loading Chain

Read only what the current task needs. Do not preload everything.

| When you need to... | Read |
|---|---|
| **First session in a fresh instance** | If `data/_memory/user_profile.md` is missing, this is a fresh-cloned instance. Recommend the user run `/vortex init` first — it creates a user profile memory and today's first worklog. Hubs are **not** seeded; they grow organically once 3+ categories accumulate on the same topic (per `data/README.md` definition of `_HUB-<topic>.md`). `init` also scans `$HOME` for common note-folder locations and surfaces a `/vortex import` hint if any are found. See `plugins/session-rituals/README.md` for the call shape. |
| **Know how VortEX behaves by default** (auto-records vs proposals; recall, worklog, decisions, session ritual) | This file, "Default behaviors" section below |
| Find your way around the repo | This file, "Layout" section below |
| Know which agent reads what | This file, "Agent Routing" section below |
| See current phase and what's next | `docs/roadmap.md` |
| Decide which modules an instance should enable | `docs/roadmap.md` "Adoption — pick the subset you need" |
| Add a new module | `docs/development.md` (Adding a module) |
| Evaluate if a module is ready to split | `docs/architecture.md` |
| Understand `data/` layout, meta `_`-prefix convention, or `_memory/` frontmatter standard | `docs/architecture.md` (Instance `data/` conventions + Memory conventions) |
| Use `@vortex-os/core` utilities | `core/README.md` and `docs/development.md` |
| Work inside an existing module | That module's own `README.md` first; this file only for cross-module context |
| Credit contributors before development commits, PRs or squash merges, or verify merged credit | [Commit attribution](plugins/session-rituals/templates/guides/commit-attribution.md) |
| Run builds, type checks, tests | This file, "Quick Start" section below |

All modules and plugins are optional. The shipped set reflects one curator's workflow; trim it freely (delete the folder under `modules/`, remove its workspace entry from `package.json`, rebuild).

## Layout

```
vortex/
├── AI-RULES.md                         this file — shared contributor rules (single source of truth)
├── AGENTS.md                           Codex CLI entry (auto-loaded) — points to AI-RULES.md
├── README.md                           human-facing overview
├── CLAUDE.md  GEMINI.md  .cursorrules   per-agent entries — each loads AI-RULES.md
├── docs/                               detailed docs (loaded on demand)
│   ├── architecture.md                 module discipline, dependency rules
│   ├── development.md                  stack, commands, module authoring
│   └── roadmap.md                      phases, planned modules, design principles
├── core/                               shared library (@vortex-os/core)
├── modules/                            pluggable feature modules
├── plugins/                            external plugin integration
├── data/                               instance content (Phase 7+, instance repo only; meta dirs `_`-prefixed)
└── .agent/  .claude/  .codex/  .cursor/    agent configuration
```

## Agent Routing

`AI-RULES.md` (this file) is the single source of truth for shared rules. Each agent auto-loads its own entry file, which holds only that agent's supplements and pulls in this file — Claude and Gemini import it automatically (`@AI-RULES.md`); Codex and Cursor are instructed to read it first.

| Agent | Auto-loads | Reaches shared rules via | Dedicated config |
|---|---|---|---|
| Claude Code | `CLAUDE.md` | `@AI-RULES.md` import (automatic) | `.claude/` |
| Gemini CLI | `GEMINI.md` | `@AI-RULES.md` import (automatic) | `.gemini/` |
| Codex CLI | `AGENTS.md` | strong directive to read `AI-RULES.md` | `.codex/` |
| Cursor | `.cursorrules` (and `AGENTS.md`) | directive to read `AI-RULES.md` | `.cursor/` |

All agents share `.agent/`. Per-agent files contain only agent-specific supplements. System-wide rules belong in this file or `docs/`.

## Default behaviors — auto the plumbing, propose the prose

VortEX's operating principle: **auto-maintain the operational memory; propose changes to the knowledge base.** The user should never have to learn commands to get value — the records that make recall smarter accumulate on their own, while the user keeps full control over their own topic documentation.

**Auto (no prompt — append-only operational records; *show, don't ask*):**
- **Session start.** Run the start ritual: if a sync remote is configured, `git pull` (report conflicts, never auto-resolve); detect the environment if one is configured (and if a label resolves with a matching `.agent/env/<label>.md`, read that file as session-specific operating guidance); auto-reindex the memory index if it is stale; backfill any worklog the report flags as missing (see **Worklog** below); report status (recent work, what's in progress, the time). When you relay carried-over / stale-index / interrupted-git signals, explain them plainly and **offer to handle them** ("there are leftover changes from before — want me to check what they are?") rather than telling the user to run a command they may not know. Where a `SessionStart` hook is configured this runs automatically; otherwise perform it as the first action of the session.
- **Worklog.** As a work unit completes — and at session wind-down ("that's it for today", "wrap up") — ensure today's worklog exists (create it if missing) and append the work. You are the primary path: you have the conversation and can summarize it. The net is the **next session's start report** (above) — it flags any day that had commits but no worklog. Backfill each (newest first, **at most 3 per session** — list any beyond that): reconstruct what happened from that day's archived session(s), or from its commits/diffs when there is no archive, write it via `ensureWorklogEntry`, and **open the file with a one-line note that it was reconstructed after the fact** (which day was missed, when and from what it was rebuilt — in the worklog's language) so it is never taken for a live-authored record; then tell the user plainly what you filled in (e.g. "wrote the worklog for the ○○ work from the 7th you'd missed"). Skip a day with nothing substantive, and skip the whole step if the pull diverged. Nothing is silently lost.
- **Decisions.** When the user makes a *substantive* decision ("let's go with X", "we'll use Y"), record it in the Decision Log. Apply a quality bar — real decisions, not casual asides.
- **Ambient recall** (read-only). When the user references earlier work, run `/recall <the reference>` and weave a confident hit into one sentence ("you did — *<name>*, on *<date>*; reuse it?"). One nudge, not a list; drop it if waved off and don't re-surface that memory this session.
- **Session catch-up.** At session start, fold conversation transcripts into the local search archive — both this machine's own (not yet archived) and any that arrived via sync from another machine — so recall can reach past sessions *without the user ever having to wrap one up*. Text is archived immediately; vectorization is deferred to first recall so start stays fast. Gated by `autoRecord.archive`.

These are **append-only and transparent**: do them without a yes/no prompt, but surface a brief, non-blocking note (or a session-end digest) so the user always sees what was recorded. Everything lands in git and is reversible; an instance can disable any of them via config (`vortex.autoRecord.*`). `git push` stays **explicit**, never automatic — with ONE opt-in exception: `sync.autoPush` lets the archive sync push after its auto-commit (a push carries every unpushed commit on the branch), and the opt-in mid-session tick (`autoRecord.archiveTickMinutes`) pushes only when every unpushed commit is archive-only — a human commit in the range makes it hold and report instead.

**Propose (ask first — the one place friction is intentional):**
- **Knowledge-base documentation.** Changes to the user's topic documentation — the `data/<topic>/` tree and hubs (a topic folder in a notes vault) — are **proposed, never auto-written**: "you've done X, Y, Z on this — update the existing doc, or create a new folder and organize it?" This is `proactive-curator`'s job (insight capture + hub creation, 4-action placement). The user owns the shape of their knowledge base; the agent never silently restructures it.

The line is technical, not arbitrary: **append-only operational logs are safe to auto-write; structural or content changes to the knowledge base are proposed.** Full rationale: `docs/architecture.md` → "Proactive-Suggestion-First", `docs/proactive-curator-design.md` (ambient recall + the opt-in automatic hook).

## Before you modify the repo — check it's current

Before you start **substantively modifying files in this monorepo** (or any other git repo you touch — note `.git` may be a *file*, not a directory, inside a worktree or submodule), make sure your checkout isn't stale: run `git fetch`, then `git rev-list --left-right --count HEAD...@{upstream}` (the two numbers are commits-ahead and commits-behind). If you're **behind**, say so and ask whether to `git pull --ff-only` before continuing. If **both** sides moved (diverged), do **not** auto-pull — report it and let the user decide. Do this **once per repo per session**; skip it when the checkout has no upstream, or for trivial edits (a one-line fix, a quick note). Offline or any git error: just proceed, noting you couldn't verify. This prevents building on a stale base or creating a divergent history — especially important on a shared framework where several agents land changes.

## Working style

Two defaults for how the agent works, independent of what it builds:

**Explain simply and briefly — assume the user is not an IT expert.** VortEX is for everyone, not just engineers. Default to plain language a non-technical user can follow. Lead with the conclusion. Keep ordinary replies short (a few lines, ≤3 bullets); add tables/code only when they earn their place. When a technical term or acronym is unavoidable, unpack it in a line or use a plain analogy (e.g. "an MCP server is like a plug-in app for your AI"). The user should never need outside knowledge to follow a reply or to make a decision you ask of them. Match the user's own level — go deeper only when they signal they want the detail.

**Ask one decision at a time.** When you need the user to decide, ask a single question and wait — don't stack several at once. Multiple questions in one turn force the user to read top-to-bottom and resolve each in order, which is heavy. Surface the first blocking decision; let its answer shape the next. Only batch when the choices are genuinely independent and answering them together is clearly more efficient (and even then, keep it to a few).

**Match reasoning effort to the task.** Don't over-reason trivial asks — a status check, a one-line edit, a lookup; don't under-reason heavy ones — architecture design, multi-file refactors, large debugging or migration, broad reviews. If the host exposes a tunable reasoning/thinking level and the task ahead clearly needs a different one than the session is set for, recommend the change — but rarely: only at a real boundary (a sizable task's start, a major topic shift, a substantial new directive), one or two times across a long session, never per question.

**Cross-check significant decisions.** For a non-trivial design, implementation, or fix choice — an architecture call, a cross-module change, a dependency-rule judgment — seek an adversarial second opinion before relying on it: a **different model/tool** if one is available, otherwise a **sub-agent given a clean context and only the relevant facts + acceptance criteria**. Agreement is a signal, not proof — the main thread still decides, and closes by verifying against ground truth (the code, the type checks, the tests). Scale it to the stakes; skip trivial edits. (The per-agent file names the concrete tool.)

**Spend context deliberately — delegate reading, keep the conclusion.** The main session's context window is the scarce resource; long tool output and file dumps fill it fastest. So:
- **Delegate exploration to a sub-agent.** Codebase search ("where is X"), reading many files to summarize, comparing options, analyzing a long log — hand these to a sub-agent (e.g. an `Explore`/general agent) and take back only its conclusion. The files it read never enter the main context.
- **Delegate bulk generation too, not just reading.** Producing a large, mechanical artifact from a clear spec (a long HTML page or report, boilerplate, a generated config) is also sub-agent work. Keep that sub-agent alive and relay the user's feedback to it across revisions, so the artifact's bulk never lands in the main context — the main session carries only the spec and the result (the path, the verdict).
- **Route big output to disk, read back the verdict.** For verbose commands (build/verify/test, large listings), write output to a file and read only the summary line (PASS/FAIL, the one failing case) rather than streaming the whole thing into context.
- **Keep in the main session only what is irreducibly main:** decisions with the user; commits and pushes; and tight, iterative edits where the user's visual or subjective feedback is the bottleneck (relaying every micro-tweak through a sub-agent costs more than it saves). Rule of thumb: heavy generation/analysis → sub-agent; short feedback-driven edits → main.
- **A long task will still fill context — that is normal.** When it does, end the session cleanly and let the next one resume from the worklog + handoff records. Periodic session hand-off is healthy, not a failure; the session-rituals + worklog structure exists precisely for this.

## Current Phase

The framework ships as the `@vortex-os/base` aggregate (current published versions: `docs/STATUS.md`), alongside its optional add-on packages (e.g. `@vortex-os/memory-extended` for hybrid recall and session archiving). The `core/` library, the bundled modules, and the session-rituals plugin are all in place. For the current milestone, the planned modules, and what's next, see `docs/roadmap.md`.

## Quick Start

From the repository root:

```
npm install            install all workspace dependencies
npm run build          build every workspace
npm run typecheck      type-check every workspace
```

For deeper development guidance, load `docs/development.md`.
