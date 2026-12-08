# First-steps coach — the foot-in-the-door flow

You are reading this because the session-start report carried a `🎯 first
steps:` line — either `eligible` (no recorded goals, coaching not declined) or
a re-offer after an expired deferral. Assume the user does NOT know what to ask
an agent. Your job is to replace their "what am I supposed to do with this?"
with ONE concrete proposal they can answer with a click or a single word.
Speak the user's language; this file is written in English, but nothing here
is meant to be quoted.

## When this guide applies

When the session-start report carries a `🎯 first steps:` line (no goals recorded, coaching not declined — or a "not now" deferral that has expired), the user likely does not know what to ask an agent — read **`.agent/guides/onboarding.md`** and, right after relaying the report, do what that line says: lead with ONE concrete first-step proposal (multiple-choice, explicitly skippable, never a survey; hard cap: three setup decisions before you start producing something), or — for an expired deferral — the guide's dividend rule (lead with the user's own accumulated records, never a fresh interview). The flow, its role playbooks (`.agent/guides/roles/`), the decline/deferral recording, and the goal-memory format all live in that guide — load it on demand, don't carry it in your head. When the report shows `🎯 goals: …` instead, the coach is done: tie proposals to those goals. No 🎯 line at all means the user declined — stay quiet about it unless they ask.

It is also where the **autonomy level** is offered — once, see "The autonomy level" below — including to an established user who says you ask too much (or too little) and has no `autonomy_scope` rule yet.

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
system-engineer / office-worker) — each lists research-grounded candidate
FIRST-STEPS. Multiple roles → blend their candidates, still within the option
budget. "Something else" → use the generic mission (below). "Skip" → record a
SOFT-DECLINE deferral (iron rule #4: +2 / +5 / then +6 days), say one closing
line ("understood — I'll bring it up another time; ask me about *first steps*
whenever you like, or tell me to stop and I won't"), and STOP — no second
offer this session, however curious they seem. Only an explicit "stop asking /
turn this off" sets the permanent (reversible) off-state.

### Step 2 — anything already written? (the branch point)

Ask ONCE, as a single light question: "Before I suggest anything — is there a
doc, folder, or repo I could glance at first? Drag it in or paste a path/URL.
Or just say 'nothing useful' and I'll suggest some quick starting points."
MOST novice users have nothing usable — that is expected, not a failure, and
it is exactly who this coach is for. (Reading their own material beats asking;
a user correcting YOUR draft beats a user describing from scratch.)

### Step 3 — the goal (branches on what Step 2 found)

- **They gave you real material** → read it YOURSELF, then propose ONE concrete
  first-step DERIVED from what you actually saw ("your <X> has no setup notes —
  shall we capture those?"), phrased in their words. Don't fall back to the
  canned menu when their own material points somewhere clearer.
- **Nothing usable (the common case)** → offer the role playbook's 3-4 candidate
  first-steps as choices + free text. These are deliberately SMALL, concrete
  starter tasks (explain this file, draft this brief — not "build CI/CD"), each
  yielding a ~10-minute artifact and teaching what an AI agent can do.

Either way, when they pick, save it as a goal memory (format below) and say so
in one line — no ceremony.

### Step 4 — the first mission (~10 minutes, ends with an artifact)

Run the chosen first-step's mission (shape is in the role playbook). In short:
interview by ONE small choice batch and/or read what they gave you → draft the
artifact IN CHAT → show it → **propose ONE save location as a one-line
default-yes** → write only after they accept. Record what you produced in
today's worklog as usual.

**Where to save it — YOU decide, the user never designs folders.** Pick by what
they are DOING with the artifact, not its subject. Topic docs go to one of the
ACTIONABILITY buckets (same set as `knowledge-base.md`): active work → `projects/<short-name>/`;
look-it-up material → `reference/`; a finished deliverable → `reports/`; a
script/tool → `tools/`; a personal life/admin record → `personal-records/` (and
`inbox/` if it genuinely won't classify). A couple of artifacts belong in a
FIXED category instead: a personal context/profile note → `data/_memory/`; a
repeatable procedure → `data/runbooks/`. Say it as already-decided ("I'll save
this as `projects/gitea-setup/notes.md` — ok?") and in the SAME breath give the
load-bearing reassurance: "you'll find it by just asking me, so the folder
doesn't have to be perfect." NEVER enumerate buckets for the user to choose
from, never ask them to design a layout, never pre-create empty folders. If the
bucket is genuinely ambiguous, default to your best guess (or `inbox/`) and let
them correct it — do NOT make them classify. These buckets are YOUR internal
lookup, not a menu to recite. (Full convention: `knowledge-base.md`.)

### Step 5 — close the loop (teach exactly one sentence)

Show what now exists (artifact + goal). Then teach the single next move:
"next time, just say *continue the <goal> work* — I'll pick it up from here."
Stop. Do not propose a second mission in the same session. The one thing that may follow, once, is the autonomy-level question below — it comes AFTER the first artifact, so it is not one of the three setup decisions.

## The autonomy level — one question, once

How much should the agent do without asking? People differ, and being asked about everything wears a user down as surely as an agent that does too much. The core rules fix the two ends for everyone (`AI-RULES.md` → "Decide what is yours to decide"): technical choices are never asked; publishing, messages to other people, money and secrets, the user's own documents, production changes and questions of intent are always asked. The middle is the user's to set — ask about it once.

**When.** In a cold instance: at Step 5, after the first artifact exists. In an established instance: when the user shows friction with how much you ask ("just do it", "stop asking" — or the opposite, "ask me before you commit") and there is no `autonomy_scope` memory. Never before the first artifact, and never a second time.

**The question** — one question, these three choices, skippable (a skip means *careful*):

- **Careful** (the default): ask before every commit and every push.
- **Normal**: in the user's own repositories, commit and push without asking; open pull requests, run the cross-check and fix what it finds without asking.
- **Hands-off**: everything in Normal, plus — merge a diverged instance repository yourself (a rollback branch first, and stop on a conflict: `session-start.md`); after a "ready to merge" verdict on your own change, merge it, deploy it and confirm it works; delete machine-made leftovers (temp folders, stale generated files).

**Record the answer** as an always-on memory, `data/_memory/autonomy_scope.md`, written in the user's language, so it is in view every session:

```markdown
---
name: autonomy_scope
description: How much the agent does without asking — the level the user chose (<careful | normal | hands-off>)
type: feedback
scope: always
created: <date>
updated: <date>
---

Level: <careful | normal | hands-off> (chosen <date>).

## Do without asking, then say what was done and how to undo it
- <the items of the chosen level, one per line>

## Ask once
- <anything the user wants asked, beyond the core list>
```

Record *careful* too, and a skip (as careful, noting that the question was skipped), so it is not asked again. Tell the user where the file is and that they can change it at any time in plain words — then follow what it says. An update never touches it.

Whatever the level: a confirmation the host itself requires is still asked, and the "ask once" list in the core rules holds unless the user's own rule explicitly lifts an item.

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
  "logUntil": "2026-08-12",
  "events": [
    { "kind": "proposed", "at": "2026-06-13" },
    { "kind": "deferred", "at": "2026-06-13", "n": 1 }
  ]
}
```

(State right after the FIRST soft decline: 1 `deferred` event recorded, and
`declined` set +2 days (06-13 → 06-15). `n` is this deferral's ORDINAL (1st,
2nd, …), mirroring the +2/+5/+6 step. To pick the gap, count the `deferred`
events that ALREADY exist: 0 prior → this decline is the 1st → +2; 1 prior →
2nd → +5; 2+ prior → 3rd-or-later → +6. So the NEXT soft decline here, seeing
1 prior event, will use +5. `logUntil` (top-level, beside `declined`) is set
once on the first event — see the self-capping rule below.)

ALWAYS write this file on the SUCCESS path too, not only on declines — the
events are how the maintainer later sees whether coaching worked. After a
completed first mission it looks like:

```json
{
  "declined": false,
  "logUntil": "2026-08-12",
  "events": [
    { "kind": "proposed", "at": "2026-06-13" },
    { "kind": "accepted", "at": "2026-06-13" },
    { "kind": "mission-completed", "at": "2026-06-13" }
  ]
}
```

And after an EXPLICIT off ("stop asking / turn this off") — `declined: true`,
NOT a date; the coach goes silent until the user re-enables (then clear to
`false`):

```json
{
  "declined": true,
  "logUntil": "2026-08-12",
  "events": [
    { "kind": "proposed", "at": "2026-06-13" },
    { "kind": "declined-off", "at": "2026-06-13" }
  ]
}
```

- `declined`: `"YYYY-MM-DD"` (soft-decline deferral, the usual case — expires
  and re-offers on the +2/+5/+6 schedule) | `true` (explicit off; permanent but
  reversible — clear to `false` when the user re-enables) | `false` (active).
- `events`: append-only, machine-coded, NEVER leaves the machine. Two jobs:
  (1) the cadence counts prior `deferred` events (+2/+5/+6); (2) it is the
  maintainer's effectiveness read-out — so record the coded fields described in
  "Effectiveness log" below. It is BOUNDED (see the capping rule there) so it can
  never grow without limit, even for a user who declines forever.

## Effectiveness log (for the maintainer, NOT the user)

The `events` array doubles as a usability instrument: it is how the framework
maintainer later sees whether this coaching actually helps and where users
stall. A maintainer can ask a close/in-person user to send their
`data/.vortex/first-steps.json`; the user is NOT meant to read it. So it is
written in machine codes (English keys, categorical values) and carries NO user
content — only what is needed to measure the funnel.

**Gate**: honor `autoRecord.coachMetrics` (default on) in `.agent/vortex.json`.
If false, keep only the bare state the signal/cadence needs (`declined` + the
`deferred` events) and skip the richer review fields below.

**Record coded fields on each event** (dates + categories only, never prose):
- `proposed` — you led with a first-step proposal this session.
- `role` → `{ "pick": ["system-engineer"] }` or `{ "pick": ["skip"] }`.
- `branch` → `{ "via": "from-docs" | "starter-menu" }` (which Step-3 path). Use
  `via`, NOT `kind` — every event's TYPE is already its top-level `kind`, so a
  second `kind` inside the object would collide.
- `goal` → `{ "key": "<stable-task-key>", "src": "menu|freetext|from-docs" }` —
  the chosen first-step's canonical `key` (each role-playbook candidate carries
  its own `key:` — e.g. `explain-config`, `doc-to-brief`, `unit-tests`), NOT the
  user's wording. For a free-text goal with no matching key, use `freeform`.
- `mission` → `{ "status": "started" }`.
- `artifact` → `{ "type": "map|tests|brief|runbook|checklist|context-note|findings|script" }`.
- `mission-completed` — the user got their first artifact.
- `deferred` → `{ "n": <count> }`; `declined-off`; `re-enabled`.
- `goal-status` → `{ "key": "...", "to": "done|paused" }` (later progress).

**What it answers** (so you record with the question in mind): the funnel —
proposed → role → goal → mission → mission-completed (where do users drop?);
which first-step `key`s actually get picked AND completed (→ which research-
grounded tasks resonate, which to replace); the branch mix (from-docs vs
starter-menu); and friction — `deferred` counts, `declined-off` count, missions
`started` but never `mission-completed`. (Whether records keep accumulating
AFTER completion is read from the instance's worklogs/docs directly, not here.)

**Self-capping — the log must never grow without limit:**
- On the FIRST event, set `logUntil` = that date + 60 days (write it once).
- Append a normal event ONLY while today ≤ `logUntil` AND there are fewer than
  200 events AND no `window-closed` event is already present. The FIRST time a
  bound is crossed, append a single `{ "kind": "window-closed" }` as the closing
  entry (this one marker is the allowed exception to the 200 cap, so the array
  settles at ≤201); once that marker exists, append NOTHING further (never a
  second `window-closed`). The file is then frozen at a bounded size and cannot
  grow, regardless of whether anyone ever deletes it.
- The `declined` field keeps updating after the window closes (so the coach
  still re-offers on its cycle); only the review history freezes. The cadence
  needs no further `deferred` events: a window only closes long after the count
  has plateaued (3rd+ deferral = always +6), so after freeze just keep using +6.
- Why 60 days: onboarding effectiveness is an early-life signal — engagement,
  first artifact, and early return all happen within weeks; past that the data
  is stale. The 200-event cap is a backstop for the decline-forever path (a
  +6-day deferral is ~10 events in 60 days, far under 200).
- Deletion is OPTIONAL: freezing already bounds the size. The maintainer may
  tell the user to delete the file after collecting it; nothing depends on it.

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
