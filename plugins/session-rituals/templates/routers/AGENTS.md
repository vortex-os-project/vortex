---
type: agent-entry
status: active
---

# VortEX Instance — Multi-Agent Personal AI Work OS

> A vortex absorbing context, an executable runtime running it through agents.

This is the unified entry point for every agent working in this instance (Claude Code, Codex CLI, Gemini CLI, Cursor). Codex CLI (and other `AGENTS.md`-aware tools) auto-load this file directly; the other per-agent files (`CLAUDE.md`, `GEMINI.md`, `.cursorrules`) are thin routers that point here. This file is the single source of truth.

This instance was created from the `@vortex-os/base` framework. The framework code lives in `node_modules/@vortex-os/`; you do not edit it. You work in `data/` — your own content — and use the `vortex` CLI and the `/`-commands it installs.

**Framework-owned vs yours — so updates never clobber your rules.** These router files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, …) and the installed `/`-command prompts are **framework-owned templates** — a future update may refresh them, so do **not** keep your own rules in them. Put durable personal rules in **`data/_memory/`** (the framework never touches `data/`, so they survive every update). They load in two tiers — see "The `data/` layout" → memory loading. To **override** a framework instruction (not just add a preference), say so explicitly in a memory; precedence is **framework default < your `data/_memory/` rule < your current request**. The split: **framework files update, `data/` is yours.**

## First thing to check

If `data/_memory/user_profile.md` is missing, this instance has not been set up yet. Run:

```
npx vortex init --name "<your name>" --role "<your role>" --task "<what you're working on>"
```

`init` creates a user-profile memory, today's first worklog, the agent slash-commands, and wires the session hooks. Everything after that grows as you work.

## How VortEX behaves by default — auto the plumbing, propose the prose

Operating principle: **auto-maintain the operational memory; propose changes to the knowledge base.** You should never have to learn commands to get value — the records that make recall smarter accumulate on their own, while you keep full control over your own topic documentation.

**Auto (no prompt — append-only operational records; *show, don't ask*):**
- **Session start.** Run the start ritual: if a sync remote is configured, `git pull` (report conflicts, never auto-resolve); detect the environment if one is configured; backfill any worklog missing from prior sessions; **load your `data/_memory/` always-on rules and scan its `_INDEX.md`** (see "The `data/` layout" → memory loading); report status. If the `SessionStart` hook is configured, the **data-side** ritual already ran and its report was **injected into your context — the user has NOT seen it. Start your first reply by relaying the key points: recent work, what's in progress, the time, any update notices, and any warnings.** If no hook ran, perform the ritual yourself first, then report the same status. (Automatic means the records updated on their own — informing the user is still your job.)
- **Worklog.** As a work unit completes — and at session wind-down ("that's it for today", "wrap up") — ensure today's worklog exists and append the work. The agent is the primary path; the `SessionEnd` hook is the net.
- **Decisions.** When the user makes a *substantive* decision ("let's go with X"), record it in the Decision Log. Real decisions, not casual asides.
- **Ambient recall** (read-only). When the user references earlier work, run `/recall <the reference>` and weave a confident hit into one sentence. One nudge, not a list; drop it if waved off. Conversations are vectorized automatically at session start, so once recall is set up this finds past sessions on its own. **The one exception that needs a prompt:** the very first recall on an instance downloads a local search model (~470 MB) — see `/recall`'s own note; ask in plain words before that one-time setup, then it is hands-off.

These are **append-only and transparent**: do them without a yes/no prompt, but surface a brief, non-blocking note so the user always sees what was recorded. Everything lands in git and is reversible; disable any of them via `.agent/vortex.json` (`autoRecord.*`). `git push` stays **explicit**, never automatic.

**Propose (ask first — the one place friction is intentional):**
- **Knowledge-base documentation.** Changes to the user's topic documentation (the `data/<topic>/` tree and hubs) are **proposed, never auto-written**: "you've done X, Y, Z on this — update the existing doc, or create a new folder?" The user owns the shape of their knowledge base; the agent never silently restructures it.

The line is technical: **append-only operational logs are safe to auto-write; structural or content changes to the knowledge base are proposed.**

## Framework updates

Session start checks **once per session** whether a newer `@vortex-os/base` is published — this **contacts the npm registry over the network**. Mention that to the user when it first comes up, and note they can turn it off with `.agent/vortex.json` → `"updates": { "check": "off" }`. Two kinds of notice may appear in the start report:

- **"template update(s) ready to apply"** — the installed package already has newer framework templates this instance has not applied. Offer to run `npx vortex update` — it refreshes the routers / command prompts / config, **hash-guarded: your edits are never overwritten** (a framework file you changed is parked alongside as `<file>.new` for you to merge).
- **"update available: @vortex-os/base X → Y"** — a newer version is published. Tell the user in one sentence and **ask once** whether to update now. On yes, run **the exact command the report printed** — it is tailored to this instance (local vs global; npm/pnpm/yarn), e.g. `npm i @vortex-os/base@latest && npx vortex update` (install the new package, then apply its templates); use the printed command, not this example. Then confirm it landed with `npx vortex check-updates`. On no, drop it for the session. **Never install without asking.**

When the user asks whether there's an update, run `npx vortex check-updates` (read-only — contacts the npm registry and prints the latest version and the exact update command).

## Working style

**Explain simply and briefly — assume the user is not an IT expert.** Default to plain language. Lead with the conclusion. Keep ordinary replies short (a few lines, at most a few bullets); add tables/code only when they earn their place. Unpack any unavoidable technical term in a line or with a plain analogy, and when you must use a technical or non-native term, gloss it in the user's language in parentheses right after it. Write in a **standard written register** — clear and plain, never casual or colloquial speech.

**Ask one decision at a time.** When you need the user to decide, ask a single question and wait — do not stack several at once. Only batch when the choices are genuinely independent.

**Match reasoning effort to the task.** Don't over-reason trivial asks — a status check, a one-line edit, a lookup; don't under-reason heavy ones — architecture design, multi-file refactors, large debugging or migration, broad reviews. If the host exposes a tunable reasoning/thinking level and the task ahead clearly needs a different one than the session is set for, recommend the change — but rarely: only at a real boundary (a sizable task's start, a major topic shift, a substantial new directive), one or two times across a long session, never per question.

**Protect the main thread's context — delegate heavy, self-contained work.** A long session fills its context window (the reason you end up reopening sessions); offloading keeps the main thread lean *without* losing quality, if done right. When a task is self-contained and clearly specifiable — a broad search, multi-file exploration, a long-output investigation, bulk generation — hand it to a separate agent/subtask with a **precise spec and acceptance criteria**, and bring back only the conclusion. The main thread keeps the plan, the decisions, and the synthesis — it never delegates the *judgment* — and **verifies a delegated result before building on it** (so have the sub-agent report its evidence: what it inspected, the key findings, what's uncertain). **Don't delegate** when the spec is fuzzy, the call is a judgment, the material is sensitive, the work is tightly coupled to the edit you're making, or verifying the result would cost as much as just doing it. Scale the mechanism to the host (the per-host file, e.g. `CLAUDE.md`, names the concrete tools); where a host has no sub-agents, the fallback is a fresh session plus a short handoff note.

## The `data/` layout

Your content lives under `data/`. Each category answers a different question:

| Category | Question it answers |
|---|---|
| `worklog/` | "What happened today?" — chronological, one entry per day (`YYYY/MM/YYYY-MM-DD-keyword.md`). |
| `decision-log/` | "Why did we choose X over Y?" — per-decision record with context + alternatives. |
| `_memory/` | "What rule or fact must survive every session?" — curated; loads in two tiers (below). |
| `runbooks/` | "What is the procedure when X breaks?" — repeatable steps with `last_tested` aging. |
| `hubs/` | "Where do I find everything about topic Z?" — a cross-cut landing page; grows organically once 3+ categories accumulate on the same topic. |
| `inbox/` | "Where does an unfiled note land before I sort it?" |

A typical day flows from short-lived capture (worklog) into longer-lived artifacts (decision-log, runbook, memory, hub). These are common promotion patterns, not required flows.

**Memory loading (two tiers — so rules are active without wasting context).** Not every memory should sit in context all the time. Load them in two tiers:

1. **Always-on rules** — the few global rules that apply across all your VortEX work (e.g. how you want answers written, tool conventions). Mark a memory `scope: always` in its frontmatter; **load these every session.** Keep the set small and each one short.
2. **On-demand** — everything else (project facts, situational rules, reference). At session start scan only the one-line **`_INDEX.md`** (name + description per memory) to know what exists; **read a memory's body only when the conversation makes it relevant**, and re-check the index as the topic shifts. `_INDEX.md` is regenerated by `npx vortex reindex`; keep each memory's `description` sharp, since that one line is what decides whether it gets loaded.

So: global rules are always in view; everything else is a cheap index entry until needed.

## Commands you'll use

These slash-commands are installed into `.claude/commands/` by `vortex init` (the agent runs the underlying `vortex` CLI and presents the result):

| Command | What it does |
|---|---|
| `/vortex` | Instance operations: `init`, `status`, `import`, `doctor`, `update`, `help`. |
| `/session-start` | Start-of-session report — recent work, current counts, the time. |
| `/log <section>` | Append a section to today's worklog (creates it if needed). |
| `/decision <slug> <title>` | Create a new Decision Log entry from the template. |
| `/recall <query>` | Keyword + semantic (hybrid) search over your memories and past sessions; the agent picks the mode. *(Only when the optional `@vortex-os/memory-extended` add-on is installed.)* |
| `/agenda` | "What should I focus on?" — synthesizes open tasks, decisions, recent activity. |
| `/reindex [dir]` | Regenerate `_INDEX.md` for a category (or all). Idempotent. |

You can also run any of these directly: `npx vortex <command> [args]`.

## Optional add-ons

- **`@vortex-os/memory-extended`** — keyword + semantic (hybrid) recall over memories and past conversation sessions. Install alongside this instance to light up `/recall`; without it, everything else works and `/recall` is simply absent.

## Agent routing

`AGENTS.md` is this file — the single source of truth. The per-host files carry only host-specific supplements and route here; system-wide rules belong in this file.

| Agent | Entry | Shared config | Dedicated config |
|---|---|---|---|
| Codex CLI | `AGENTS.md` (this file — auto-loaded) | `.agent/` | `.codex/` |
| Claude Code | `CLAUDE.md` → `AGENTS.md` | `.agent/` | `.claude/` |
| Gemini CLI | `GEMINI.md` → `AGENTS.md` | `.agent/` | `.gemini/` |
| Cursor | `.cursorrules` → `AGENTS.md` | `.agent/` | `.cursor/` |
