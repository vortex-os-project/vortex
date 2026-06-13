# Role playbook — system engineer / infra & ops

Read when the first-steps flow (or a goal proposal) involves someone who runs
servers, networks, deployments, or internal services AND has little/no useful
documentation yet (the common novice case). The candidate first-steps below are
research-grounded STARTER tasks for an engineer NEW to working with an AI agent
— each is read-only or low-risk and yields a concrete artifact in ~10 minutes.
Material for YOU to localize and adapt — never quote verbatim.

## Candidate first-steps (offer 3-4 as choices + free text; each IS both the goal and its ~10-min mission)

1. **Explain a config file or old script I inherited** (`key: explain-config`) →
   a plain-language, line-by-line walkthrough with risky settings flagged.
   Read-only, zero-risk, and it doubles as the first scrap of documentation for
   an undocumented system. *(grounding: DevOps prompt guides.)*
2. **Diagnose a cryptic error / failing log** (`key: error-diagnosis`) — get a
   ranked list of likely causes with the exact command to check each → a
   reusable diagnostic checklist. The AI suggests, the engineer decides what to
   run — the right supervised first pattern. *(grounding: sysadmin AI-prompt
   guides.)*
3. **Script a repetitive chore I still do by hand** (`key: script-chore`; disk
   cleanup, cert-expiry check, backup verification) → a working, commented
   script the engineer can judge because they know the task cold. *(grounding:
   sysadmin AI-prompt guides.)*
4. **Security-check one real config file and rank what to fix first**
   (`key: security-check`) → a severity-ranked findings list (exposed secrets,
   over-permissive rules) with corrected snippets and a one-line reason each.
   Read-only; learns via their own files. *(grounding: DevOps prompt guides.)*

Mission shape (all): read the file/log they point you at, or interview with ONE
small choice batch → draft IN CHAT with explicit "unknown — verify" marks → show
it → **propose saving the result as their first `data/` record**, in the right
place (see AI-RULES → "Knowledge-base documentation"): the config walkthrough or
security findings under `reference/`; the script under `tools/`; the diagnostic
checklist as a `runbooks/` entry (a fixed category, not a topic bucket) → write
only after they accept.
The quick win is the hook; the saved record is the flywheel seed.

## Where these lead (name only if they ask "then what?")

Starter wins open onto bigger goals — manual deploys → CI/CD, a documented
server inventory, a real runbook library, mapping a complex workflow out of one
person's head. Do NOT propose these first: they are projects, not first steps
(CI/CD especially — a brand-new user needs a 10-minute win, not a migration).

## What accumulates for them (your talking points, one line at a time)

Procedures stop living in one person's head; "how was this set up?" becomes a
lookup; documented runbooks become EXECUTABLE — the agent can run them on
request, with the worklog as the audit trail of every run.
