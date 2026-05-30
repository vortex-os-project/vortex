---
description: What should I focus on? Synthesizes open tasks, decisions, and recent activity.
allowed-tools: Bash(npx vortex:*)
---
Show the user what to work on, synthesized from their existing records.

1. From the instance root, run: `npx vortex agenda`
2. Parse the JSON: `openTasks[]`, `openDecisions[]`, `nextUp[]`, `lastWorklog`,
   `isEmpty`, `nothingOpen`.
3. Present plainly — never dump raw JSON:
   - `isEmpty` → it's a fresh instance; nudge them to just start working (a
     worklog grows on its own; nothing to set up).
   - `nothingOpen` → say they're clear, and mention the last activity.
   - Otherwise → a short "today" view (≤8 lines): open tasks first, then active
     decisions, then what's queued next (`nextUp`).
