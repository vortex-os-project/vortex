# Contributing to VortEX

Thanks for your interest. This is a small project, so the process is light.

## Development setup

Requires Node.js 22 or newer (`code-map` and the source-map index need 22.5+ for the built-in sqlite).

```bash
git clone https://github.com/vortex-os-project/vortex.git
cd vortex
npm install
npm run build
npm test          # runs every workspace's scripts/verify.mjs
npm run typecheck
```

Repository layout:

- `core/`, `modules/*`, `plugins/session-rituals/` — workspaces. Most are bundled into `@vortex-os/base`; `memory-extended`, `ontos`, `computer-use` and `code-map` are published as separate add-ons.
- `_publish/` — the `@vortex-os/base` package (bundling, templates, release gates).
- `dashboard/` — the local status dashboard shipped with base.
- `docs/` — design notes. Some are historical; `docs/STATUS.md` is the current overview.

## Before you commit: the privacy guard

This repository is public, so nothing personal may land in a file, a commit message, or an author name. Install the local guard once:

```bash
node scripts/pii-guard.mjs --install-hooks
```

It wires three git hooks:

- `pre-commit` scans the added lines of your staged changes and your author identity,
- `commit-msg` scans the commit message,
- `pre-push` scans every outgoing commit's message and identity, then runs the release leak scan (`_publish/scripts/scan-leaks.mjs`).

Pull-request titles, descriptions and comments are just as public as the code, but no git hook sees them. Check them before posting:

```bash
node scripts/pii-guard.mjs --text pr-body.md   # then: gh pr create --body-file pr-body.md
```

Personal terms come from a local, gitignored `_publish/scripts/leak-denylist.json` (copy `leak-denylist.example.json` and fill in your own name, employer, internal domains and so on). Without it only the built-in secret patterns run.

Use neutral placeholders in tests and examples (`Alice`, `example.com`, `192.0.2.x`), never real people, companies or hosts.

### Optional: a meaning-based check

A word list only catches terms someone thought to add. The guard can also ask a language model whether text about to become public reveals private information *by meaning* — a real person's name, health or family matters, your employer and its internal affairs ("our staff still run the old version"), your schedule or whereabouts, private addresses and internal host names, credentials. Code, identifiers, generic technical discussion and the project's own public links are fine.

It is **off** unless you create the local, gitignored `_publish/scripts/pii-llm.json` (copy `pii-llm.example.json`); without it nothing is sent anywhere. The config lists providers that are tried in order — the first valid answer wins:

- `openai` — any OpenAI-compatible `/chat/completions` endpoint (`url`, `model`). The key comes from the environment variable named in `keyEnv`, or from `keyFile`, a file **outside** the repository (`~` is your home directory). A key written into the json itself is refused.
- `claude` — `claude -p` with no tools, no MCP servers, no settings and no slash commands; the text goes in on standard input.
- `codex` — `codex exec -s read-only`, text on standard input.

The text is sent to each provider that gets asked, so put the one you trust most first (a model you run yourself, for example). It runs only after the word-list check passes, so text with a known hit is never sent.

What it checks and what happens:

| Command | Checked | `block` | `flag` |
| --- | --- | --- | --- |
| `--text <file>` | the whole text | exit 1 | exit 3 — look before posting |
| `--msg <file>` (commit-msg hook) | the message, without the `commit -v` diff | commit refused | warning, commit goes ahead |
| `--range …` (pre-push hook) | outgoing commit messages and the lines they add to prose files — documentation extensions (`.md`, `.txt`, `.rst`, `.html`, …), files without an extension (`AUTHORS`) and anything under `.github/`; a merge commit contributes what it adds beyond git's own merge (conflict resolutions, hand edits) | push refused | warning, push goes ahead |
| `--staged` (pre-commit hook) | not checked — keeps commits fast; the push covers it | | |

`--range` also runs the word-list check over every line the outgoing commits add, so commits that skipped the pre-commit hook (cherry-pick, rebase, `git am`, `--no-verify`) are caught before anything is sent.

The model must answer with one JSON object, `{"id": "<random id>", "verdict": "ok" | "flag" | "block", "reasons": [...]}`, echoing a random id generated for that request; anything else (prose around it, a second object, a repeated key, the wrong id) counts as no answer. The text is framed between marker lines carrying that id and every line is numbered, and the model is told to treat it as data and to flag any attempt to steer the review. The model's own wording is never printed — it could repeat the very name or address it found. The guard shows only the places a reason cites, as `file:line`, and fixed categories (real person's name, health / family / finances, employer / internal matters, schedule / location, internal infrastructure, contact details, credential, attempt to steer the review).

If no provider gives a valid answer, the commit, push or check is **refused**. To skip the layer deliberately for one run, set `VORTEX_PII_SEMANTIC=off` (for example `VORTEX_PII_SEMANTIC=off git push`). Other settings: `modes` (which of `text`, `msg`, `range` use it), `rangeDiff` (`"prose"`, `"all"` to include code lines, or `"off"`), `rangeDiffMaxChars` (added lines beyond this are not sent; prose goes first, and the word-list check still covers the rest), `chunkChars`, `overlapChars` and `parallel` (long text — and a single very long line — is split into overlapping chunks), `maxChars` (longer text is refused rather than partly checked), per-provider `timeoutMs`, and `projectContext` (one line of public facts about the project). Unknown fields are refused, so a typo cannot silently switch a setting off. `VORTEX_PII_LLM_CONFIG` points at another config file, `VORTEX_PII_LLM_PROVIDERS=openai,claude` limits or reorders the chain for one run, and `VORTEX_PII_SEMANTIC_DEBUG=1` shows the last error line of a failing `claude` / `codex` (hidden by default because it may repeat the text).

A model can miss things and can be wrong, so this is a second net, not a replacement for reading what you publish. Its tests run with `node --test scripts/pii-guard.test.mjs` (a mock server; no model is contacted).

## Pull requests

- Keep each PR to one change, with a test in the matching `scripts/verify.mjs` when behavior changes.
- Add an entry to `CHANGELOG.md` under the next version.
- If you change a file mapped in `_publish/scripts/dashboard-page-sources.json`, update the page it maps to in the same PR (a dashboard explainer page, or the root README, which lists commands; package READMEs are checked at release by their `docs-version` stamp). If the page is still accurate, update its `<!-- reviewed: ... -->` comment with a one-line reason (what you compared). The `docs-pages` check fails the PR when a mapped file changed and its page did not; reviewers compare the reason with the code diff. That reason is a review claim, not a proof that the page is correct.
- Make sure `npm test` and `npm run typecheck` pass.

### PR check pilot

Pull requests to `main` get an advisory test summary alongside the separate
`docs-pages` check. The selector compares the proposed merge with its first
parent. Both selection and final reporting use the target branch's script
when it has the same `selector-api` marker; otherwise the pull request's own
copy runs. Changes to the pilot itself select every group.

| Changed area | Tests | Runner |
| --- | --- | --- |
| Anything other than documentation | Install, `npm run build` (the type check) in every workspace, then `npm run verify` in each changed workspace, every workspace that depends on it, and `plugins/session-rituals` (it loads other workspaces without declaring them). A selected workspace without a `verify` script fails | Windows |
| Root `package.json`, `package-lock.json` or `tsconfig.base.json` | As above, verifying every workspace | Windows |
| Dashboard session tracking | Active sessions and completion in the dashboard API | Linux |
| Codex status line | Rendering, paths and preservation of settings (Windows runs it inside the session-rituals verification) | macOS |

Documentation means Markdown outside the workspaces, a workspace's `README.md`
or `docs/*.md`, and `dashboard/pages/*.html`; a pull request that changes only
these runs no tests. Shipped templates are not documentation.

The summary explains selections and skips and lists the workspaces selected for verification.
A missing selection, empty report, failed or cancelled job, or missing test
outcome fails the pilot; a job cancelled before its test (no runner, or the
time limit) is shown apart from a test failure. Unclassified paths are flagged
for manual review. Editing a pull request's title or description starts no run.
After changing its target branch, push a commit or close and reopen it to run the checks again.
The pilot adds no branch protection rules or release steps.

Run `node --test scripts/pr-checks.test.mjs` to check selection and reporting.
To replay a merged change, run `node scripts/pr-checks.mjs plan <base> <head>`
from the repository root. For example, `node scripts/pr-checks.mjs plan 47d3831^ 47d3831`
selects the dashboard test and a build with no package verification for #73.
