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

Keep it brief; this is a lookup, not a report. The first run may pause while the
local embedding model loads (one-time download).
