---
description: Propose capturing the current work into a knowledge-base document (you decide, never auto-written)
allowed-tools: Bash(npx vortex:*)
---
Offer to capture the user's accumulated work on the CURRENT topic into a
document — only when it is genuinely worth keeping, and only with the user's
explicit yes.

INVARIANTS (never break these):
- NEVER auto-write. Always ask the user before writing anything.
- ASK before accept — a write happens only after the user says yes.
- DOCUMENTS only. No hub files, no `_*` / system directories
  (worklog, decision-log, runbooks, hubs, _memory, _templates, _proactive-curator).
- No whole-file replace. Only `create-file` (new file) or `append-section`
  (add a section to an EXISTING file). Never overwrite an existing file.
- ALWAYS go through the CLI validate/write path below — never write files yourself.

THROTTLE: propose at a TOPIC BOUNDARY when substantial work on ONE topic has
accumulated — not every turn. If the user waved off curation earlier this
session, drop it and stay silent.

Steps:
1. Decide continuation vs new. From the instance root run:
   `npx vortex curate-candidates`
   Parse `candidates[]` (each has `relpath`, `topic`, `tags`). If the current
   work matches an existing document's topic/tags → propose APPENDING to it
   (`append-section`). Otherwise → propose a NEW file (`create-file`).
2. Build the proposal payload (JSON):
   - create-file:    `{ "action":"create-file", "topic":"<1-3 words>",
                        "targetRelPath":"<data-relative FOLDER>",
                        "filename":"<slug>.md", "body":"<full document>" }`
   - append-section: `{ "action":"append-section", "topic":"<1-3 words>",
                        "targetRelPath":"<data-relative EXISTING file>",
                        "sectionHeader":"<heading>", "body":"<section text>" }`
3. (Optional) Dry-check it — writes nothing:
   `npx vortex curate-preview --payload '<json>'`
   If `previouslyDeclined` is true → the user already declined this exact
   proposal; do NOT re-propose it. Stay silent.
4. Ask the user ONCE, plainly:
   "Want me to capture this? **new doc** at `<path>`, or **append** to
   `<existing>`?" — one question, their call.
5. On YES:  `npx vortex curate-accept  --payload '<json>'`  (writes via the
   safe path; refuses to overwrite). Then tell them where it landed.
   On NO:   `npx vortex curate-decline --payload '<json>'`  (suppresses this
   proposal for 30 days). Then move on.

Keep it light. This is an offer, not a report — one short proposal, never a wall
of text, never a second ask if they declined.
