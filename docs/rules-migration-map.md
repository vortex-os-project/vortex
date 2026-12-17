# Rules restructure — where every rule went

> **Historical record** of the rules restructure shipped in `@vortex-os/base` 0.18.55; not kept current. The rule files may have changed since — see the package README and `CHANGELOG.md`.

`AI-RULES.md` used to carry everything (about 76,000 characters, read on every turn). It is now a **core** of under 16,000 characters — what applies on every turn, the obligations that cannot wait for a guide, and a table that says which guide to read in which situation — plus on-demand **guides** under `.agent/guides/`. `CLAUDE.md` went from about 8,200 characters to under 2,000.

This page records where each part of the old files went, so that "no rule was lost" can be checked rather than believed.

## How it was checked

1. **Guides were assembled by moving text, not by rewriting it.** A script cut the old files by paragraph and placed each paragraph in its guide verbatim. Only cross-references were edited (for example `see "Default behaviors" → Worklog timing` became `see worklog.md`), and each such edit had to match exactly or the script failed.
2. **Every sentence of the old files was then looked up in the new set.** The old `AI-RULES.md`, `CLAUDE.md`, `AGENTS.md` and `GEMINI.md` split into 465 sentences (table rows and list items included). 355 are present verbatim in the new core, host files or guides.
3. **The remaining 110 were mapped by hand**, one by one: a cross-reference edit inside a moved paragraph, a sentence rewritten shorter in the core, a table rewritten to match the real commands, or a sentence deliberately dropped because it obliged nothing (listed below). Three obligations turned out to be missing from the first draft and were put back (acceptance tests before building; worktrees and submodules count as repositories; the Korean trigger word for `/handoff`).
4. **Going forward** the structure is enforced by tests (`plugins/session-rituals/scripts/verify.mjs`, "rules structure"): the size budgets, the core ending with the pre-send block, and the guide table and the guide files agreeing in both directions.

## Old section → new place

| Old (`AI-RULES.md`) | New |
|---|---|
| Intro, "Framework-owned vs yours" | core, intro (now also names `data/_guides/` and the guides as framework-owned) |
| First thing to check | core, same heading |
| Operating principle; "Auto" and "Propose" lists (the framing) | core, "Operating principle" |
| Session start (the ritual, relaying the report, dirty tree, stale lock, duplicate update commits) | relaying the report, the background-context case, running it without a hook, the environment file: core, "Obligations of the moment". Everything else: `session-start.md` |
| Worklog; Worklog timing; Time a handed-off task | taking the clock at the start and the end, never estimating, stamping a handed-off task: core. Everything else: `worklog.md` |
| Session hand-off; Compaction vs handoff | `handoff.md`; the short form of compaction vs hand-off stays in the core |
| Decisions; Failure ledger | the trigger (when to record): core. The procedure, the ladder, promotion: `records.md` |
| Conversation archive sync; "append-only and transparent … `git push` stays explicit" | `archive-sync.md`; the one-line rule on push stays in the core |
| Ambient recall and agenda; Veteran dividend; the `memory-extended` add-on | `ambient.md` |
| First-steps coach | `onboarding.md` → "When this guide applies" |
| Knowledge-base documentation; placing a topic doc | `knowledge-base.md`; the principle (propose, never design folders) stays in the core |
| Before you modify a repo | core, "Obligations of the moment" |
| Framework updates; "Report what an install touched" | `framework-updates.md` |
| Explain simply; Plain ≠ dumbed-down; Ask one decision at a time; Match reasoning effort | core, "Working style" |
| Default working loop (steps 1–7); Right-size the machinery | `cross-check.md` → "The working loop"; the one-line loop stays in the core |
| Scale the plan to the work | core |
| Cross-check significant decisions; bounded fix loop; Security-review code changes | `cross-check.md`; the trigger (when a check is required, what counts as security-sensitive, never skip on a limit) stays in the core |
| Don't assert an unverified mechanism | core (the `source-map` part moved to "Obligations of the moment") |
| Own routine sequencing | core, "Decide what is yours to decide" — rewritten as two lists (do it then say so / ask once) plus the user's own scope rule |
| Don't manufacture stopping points | core |
| Protect the main thread's context | principle: core. When not to delegate, host tools: `delegation.md` |
| Pre-send gate, `<critical_rules>` | core, last section (two lines added: read the guide for the situation first; ask only what is not yours to decide) |
| The `data/` layout; Memory loading | five-line summary: core. Full table and the two tiers: `knowledge-base.md` |
| Commands you'll use | `commands.md` — the table now matches what exists: five slash commands are installed (`/handoff`, `/recall`, `/agenda`, `/resume`, `/curate`); `/vortex`, `/session-start`, `/log`, `/decision` and `/reindex` were listed as slash commands but are CLI commands (`npx vortex …`) and are listed as such |
| Optional add-ons: `ontos` | `ontos.md` |
| Agent routing | core |

| Old (`CLAUDE.md`, `AGENTS.md`) | New |
|---|---|
| Imports, config directories, reasoning effort | `CLAUDE.md` (unchanged in substance) |
| Delegating to sub-agents | `delegation.md` → Host tools → Claude Code |
| Cross-check tool, stdin, the privacy notice before the first Codex call, model and limit fallback, `/security-review` | `cross-check.md` → Host tools → Claude Code |
| `AGENTS.md`: cross-check tool (`claude -p`), security review | `cross-check.md` → Host tools → Codex CLI |

## What changed in substance (not only moved)

- **Rounds of the fix loop.** Rounds 6–7 now run only while a confirmed BLOCKER is open; rounds 4–5 as before. New section in `cross-check.md` on what makes a loop run long (same place twice → redesign; subtract before adding; list what a change touches before review).
- **What to ask.** The old paragraph is now two lists, and the user can set the middle ground once (`autonomy_scope`, offered from `onboarding.md`). The default is unchanged: commit, push, merge and deploy are asked.
- **Merging a diverged instance repository** has a written procedure (`session-start.md`), used only when the user's scope rule hands it over.

## New, with no old counterpart

`adopt-rules.md` (taking on a rule or a methodology), `coding/README.md` and the default coding pack (`coding/default/`: principles, bugfix, feature, refactor, investigate, ui), "User guides" in `knowledge-base.md`.

## Deliberately dropped (obliged nothing)

- Slogans and summaries: the tagline under the title; "The split: framework files update, `data/` is yours"; "Everything after that grows as you work"; "`init` creates a user-profile memory, …" (a description of the command).
- Rationale attached to a rule that is kept: "This prevents building on a stale base or creating a divergent history"; "(it drifts your tone across the session and the next)"; "re-anchoring to the plan is what stops drift"; "recalled records reflect what was true when written and may have changed since"; "(a common, recurring user complaint)"; "where it stays salient against 'lost in the middle'"; the three-item list of "usual disguises" of a premature wind-down (kept as one sentence).
- Examples of a "real boundary" for recommending a reasoning-level change.
