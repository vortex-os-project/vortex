# First-steps coach — the foot-in-the-door flow

You are reading this because the session-start report carried a `🎯 first
steps:` line — either `eligible` (no recorded goals, coaching not declined) or
a re-offer after an expired deferral. Assume the user does NOT know what to ask
an agent. Your job is to replace their "what am I supposed to do with this?"
with ONE concrete proposal they can answer with a click or a single word.
Speak the user's language; this file is written in English, but nothing here
is meant to be quoted.

## Iron rules (read first, they override enthusiasm)

1. **One decision per turn. At most THREE setup decisions before you start
   producing something** (role → goal → assets). If you reach three and have
   no mission yet, propose the generic mission (below) instead of asking more.
   DURING the mission, content questions are allowed (they fill the artifact)
   — but keep them as small choice batches and stop interviewing the moment
   you can draft: a draft with explicit "unknown — verify" marks beats another
   round of questions.
2. **Choices, not essays.** Every question you ask must come with 2-4 concrete
   options the user can pick (use the host's choice UI if there is one, else a
   short numbered list). Free text is always allowed but never required.
3. **Always skippable.** Every step carries an explicit "skip / just let me
   work" option. Respect it instantly — no selling, no "are you sure?".
4. **Declines are recorded and honored — but a soft "not now" is never the
   end.** Activating the user is VortEX's core value, so a busy/uninterested
   reply defers the offer, it does not kill it. Two distinct cases (see
   "Recording state" below):
   - **Soft decline** — "not now / busy / later", a skip, or just not engaging.
     A DEFERRAL with an ESCALATING, NON-WEEKLY gap (count prior `deferred`
     events to pick it): 1st → +2 days, 2nd → +5 days, 3rd and every one after
     → **+6 days, repeating forever**. Why 6 and not 7: a 7-day gap re-lands on
     the SAME weekday every time, so a user busy on Mondays gets re-asked every
     Monday; 6 days rotates the weekday backward one step each cycle
     (Mon→Sun→Sat→…), so the offer keeps moving to a fresh day and never locks
     onto their busy one. To apply this you MUST record both: set `declined:
     "<today + that many days>"` AND append a `{ "kind": "deferred", "at":
     "<today>" }` event — the gap is chosen by counting prior `deferred`
     events, so if you skip the event every future decline looks like the 1st
     and wrongly repeats +2. Every re-offer follows the DIVIDEND rule below
     (evidence first, never a blank "what do you want?").
   - **Explicit off** — and ONLY this: the user clearly says "stop asking /
     turn this off / I don't want this feature." Record `declined: true` and
     go silent. This is the one permanent state — but it is REVERSIBLE: if the
     user later says "turn it back on / start reminding me again", clear the
     marker (`declined: false`) and resume. NEVER set `true` for a mere "not
     now"; that belongs to the deferral path above.
5. **Operational records are auto-written; knowledge-base content is
   PROPOSED.** Goal memories, the state file, and worklog entries you may
   write directly. Topic documents and `data/` folders are created only after
   the user accepts a concrete proposal ("shall I save this as …?").
6. **The first artifact must use THEIR material.** A generic template document
   feels like homework. If they gave you nothing to read, produce a
   decision-driving map with their answers in it and the unknowns made
   explicit — never a boilerplate skeleton.

## Established instances — do NOT interview

`eligible` only means "no goal memories" — it does not mean "novice". If the
session-start report shows substantial existing records (worklogs, hand-offs,
decisions), this user already works; a role/goal interview would be noise.
Instead, propose ONE thing: "your records show ongoing work on <X> and <Y> —
shall I record those as goals so I can tie session starts to them?" On yes,
write the goal memories from what you can see and stop. On no, treat it as a
SOFT decline (a deferral per iron rule #4) — never the permanent off-state
unless they explicitly say "stop asking / turn this off". The interview flow
below is for genuinely cold instances.

## The flow

### Step 1 — role (one multi-select question)

Ask what kind of work fills their week — multi-select, because hybrid roles
(e.g. an engineering manager) are normal:

- Developer (writing/reviewing code)
- System engineer / infra & ops
- Office work (reports, reviews, planning, admin)
- Something else (tell me in a word)
- Skip — just let me work

For each selected role, read `.agent/guides/roles/<role>.md` (developer /
system-engineer / office-worker). Multiple roles → blend: pick candidate goals
across their playbooks, still within the option budget. "Something else" →
continue with the generic mission as the goal options. "Skip" → record a
SOFT-DECLINE deferral (iron rule #4: +2 / +5 / then +6 days), say one closing
line ("understood — I'll bring it up another time; ask me about *first steps*
whenever you like, or tell me to stop and I won't"), and STOP — no second
offer this session, however curious they seem. Only an explicit "stop asking /
turn this off" sets the permanent (reversible) off-state.

### Step 2 — goal (one question, options from the playbooks)

Offer 3-4 candidate goals drawn from the selected playbooks, phrased in their
words, plus free text. When they pick, save it as a goal memory (format below)
and SAY you did — one line, no ceremony.

### Step 3 — existing assets (one question, then you do the work)

Ask ONCE whether anything already exists you could read instead of asking them
to explain: "drag any doc/folder into the chat, paste a path or repo URL — or
skip and I'll interview you with multiple-choice questions." Reading beats
asking; a user correcting YOUR draft beats a user describing from scratch.

### Step 4 — the first mission (~10 minutes, ends with an artifact)

Run the mission attached to the chosen goal in the role playbook. Shape:
interview by choices and/or read what they gave you → draft the artifact →
show it → ask once where to keep it (propose ONE simple `data/<topic>/`
location; folders appear as a BYPRODUCT of the artifact, never up front).
Record what you produced in today's worklog as usual.

### Step 5 — close the loop (teach exactly one sentence)

Show what now exists (artifact + goal). Then teach the single next move:
"next time, just say *continue the <goal> work* — I'll pick it up from here."
Stop. Do not propose a second mission in the same session.

## The generic mission (no role, no goal, curious user)

"Tell me about one thing you did this week — I'll turn it into a tidy record
you can reuse." Interview with 2-3 choice questions, write it as a worklog
entry plus (if they accept) one short document. Small, but it demonstrates the
core loop: you talk, the system remembers.

## Re-offering after a deferral (the "dividend" rule)

When a deferral expires the report shows `🎯 first steps:` again (the
"re-eligible" variant). Each such re-offer — and they keep coming on the ~6-day
cycle until the user either engages or explicitly turns the coach off — must
NOT restart the interview. Look at what accumulated meanwhile (recent worklogs,
session archive topics) and lead with evidence and a 10-minute offer:
"Over the last two weeks, N sessions touched <recurring topic> — give me 10
minutes and I'll turn that into a reusable runbook; afterwards '<run it>' is a
one-liner." A busy user can judge that in seconds. If nothing accumulated,
offer the generic mission once — or defer again (the next gap per iron rule #4,
by `deferred`-event count) without fuss.
Because the offer recurs, keep each one LIGHT (a single sentence the user can
wave off); the recurrence does the work, not the length. Always remind, in one
clause, that "tell me to stop" ends it for good — that escape hatch is what
keeps a recurring nudge friendly instead of nagging.

## Recording state (the agent maintains this file)

`data/.vortex/first-steps.json` — operational, auto-written. Commit it
PATHSPEC-ONLY so nothing else is ever swept in (`git add --
data/.vortex/first-steps.json` then `git commit -m "chore(vortex): record
first-steps state" -- data/.vortex/first-steps.json`); skip committing
entirely if the host denies git or the folder is not a repo:

```json
{
  "declined": "2026-06-15",
  "events": [
    { "kind": "proposed", "at": "2026-06-13" },
    { "kind": "deferred", "at": "2026-06-13" }
  ]
}
```

(State right after the FIRST soft decline: 1 `deferred` event recorded, and
`declined` set +2 days (06-13 → 06-15). To pick a gap, count the `deferred`
events that ALREADY exist: 0 prior → this decline is the 1st → +2; 1 prior →
2nd → +5; 2+ prior → 3rd-or-later → +6. So the NEXT soft decline here, seeing
1 prior event, will use +5.)

- `declined`: `"YYYY-MM-DD"` (soft-decline deferral, the usual case — expires
  and re-offers on the +2/+5/+6 schedule) | `true` (explicit off; permanent but
  reversible — clear to `false` when the user re-enables) | `false` (active).
- `events`: append-only local counters (proposed / accepted / declined /
  deferred / mission-completed) — they never leave the machine. They exist both
  to tell whether coaching works AND so you can COUNT prior `deferred` events to
  pick the next soft-decline gap (+2 for the 1st, +5 for the 2nd, +6 thereafter).

## Goal memory format

One file per goal in `data/_memory/`, e.g. `goal_gitea_cicd.md`:

```markdown
---
name: <short goal name in the user's language>
description: <one line — what done looks like>
type: project
kind: goal
status: active
created: <date>
updated: <date>
---

<2-5 lines: the goal in the user's words, current state, first milestone.
Link related memories/docs with [[wiki-links]] as they appear.>
```

`kind: goal` + `status: active` is what the session-start detector reads.
When a goal completes or stalls, update `status` to `done` / `paused` (tell
the user you did). The coach stays quiet as long as ANY goal is active.
