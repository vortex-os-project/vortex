<!-- reviewed: 0.18.64 2026-12-18 #78 cli-dispatch.ts의 벡터화 잠금이 만들기 전에 링크를 거부하는 변경을 대조함. 설치와 사용 안내는 바뀌지 않음. -->
# VortEX

[![npm version](https://img.shields.io/npm/v/@vortex-os/base?label=%40vortex-os%2Fbase)](https://www.npmjs.com/package/@vortex-os/base)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js 22+](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org/)

```
 __   __       _   _____  __
 \ \ / ___ _ _| |_| __\ \/ /
  \ V / _ | '_|  _| _| >  <
   \_/\___|_|  \__|___/_/\_\
  Vortex absorbs context · EX executes it
```

> A work-memory and automation layer for AI coding agents.

**Website:** [vortex.dydan.ai](https://vortex.dydan.ai), a guided tour in English and Korean.

VortEX gives your coding agents (Claude Code, Codex CLI, Gemini CLI, Cursor) a shared, durable memory of your work: a daily worklog, a decision log, curated rules, hand-offs between sessions, a searchable archive of past conversations, and a self-improvement loop that records the agent's own repeated mistakes. Everything is plain Markdown in a folder you own, and every agent reads the same rules file (`AI-RULES.md`).

![A new session: the agent opens with a report of recent work, an open hand-off and the next step](./docs/images/session-start-example.svg)

*A new session in an example instance: the agent opens with what was done, what was left open, and one suggested next step. No commands needed.*

## What you get

- **A small core, guides on demand, many agents.** `AI-RULES.md` is the single source of truth: a core of under 16,000 characters — what applies on every turn, plus a table that says which guide under `.agent/guides/` to read in which situation. Each agent auto-loads a thin entry file (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursorrules`) that points back to it. Your own rules live beside it in `data/` (short ones as memories, longer procedures as user guides) and are never touched by an update.
- **Session rituals.** A session-start report (recent work, open hand-offs, warnings, update notices), automatic worklog timing, session hand-offs, a decision log, and `/agenda` and `/resume` for picking the thread back up.
- **Two-tier memory.** `scope: always` rules load every session; everything else stays a one-line index entry until it becomes relevant.
- **Conversation archive.** With `@vortex-os/memory-extended` installed, finished sessions are normalized into `data/_session-archive/` and can be searched later.
- **Failure ledger.** The agent records its own mistakes by root cause; recurring ones escalate from a note, to a mandatory check, to a proposed mechanical guard.
- **Human-readable first.** Automation is a helper, never a gatekeeper; you can always edit the Markdown directly.
- **Three-tier privacy.** `public` / `internal` / `personal` frontmatter controls what can leave your machine in reports and exports.

## Packages

| Package | What it adds |
|---|---|
| [`@vortex-os/base`](https://www.npmjs.com/package/@vortex-os/base) | The framework: `vortex` CLI, session hooks, slash commands, rule templates, local status dashboard. Everything else builds on it. |
| [`@vortex-os/memory-extended`](https://www.npmjs.com/package/@vortex-os/memory-extended) | Keyword + semantic recall over your memories and past conversations (`/recall`), with a local embedding model (about 470 MB, downloaded once in the background). |
| [`@vortex-os/ontos`](https://www.npmjs.com/package/@vortex-os/ontos) | A lightweight knowledge graph built from your records, used to answer "why did we decide X?" and to warn before a known failure repeats. |
| [`@vortex-os/computer-use`](https://www.npmjs.com/package/@vortex-os/computer-use) | Read-only screen perception and local speech as an MCP server (Windows first, macOS partial). No mouse or keyboard control. |
| [`@vortex-os/code-map`](https://www.npmjs.com/package/@vortex-os/code-map) | A multi-language code graph of your own repositories (symbols, callers, references, impact) in a local SQLite database. |

Add-ons are optional and independent; install only the ones you want. Each package's README on npm has the details.

## Install

Requires **Node.js 22 or newer**.

**Easiest: let your agent do it.** In a new, empty folder, open your coding agent and say, keeping the literal command: *"install `@vortex-os/base` and `@vortex-os/memory-extended`, then run `vortex init`."* (Before the rule files exist the agent has no VortEX context, so a paraphrase like "initialize vortex" can be misread as a generic project setup.) The agent installs the packages and runs `init`, which asks for your name and role. **Then restart the agent in that folder** so it loads the new rule files and session hooks.

**Manual:**

```bash
mkdir my-vortex && cd my-vortex
npm install @vortex-os/base @vortex-os/memory-extended   # memory-extended is optional
npx vortex init                                          # asks for name + role
#   or: npx vortex init --name "Alex" --role "engineer" --task "set up my work notes"
claude                                                   # or codex, gemini, cursor: start fresh in this folder
```

> **Windows PowerShell:** if `npm` fails with a script-execution / `UnauthorizedAccess` error, PowerShell's default policy is blocking npm's wrapper script. Use `npm.cmd install …`, run it in `cmd.exe`, or enable scripts once with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned -Force`.

`npx vortex init` is non-destructive (it skips existing files) and creates:

- the per-agent entry files `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, all pointing at `AI-RULES.md`, and the on-demand guides it routes to in `.agent/guides/`;
- the `data/` skeleton, a user-profile memory and today's first worklog;
- `.claude/settings.json` with the session hooks (`npx vortex session-start` / `session-end`) and a write guard, plus the slash commands in `.claude/commands/`;
- `.agent/vortex.json` (your settings) and a minimal `package.json`.

**Updating:** `npx vortex upgrade` updates `@vortex-os/base` and every installed `@vortex-os/*` add-on to their latest versions in one step — it backs up `package.json` and the lockfile, stops and restarts the dashboard, runs `npm audit fix` (never `--force`), applies the new templates, and restores everything if the install fails (`--dry-run` shows the plan). `npx vortex check-updates` only tells you whether a newer version exists and prints the command to run (pnpm, yarn and global installs get the manual form). `vortex update` alone refreshes framework-owned templates and is hash-guarded: a file you edited is never overwritten (the new version is parked next to it as `<file>.new`).

## Everyday commands

You rarely need to type any of these: the rules tell the agent to keep the worklog, record decisions and leave hand-offs on its own, and to run the CLI for you when you ask in plain words ("log this", "wrap up for today").

`vortex init` installs five slash commands into `.claude/commands/`:

```
/agenda             what to focus on: open tasks, pending decisions, recent thread
/handoff            leave a hand-off for the next session (one file per session)
/resume             after a crash: reconstruct what the previous session was doing
/curate             offer to save the current work as a document (writes only after you say yes)
/recall <query>     search memories and past conversations (needs memory-extended)
```

Everything else is the `vortex` CLI (`npx vortex --list` shows all of it):

```
npx vortex session-start            time, recent work, open hand-offs, warnings (the session hook runs it)
npx vortex log "<section-title>"    append a section to today's worklog
npx vortex decision <slug> <title>  new decision-log entry
npx vortex reindex [category]       regenerate _INDEX.md files
npx vortex check-rules              look for overlaps between your rules and the framework guides
npx vortex check-rules --candidate data/_memory/<name>.md < draft.md
                                    preview a new rule before saving it
npx vortex status | doctor          instance state / health check
npx vortex upgrade                  update base + all add-ons in one step (rollback on failure)
npx vortex update                   refresh framework templates (hash-guarded)
npx vortex global-setup             use VortEX from ANY folder (merges a pointer + hooks into ~/.claude)
npx vortex dashboard status         local read-only status dashboard on 127.0.0.1
npx vortex statusline install       status bar for Claude Code (context, rate limits, git)
npx vortex statusline install --codex
                                    the same footer for Codex CLI (user-wide, opt-in)
npx vortex source-map index|find    queryable symbol index of your own code (Node 22.5+)
```

## Your data

All content lives under `data/` in your instance folder:

| Folder | Answers |
|---|---|
| `worklog/` | What happened today? |
| `decision-log/` | Why did we choose X over Y? |
| `_memory/` | Which rules and facts must survive every session? |
| `_handoff/` | What should the next session pick up? |
| `runbooks/` | What is the procedure when X breaks? |
| `_failures/` | Which of the agent's mistakes keep recurring? |
| `_session-archive/` | What did we discuss before? |

VortEX never uploads `data/` on its own. (Network use is limited to the once-per-session update check against the npm registry, which you can turn off with `"updates": { "check": "off" }`, and one-time model downloads for the optional add-ons.) If you want to sync between machines, make the instance folder a git repository with a remote you control; `git push` stays manual unless you opt in to `sync.autoPush`.

## Secrets policy

By default **secrets are not tracked by git**: the `.gitignore` that `vortex init` writes excludes `data/secrets/` (and any `secrets/` or `credentials/` folder). `init` writes it only when the folder has no `.gitignore` yet; if you already had one, add these lines yourself and check with `git check-ignore -v data/secrets/<file>`.

Some people deliberately keep operating secrets in their instance repository, because their remote is a **private, self-hosted server they control** (for example a home Gitea) and they want the agent to remember everything in one place. VortEX supports that as an explicit opt-in:

1. In `.agent/vortex.json` set `"secrets": { "trackInGit": true }`.
2. In **your instance's** `.gitignore`, uncomment `!data/secrets/` and `!data/secrets/**`.

The session-start report then checks two things every session and warns when:

- files under `data/secrets/` are tracked while `trackInGit` is off (an accidental commit), or
- secrets are tracked and a git remote points at a public hosting service (github.com, gitlab.com, bitbucket.org, codeberg.org). Even a private repository there is the wrong place for them; GitHub's push protection may also block such pushes.

Never enable this for a repository hosted on a public service.

## Develop from source

See [`CONTRIBUTING.md`](./CONTRIBUTING.md): clone, `npm install`, `npm run build`, `npm test`. Design notes live in [`docs/`](./docs/) (`docs/STATUS.md` is the current overview; older documents are kept for history). Release notes are in [`CHANGELOG.md`](./CHANGELOG.md).

## Security

Please report vulnerabilities privately; see [`SECURITY.md`](./SECURITY.md).

## Name

- **Vortex**: a vortex that absorbs context and agents.
- **EX (Executable)**: an executable runtime, not a static document store.
- **EX (Extension / Ecosystem)**: an extensible set of add-ons.

## License

MIT, applied to base and every add-on. See [`LICENSE`](./LICENSE).
