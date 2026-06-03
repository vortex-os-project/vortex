---
description: Keyword + semantic (hybrid) search over your memories and past conversations
argument-hint: <what to recall>
allowed-tools: Bash(npx vortex:*)
---
The user wants to recall earlier work: **$ARGUMENTS**

1. Pick the search mode from what the user is after:
   - exact terms, an error code, a file name, an identifier, or a literal they quoted → `--mode keyword`
   - a concept, a topic, or "something like X" / "did we discuss …" → `--mode semantic`
   - unsure, or both apply → omit `--mode` (hybrid is the default — runs both lanes and fuses them)
   Keyword matching wants a token of **3+ characters**; for a 1–2 character token prefer hybrid so the meaning-based lane can help.
2. From the instance root, run: `npx vortex recall "$ARGUMENTS" --k 5` (add `--mode keyword` or `--mode semantic` when one clearly fits).
3. Parse the JSON it prints. Each entry in `hits[]` has a name/title, `source`
   (`memory` or `session-archive`), `score`, a date, and an `excerpt` — and, on a
   hybrid or keyword run, `lanes` (which lane matched) and `fusedScore`.
4. Present the result plainly — never dump raw JSON:
   - No hits → say nothing matched and suggest rephrasing.
   - One strong hit → a single sentence ("you did **<name>** on <date> — reuse it?").
   - Several → a short ranked list (≤5): name — date — one line on why it matches.

Keep it brief; this is a lookup, not a report.

**First-time setup (once per instance).** Recall uses a local search model that
downloads **once (~470 MB)**. If it has not been set up here yet (no
`data/_indexes/memory.sqlite`), ask before running — in plain words, no jargon —
e.g. *"Want me to make your past conversations searchable later? It downloads a
local search model once (~470 MB), and after that it's automatic."* — and run the command only if the user
agrees. After that one setup, new conversations are indexed automatically at each
session start, so later recalls — and the ambient "did we discuss this before?"
lookups — just work, with no further prompt or download.
