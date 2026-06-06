---
description: Leave a clean hand-off in today's worklog so the next session resumes where this one stops — a `## 다음 작업` / `## Next` section with concrete next steps, current state, and pointers.
allowed-tools: Bash(npx vortex:*), Bash(git add:*), Bash(git commit:*), Read, Edit, Write, Glob
---
Capture a hand-off into today's worklog so the NEXT session — a fresh, empty context window — can resume exactly where this one stops, instead of re-deriving everything. Use this at wind-down, or whenever the user says "hand off / wrap up so I can resume / 이어가게 정리 / 인수인계". (This is also a default behavior on those phrases — the command just makes it explicit.)

INVARIANTS (never break):
- **Append-only.** Add — or update — a hand-off SECTION; never rewrite or reorder the rest of the worklog. Today's `## 다음 작업` section is the one living block you may keep editing.
- **Real, not padding.** Write what genuinely remains and how to resume. If nothing is pending, say so plainly rather than inventing tasks.
- **Commit is offered; push stays explicit.** Offer to commit the hand-off for durability; push only if the user asks.

## 1. Find or create today's worklog
- One worklog per topic/session is fine and encouraged — a distinct piece of work can take its own `data/worklog/<YYYY>/<MM>/<YYYY-MM-DD>-<keyword>.md`.
- To append to today's existing worklog, `npx vortex log "다음 작업"` scaffolds an empty `## 다음 작업` section. It errors if today has no worklog yet — then create the file first (with worklog frontmatter), or run `npx vortex init` once on a brand-new instance.
- Position doesn't matter: the start-of-session report finds the section by its heading, in any of the day's worklogs.

## 2. Fill the hand-off section
In the `## 다음 작업` (or `## Next`) section, write, in this order:
1. **Next steps — concrete, as unchecked `- [ ]` items, first.** Each one a single action the next session can pick up directly. (Completed steps belong checked off as `- [x]` — the start report skips those, surfacing only what's left.)
2. **Current state** — what's done vs in progress, and any decision already made.
3. **Pointers to resume from** — the files, commit hashes, and decision-log entries the next session will need.

## 3. Make it durable
Briefly confirm what you captured, then offer to commit it (and, only if the user asks, push) so the hand-off survives into the next session — and across machines, if the instance syncs.
