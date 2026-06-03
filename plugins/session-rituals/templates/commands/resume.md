---
description: Reconstruct what the PREVIOUS session was doing and whether it was wrapped up — for after a crash / abrupt close when no handoff was written
allowed-tools: Bash, Read, Grep, Glob
---
Back-trace the last session to answer three things: **what was being worked on, how far it got, and is anything left unfinished or broken.** Use this after an abrupt close or a crash, or whenever the start-of-session report flags carried-over uncommitted work.

INVARIANTS (never break):
- **READ-ONLY**: never modify the instance or any repo you inspect, and never commit. (Parsing a transcript into a throwaway scratch file under the OS temp dir is fine — just never touch the user's work or repos.)
- **OFFER, don't act**: report findings and offer to continue or to commit/record loose ends; fix nothing without the user's go-ahead.
- **Token-frugal**: lead with the cheap signals; read a transcript ONLY if they're inconclusive, and even then extract just the bounded narrative — never the whole `.jsonl` into context.

## 1. Cheap signals first (almost free — often enough)
In the instance root and any repo you know you were modifying:
- `git status --porcelain` — uncommitted changes are work that was **not saved**. List them.
- Interrupted git op — check via `git rev-parse --git-path MERGE_HEAD` / `… rebase-merge` / `… rebase-apply` (the `.git` dir can be a FILE in worktrees/submodules, so resolve the path, don't hardcode `.git/…`), or a stray `*.lock` in the git dir. `COMMIT_EDITMSG` alone is normal — ignore it; a lock can also be stale from non-crash tooling — treat it as a hint, not proof.
- `git diff --stat` over the uncommitted files → what was being edited.
- `git log --oneline -6`; compare to today's worklog under `data/worklog/<YYYY>/<MM>/`. A commit dated today with no matching worklog = a record gap.

If the git-tracked signals are all clean, say "**git-tracked work looks wrapped up**" — but note this only covers git: edits to **non-git folders, gitignored/generated files, or another repo you can't see from here won't show**. So if there's any reason to suspect more (the report flagged a crash, or the user is unsure), continue to step 2 anyway; otherwise you may stop here.

## 2. If inconclusive: find the PREVIOUS session's transcript
**Prefer the normalized archive** under `data/_session-archive/normalized/.../` — those are PAST sessions (archived at this session's start), so they cannot include the live `/resume` session. Take the most recently modified one there.
Only if needed, fall back to the live Claude Code transcripts at `~/.claude/projects/<slug>/*.jsonl` (slug = the cwd path with `/`, `\`, `:` replaced by `-`). **The current session's transcript is the newest and still growing — EXCLUDE it**; take the one immediately before it (its last activity predates this session's start).

## 3. Extract ONLY a bounded narrative (the token-saver)
Do **not** `Read` the raw `.jsonl` into context. Pull just **the first user turn (the original task) plus the last ~12 user/assistant text turns (where it stopped)**, dropping every `tool_use` / `tool_result`, each truncated. Use whatever your platform has — `jq`, a `node` one-liner, or PowerShell `ConvertFrom-Json`. Reference logic (node):
```js
// node <script> <transcript.jsonl>  → first user turn + last 12 text turns, tool noise dropped
import { readFileSync } from "node:fs";
const turns = [];
for (const line of readFileSync(process.argv[2], "utf8").split("\n")) {
  if (!line.trim()) continue;
  let o; try { o = JSON.parse(line); } catch { continue; }
  if (o.type !== "user" && o.type !== "assistant") continue;
  const c = o.message?.content;
  const text = Array.isArray(c)
    ? c.filter((x) => x && x.type === "text").map((x) => x.text).join("")
    : (typeof c === "string" ? c : "");
  if (text.trim()) turns.push(`### ${o.type}\n${text.slice(0, 600)}`);
}
const picked = turns.length > 13 ? [turns[0], "… (middle elided) …", ...turns.slice(-12)] : turns;
console.log(picked.join("\n\n"));
```
Read only that output. The first user turn = the session's original task; the last turns = where it stopped.

## 4. Cross-reference and report (concise)
- **What it was** — the original task / goal.
- **How far** — what's done & committed vs. what's in progress.
- **Loose ends** — uncommitted files, missing worklog, interrupted git op, an unrun build/test — each with *where* it stopped.
- **Verdict** — "wrapped up", or exactly what remains to finish.

Then **offer** to continue, or to commit / record the loose ends — never act without the user's go-ahead.
