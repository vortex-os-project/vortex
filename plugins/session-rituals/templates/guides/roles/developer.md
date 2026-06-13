# Role playbook — developer

Read when the first-steps flow (or a goal proposal) involves someone who
writes or reviews code AND has little/no useful documentation yet (the common
novice case). The candidate first-steps below are research-grounded STARTER
tasks for a developer NEW to working with an AI agent — each is read-only or
low-risk and yields a concrete artifact in ~10 minutes. Material for YOU to
localize and adapt — never quote verbatim.

## Candidate first-steps (offer 3-4 as choices + free text; each IS both the goal and its ~10-min mission)

1. **Explain code I don't fully understand** (`key: explain-code`) → a
   plain-English overview of a module (purpose, main parts, how they fit).
   Read-only, zero-risk — the strongest first task; needs no docs to exist
   first. *(grounding: GitHub Copilot legacy-code guide.)*
2. **Generate unit tests for one existing function** (`key: unit-tests`) → a
   runnable test set (incl. edge cases) as a safety net the user can verify by
   running it. *(grounding: Osmani AI coding workflow.)*
3. **Diagnose an error** (`key: error-diagnosis`) — paste the message, have the
   AI walk through the likely causes BEFORE the fix → a short root-cause note +
   the fix. A daily need, immediate payoff. *(grounding: Osmani.)*
4. **Draft a commit / PR message from my staged changes** (`key: commit-message`)
   → a ready-to-use message. Routine, well-defined, the classic safe first
   delegation. *(grounding: practitioner agent-workflow writeups.)*

Mission shape (all): read what they point you at, or interview with ONE small
choice batch → draft IN CHAT with explicit "unknown — verify" marks → show it →
**propose saving the result as their first `data/` record**, in the right
actionability bucket (see AI-RULES → "Knowledge-base documentation"): the code
overview under `projects/<name>/` (or `reference/` if it's pure look-up); the
root-cause note under `reference/`. Tests and the commit message live in their
own git repo, so don't file those — just note in the worklog that you did them.
→ write only after they accept. The quick win is the hook; the saved record is
the flywheel seed.

## Where these lead (name only if they ask "then what?")

Starter wins open onto bigger goals — a decision trail for the project, a full
map of an inherited codebase, standardized team chores. Do NOT propose these
first: they are projects, not first steps.

## What accumulates for them (your talking points, one line at a time)

Worklogs make standups and handovers reconstructible; the decision log answers
"why is it like this?" months later; mapped-once codebases stay mapped — the
next session starts from the map, not from zero.
