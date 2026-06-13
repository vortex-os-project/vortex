---
description: Leave a clean hand-off so the next session resumes where this one stops — one file per session under `data/_handoff/`, with concrete next steps, current state, and pointers.
allowed-tools: Bash(npx vortex:*), Bash(git add:*), Bash(git commit:*), Read, Edit, Write, Glob
---
Capture a hand-off so the NEXT session — a fresh, empty context window — can resume exactly where this one stops, instead of re-deriving everything. Use this at wind-down, or whenever the user says "hand off / wrap up so I can resume / 이어가게 정리 / 인수인계". (This is also a default behavior on those phrases — the command just makes it explicit.)

A hand-off is a **forward-looking baton**, kept SEPARATE from the worklog (the permanent, backward-looking "what happened" record). It lives in `data/_handoff/`, one file per session, and is disposable: old ones are swept to `_handoff/_archive/` automatically at session start, so you don't tidy them by hand — the one exception is deliberately archiving a PRIOR session's hand-off once ALL its items are verifiably complete (see AI-RULES.md → "Session hand-off").

INVARIANTS (never break):
- **One file per SESSION, covering everything you touched.** A single session that worked on topic A, then B, then back to A writes ONE hand-off with all of it — do NOT split per topic, and do NOT create a "hand-off" worklog file.
- **The baton points forward; the narrative stays in the worklog.** Put next steps + how-to-resume here; the "what/why we did" story belongs in the worklog. (So discarding an old hand-off never loses anything — the durable record is the worklog, and git keeps old hand-offs anyway.)
- **No carry-forward.** Don't copy another session's pending items into yours. Concurrent sessions each leave their own hand-off — multiple active ones are NORMAL; the start report surfaces them all.
- **Real, not padding.** Write what genuinely remains. If nothing is pending, say so plainly rather than inventing tasks.
- **Commit is offered; push stays explicit.** Offer to commit the hand-off for durability; push only if the user asks.

## 1. Create the hand-off file
Run `npx vortex handoff "<short title>"` — it creates `data/_handoff/<YYYY-MM-DD_HHMM>.md` (a `-2` suffix is added automatically only if another session wrote one in the same minute, so nothing is ever clobbered) and prints the path. Fill THAT file; don't hand-name it.

## 2. Fill the hand-off
The skeleton has three sections — fill them in this order:
1. **`## 다음 작업` — concrete next steps, as unchecked `- [ ]` items, first.** Each one a single action the next session can pick up directly. The start report surfaces these as the "resume from here" pointer. Long-lived TODOs that outlive one session belong as `- [ ]` tasks in the worklog, not carried forward here.
2. **`## 현재 상태`** — what's done vs in progress across everything this session touched, and any decision already made.
3. **`## 이어받을 포인터`** — the files, commit hashes, and decision-log entries the next session will need.

## 3. Make it durable
Briefly confirm what you captured, then offer to commit it (and, only if the user asks, push) so the hand-off survives into the next session — and across machines, if the instance syncs.
