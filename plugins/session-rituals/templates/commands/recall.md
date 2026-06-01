---
description: Semantic search over your memories and past conversations
argument-hint: <what to recall>
allowed-tools: Bash(npx vortex:*)
---
The user wants to recall earlier work: **$ARGUMENTS**

1. From the instance root, run: `npx vortex recall "$ARGUMENTS" --k 5`
2. Parse the JSON it prints. Each entry in `hits[]` has a name/title, `source`
   (`memory` or `session-archive`), `score`, a date, and an `excerpt`.
3. Present the result plainly — never dump raw JSON:
   - No hits → say nothing matched and suggest rephrasing.
   - One strong hit → a single sentence ("you did **<name>** on <date> — reuse it?").
   - Several → a short ranked list (≤5): name — date — one line on why it matches.

Keep it brief; this is a lookup, not a report.

**First-time setup (once per instance).** Recall uses a local search model that
downloads **once (~470 MB)**. If it has not been set up here yet (no
`data/_indexes/memory.sqlite`), ask before running — in plain words, no jargon —
e.g. *"지난 대화를 나중에 검색할 수 있게 준비할까요? 처음 한 번만 약 470MB를
내려받고, 그다음부터는 자동입니다."* — and run the command only if the user
agrees. After that one setup, new conversations are indexed automatically at each
session start, so later recalls — and the ambient "did we discuss this before?"
lookups — just work, with no further prompt or download.
