# CLAUDE.md

This is the first file Claude Code reads when working in this VortEX instance.

## Shared rules (required — auto-loaded)

The rules shared by every agent in this instance live in `AI-RULES.md`, imported here so Claude Code loads it automatically at launch:

@AI-RULES.md

Your own always-on rules (the `scope: always` memories in `data/_memory`, gathered into one generated file) load the same way:

@data/_indexes/always-on.md

This `CLAUDE.md` holds only Claude Code-specific supplements; everything shared is in `AI-RULES.md` (above).

## Claude Code-specific config

- Dedicated dir: `.claude/`
- Shared dir: `.agent/`

`.claude/settings.json` and `.claude/commands/` are populated by `vortex init` — it wires the SessionStart / SessionEnd hooks (`npx --no-install vortex session-start` / `… session-end`) and installs the agent-mediated slash-commands.

## Reasoning effort

Claude Code exposes a reasoning/effort level you cannot read as a value. When `AI-RULES.md` → "Working style" calls for an effort change, recommend a *target* ("this looks like high-effort work — raise it if you're below that") rather than asserting the current setting. The user changes it on their side; it takes effect from the next turn, not the current one.

## Delegating to sub-agents (context economy)

This is the Claude Code mechanism behind `AI-RULES.md` → "Working style" → *delegate heavy, self-contained work*. The point is to spend the **sub-agent's** context on the heavy part and return only the conclusion, so the main thread stays lean across a long day.

- **Task / Agent tool — the usual first reach for self-contained work.** Spawn a sub-agent for one scoped, fully-specifiable job; it runs in its own context and only its final answer comes back. Use the **Explore** agent for "search across the repo and tell me the conclusion" (it reads excerpts, not whole files), and a **general-purpose** agent for a multi-step job you can spell out up front. Give it a precise spec + what "done" looks like and have it return its evidence; **verify what it returns** before building on it. (Not for fuzzy, judgment-heavy, or tightly-coupled work — see `AI-RULES.md` → "Working style".)
- **Several at once.** When jobs are independent, launch them in one message so they run in parallel (e.g. explore three subsystems at once), then synthesize on the main thread.
- **Custom agents (`.claude/agents/*.md`).** For a delegation you repeat, define a named specialist once and reuse it. Not installed by default — add when a pattern recurs.
- **Workflows (multi-agent orchestration).** For breadth one context can't hold — a broad review, an audit, a migration across many files. Token-heavy and fan-out-y, so **only when the user explicitly asks** for that scale; otherwise prefer a few Task agents.

Do **not** delegate the judgment — the main thread owns the plan, the decisions, and the final synthesis. Delegate the reading, the searching, the bulk generation; keep the deciding.

## Cross-check tool (per `AI-RULES.md` → "Cross-check significant decisions")

For the adversarial cross-check that `AI-RULES.md` calls for: use a **Task sub-agent with a clean context** (give it only the relevant facts + acceptance criteria) for a same-model check; if the **Codex CLI** is installed, `codex exec -C <repo> -s read-only` is a stronger **cross-model** check.

**The two reviewer kinds map onto these two tools** (per `AI-RULES.md` → the working loop, "one that reads, one that runs"). `codex exec -s read-only` is the **static** reviewer: it reads. A **Task sub-agent** is the **empirical** reviewer, because it has this host's tools — instruct it explicitly to *run* things (execute the test files, reproduce the behaviour with a temp harness, measure the platform assumption, count bytes) and to report the command and the measured result for each claim, so a claim without a run is visibly unsupported. On anything that matters, use both and merge the findings by grade; on a small change pick the one that fits (a platform/encoding/concurrency question → empirical; a contract/logic/cache-invalidation question → static). Give each reviewer a non-overlapping lane (e.g. the empirical one stays off the network while another agent owns the real end-to-end run) so their results stay independent.

**Pass source on stdin, not as an argument.** `codex exec` with tens of KB of source in the prompt argument dies with "Argument list too long" and wastes a round. Pipe the source or diff in (`cat bundle.txt | codex exec … '<instructions>'`) and keep the argument to the instructions. Bring back the graded findings with their reproductions and the verdict line — not the whole transcript — so the main thread can confirm, fix and track each finding across rounds (AI-RULES → *Run cross-checks as a bounded fix loop*); the main thread still decides and closes by verifying against the code/tests.

**Privacy note (cross-vendor) — tell the user BEFORE the first codex call, never after.** `codex exec` sends your code/diff to a SECOND vendor (OpenAI), so a "first time you used it" notice would already have leaked. So the FIRST time in an instance you are about to rely on codex, **PAUSE and inform the user first**, let them set their preference / decide, THEN proceed (skip the warning only on **Team/Enterprise/API** — training-exempt by default; this matters on **consumer** Free/Pro plans): (1) turn OFF OpenAI model-training (Settings → 데이터 제어 → "모델 개선을 위한 데이터 학습", or `chatgpt.com/codex/cloud/settings/data`), and (2) do NOT submit thumbs-up/down feedback on the responses — on BOTH OpenAI and Claude/Anthropic *consumer* tiers, feedback stores the whole conversation for training even with training off. You need not repeat the notice once they have been told (record it, e.g. a short memory), but raise it again for anything the user might consider especially private. When you shell out to `codex exec`: close stdin (`< /dev/null`) so it doesn't stall waiting for input, set your own timeout (the host's may not stop a runaway), and keep the reviewer read-only (`-s read-only`). On **Windows PowerShell** `< /dev/null` doesn't exist — pipe input instead (`git diff | codex exec …`, or `'' | codex exec …` for a non-diff review) to hand stdin an EOF, and pass the prompt as a **single-quoted here-string** (`@'…'@`, closing `'@` at column 0): a double-quoted prompt makes PowerShell treat the backtick as an escape character, so a prompt containing backticks (e.g. a backticked command name like `update --adopt`) fails to parse with an "invalid Unicode escape" error.

**Model & limit-fallback (per `AI-RULES.md` → "don't pin a model name").** Don't pass `-m <model>` — let `codex exec` use your Codex config's default model (`~/.codex/config.toml`, which you keep current via Codex's own model-migration notices) at `model_reasoning_effort = "high"`. **On a usage / rate limit, retry the check ONCE rather than skipping it:** prefer a lower-tier model at high effort via a Codex *profile*, so the volatile model name lives in Codex config (not in any rule) — `codex exec -p <fallback> -c model_reasoning_effort=high`, where you've created `~/.codex/<fallback>.config.toml` with `model = "<one tier down>"`; if you have no such profile, retry at one notch lower reasoning effort (`-c model_reasoning_effort=medium`) on the same model. Either way treat the fallback verdict as a **weaker** signal and close harder against the code/tests; if even that is blocked or Codex is unreachable, fall back to a clean-context Task sub-agent and say plainly the cross-*model* check was unavailable.

For the **security-review** lens (per `AI-RULES.md` → "Security-review code changes"): Claude Code ships a `/security-review` command that reviews the pending diff on the current branch — use it for the security pass. For a stronger or independent check, the same `codex exec -C <repo> -s read-only` (cross-model) or a clean-context Task sub-agent (give it only the diff + the threat surface) applies, prompted for the security classes rather than general correctness.
