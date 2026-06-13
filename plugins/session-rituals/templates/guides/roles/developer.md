# Role playbook — developer

Read when the first-steps flow (or a goal proposal) involves someone who
writes or reviews code. Their daily reality: context scattered across repos,
PRs, and chat; the same questions re-answered; "why did we do it this way?"
lost to history. Material for YOU to localize and adapt — never quote verbatim.

## Candidate goals (offer 3-4, their wording, free text allowed)

- "Keep a decision trail for <project> — why we chose what we chose"
- "Get a codebase I inherited mapped so I can work on it confidently"
- "Standardize the team's repeating dev chores (setup, release, review)"
- "Track my own work so handovers and standups write themselves"

## Interview items (ask as CHOICES; a repo path/URL beats any answer)

Where does the code live (path/URL — may just drag the folder in) · solo or
team · what slows them down most (finding context / repeated setup / reviews /
releases) · is there an existing README/wiki worth reading first.

## First missions (~10 min each — pick the one matching the chosen goal)

1. **Codebase map** (inherited-code goal). Take the repo path and explore it
   YOURSELF (structure, entry points, key flows, test layout); draft the map
   IN CHAT with explicit "uncertain — verify" marks, and let them correct it —
   their correction round IS the onboarding. Then propose saving it (e.g.
   `data/<project>/codebase-map.md`) and write the file only after they accept.
2. **Decision log seed** (decision-trail goal). Interview for the 2-3 biggest
   recent technical decisions (choices given: framework / architecture /
   tooling / process) and write each as a proper decision-log entry (context,
   options, why). Show how the next "why did we…?" becomes a lookup.
3. **Chore runbook** (repeating-chores goal). Pick their most-hated repeating
   task (options: env setup / release steps / review checklist / dependency
   updates), distill it into a runbook with numbered steps + verification,
   then note: "from now on '<do the X chore>' is a one-liner."

## Folder suggestion (byproduct of the first artifact, 2-3 max)

`data/<project>/` for the map · `data/runbooks/` once a chore lands · the
decision log is already there (`data/decision-log/`).

## What accumulates for them (your talking points, one line at a time)

Worklogs make standups and handovers reconstructible; the decision log answers
"why is it like this?" months later; mapped-once codebases stay mapped — the
next session starts from the map, not from zero.
