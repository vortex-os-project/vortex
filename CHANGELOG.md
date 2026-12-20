# Changelog

All notable changes to the published VortEX packages are documented here.

This changelog tracks the packages published to npm:

- **`@vortex-os/base`** — the framework (CLI, session rituals, routers, commands).
- **`@vortex-os/memory-extended`** — the optional hybrid-recall add-on.
- **`@vortex-os/computer-use`** — the optional read-only screen-perception add-on (MCP server).
- **`@vortex-os/ontos`** — the optional knowledge-graph add-on (objects/relations + conversation mining).
- **`@vortex-os/code-map`** — the optional multi-language code-graph add-on.

The other `@vortex-os/*` modules (`core`, `proactive-curator`, the bundled
plugins) are not published independently — they ship inside `@vortex-os/base` —
so they do not get their own entries here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the packages adhere to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Entries are in reverse-chronological order (newest first).

## [Unreleased]

### Changed

- computer-use: **each agent now beeps with its own signature**, so you can tell which window beeped when only beeps sound (outside the voice schedule). On Windows the beep becomes a two-note motif (rising or falling, low, mid or high) tied to the agent's voice (M1 low rising, F1 high falling, …, ten in all); on macOS each agent gets its own system sound. `info`, `warn` and `urgent` still play once, twice and three times, and watch-trigger beeps follow the same signature. A built-in voice shared by every agent can't identify a window, so the process id picks the signature then (best effort). `VORTEX_CU_BEEP_SIGNATURE=off` restores the old single tone, `1`..`10` pins one; a `beep` call with `frequency` plays a plain tone (on macOS the old per-pattern sound). The `beep` result reports the signature.
- Repository tooling: `npm run release` for base now creates the GitHub release itself right after a successful publish: tag `base-v<version>` on the full SHA of the commit the verified tarball was built from (`verify-tarball` now records it in its stamp, and only from a clean working tree), notes from the version's `CHANGELOG.md` section plus the npm install line, marked latest. Before uploading it checks that `gh` is installed and logged in, that the commit is on GitHub and in `main`, and that no release or tag of that name exists elsewhere; any problem stops the release with nothing published. If GitHub still refuses after the publish, it exits 1 and prints the retry command. A staged release prints the same command to run after approval. Add-ons and retries use `node _publish/scripts/github-release.mjs --package <name> --version <x.y.z> --target <full sha> [--latest]` (`--check` runs only the checks). (Not part of the published packages.)

## [@vortex-os/base 0.18.65] — 2026-12-20

### Security

- **Windows: an exclusive create no longer follows a dangling link out of its folder** (base, memory-extended, ontos, code-map). On Windows, Node's exclusive create (`wx`) follows a dangling symlink or junction and creates the file — through a junction, a folder — at the link's target; POSIX refuses. A junction needs no admin rights, so any Windows machine was affected. Every exclusive create of a predictable name now checks the path with `lstat` first and treats anything there, a dangling link included, as taken: `/vortex init`'s `.gitignore`, `/vortex import`, worklog, hand-off and failure-record files, the curator's and memory-extended's document creates, ontos's machine-local `.gitignore` and machine id, the archive-sync, vectorize, source-map, code-map and dashboard-approval locks, and the dashboard's new config file. A link there is left alone: a record moves to its next free name, a lock reads as held (or is reclaimed as stale, which removes the link, never its target), and `/vortex init` leaves an existing `.gitignore` link as it is. Temp files with random names were never reachable this way and are unchanged. New `assertNoEntryAt` in `@vortex-os/core`.

### Changed

- READMEs and `docs/` brought up to date with base 0.18.64 for first-time visitors. The npm package descriptions and keywords of base, memory-extended, ontos, computer-use and code-map are shorter and plainer; they reach npm with each package's next release.
- Repository tooling: the `docs-pages` pull request check and the release gate now also cover the root `README.md` (shown only on GitHub), tied to the CLI entry point and the slash-command prompts. Package READMEs stay checked at release by their `docs-version` stamp. (Not part of the published packages.)
- Repository tooling: the advisory pull request check now builds and type-checks every workspace on Windows for any change other than documentation, and runs `npm run verify` in each changed workspace, its dependents and `plugins/session-rituals`. Editing a pull request's title or description no longer reruns the tests. (Not part of the published packages.)

### Fixed

- **Dashboard: a background sub-agent no longer stays "running" forever when its launch result was not recorded** (base). Launching several background agents at once could lose one PostToolUse record: on Windows, replacing the board file fails with `EPERM` while the dashboard has it open for reading, and the hook dropped the event. The board then kept only the launch placeholder (`tu:<tool_use_id>`), which nothing ever closed (seen running for 8 h 41 min). The hook now retries that rename for up to a second (sleeping, not spinning) and waits up to 4 s for the board lock instead of 1.5 s; the dashboard also matches a placeholder to the task's completion notice through the notice's `<tool-use-id>` header, so a placeholder left over from a lost record still closes.
- **PowerShell 7: a hook with no VortEX to run no longer reports a hook error** (base). Every hook command ended in `|| exit 0` so that a folder with no VortEX install stays quiet. PowerShell 7 reads `exit` after `||` as the name of a command, fails, and exits 1, so Claude Code showed a hook error exactly there (Windows without Git Bash, where Claude Code runs hooks with PowerShell). The last step is now `|| $(exit 0)`, which ends with status 0 and no output in PowerShell 7, bash and sh alike. `vortex init` and `vortex update` (and global-setup's migrate pass) rewrite the previous command in place, so no hook runs twice. The hook examples in the computer-use and ontos READMEs use the same ending.
- **Dashboard: a machine's card stays on the right of its row when the row fills up** (base). In the Active Workloads rows (This PC, GB10, a bot's workbench), a window narrower than 1280px stacked every device card under its scene. The card now keeps a fixed column on the right of its row on any window wider than a phone (300px wide below 1280px), and only a phone-width window (760px or less) stacks it. In the pixel-shop view, desks and slots stay on one line: when there are more robots than fit, that row scrolls sideways at the same scale as the other rows instead of wrapping down (up to a scene 8000 units wide; past that it wraps and folds the rest into "+N" as before); a row whose robots fit is drawn as before. A scene now shrinks to 480px (was 640px) before it scrolls.

## [@vortex-os/ontos 0.4.7] — 2026-12-20

### Security

- **Windows: the machine-local `.gitignore` and machine id are no longer created through a dangling link** (ontos). Same fix as base 0.18.65: the exclusive create checks the path with `lstat` first and treats any entry there, a dangling symlink or junction included, as taken.

### Fixed

- **Ontos: a long kebab-case label is no longer taken for a secret token** (ontos). The deterministic sensitivity check flagged any run of 40 or more base64-like characters, so a hyphenated label or wiki link such as `problem:readpackages-differs-from-npm-workspaces` or `[[2026-12-14_2333-claim-link-blocks-confirmation]]` marked its candidate sensitive. That kept a worklog's extraction local-only (never synced) and blocked it from cross-vendor verification, and an extraction is not redone until its source changes. Every 40+ run is now judged whole, edge characters and `=` padding included, and is let through only when it reads as words a person wrote: lowercase letters, digits, `-` and `_` only; at least three segments, each a word, a short number (`2026`, `2333`) or a short name with a number (`gb10`, `utf16`); at least two words of six or more letters that look like written words; more letters than digits; and at least 28% of the letters vowels. No chain is let through in a text that names a credential (from an English and Korean noun list, camelCase labels such as `seedPhrase` included) anywhere, before or after it, on another line or inside the run (`api key: …`, `seed phrase:` on the line above, `… is my password`, `apikey-…`, `복구 문구는 …`). Anything with an uppercase letter, a segment that mixes letters and digits (`k3j9`), `/`, `+` or `=` (base64 alphabet, so a lowercase path stays flagged), or no real words stays flagged, as do the vendor-key rules (`sk-proj-`, `glpat-`, `ghp_`, `xoxb-`). On one instance, 265 of the 308 local-only candidates that held such a run no longer trip this rule. A lowercase word passphrase or seed phrase in a text that does not name it as a credential (`correct-horse-…`) reads exactly like a slug and is no longer caught by this rule. Extractions already kept local-only stay local until their source changes.

### Changed

- The npm package description and keywords are shorter and plainer.

## [@vortex-os/memory-extended 0.8.1] — 2026-12-20

### Security

- **Windows: creating a document or accepting a consolidation proposal no longer follows a dangling link out of its folder** (memory-extended). Same fix as base 0.18.65: the exclusive create checks the path with `lstat` first and treats any entry there, a dangling symlink or junction included, as an existing file, so it is reported as a name conflict and the link is left alone.

### Changed

- The npm package description and keywords are shorter and plainer, and the README is brought up to date for first-time visitors.

## [@vortex-os/code-map 0.2.2] — 2026-12-20

### Security

- **Windows: the index lock is no longer created through a dangling link** (code-map). Same fix as base 0.18.65: the lock's exclusive create checks the path with `lstat` first, so a link there is treated as an existing lock file and its target is never created.

### Changed

- The npm package description and keywords are shorter and plainer, and the README is brought up to date for first-time visitors.

## [@vortex-os/base 0.18.64] — 2026-12-18

### Added

- Preview a rule with `vortex check-rules --candidate` before saving it. Session start and reindex flag rule issues and hints omitted for space. Review possible overlaps locally, with file paths and placement details available through `vortex check-rules`.
- A shared guide tells agents how to credit people, AI agents and bots for work included in development commits, record reviews separately and keep author credits through squash merges. It adds no Git hooks.
- `vortex statusline install --codex` enables an optional user-wide Codex CLI footer with context, allowances, Git and local VortEX details. Existing providers stay in place. Inside an instance, the base and add-on versions sit on the second row, because Codex shortcut hints can cover the fourth. Each row stays on one line. The Codex router tells agents to offer it when setting up Codex CLI or discussing usage limits, and to install it only after the user agrees.
- Repository tooling: an advisory pull request check selects dashboard session, rule and Codex status line tests by changed path. The summary reports failed tests, missing results and intentional skips separately. (Not part of the published packages.)

### Changed

- The `last:` worklog on the Claude Code status line follows the worklog store's folder layout and ordering, so files outside the `YYYY/MM` folders or not named like a worklog are ignored.

### Fixed

- Active Workloads removes a Claude Code session closed in the middle of work within seconds. The activity hook now also runs on SessionStart and records the Claude Code process behind each session. The dashboard hides the session and its sub-agents once that process is gone or its ID belongs to a newer process. Records without process details and failed lookups keep the 60-minute and 12-hour timeouts.
- On Windows, the dashboard hides idle Codex sessions when a fresh process list confirms they are closed. With no interactive Codex process left, it also hides running and unconfirmed Codex entries older than the process list. Otherwise, and when process data is unavailable, the existing time limits apply.

## [@vortex-os/base 0.18.63] — 2026-12-15

### Changed

- Active Workloads shows local Codex sessions and their sub-agents without extra hooks. On Windows, the board uses activity in the log even when the file modification time lags.
- When hidden, the main dashboard pauses periodic status, usage and workload polling and animation. The separate extraction page continues polling. Visible tabs keep the idle robot animations and skip redraws for unchanged sections. Status polls avoid repeatedly reading entire session logs and walking archive directories.
- Windows process counts share a single PowerShell query at most once every 15 seconds, reducing CPU spikes while the dashboard stays open.

### Fixed

- When Claude Code continues a session under a new ID, the previous session and its sub-agents no longer stay on the board as running.

## [@vortex-os/computer-use 0.11.6] — 2026-12-15

### Added

- An optional Codex CLI Stop hook reads the final answer aloud using the existing speech schedule, redaction and reading budget. It skips answers already spoken and stays silent if it cannot match the completed turn.

## [@vortex-os/base 0.18.62] — 2026-12-12

### Changed

- Dashboard: one look only. The `ucf` design (light and dark, following the system) is now always on and the theme selector is gone; the old "classic" CSS stays as its base. A remembered `classic` choice or `?theme=` in the address no longer changes the look.
- Dashboard: the `vortex doctor` section is titled in plain words ("Installation check (takes tens of seconds, runs on click)"; Korean "설치 상태 점검 …") instead of "System health (doctor · heavy → button)", in all four languages.

### Fixed

- Dashboard: the "npm audit fix" button no longer shows a red "failed" when npm simply had nothing it could change. npm exits 1 whenever any vulnerability remains, so the dashboard now runs `npm audit` right after and shows "done, 0 vulnerabilities left", a "warning" saying how many remain (high, critical) and that they need package updates (naming the vulnerable packages whose version `overrides` in `package.json` sets, which can block the fixed version), or "failed" only when the fix errored and no audit result could be read. `/api/fix?key=audit` adds `result` and `audit`; `ok` keeps its meaning.

## [@vortex-os/memory-extended 0.8.0] — 2026-12-12

- **The local embedder moves to `@huggingface/transformers` 4.x (`^4.3.2`), which removes the `npm audit` findings it brought in.** 3.x (latest 3.8.1) depends on `onnxruntime-node` 1.21.0, which pulls `tar` ^7 (high-severity advisories, e.g. GHSA-mpg7-vg3p-wc3m, GHSA-3wwj-8j6r-q339), and on `sharp` 0.34 (high-severity libvips/libheif advisories); no 3.x release moves off them. 4.3.2 depends on `onnxruntime-node` 1.30.0 (no `tar` dependency at all) and `sharp` 0.35. Measured on 2026-12-12 with `npm audit --omit=dev` in a fresh install of the packed tarball: 0.7.8 → 4 high (`tar`, `sharp`, and the two packages that carry them); 0.8.0 → none at any severity.
- **A cached model loads with no network again, including offline.** 4.x (through 4.3.2) runs a file-discovery step before loading that ignores the per-pipeline `cache_dir` and `local_files_only`: it reads `config.json` and probes `tokenizer_config.json` through the library's global cache folder and the network. Measured with the network cut and the model cached: 3.8.1 loaded it; 4.3.2 failed on a `config.json` request before reaching the cached weights, and online it fetched that file into `node_modules` again. The embedder now points the library's global `env.cacheDir` at the same per-user folder (the setting found on the first load, normally the in-package default, is kept as the source for the one-time carry-over), loads one model at a time across embedders so two embedders with different `cacheDir`s cannot swap that global under each other, and with `localFilesOnly` checks those two files itself and fails fast before calling the library. Measured after the change: cached model, offline → loads with 0 requests; `localFilesOnly` with an empty cache → fails with 0 requests; two embedders with a cached and an empty `cacheDir` loading at once, offline → the cached one loads, the empty one fails, 0 requests; empty cache, online → downloads into the per-user folder only. A new verify scenario covers the no-request failure.
- **Existing indexes built with the default model stay valid — no rebuild needed.** The pipeline options used (`device`, `dtype`, `cache_dir`, `local_files_only`, mean pooling, normalization) are accepted unchanged by 4.x, and the default model's precision was already pinned to fp32 in 0.7.8. Measured with the shipped embedder on ten fixed passages and queries (English, Korean, Japanese, code, an over-length input): 384 dimensions on both, cosine similarity 1.000000000 (to nine places) between 3.8.1 and 4.3.2 for every input, largest element difference 1.9e-7, and identical query→passage rankings. An index built by 0.7.8 returns the same hits and scores (to about 1e-7) when queried by 0.8.0. A custom `model` was not measured; rebuild its index if its results look off.
- **One-time model download if the model never reached the per-user folder.** 0.7.8 moves the model from the library's in-package cache to `~/.vortex/memory-extended/models` the first time it embeds anything. If that never happened — upgrading straight from 0.7.7 or older, or 0.7.8 installed but never used — npm deletes the old in-package cache when it replaces the library folder, so the ~470 MB model downloads once more on the next explicit `/recall` setup. Background paths still never download; they skip until then.
- README: the offline note no longer suggests `HF_HUB_OFFLINE=1`, which transformers.js (3.8.1 and 4.3.2 alike) does not read; it now says a cached model needs no network and how to seed a machine without one.

## [@vortex-os/base 0.18.61] — 2026-12-12

### Added

- Dashboard: a work item may carry its recent activity (`activity`: fixed codes and whole numbers only, no names, paths or other text). When an item's detail is pinned (clicked), a "Recent activity" section shows its round or progress, tool-use counts with errors, the last change, and the recent events newest first (up to 20 lines), each line written by the dashboard from a fixed table; unknown codes are skipped. Items without it show exactly as before. The format is in `dashboard/README.md`.

- Dashboard: local AI tool detection recognizes LM Studio. Its engine runs as `llama-server` under `~/.lmstudio`, which was reported as "llama.cpp"; it is now named LM Studio on This PC's GPU memory bar. The LM Studio window alone (it uses the GPU only to draw) is not reported.
- Dashboard: the knowledge-graph extraction batch started from the extraction page now shows on Active Workloads under This PC, as one item of kind `extract` ("Knowledge graph extraction (worklog)" or "(conversations)", in the page's language) with its progress (items done of the batch), engine and model. The batch runs in its own process, so no session hook recorded it before. When it ends it stays 15 minutes as finished: "done" when the runner removed its run marker, "stopped" with the last progress seen when the marker was left behind but is no longer live. Needs the ontos add-on.
- Dashboard: Active Workloads translates the item kind `request` (a job handed to a machine, for example a review queued on a GPU box: "요청" in Korean) and draws it as an envelope; before, the raw word and the default figure were shown.
- Dashboard (Windows): a credential variable named by an authenticated "now" source (`tokenEnv`, a `headers` value) that the dashboard process does not have is read from the user's saved environment (`HKCU\Environment`, via `reg.exe`, reused for a minute), so a dashboard started from a window opened before the variable was set no longer shows `missing env <NAME>`. Plain-ASCII values only; system-wide variables are not read; the value is never logged and still has to match the source's approval. Other systems are unchanged.
- Pull requests to `main` run a `docs-pages` check: a change to a file mapped in `_publish/scripts/dashboard-page-sources.json` must also change the dashboard page that explains it (or update the page's `<!-- reviewed: ... -->` comment with a reason). The release gate reads the same mapping, which now also covers `concepts.html` and the release wrapper. (Repository tooling; not part of the published packages.)

### Changed

- Dashboard explainer pages describe the additions above: the overall-flow page (the dashboard's own extraction batch on This PC, the activity section, the `request` envelope), the session-lifecycle page (the Windows user-environment fallback for feed credentials, LM Studio among the detected AI tools) and the extraction-tiers page (the extraction batch on Active Workloads). The package README's Active Workloads section mentions the extraction batch and the Windows fallback.
- Repository tooling: the `docs-pages` mapping now also ties the Active Workloads code (`dashboard/now.js`, `now-normalize.mjs`, `now-extract.mjs`, `now-feeds.mjs`, `ai-detect.mjs`, `ai-tools.json`) to the pages that explain it, so a change there asks for the page in the same pull request.

## [@vortex-os/base 0.18.60] — 2026-12-11

### Added

- **Always-on rules can be limited to a role.** A `scope: always` memory may carry `roles: [main]` (a list of role names: lowercase letters, digits, `-`). Where the agent runs with `VORTEX_ROLE=<role>` set (for example a bot's container with `VORTEX_ROLE=bot`), the always-on bundle is laid out exactly as usual and then only the bodies of the rules not meant for that role are taken out; one line at the top of the bundle usually names them (it is skipped when longer than what was removed; at most 20 names), so the agent can still read one when a request needs it. Nothing else in the bundle moves, so it is never larger than the usual one. Without `VORTEX_ROLE` (or with `main`) the bundle is byte-for-byte what it was before, whatever `roles:` says. A malformed `VORTEX_ROLE` or `roles:` value is warned about and loads more, never less. The session-start report and `vortex reindex` say how many rules the role left out.

## [@vortex-os/base 0.18.59] — 2026-12-11

### Changed

- Dashboard: the "machines and queues" and "conveyor" views of Active Workloads now use the same row frame as the pixel-shop view: one row per working resource with its scene on the left and its device card on the right edge, status-only resources in the status area below. The separate devices column (and the meter tiles that repeated it inside the scenes) is gone from these views; the list view keeps its devices column.

## [@vortex-os/base 0.18.58] — 2026-12-11

### Fixed

- Dashboard: on wide screens the Active Workloads board and the sections below it now share one page width (one `--page-max`, 1760px from 1700px up) instead of 2000-2200px above and 1180px below.
- Dashboard: resources that only report status (`kind` `node`, `cluster`, `gitops`, `checks`) are shown as compact status cards grouped under the board, not as empty work scenes with idle robots. A status resource that does carry work items keeps its scene.

## [@vortex-os/base 0.18.57] — 2026-12-11

### Fixed

- 0.18.56 shipped a bundled CLI built from a stale `session-rituals` build, so the new `vortex dashboard feeds approve|revoke` and `vortex dashboard runtimes enable|disable` commands were missing (the dashboard server files themselves were current). 0.18.57 is rebuilt from the current source; everything listed under 0.18.56 applies.
- Release tooling (not shipped): the tarball check now rebuilds every workspace before bundling and fails if the bundled `vortex dashboard` does not know `feeds`.

## [@vortex-os/base 0.18.56] — 2026-12-11

The dashboard release: a renamed "VortEX Command Center", a usage strip, a wide-screen layout with equipment cards, a rebuilt "pixel shop" view, local resource gauges (CPU, memory, GPU), and authenticated remote feeds that are sent only after a local approval.

### Added
- **Theme switch in the header (`classic` / `ucf`).** `classic` is the existing look and the default; `ucf` is a dark palette (light when the OS prefers light). The choice is remembered in the browser (`vx_theme`); `?theme=ucf` or `?theme=classic` in the address opens with that choice. No external fonts are fetched.
- **Usage strip.** The header shows, per provider (Claude, Codex), today's tokens on this PC (input + output + cache writes; cache reads only in the tooltip), the remaining weekly allowance and its reset time. No money figures. Refreshed every minute from local session logs without blocking `/api/status` (`GET /api/usage`). Claude's remaining allowance needs `dashboard.usage.claudeLimitsFile` in `.agent/vortex.json` (the file the status line leaves); otherwise it shows "unavailable".
- **Wide-screen layout and equipment cards.** From 1700px the page splits 68/32 (up to 2200px wide). Each configured machine gets a card with status, up to two running jobs and its gauges; late reports show "stale", machines with nothing reported show "no report", a browser that cannot reach the server shows "not connected", and one broken card never blanks the others. A remote machine may not be named `local` (reserved for this PC).
- **Model and reasoning effort in the workload view.** Hovering a person or slot shows e.g. "model: claude-sonnet-5-5, medium", read from the session's or sub-agent's own log (never guessed); remote feeds may send optional `model` / `effort`. In the pixel shop a sub-agent stands beside the session that spawned it, joined by a line.
- **This PC's gauges.** A shared asynchronous collector gathers CPU, memory, GPU, GPU temperature and VRAM every 5 seconds in the background; `/api/now` and `/api/status` only read the stored values (no more blocking `nvidia-smi` per request). Only measured values appear; a failed read keeps the last good value for at most 15 seconds.
- **Gauge history (`hist`) and background refresh of remote feeds.** Each remote feed is fetched in the background, so `/api/now` no longer waits for a slow or stuck feed; every gauge carries the last 5 minutes (60 points) for small graphs.
- **Optional `memory` on `vortex-now/1` resources** (what a GPU or unified memory is used for): `{ total, used, unit: "GiB", parts?, safety?, note? }`, validated and normalized by the server (wrong unit, impossible totals and over-full parts are dropped; at most 8 parts, the remainder shown as "other").
- **GPU memory bar from the AI tools running on this PC.** While a known AI tool (Ollama, ComfyUI and others listed in `dashboard/ai-tools.json`) is using the GPU, the PC card shows a GPU memory bar named after the tools. Detection reads the process list only, makes no network request, and never records or sends command lines; the bar disappears 30 seconds after the tool stops.
- **Per-model split of that bar (off by default).** With a local runtime enabled in `dashboard.localRuntimes` (currently Ollama, `127.0.0.1` only), the dashboard asks it every 5 seconds in the background and splits the bar into the models resident in GPU memory. With no setting, no request is sent.
- **Authenticated remote feeds (`dashboard.now.feeds`) with local approval.** Credentials are sent only for the exact request approved on this PC: `vortex dashboard feeds approve <id>` previews the destination and server certificate (no HTTP request) and returns a code, `approve <id> --confirm <code>` records it, and `revoke <id>` withdraws it and returns only after the running server has dropped that feed's data. Any change to the address, header names, environment variable or CA file stops the feed ("changed since approval") until it is approved again. HTTPS only, per-send certificate and name check, no redirects, 512KB body cap; credentials written directly in the config are never sent. `sources` entries that carry credentials follow the same rule, and an id that appears twice across `sources` and `feeds` is rejected everywhere. The approval record lives outside the instance (`~/.vortex/dashboard/`), owner-only, and holds only fingerprints. Existing `sources` with a token or access-proxy headers stay stopped ("not approved") until approved once.
- **Freshness and provenance for remote values.** A remote value disappears 120 seconds after it was observed (the resource name stays, marked "stale, last seen HH:MM"); a repeated or future timestamp cannot extend the deadline; a clock more than 5 minutes ahead shows "clock skew". Resources, jobs and notices that do not name a listed origin are dropped. A new `publishEpoch` discards the older data, and `withdrawn` removes a feed's data at once. The browser keeps one `/api/now` request in flight per tab and ignores late answers.
- **Home-network address for a feed (`lan`).** A feed may list a LAN address with its own key and CA; it is used only after a 1-second TLS-only check proves the server is the expected one, otherwise the outer address and key are used. The two addresses are approved separately (`approve <id> --lan`); `revoke` withdraws both. A resource's `counts` limit rose from 6 to 8.

### Changed
- **Renamed to "VortEX Command Center"; the first block is "Active Workloads"** (Korean: 작업 현황), with matching status wording in all four languages (running / queued / idle / done; "Runners & queues").
- **The "pixel shop" view is redrawn.** Robots sit at desks (working: lit monitor; idle: dozing; waiting: holding a ticket), slot machines get one desk per slot plus a queue zone, and this PC shows a session tree with its sub-agents. Each machine is one row, its picture on the left and its card on the right; the card has a folded and an expanded form (it expands by itself when a valid `memory` exists or a fresh reading needs attention; clicking or Esc folds it).
- **Machine status precedence** is now: not connected, stale, no report / unverified, stopped / maintenance, attention, normal; stale data is never shown as "attention".

### Fixed
- A job whose parent chain loops back on itself is no longer dropped silently from the workload view.
- The personal-term guard in repository tooling (not shipped) now also rejects hidden characters (bidirectional controls, zero-width and tag characters) and finds the personal-term list from a linked git worktree.

## [@vortex-os/ontos 0.4.6] — 2026-12-11

### Fixed
- Byte-order-mark handling in the frontmatter, conversation-record and write-back code now spells the BOM as an escape (`U+FEFF` written as a backslash-u escape) instead of an invisible literal character; behavior is unchanged. Test-only: the cross-machine sync check reads its reference scripts from a bundled fixture (not published) and cleans up links portably.

## [@vortex-os/computer-use 0.11.5] — 2026-12-11

### Fixed
- **The spoken-reply hook now works on macOS.** Before, anything but Windows returned at the first line without a trace. On macOS it plays through the same player as the `speak` tool (neural voice, falling back to `say`), under the same speaking lock and voice schedule; `say` honors `replyVoice.lockWaitMs` and the session's macOS voice. A stuck player is cut off after a watchdog (playback + wait + 60s render) and is not retried; if sound already started and the player fails, the reply is not read again from the start.
- **Key- and token-shaped strings are masked in spoken replies (Windows too).** Runs of 20+ characters that contain digits or mixed case are read as "masked", applied to the original text before it is trimmed to the spoken length so the front of a cut key is not read. Ordinary long names are still read.
- **Process start time on macOS.** `ps` there prints an empty column for the unknown `etimes` instead of failing, so the portable `etime` fallback never ran and PID-reuse detection was off on macOS.
- The macOS player and the voice server watchdog follow `VORTEX_CU_SPEAK_LOCK_WAIT_MS` (60s when unset); the published `modelDir` is absolute; importing the hook no longer runs it.
- Invisible literal characters in the sources were replaced by escapes of the same value (behavior unchanged).

## [@vortex-os/computer-use 0.11.4] — 2026-12-08

### Fixed
- **A spoken reply no longer has holes where inline code was.** The reply-voice hook reads short name-shaped code (`deploy-tool`, `reply-voice.mjs`) and drops anything that could hide a secret — but the dropped code left a gap in the sentence ("커밋 `cfbd50c7`로 올렸습니다" was heard as "커밋 로 올렸습니다"). The policy is now: read what reads as words, mask only random-looking pieces (the shape of a key or token) — the voice goes to the user's own speakers, and a user who finds that risky turns it off. A hex id (commit, hash, any case) is read as "번호", a URL as "주소". Names and paths are read by their word pieces, with long digit runs and random-looking pieces left out: `Incept5-AI/inferd` → "Incept5 AI inferd", `backends/` → "backends", `backup/pre-merge-20261208-202748` → "backup pre merge", `data/_memory` → "data memory"; a deeper path is read by its last name (`C:\Program Files\App\start.exe` → "start.exe"), or as "경로" when nothing readable is left. Expressions and commands (`in_flight=0`, `npm i x`) are still not split into words. Document names conventionally written in capitals (`README`, `CHANGELOG`, `MEMORY.md`, …) are read; other all-capital words are not.
- **The spoken reply is built from a real markdown parse, so code and link targets that could hold a secret are no longer read.** The hand-written markdown handling (regexes for fences, code spans and links) is replaced by [`marked`](https://www.npmjs.com/package/marked)'s CommonMark/GFM lexer — what the screen shows as code is treated as code, and a link target (inline, angle-bracketed, titled, or a reference definition) is never read. This closes several older leaks: a `~~~` fence inside a ```` ``` ```` block, a fence inside a quote or right after a list marker, an escaped backtick that shifted the pairing, a link target with parentheses. Two conservative rules sit on top: a literal backtick left in text silences the rest of its paragraph, and a reply over 24,000 characters is cut at a blank line, never inside a paragraph. A bare or auto link is read as "주소". Image alt text is read with its code and links resolved; the body of inline `<pre>`/`<code>`/`<kbd>` is not read; a task list says which boxes are done ("완료:" / "미완료:"); hex fragments inside paths are masked and a UUID reads as "번호"; the bodies of `<script>`, `<style>`, `<textarea>`, `<template>`, `<noscript>` are not read, also when a wrapped `<pre>` is split by blank lines; a fence that markdown closed without a closing line silences the text up to the next blank line or heading; a reference-definition-shaped line is not read. A host written as `x://…` reads as "경로"; hosts with a trailing dot or a non-Latin label (`docs.한국/…`) read as "주소"; digits-only ids of 7 or more and hashes up to SHA-512 read as "번호".
- **New dependency:** `marked` (`^16.4.2`, no dependencies of its own).

## [@vortex-os/base 0.18.55] — 2026-12-08

### Changed
- **`AI-RULES.md` is now a small core, and the procedures moved into on-demand guides.** The rules file every agent reads on every turn went from about 76,000 characters to under 16,000: what applies on every turn, the obligations that cannot wait (relaying the session-start report, taking the clock at the start and end of a unit of work, checking a repository is current, recording decisions and failures), and a table that says which guide to read in which situation. The procedures themselves — worklog, hand-off, records, archive sync, knowledge base, framework updates, cross-check, delegation, ambient help, the knowledge graph, commands — are in `.agent/guides/` and are read only when their situation comes up. `CLAUDE.md` shrank from about 8,200 characters to under 2,000 (its Codex and sub-agent how-tos are in the `cross-check` and `delegation` guides). Nothing was dropped: `docs/rules-migration-map.md` records where each part went. `vortex update` installs the guides first and only then replaces the rules files.
- **What the agent asks you about is now two short lists, and you can set the middle once.** Technical choices and the next step of an approved plan are done and reported, not asked; publishing, messages to other people, money and secrets, your own documents, production changes and questions of intent are always asked. In between — commit and push, opening pull requests, merging — the default is unchanged (asked), and the first-steps coach now offers three levels once (careful / normal / hands-off); the answer is saved as an always-on memory, `data/_memory/autonomy_scope.md`, that you can edit in plain words.
- **The review loop stops earlier when nothing serious is left.** Rounds 6 and 7 of the cross-check now run only while a confirmed blocker is open (rounds 4 and 5: a blocker or a should-fix). The cross-check guide also says what to do when findings keep landing on the same place: redesign that part instead of patching it again.
- **The command list matches what is installed.** Five slash commands exist (`/handoff`, `/recall`, `/agenda`, `/resume`, `/curate`); `/vortex`, `/session-start`, `/log`, `/decision` and `/reindex` had been listed as slash commands but are CLI commands (`npx vortex …`) and are now documented as such.
- **Your always-on rules now reach the agent through a generated file, not the session-start report.** The report had grown to tens of thousands of characters, and Claude Code hands a model only the first ~2,000 characters of a hook output above 10,000 — so `scope: always` rules arrived only when the agent chose to open the spilled file. They are now gathered into `data/_indexes/always-on.md` (rebuilt at session start and by `vortex init` / `update` / `reindex`; machine-local, never committed), and `CLAUDE.md` / `GEMINI.md` import it while `AGENTS.md` / `.cursorrules` tell the agent to read it. Run `npx vortex update` to get the new host files; until then the report tells the agent to read the bundle itself.
- **The always-on set has a size budget and an order.** Rules load in frontmatter `priority` order (an integer, lower first; default 100), then by file name, up to 16,000 characters in total (`memory.alwaysOnBudgetChars` in `.agent/vortex.json`). A rule that does not fit is no longer dropped: it is listed by name and description so the agent can open it. Before, only the first 16 rules by name were loaded and the rest silently left out.
- **The bundle file is only ever replaced when it is the generated one.** `data/_indexes/always-on.md` is rewritten when it is missing or exactly as vortex wrote it. If anything else is found there (hand edits, a file of your own, something unreadable, a folder link that leads elsewhere), it is left untouched, nothing is copied, and the session-start report says so and tells the agent to read your `scope: always` memories directly until you move the file away.
- **The session-start report is capped at 9,000 characters for any input.** When it would be longer, the least important sections fold to one line each and the report ends with a line saying so; `npx vortex session-start --full` prints everything.

- **Rules files and guides now move together on `vortex update`.** A rules file (`AI-RULES.md`, `CLAUDE.md`, …) is only refreshed once every guide under `.agent/guides/` is the framework's own version. If a guide's place holds a file of yours, or you edited a guide, nothing is overwritten: the framework's version is written beside it as `<guide>.new` (and kept current), the rules files stay at their present version, and the session-start report says which file holds the procedure until you resolve it (`vortex update --adopt <guide>` — yours is backed up — then `vortex update`). `vortex init` does the same instead of silently skipping such a guide.
- **A file made identical to the current template is tracked as stock again**, so copying `<file>.new` over your file settles a conflict for good.

### Added
- **A default coding pack** (`.agent/guides/coding/default/`): thirteen short principles and a procedure each for fixing a bug, adding a feature, restructuring, investigating, and building something a person looks at. The agent reads the principles and the file for the kind of work when it starts on code. Packs are swappable — put your own under `data/_guides/coding/<name>/` and name it in `.agent/vortex.json` (`guides.coding.pack`, or per kind with `guides.coding.recipes`). Selected and rewritten from pstack by Lauren Tan (MIT).
- **A guide for adopting a rule or a methodology** (`adopt-rules.md`): when you say "from now on do it this way" or point at an article, the agent extracts the obligations, gives each a place (a check, a short always-on memory, an on-demand user guide, or nothing), shows what it adds to every session's reading, and saves on your yes.
- **Size budgets that are enforced.** Tests and the release check refuse a core over 16,000 characters, a `CLAUDE.md` over 3,000, a guide over 400 lines, and a guide table that names a missing guide or leaves a shipped one unreachable — so the rules cannot quietly grow back.
- **Old stock files are recognized when the install record is gone.** The package now ships the content hashes of every earlier version of each template (`templates/history.json`). A framework file with no install record that is byte-for-byte an earlier version is reported by `vortex update` and at session start with the exact `--adopt` command; it is never replaced without you saying so.
- **User guides (`data/_guides/<domain>/*.md`).** Longer procedures of your own, read only when their situation comes up. The bundle ends with a "situation → what to read" table listing them together with on-demand memories (frontmatter `when:` / `domain:`); `vortex reindex` indexes the folder. Folders under `data/_guides/coding/` are *packs*: `guides.coding.pack` / `guides.coding.recipes` in `.agent/vortex.json` choose which pack's file is read for each kind of coding work, and the bundle lists the resolved paths.
- **A rules-cost line in the session-start report**: the size of `AI-RULES.md`, of the always-on bundle and of `.agent/guides`.

### Fixed
- The first worklog `vortex init` writes had no `started` / `finished` / `spans` fields, unlike every later one.
- Re-running `vortex init` after installing a newer package (before `vortex update`) rewrote the install record from the new templates, marking every untouched framework file as "not ours" — they then never updated again. An existing record is no longer rewritten; only templates it does not know yet are added.
- A framework file recorded as "not ours" that is not on disk at all (a copy that failed at init) was never installed. It is installed now.
- `vortex update` reported a diverged guide as "your settings file". Only `.agent/vortex.json` is.
- A memory body containing a bare `@name` (for example a package name) could be read as a file import by the host. The bundle wraps such words in backticks.

## [@vortex-os/base 0.18.54] — 2026-12-07

### Changed
- **Meter tiles on "Running now" are larger and mark a crossed threshold with a filled pill.** When a source gives `warn` / `crit` thresholds and a meter reaches one, the tile's border, its bar and a filled pill with the word ("warn" / "high"; Korean "주의" / "높음", was "위험") take the level colour, so a hot or full machine stands out at a glance. Tiles are taller with a bigger number. Utilisation meters without thresholds never change colour: a busy machine is not a warning.

## [@vortex-os/base 0.18.53] — 2026-12-07

### Fixed
- **Remote sources on "Running now" no longer flip to "unreachable (timeout)" together while they are healthy.** Building the status panel froze the whole dashboard server for 1-3 seconds on Windows: it ran PowerShell process listings synchronously (about four per build), re-read every failure-ledger entry twice, and re-opened every Codex session file. A remote source fetch that was in flight during that freeze hit its abort timer even though the response had arrived in a fraction of a second, so every remote source showed "unreachable" at the same moment and recovered together a little later. Measured on a real instance: a status build now blocks for well under a tenth of a second instead of about three seconds, and a remote fetch overlapped with a status build succeeds (4/4) where it used to time out (4/4).
  - Process listings run in the background and the last result is reused for up to 2 seconds; the very first reading after the dashboard starts may count 0 sessions for a moment.
  - Failure-ledger entries are re-read only when the file changed; Codex session files are checked once per file (a file whose first line is still being written is checked again later).
  - The remote source timeout is 5 seconds (was 3) as a margin for any remaining short stall.

## [@vortex-os/base 0.18.52] — 2026-12-07

### Fixed
- **A busy session no longer shows as idle on "Running now".** When a prompt was queued while the previous turn was still finishing and another Stop hook made that turn continue (for example a language check asking for a rewrite), the previous turn ended more than 15 seconds after the new prompt and the session showed as idle while the new prompt was being worked on. A finish that belongs to an earlier prompt now never idles the session, however late it comes. As a safety net, the dashboard shows a session idle when its transcript's last record is the end of a turn written after the session went working, so a queued prompt the host merged into the previous turn cannot leave it "working" forever.
- **A prompt that starts with pasted content now updates the session title.** Every prompt starting with `<` used to be treated as a harness notice and skipped, which also skipped prompts that begin with a paste. Only known notices are skipped now; for a prompt with pastes, the title comes from the words typed around them (also between two pastes), and a prompt that is only a paste shows "(pasted content)". Nothing inside a paste reaches the title, even when the paste itself contains such tags.
- **The dashboard opens a transcript path only if it is a regular file.** The path comes from the session's board file; a FIFO or device there could block the dashboard. The file is opened without blocking and its type checked on the open file. A malformed timestamp in a board file no longer fails the whole response.

## [@vortex-os/base 0.18.51] — 2026-12-07

### Changed
- **Meters on the "Running now" pictures are small tiles.** Each meter shows one number that reads on its own ("5%", "79℃", "82/122GiB" - no "/100" after a percentage or a temperature) over a thin bar, placed right under the machine it belongs to. A source can give a meter `warn` / `crit` thresholds; crossing them turns the tile orange or red together with the word "warn" or "high", so colour never carries it alone. Without thresholds a busy machine is not shown as a warning (the old bars turned orange above 90% of any meter).

## [@vortex-os/base 0.18.50] — 2026-12-07

### Added
- **"Running now" can reach a status source behind an access proxy.** A source in `dashboard.now.sources` can list extra request `headers`, each mapped to the name of an environment variable holding the value (for example an access proxy's client id and secret), so the config file never holds a credential. A header the dashboard sets itself or a malformed name is ignored; an unset variable leaves the source unfetched with `missing env <NAME>`.
- **Richer pictures for machines with slots.** A source can describe priority lines in front of a resource (`lanes`, with `lane` on each queued item), slots kept free (`reserved`) and a few summary numbers (`counts`). The machines view and the conveyor draw one row per line, mark reserved slots, and show the numbers next to the resource name; the conveyor draws a slotted machine as a press with one chamber per slot and lists finished work on the right; every view shows all of a resource's meters; background commands, cross-checks and scheduled prompts get their own figures (a screen, a magnifier, a bell); a summary line under the picture counts running, queued and recently finished work per resource.

### Changed
- **Repeated finished work is folded.** Finished items whose titles differ only in a number (a watcher re-armed each round) show as one entry `×n`, so they no longer look like duplicates; the pixel-shop view now names finished work instead of showing only a count.

### Fixed
- **A session stays "working" when the next request was sent before the previous turn ended.** Claude Code can start the hook for a queued request before the previous turn's Stop hook, and the late Stop used to mark the session idle while it was already working on the new request. The recorder now remembers the requests a newer one replaced, and a Stop carrying one of those ids within 15 seconds no longer marks the session idle (its background-task list is still applied). A Stop without an id, with an unknown id, or arriving later behaves as before.
- **A pasted table no longer spills out of the "current activity" card.** The topic line folds line breaks and long unbroken lines wrap inside the card.

## [@vortex-os/base 0.18.49] — 2026-12-06

### Fixed
- **The dashboard's explainer pages describe the current behaviour.** The update command, the cross-check rule, ontos document extraction and several other passages had drifted from the code; they were brought up to date, and the pages no longer carry numbers from a particular instance.
- **Hooks keep running this instance's code when the session moves to another folder.** Hook commands used paths relative to the session's current folder, so after an agent `cd`ed into another repository a hook ran that folder's copy (another instance's, or a framework checkout's) or nothing — and guards silently stopped. Every VortEX hook command now starts with `node "${CLAUDE_PROJECT_DIR}/node_modules/@vortex-os/base/bin/vortex.mjs" …` (the folder the session started in, which Claude Code passes to every hook), then falls back to the previous relative path and `npx` exactly as before. The hook subcommands (`session-start`, `session-end`, `session-tick`, `guard …`, `now-record`) also act on that instance (its data, its git) rather than on the folder the session moved into; commands you run yourself, such as `vortex update`, still act on the folder they are run in. The ontos `prompt-context` hook finds its data folder the same way; ontos scripts you run yourself (`rebuild-ontos`, `enrich-*`) still use the folder they are run in. The spelling works in every shell Claude Code uses for hooks: sh/bash, Git Bash on Windows, and PowerShell — where the variable is not expanded and the chain simply falls through to the old behaviour. `vortex init` / `vortex update` (and `vortex global-setup`'s migrate pass) rewrite earlier spellings in place, keeping matchers, `async` and your other hooks, and remove duplicates, so no hook runs twice after the update. The ontos README's example hook uses the same shape.

### Added
- **"Running now" on the dashboard.** The dashboard's first section shows what is running right now, so you can look instead of asking an agent for a progress report. For this PC it lists each Claude Code session (working or idle, with the first line of its latest request) and its sub-agents, background commands, running `codex exec` cross-checks and scheduled prompts; finished items stay for 15 minutes. Four views of the same data are switched from the top-right buttons: machines with their slots and a queue in front (default), a conveyor, a pixel shop, and a plain list; hovering, focusing or clicking an item opens a detail layer. It refreshes every 5 seconds.
- **`vortex now-record`**, the hook body behind it. `vortex init` / `vortex update` wire it into Claude Code (`UserPromptSubmit`, `Stop`, `StopFailure`, `SubagentStop`, `SessionEnd`, and `PreToolUse` / `PostToolUse` / `PostToolUseFailure` for Agent, Task, Bash and TaskStop; a failed or interrupted call is closed as failed or stopped), always asynchronously, so a turn or tool call never waits for it; ordinary foreground shell commands return before any file access. It writes one small file per session under `data/_indexes/now/sessions/` (machine-local, not synced), masks credential shapes in what it keeps (long tokens, `NAME_TOKEN=…`, `--password …`, `-u user:pw`, `Authorization:` values, `user:pass@` in URLs), titles a background command that has no description by its program name only (or the word `command` when it starts with an assignment or anything else), and never fails a hook. Hooks can be handled out of order, so each change is stamped with the time its hook started and older changes are dropped. Turn it off with `.agent/vortex.json` → `dashboard.nowBoard: false`.
- **Other status sources in the same slot.** List services that publish the `vortex-now/1` JSON shape (resources with optional slots and meters, items with a state, notices) in `dashboard.now.sources` — for example a status service for a home server — and they are drawn next to this PC. Each source is fetched by the dashboard server with a 3-second timeout, a 512 KB limit counted while reading, a 10-second cache and no redirects; a bearer token can come from an environment variable (`tokenEnv`). A source that fails keeps its last picture marked stale, and every source shows when it was last updated. See the dashboard README for the shape.

## [@vortex-os/computer-use 0.11.3] — 2026-12-06

### Fixed
- **The reply-voice hook follows the instance's voice schedule even after the session moves to another folder.** It now looks for `computer-use.config.json` in the instance the session started in (`CLAUDE_PROJECT_DIR`) before the current folder, so an agent that `cd`s into another repository no longer makes the hook miss the schedule and speak outside the configured hours. `npm run test:hookcfg` runs the hook against a muted instance schedule from a different folder.

### Fixed
- **Spoken replies no longer skip short names written as inline code.** A reply like "the new program, `deploy-tool` extension, firewall settings" was read aloud with a hole where the name was, because everything inside backticks was dropped. A short, speakable name (a command, tool, package or file name, up to three words and 32 characters; leading option dashes and a trailing period are not voiced, underscores are read as spaces) is now read as its text. Only name-shaped code is voiced: every piece (split on `.` `_` `-` `+`) must be a lower-case or Capitalized word (words of four or more letters need a vowel), an acronym of up to three capitals, a short lower-case letter-and-digit mix such as `x64`, or a number of up to three digits next to a name. Double-backtick code gets the same check. Paths, expressions, `key=value`, longer snippets, bare numbers and random-looking tokens are still dropped. This is a best-effort filter, not a secret detector: a password that looks like an ordinary word (or a short acronym with a number) can still be read aloud, so if replies are voiced on shared speakers, keep secrets out of replies.

## [@vortex-os/ontos 0.4.5] — 2026-12-06

### Fixed
- **Documents are found on case-sensitive file systems (Linux).** The framework creates and documents lower-case folders (`projects`, `reference`, `reports`, `personal-records`), but `rebuild-ontos` looked them up by a capitalised name, so on Linux (ext4) an instance following the default layout contributed no documents to the graph. Folder names are now matched case-insensitively against what is on disk; when both spellings exist both are read, and the existing pre-check stops without writing anything if two files map to the same id. The sync rebuild (`reconcileSynced`) runs the same pre-check and reports `idCollisions` instead of silently keeping one object.
- **A document without a `title` field is named after its first heading.** The heading pattern was missing a backslash, so such documents were labelled with their file name instead of the body's `# heading`.
- **The `prompt-context` hook reads the instance the session started in.** When the agent has moved into another folder, the hook looks up its data through `CLAUDE_PROJECT_DIR` (when that folder is an instance) before the current folder. Scripts you run yourself (`rebuild-ontos`, `enrich-ontos`, `enrich-conversation`) still use the folder they are run in. The README's example hook command now starts with the `CLAUDE_PROJECT_DIR` path and falls back to the relative one.

## [@vortex-os/computer-use 0.11.2] — 2026-12-05

- **A voice-schedule exception that ends by itself.** `voiceSchedule.override` — `{ "mode": "on" | "mute", "until": "YYYY-MM-DD HH:MM" }`, in the schedule's time zone — makes the machine speak or stay silent until that minute, ahead of the weekday, time and holiday rules; afterwards it is ignored and the normal schedule applies, so a "keep voice on until tomorrow 18:00" can never be forgotten in place. The env var and the `"off"`/`"mute"` switches still win. An end more than 31 days ahead, or a malformed exception, is treated as a broken schedule and mutes (fail-closed, like the rest of the schedule). The end is resolved to one real instant: on a clock rollback the first occurrence counts, and a time inside a skipped period counts until the first valid minute after it.
- **`vortex-voice-override on|mute --until "…"`, `clear`, `status`** writes and removes the exception: it validates the whole schedule before writing (a broken schedule is reported and the file left untouched), keeps every other setting and the file's permissions, and replaces the file through a temp file and rename. It finds the config the same way as the server (`VORTEX_CU_CONFIG`, else `computer-use.config.json` in the current folder).

## [@vortex-os/base 0.18.48] — 2026-12-05

- **`vortex upgrade` updates everything in one step.** Updating used to take several commands (install base, `vortex update`, then `npm update` for each add-on — and in 0.x a caret pin silently blocks a new minor), failed while the dashboard ran, and left npm's raw warnings to interpret. On a local npm instance, `npx vortex upgrade` now: checks the registry for base and every installed `@vortex-os/*` add-on; backs up `package.json` and `package-lock.json` to `data/.vortex/backups/upgrade-<time>/`; stops this instance's dashboard if it is running; installs every target at its exact latest version in one `npm install` (so pins become `^<latest>`); runs `npm audit fix` (never `--force`; `--no-audit-fix` skips it); runs the NEW base's `vortex update` (templates and its own framework commit); starts the dashboard again; and prints a short summary — versions before and after (each checked on disk), refreshed framework files, security-warning counts before and after, and the CHANGELOG headings since your old version. If the install fails, both files are restored, `npm install` reinstalls the previous versions, the dashboard is restarted, and a file-lock failure says to close other sessions and retry. `--dry-run` only prints the plan. pnpm, yarn and global installs get the manual command instead. Only fixed arguments and validated `@vortex-os/<name>@x.y.z` values reach the npm command line. The session-start update notice and the add-on notice now point local npm instances to `npx vortex upgrade`.
- **The package ships `CHANGELOG.md`**, so the upgrade summary can list what changed without a network call.
- **Nested npm calls work when the CLI is run through `npx`.** `npx` hands part of its resolved npm config to the child as `npm_config_*` environment variables (including `allow_scripts` from the user's npmrc), and a nested npm reads those as command-line flags — a project install then fails with `EALLOWSCRIPTS`. The CLI now drops only the inherited `allow_scripts` copy at start-up (so everything else you set, such as a `before` date limit, still reaches the dashboard's "npm audit fix" button), `npm audit` keeps every other setting (so its scope — include / omit — is yours), and the registry lookup and `vortex upgrade` additionally drop the settings that change what an install does (global, force, tag, save mode, workspaces …); nested npm re-reads the real `.npmrc` files, where the allow list lives. Connection and auth settings and every safety choice (`ignore_scripts`, `strict_allow_scripts`, `offline`, `min_release_age`) are kept, so an upgrade is never less careful than a plain `npm install`. This fixes `vortex upgrade` under `npx`, and the `npm audit` check in `vortex doctor` (and the dashboard health check, which runs it), which had been reporting "unavailable" for the same reason.

- **Updating no longer fails while the dashboard is running (Windows).** The dashboard server was started with its working directory inside the package (`node_modules/@vortex-os/base/dashboard`), and Windows cannot rename a folder that a running process uses as its working directory — so `npm i @vortex-os/base@latest` aborted with `EBUSY: resource busy or locked, rename …\base\dashboard` until the dashboard was stopped by hand. The server now starts in the home folder (it never relied on its working directory; paths come from its own location and explicit arguments). Reproduced on a clean install: with the old launcher a reinstall fails with `EBUSY`, with the new one it succeeds while the dashboard keeps running. The first update *to* this release still runs against the old launcher, so stop the dashboard once (`npx vortex dashboard stop`) if that install reports `EBUSY`; later updates do not need it.

- **The contributor privacy guard can also check meaning.** An optional second layer of `scripts/pii-guard.mjs` asks a language model whether text about to become public reveals private information that no word list names — a real person, health or family matters, an employer's internal affairs, a schedule or location, private addresses and internal hosts, credentials. It covers `--text` (exit 1 on block, 3 on flag), `--msg` and `--range` (block refuses; flag warns) and is off unless a local, gitignored `_publish/scripts/pii-llm.json` exists (`pii-llm.example.json` shows the format): providers are tried in order — an OpenAI-compatible endpoint with its key from an environment variable or a file outside the repository, then `claude -p` with no tools, then `codex exec -s read-only` — and the first valid answer wins. Answers must be one JSON object echoing a per-request random id; the text is framed as numbered data between marker lines; the model's own wording is never printed (only the cited `file:line` and fixed categories, so a reason cannot repeat a name it found); if no provider answers, the action is refused (`VORTEX_PII_SEMANTIC=off` skips the layer for one run). The word-list layer runs first, so text with a known hit is never sent — and `--range` now applies it to every line the outgoing commits add as well, which catches commits that bypassed the pre-commit hook (cherry-pick, rebase, `git am`, `--no-verify`). See CONTRIBUTING.md. (Repository tooling; not part of the published packages.)

## [@vortex-os/memory-extended 0.7.8] — 2026-12-05

- **The embedding model is no longer deleted by upgrades.** `@huggingface/transformers` caches the ~470 MB model inside its own package folder (`node_modules/@huggingface/transformers/.cache`), and npm replaces that folder whenever the library version changes — measured: moving 3.8.1 → 4.3.2 removes it — so every library bump made every user download the model again. The model now lives in a per-user folder, `~/.vortex/memory-extended/models` (`VORTEX_MX_MODEL_DIR` or the new `cacheDir` option override it), passed to each pipeline as `cache_dir`; the library's global setting is left alone. On first use, a model already in the old folder is copied over (into a unique temp folder, then renamed into place, so concurrent or interrupted runs never expose a half copy; a copy is made only when config, tokenizer and ONNX weights are all present and unchanged for two minutes, so a download still in progress is not copied; temp folders left by a killed run are removed after an hour). Nothing is downloaded by this step, and background paths keep their no-download guarantee (`localFilesOnly` still fails fast on an empty cache).
- **The default model's precision is fixed at fp32** — the value the library already chose on CPU — so a future library default cannot swap the weight file or move vectors away from an existing index. Measured: 3.8.1 and 4.3.2 at fp32 give the same vectors to about 1e-7, so existing indexes stay valid. A custom `model` keeps the library's own choice.
- Groundwork for moving the library to 4.x in a following release (which clears the `npm audit` warnings that come through it: `@huggingface/transformers`, `onnxruntime-node`, `tar`). It is split into two releases so the model is already outside `node_modules` when the library upgrade replaces that folder.

## [@vortex-os/base 0.18.47] — 2026-12-04

- **The status bar shows when a newer version is out.** The session-start update check used to reach the user only if the agent relayed that line of the injected report, so installs could quietly stay old for weeks. The check now records its result in `data/_indexes/update-status.json`, and the status bar (full and lite) shows a bold yellow `⬆ 0.18.47 available` next to the VortEX version — and `⬆ N add-ons` when installed add-ons are behind — read from that file only (the bar never touches the network). Installed versions are re-read at render time, so updating clears the badge at once; a prerelease is never advertised. When the registry check fails (offline, a blocked corporate proxy) the bar shows a dim `? update check failed` for two days instead of staying silent. `updates.check: "off"` removes the record, so no badge appears. The semver helpers moved to a small dependency-free `semver.ts` so the status bar stays light; versions with leading zeroes (`01.2.3`, `1.2.3-01`, invalid SemVer) are now rejected rather than compared.
- **`vortex init` writes a default `.gitignore`.** The docs said secrets are not tracked by default, but a fresh instance had no `.gitignore` at all, so `data/secrets/` and the rebuildable indexes showed up as untracked files ready to be committed. `init` now writes one when none exists — secrets (`**/secrets/`, `**/credentials/`) and `data/_indexes/` excluded, the two opt-in `!data/secrets/` lines present but commented — and never touches an existing `.gitignore` (exclusive create, so a dangling `.gitignore` link is not followed either). Instances created earlier keep whatever they have; add `data/secrets/` yourself if your `.gitignore` lacks it.
- The update-status cache is written through an unpredictable temp name with exclusive create, so it can never follow a file or link planted at the temp path.
- **The contributor privacy guard checks text you are about to post.** `node scripts/pii-guard.mjs --text <file>` scans a pull-request title/description or a comment with the same denylist and secret patterns as the commit hooks (UTF-16 files, as Windows PowerShell `>` writes them, are decoded by their BOM; a UTF-8 BOM is dropped, and CRLF line ends are handled so line-anchored `^…$` patterns still match) — those texts are public on a public repository but no git hook sees them. (Repository tooling; not part of the published packages.)
- **Dashboard caught up with the product.**
  - *Honest about what it changes*: viewing never changes your records, but a few explicit buttons do (dependency fix, extraction run, code-map add/index/remove); the README and footer said "read-only" and "v3 prototype", and the README's route list was incomplete.
  - *Installed-packages card*: lists `code-map` too, and marks a package when a newer stable version is recorded by the session-start check (same local file as the status-bar badge; no network).
  - *Recent worklogs show their measured time*: `⏱ 06:26→06:39 (13분)`, or the `spans` total with unmeasured units excluded and overlapping units counted once (union, not sum). The frontmatter reader is conservative: quotes, `#` comments, a leading BOM, multi-line `spans: [` lists, date-qualified finishes, impossible dates and an unclosed frontmatter are handled without inventing minutes.
  - *Footer and lifecycle page*: with extraction sync on, opening the extraction view may start a background rebuild (the first one exports existing verdicts to `data/ontos/sync/`); the footer, the `rebuild-ontos` confirmation and the README now say so, and the extraction-tiers diagram says only the pending rows are the dashboard's candidate number.
  - *Candidate counts mean pending review*: the graph and overview counts now include only proposals neither confirmed nor rejected (the same rule as the extraction view); confirmed and rejected rows are kept as records and used to inflate the number.
  - *Network wording made exact*: the version badge reads a local file only; the "run check now" and dependency-fix buttons run `npm audit`, which contacts the npm registry — and any fix button re-runs the health check afterwards.
  - *Explanation pages*: maintainer-instance notes, internal bug numbers and stale "current state" claims were removed (for example the mid-session archive tick is opt-in, off by default); version labels and long-expired "new" badges were dropped from page bodies; the concept guide now uses the same word as the screen for pending items; and the pages now explain the secrets policy, the fresh-start-only relay of the session report, the status-bar update badge, worklog timing, and how the base `source-map` relates to the `code-map` add-on.

## [@vortex-os/memory-extended 0.7.7] — 2026-12-04

- **Ships a `LICENSE` file.** The package was MIT in `package.json` but carried no license text; the MIT notice is now included in the tarball.
- README: no version number in body prose (the data-root resolution note now describes the behaviour without citing a release).

## [@vortex-os/ontos 0.4.4] — 2026-12-04

- README: the design pointer now links the public `docs/ontos-extraction-sync-design.md` in the framework repository instead of the maintainer's own instance.
- Test fixtures use placeholder names only. No runtime change.

## [@vortex-os/computer-use 0.11.1] — 2026-12-04

- **Ships a `LICENSE` file.** The package was MIT in `package.json` but carried no license text; the MIT notice is now included in the tarball. No runtime change.

## [@vortex-os/code-map 0.2.1] — 2026-12-04

- **Ships a `LICENSE` file.** The package was MIT in `package.json` but carried no license text; the MIT notice is now included in the tarball. No runtime change.

## [@vortex-os/base 0.18.46] — 2026-12-04

- **Secrets are no longer tracked by default.** The template `.gitignore` used to re-include `data/secrets/` for every instance. It is now excluded unless you opt in with `"secrets": { "trackInGit": true }` in `.agent/vortex.json` and uncomment the two `!data/secrets/` lines in your own `.gitignore` (meant for a private, self-hosted remote). The session-start report warns when tracked secret files and the option disagree, and when tracked secrets sit behind a public host (github.com, gitlab.com, bitbucket.org, codeberg.org). `loadVortexConfig` gains `secrets.trackInGit` (fail-closed: only an explicit `true`). Existing instances are unaffected: their `.gitignore` is their own.
- **Public-readiness pass.** Root `LICENSE` (MIT), `SECURITY.md` and `CONTRIBUTING.md`; the `code-map`, `computer-use` and `memory-extended` packages now carry a `LICENSE` file (shipped with their next release). README rewritten around the npm install and the five published packages; the plugin-marketplace install path, which never worked, and `.claude-plugin/marketplace.json` are removed; stale version mentions fixed in `CLAUDE.md`, `AI-RULES.md`, `docs/STATUS.md` and the bundled modules' READMEs; `docs/architecture.md` and `docs/roadmap.md` are marked historical. Root `npm test` now runs every workspace's verify suite.
- **Commit-time privacy guard for contributors.** `node scripts/pii-guard.mjs --install-hooks` wires `pre-commit` (added lines + author identity), `commit-msg`, and `pre-push` (outgoing messages and identities, then the release leak scan) against the local, gitignored denylist. Test fixtures use placeholder names only.
- **Test cleanup tolerates a lingering background worker.** The session-rituals verify suite removed its temp instances while a detached worker launched by a session-start run could still hold one as its working directory, failing intermittently with EBUSY on Windows; every temp-dir cleanup in the suite now retries.

- **Cross-checks run as a bounded fix loop (AI-RULES template).** The working loop's "≈3 rounds, MINOR to backlog, exit at BLOCKER = 0" was too short in practice (BLOCKERs still surfaced in round 3) and gave no guard against the opposite failure — polishing on reviewer nitpicks until the hardening outgrows the change. New section *Run cross-checks as a bounded fix loop*: fix every **confirmed** finding regardless of grade (reproduced, or pinned to specific code), reject speculative ones, verify each fix by running something in the same round; skip only over-reinforcement (non-essential hardening larger than about half the change, or needing new files/deps/state), off-scope work, and big structural changes for very unlikely cases — never a fix the change needs to work, never a risky kind. Rounds count cumulatively with a hard cap of 7; exit whenever the final version has no confirmed open finding (plus one refute check after the last fixes); from round 4 continue only while a confirmed BLOCKER/SHOULD-FIX remains. Drift signals cut the loop (same finding in new form, fixes only adding defence, findings wandering off, fixes regressing twice in a row) — but never while a confirmed BLOCKER is open. Same fix failing twice → reset context instead of a third try. A reviewer repeating a rejected finding without new evidence does not change the verdict. Risky kinds (data loss, security, outward or irreversible actions) are confirmed only through stand-ins, read-only queries or code tracing, are never skipped as "unconfirmed", and destructive reproductions never run on production. Reviewer hand-off each round: full intent and constraints, the cumulative diff, and the fixed/rejected/skipped list; the fixer works from a short state summary. The loop also governs security reviews (which now receive the task's constraints too), approvals other rules require — such as user-owned knowledge docs staying proposals — still apply inside it, and the CLAUDE.md template now brings back graded findings with their reproductions instead of the verdict alone. Grounded in Anthropic's Claude Code best practices ("a reviewer asked to find problems will always find something"; reset after two failed corrections) and published results on LLM-reviewer over-correction, critique-only refinement regressions, front-loaded gains and answer-flipping under pushback. The rule was itself cross-checked under its own procedure (Codex: 14 findings in round 1, all applied; round 2 clean).
- **Session start relays the report only on a fresh start.** The SessionStart hook runs on startup, clear, resume, fork and compact, and every run told the agent to relay the full start report — so re-opening a days-old session made it recite the whole ritual unprompted. The hook now reads the payload's `source` (bounded 300 ms, after the `autoRecord.sessionStart` check, BOM-tolerant): startup / clear / unknown keep the relay preamble; resume / fork / compact get a background-only preamble that says not to relay or re-run the ritual but to continue any in-progress task. The report body is unchanged, so always-on rules still reload after a compaction. Known limit: if the `|| npx` fallback re-runs after the first process consumed stdin, it sees no source and relays as before. Codex-reviewed (0 blockers; 3 should-fix applied).
- **Neural-voice download line is platform-neutral.** The session report said "until it lands, computer-use speaks in the built-in Windows voice"; on macOS that voice is `say`. It now says "built-in system voice". The download itself stays on for every platform, because computer-use 0.10.1 plays the neural voice on macOS too.

## [@vortex-os/computer-use 0.11.0] — 2026-12-03

Voice schedule (speak only at set hours) and a fix for the per-session voice ledger.

- **`voiceSchedule` — speak only inside the hours you choose.** New `computer-use.config.json` section, re-read on every call (no restart): one or more `rules` (`days` such as `mon-fri` / `sat,sun` / `weekdays` / `weekend` / `daily` / `fri-mon` / Korean `월-금`, `from`–`to` in `HH:MM`, both inclusive, `to` < `from` crosses midnight and belongs to its start day), an IANA `tz`, a `holidays` file or date list with `holidayMode` `off` (default: silent on holidays) or `rules`, and `includeBeep` (default `false`). It gates the `speak` tool, the turn-end reply hook and watch reflex speech (`say` / `ocr` / `vision`); outside the schedule `speak` returns `{ ok: false, skipped: "voice-schedule", reason }` with a "answer in text only" instruction, and the reply hook stays silent with `skip: "voice-schedule"` in its diagnostics. No section → unchanged (always speaks). A present-but-broken schedule mutes and states why in `reason` (fail-closed — a typo must not make the machine talk at night; the hook logs the reason too); an unreadable holiday file keeps judging by weekday and time and attaches a `warning` to the `speak` result and `scheduleWarnings` to the hook diagnostics (holiday files may carry a UTF-8 BOM; none ships with the package); a config that is not valid JSON counts as broken only when it mentions `voiceSchedule`. Quick switches: `"voiceSchedule": "off" | "mute"` in the file (reaches both the server and the hook), or env `VORTEX_CU_VOICE_SCHEDULE=off|mute` (wins; must be visible to the hook too — `.mcp.json` env reaches only the server). The judgement is a pure module (`scripts/voice-schedule.mjs`) with a new suite `npm run test:schedule` (90 checks: 07:59/08:00/17:50/17:51 boundaries, weekends, holidays, midnight crossing incl. year end, multiple rules, time zones, every malformed field, overrides, config/holiday file reading incl. BOM, the reply hook, and a real MCP server's `speak` / `beep` rendering silently to WAV).
- **Voice ledger reclaims dead and reused owners.** `voice-claims.json` now records each owner's process creation time next to its PID (`created`, the old `map` stays as is for older versions); a claim whose PID is gone **or now belongs to a different process** (creation time differs by more than 5 s) is reclaimed (a process whose start time `Get-Process` cannot read is checked through CIM). Old ledgers without `created` fall back to the server's published `active-tts-pid-<pid>.json`, then to PID presence. Observed 2026-12-03: `{"M1":38596,"M2":45176,"F1":41672}` with 41672 long gone.
- **Leftover voice records no longer mislead the reply hook.** The legacy folder-keyed `active-tts-<cwd>.json` is used only when the server it names is still alive (it previously handed a dead session's voice to the reply hook once every session-accurate record was gone); a server removes its own records on a clean exit, and at startup prunes records of dead servers — skipping files newer than its process snapshot (a server starting at the same moment) and pruning nothing when the process table could not be read (an empty snapshot previously made every other live server's record look dead).
- The MCP server instructions now tell the agent not to retry or work around a `voice-schedule` skip.

## [@vortex-os/computer-use 0.10.1] — 2026-11-29

macOS speech now matches Windows: the neural voice, a distinct voice per agent, and turn-taking between agents.

- **Supertonic neural voice on macOS.** When the model (fetched once at session start, ~380 MB) and `onnxruntime-node` are present, `speak` renders with Supertonic and plays the WAV with `/usr/bin/afplay`; otherwise it falls back to `say`. `VORTEX_CU_TTS_ENGINE=say` (or `heami`) forces the built-in voice. An agent line whose neural render or playback fails falls back to `say` for that line, so a broken or half-downloaded install never silently drops speech. Measured on an M-series MacBook: about 1.2–2.3 s to render one sentence.
- **Agents take turns.** New `scripts/mac-audio.mjs`: the speak lock is a loopback port (127.0.0.1, uid-derived, not configurable so every host shares it). Exactly one process can hold it and the kernel frees it the moment the holder exits, even on SIGKILL — no lock files, no stale-lock reclaim. The agent's own words wait their turn (up to 60 s); automatic alerts are skipped while another host speaks; a waiter whose server died gives up. The process that actually makes sound (`afplay` or `say`) inherits the lock socket, so the lock lives exactly as long as the audio — even if the server or renderer is SIGKILLed mid-sentence (measured: server SIGKILLed, port still held until the sentence ended, then free). A graceful stop also kills the player and waits for it; every watchdog escalates to SIGKILL, and each player gets a small detached reaper that ends it after its time limit even if everything that started it has died (so a suspended player can't hold the lock forever; the reaper is cancelled when the line finishes normally). Once sound has started, a renderer that dies is not replayed by the fallback voice (the player still finishes the line), and only the renderer's marked status lines are read. If listening is refused for lack of permission (a sandbox), speech goes ahead uncoordinated rather than going mute; any other socket error counts as busy.
- **One voice per agent.** Each server holds one voice port (M1, F1, M2, F2, …) for its lifetime, skipping voices a partial download hasn't delivered; with all ten taken it picks one by pid without evicting anyone.
- **Per-server order and bounds.** A server renders one line at a time in submission order (a short line can't overtake a long one), at most four queued; the text reaches the renderer on stdin, not in its arguments; the temp WAV lives in a private `mkdtemp` directory and is removed after playback, on SIGTERM/SIGINT/SIGHUP, or by the next start's sweep.
- Verified live: two servers 0.3 s apart played one after the other with different voices (M1 then F1); a forced render failure was spoken by `say`; a server SIGKILLed mid-sentence (neural and `say`) kept the lock until the sentence ended; stopping or signalling a renderer left no `afplay`, no temp dir and the lock free.
- Audio ducking and the turn-end reply-voice hook remain Windows-only.
- New unit suite `npm run test:mac-audio` (22 checks: exclusive hold, double release, kernel release after a SIGKILLed holder in a separate process, lock held by an inheriting child after the parent lets go, agent wait / reflex skip / timeout / abandon, voice alternation, reuse, partial-download filter, ten distinct voices, no eviction when the pool is full).

## [@vortex-os/computer-use 0.10.0] — 2026-11-29

macOS support, phase 1. The package was Windows-only (`"os": ["win32"]`), so `npm install` on a Mac failed with `EBADPLATFORM` and the instance had to drop the add-on from its dependencies.

- **Installs on macOS.** `os` is now `["win32", "darwin"]` (the workspace `package-lock.json` entry too, so `npm install` / `npm ci` in the source repo no longer fail with `EBADPLATFORM` on a Mac).
- **New in-process macOS backend (`scripts/mac-backend.mjs`)** built only on in-box tools (`osascript` JXA, `screencapture`, `sips`, `afplay`, `say`): `probe` (displays, cursor, Screen Recording permission state — no screen content), `classify_activity` (frontmost app and window title; bundle ids map onto the existing class tables), `capture_screen` (cursor box, region, window title, monitor; point coordinates, presets scale the point size), `poll_change` (32×32 luminance signature, per-`watchId` state in the server process), `beep` (system alert sounds) and `speak` (`say`, first Korean voice). Output contracts match the Windows functions, so the server and `activity.mjs` handle both platforms the same way.
- **Redaction on macOS** follows the Windows rules, tightened for the composited-desktop grab: every visible window of any layer that overlaps the rect is checked (title, app name, bundle id, executable path via `ps`); an unreadable app name or path with a process rule active, or a title rule without Screen Recording permission (checked with `CGPreflightScreenCaptureAccess`), fails closed; the window list is re-read after the grab and a denial on either side discards the pixels. With a denylist active, `window` targeting gives one message for not-found, ambiguous and protected.
- **macOS capture details:** regions spanning a gap between displays are rejected instead of being silently stretched; the pixel cap counts backing pixels; `poll_change` calls on one `watchId` are serialized and the state map evicts its oldest entry instead of clearing all; temp directories are removed on server exit too. The change signature reads `sips`' 32-bit BI_BITFIELDS BMP with its channel masks.
- **macOS speech:** `say` utterances are queued per server (agent speech waits, automatic alerts skip while busy; at most 4 queued), killed on server exit, fed on stdin rather than argv, and `say`'s embedded `[[…]]` commands are neutralized. The voice list is read asynchronously.
- **Security review hardening (macOS):** desktop elements are part of the denylist check (they are part of every grab); a window without a published title counts as unknown under a title rule; helpers run by absolute system path; `poll_change` has admission limits (4 queued per `watchId`, 16 overall); title matching is Unicode-normalized (NFC) and case-folded both ways; the menu bar counts as part of the frontmost app (it shows that app's name and menus); capture inputs are validated (non-finite box sizes or region fields, over-long `watchId`); captures share the 16-call admission limit; SIGHUP (a closing terminal) runs the same temp cleanup as SIGTERM, and request dirs left by a killed server are swept on the next start. While a denylisted app has an off-screen window (minimized, hidden, other Space), grabs touching the Dock's edge band are blocked (a minimized window's live thumbnail sits in the Dock; any window layer, regardless of the minimize-into-app-icon setting); mirrored displays no longer double-count in the display-gap check; `beep` reports `played` and `ok: false` when no sound could be played; on macOS the server instructions list the available tools. On all platforms, an invalid `VORTEX_CU_DENY_TITLES` / `VORTEX_CU_DENY_PROCS` env override (not a JSON array of non-empty strings) is now ignored with a warning instead of replacing the config-file denylist with an empty one, and the process-ancestry probe runs `/bin/ps` by absolute path. All macOS tool calls share a 16-call in-flight cap checked before any temp file is created, and non-string `watchId` / `window` / `detail` / `pattern` values are rejected up front.
- **`publish-verified.mjs --stage`** (or `VORTEX_PUBLISH_MODE=stage`) uploads the verified tarball with `npm stage publish` for approval with 2FA (`npm stage approve <id>` or the website) — the path for "stage only" tokens ahead of npm retiring direct publishing with 2FA-bypass tokens in January 2027. It stages a private snapshot of the verified tarball (re-hashed after the copy) to the public registry (both the default and the `@vortex-os` scoped registry pinned, `--dry-run=false` pinned) with tag `latest` — only for a stable x.y.z newer than the highest published stable version (read directly from registry.npmjs.org with the HTTP cache bypassed) and only when the snapshot's own `package.json` sets no other tag and its `publishConfig` holds nothing beyond access (public) / tag (latest) / registry (public) — npm would apply proxy or TLS options from it to the upload; the printed confirm command uses a fresh cache; the printed follow-up `npm stage list/approve` commands pin the public registry too. Unknown mode values (not echoed), both flags at once, npm older than 11.15, a non-public `@vortex-os` scoped registry, and inherited npm settings that could make npm exit 0 without uploading are refused before any gate runs.
- **Not yet on macOS (phase 2):** `read_ui`, `watch_capture`, `start_watch` / `get_events`, OCR, audio ducking and the cross-process speak lock. These now return a clear "not available on macOS yet" error instead of pointing at helper scripts that never existed.
- `activity.mjs` app tables gained the macOS canonical names (terminal, iterm2, warp, ghostty, safari, iina, quicktime, preview, pages, numbers, keynote, notes, …).
- New unit suite `npm run test:mac` (89 checks: BMP signature incl. BI_BITFIELDS masks, denylist fail-closed and any-layer cases, uniform window-match errors, display gaps, target resolution, clamping, bundle-id mapping, voice-list parsing). Verified live on macOS 27.2 through the MCP server: probe, classify, capture (inline image), poll_change baseline/compare/includeImage, beep, speak (rendered to file), and denylist blocking of capture and classify.

## [@vortex-os/base 0.18.45] — 2026-10-21

Documentation-only release that accompanies `@vortex-os/ontos` 0.4.3; no code changes in base.

- **Dashboard pages describe the corrected worklog-mining count.** The ontos extraction flow page gains a box in its sync section explaining that the session report's ⛏️ line and the `/extraction` list count a record as extracted when its stamp matches either the shared result's input hash or the older local watermark, so a record extracted on the other machine is not shown as pending. The extraction tiers page and the concept guide's "워크로그 마이닝 n/m" row say the same. The count itself (in the session report and on the dashboard's worklog-mining card, both of which call ontos) is corrected by installing ontos 0.4.3.

## [@vortex-os/ontos 0.4.3] — 2026-10-21

- **The worklog-mining backlog no longer over-counts when extraction sync is on.** `enrichmentStatus` (behind the session report's ⛏️ line and the dashboard's backlog tile) treated a record as done only when its stamp matched the legacy watermark, but with sync on the stamp is the projection's `recordInputHash` — so every sync-extracted record counted as pending. Measured on the author instance: the report said 109 pending (34 recent) while the dashboard list and `enrich-ontos --emit` agreed on 13. It now mirrors the emitter: with sync on either stamp counts as done; with sync off only the legacy one (a new `syncEnabled` option; defaults to `.agent/vortex.json`). The dashboard's worklog-mining card uses the same function and is corrected too. Session-start cost unchanged (~150 ms for 446 worklogs). Reviewed: Codex (static; its one SHOULD-FIX — honour sync-off — applied). ontos verify 255/255.

## [@vortex-os/base 0.18.44] — 2026-10-16

Headline: **two machines no longer trip over the same framework update.** Reviewed: Codex (static, 2 rounds) + an empirical pass that ran 30+ edge cases in throwaway repos; session-rituals verify all pass.

- **The same update committed on both machines is cleaned up automatically.** When each machine ran `vortex update` to the same version, each made its own "framework update" commit and the branch reported "diverged" every session. The archive-only auto-seal now also accepts *redundant* local commits — every path such a commit touches already has identical content (same mode and object) on the remote tip, with the ownership manifest compared ignoring its old timestamp. They are dropped and only the archive commits are re-applied, after a `backup/vortex-reconcile-<time>` branch is created at the old state. The branch is moved with `checkout -B`, never `reset --hard`, so a local edit is carried or the move refuses. Anything else on the local side (your own work, a mode change, a submodule change, a commit whose content really differs) still leaves the decision to you. The same reconcile runs right after `vortex update`'s own auto-commit, so the duplicate often never reaches a session start. The seal now also refuses when the remote would overwrite an **ignored** file that exists locally (git otherwise overwrites ignored files without asking, and they cannot be recovered), and archive commits with non-ASCII file names are recognised (paths are read with `-z`).
- **`ownership.json` no longer carries a per-machine timestamp (`generatedAt`).** It made two machines that applied the same update write different bytes, so their commits always conflicted. Older manifests that still have it are read as before.
- **A manifest broken by a committed merge conflict is restored instead of blocking updates.** If `data/.vortex/ownership.json` contains conflict markers, `vortex update` (and `vortex doctor --repair-manifest`) restores the last clean copy from git — preferring the one matching the installed version — after saving the broken file under `data/.vortex/backups/`. A merge, rebase or cherry-pick still in progress is left alone, and so is a manifest that is unreadable without conflict markers (the report now says "exists but cannot be read" instead of advising `init`).
- **The add-on "behind" notice names the right fix.** When the version range in `package.json` already allows the latest add-on, the cause is the lock file, not the pin. Both `vortex doctor` and the session-start report now say `npm update <pkg>` in that case, instead of `npm i` (which does not move a locked version).
- AI-RULES: the session-start paragraph names this third cause of "diverged every session" and tells agents to relay the backup branch as done.

## [@vortex-os/base 0.18.43] — 2026-10-14

- **ontos extraction-sync files are now auto-committed, so they actually reach the other machine.** The sync feature writes its shared files under `data/ontos/sync/`, but nothing committed them: the archive auto-commit covered only `_session-archive/raw/` and `normalized/`, so extraction results and verdicts written on one machine sat uncommitted and never left it unless someone committed by hand — which defeated the feature. They now ride the same pathspec commit, at the same points (session start, session end, the mid-session tick, `vortex catch-up`), whether or not sync is enabled (an absent or unchanged folder adds nothing). Only files with the exact shapes the ontos writers produce are committed (`extract|verdict/<YYYY>/<MM>/<content-addressed id>.json`), as an explicit list — never as a directory — so an in-flight write (a dot-temp file beside its target) or a file of your own placed in that folder is never staged, and a deletion of the whole folder still commits the tracked removals; `data/ontos/local/` and every other path under `data/ontos/` stay out, and so does any other change of yours. The commit message counts them (`+ N ontos sync file(s)`). A large batch is passed to git on stdin instead of the command line, so it cannot hit the Windows argument-length limit. Commits that touch only the archive and/or such ontos sync files count as framework auto-syncs everywhere that distinction matters: the tick's strict push (still refused if any unpushed commit touches another path), the archive-only auto-seal of a diverged branch, worklog-gap detection, and the session-start "uncommitted changes" count.
- AI-RULES: the "Conversation archive sync" paragraph says the ontos sync files ride the same auto-commit. Dashboard pipeline pages (session lifecycle, overall flow) corrected accordingly.

## [@vortex-os/base 0.18.42] — 2026-10-14

- **Session start drives ontos extraction sync when it is on.** With the ontos add-on's opt-in `ontos.sync.enabled: true` (needs `@vortex-os/ontos` 0.4.2), session start runs the full reconcile on EVERY start instead of the rebuild-only-when-records-changed path, because files pulled from the other machine change the graph too. A fresh machine that has no index yet but has received sync files builds it from them. The `🧠 ontos:` line adds shared and local-only counts; the one-time migration (index backup + legacy export) is reported in plain words; cross-machine verdict conflicts get one line, shown once; a reconcile that did not complete, or sync files the reconcile rejected, appear as ⚠️ warnings. A failed reconcile is retried on the next start when its inputs changed, when the failure was transient (busy database, lock, timeout), or after an hour — not on every start. Flag off, or an older ontos without the sync API: behaviour is unchanged (feature-detected, no version pin).
- **Dashboard `/extraction` in sync mode.** The page shows when the shared projection was last built ("동기화 투영 기준 …") and triggers a background reconcile at most once a minute while it is open; per-item extraction keeps going through the ontos CLIs, which reconcile on their own.
- **Dashboard `/extraction` marks still-growing worklogs as 작성 중 (`218f127`).** A worklog dated today, or modified within `dashboard.worklogWritingWindowMinutes` (default 60), is counted separately and left out of 미추출 select-all (per-row extraction is still allowed): every `vortex log` append changes its content hash and sends an extracted entry back to pending, so mining it mid-day was wasted. A selected row that becomes 작성 중 drops out of the selection.
- **AI-RULES: when to offer extraction sync, and what to relay.** The ontos section of `plugins/session-rituals/templates/routers/AI-RULES.md` now tells agents that sync is opt-in, to offer it once to a user who evidently works on two or more machines, to relay the first-start migration line and any conflict or sync warning, and never to touch `data/ontos/sync/` or `data/ontos/local/` by hand. Template-only; `npx vortex update` picks it up (an instance that edited its own copy gets `AI-RULES.md.new`).
- Docs: the README and the shipped dashboard pages (ontos extraction flow and tiers) describe the sync flow.

## [@vortex-os/ontos 0.4.2] — 2026-10-14

Headline: **opt-in extraction sync between machines** (the first two entries below). The fixes after them were found while designing the sync, or queued alongside it, and apply with sync off as well (Codex cross-checked in two rounds: round 1 UPHELD-WITH-ISSUES → fixed; round 2 no BLOCKER, two small reader issues → fixed).

- **Extraction sync between machines — opt-in (`.agent/vortex.json → ontos.sync.enabled: true`; default OFF, behaviour unchanged when off).** With it on, extracting a worklog or transcript chunk on one machine writes a write-once result file under `data/ontos/sync/` that git carries to the other machine, so the other machine never pays the LLM call again; confirm / reject / acquiesce / correct are shared the same way, and both machines compute an identical shared graph. Sensitive candidates and verdicts on them stay in `data/ontos/local/` (git-ignored by its own `.gitignore`). Wired into `enrich-ontos`, `enrich-conversation`, `rebuild-ontos`, the dashboard extraction runner, the dashboard `/extraction` page and session start (🧠 line shows shared/local-only counts; cross-machine verdict conflicts are reported once). **Migration is automatic and guarded:** the first sync reconcile backs the index up to `data/_indexes/ontos.pre-sync-<UTC>.sqlite` (3 newest kept), exports this machine's existing state (settled verdicts → events; anything whose sensitivity cannot be proven stays local; unsettled proposals → `local/legacy.json`), and only then rebuilds — an export failure aborts with nothing reset. `enrich-ontos --sync-status` previews this read-only; `--sync-export-local` runs it explicitly; `rebuild-ontos --full` forces a full source re-hash (otherwise a size/mtime/ctime cache with a full re-check every 24 h). Measured on the author instance (1.1 GB, 409 transcripts): first start ~13 s (one-time), later starts ~1.6 s, `--full` ~6 s; 3,644 of 3,648 existing proposals carried over (the rest explained: 2 ambiguous wikilinks, 1 missing transcript; 204 dropped because their source had since changed). Known limits: an edit that keeps a file's size, mtime and ctime is noticed only at the next 24 h full check; a symlinked source folder can cause one extra harmless retry; with a wrong system clock up to one extra backup may be kept. Reviewed: wiring 7 Codex rounds (final round BLOCKER 0) and 4 empirical passes on full copies of real data (two-machine identical shared graph, flag-off byte-identical to the previous release, concurrent starts serialized, 10 forced kills during migration recovered cleanly). ontos verify 255/255 ×3, session-rituals all pass.
- **Extraction-sync core engine (the library under the opt-in feature above).** The engine for sharing extraction results and verdicts between machines through git (`docs/ontos-extraction-sync-design.md`): immutable content-addressed artifact/verdict files under `data/ontos/sync/`, a full reconcile (deterministic rebuild + reset + replay of every file, ~1.3 s on a 101 MB sample) that yields an identical shared projection on every machine, local-only handling for sensitive candidates, and SQLite's own write lock (`BEGIN IMMEDIATE`) as the cross-process lock. The rebuild core moved from `scripts/rebuild-ontos.mjs` into `src/rebuild.ts` (script output and resulting index verified row-for-row identical on a 1539-file instance). Additive schema only: `objects.origin`, `local_only`/`sensitive_local` flags, tables `proposal_occurrence`, `proposal_asked`, `deterministic_orphans`, `issued_requests`. **One behaviour change for every caller:** writable store opens now set `busy_timeout = 30000` — a second process waits up to 30 s for the database write lock instead of failing after the 5 s driver default (results unchanged; only the wait under contention). Reviewed: design 13 Codex rounds (final SOUND-WITH-CHANGES, BLOCKER 0); implementation 4 Codex rounds + a narrow 5th (last finding fixed) and an empirical harness (two-machine convergence, path containment, concurrent exclusive create, disabled-mode invariance, 14 crash-kill cases — all pass). ontos verify 209/209 (3 consecutive runs).
- **Confirmed conversation knowledge no longer disappears when the other machine confirms something.** `data/ontos/conversation-confirmed.md` is the git-synced home of human-confirmed conversation facts, but `writeConversationRecord` regenerated it from the LOCAL index only — and the index is gitignored. So the next confirm on machine B rewrote the file without everything machine A had confirmed. It now writes the UNION of the file's rows and the local confirmed rows (local wins per id; confirmation is terminal, so a union never resurrects a retracted fact), atomically. A file that is not a readable record — wrong `kind`, a non-array list, or even ONE malformed entry — is refused untouched instead of overwritten. The confirm/reject CLI now refreshes the record even on a no-op (so a retry repairs a previously failed write) and exits 3 with a clear message if the record could not be written, instead of reporting success.
- **A rejected conversation candidate is no longer deleted when its transcript changes.** The stale-candidate purge (`deleteUnconfirmedConversationProposals`) tested only `confirmed IS NULL`, so a human "no" — and its evidence — was wiped and could be re-proposed by the next extraction. Rejected rows are now kept like confirmed ones. A contested (corrected but still pending) candidate is still purged with its stale anchors, deliberately: keeping it would leave a claim the new transcript may no longer make sitting confirmable in the review queue.
- **A confirmed relation written into a worklog survives a rebuild.** Worklog enrichment proposals cite the worklog as their evidence, so confirming one writes the `ontos:` block INTO the worklog — but `rebuild-ontos` never walked `data/worklog`, so that relation vanished on the next rebuild. Worklogs are now walked for their `ontos:` block only; they contribute no objects of their own (measured on a 1537-file instance: object/relation counts identical before and after).
- **Dashboard extraction no longer dies at start on Korean Windows (queued 2026-09-28, `02dea73`).** The console-less runner decoded `codex debug models` with the ANSI code page (CP949), garbling `…`/`—` and failing with "Codex model catalog returned invalid JSON" before a single item ran. UTF-8 is forced around that call and inside the worker job. Economy models that drop the leading `REL|||` are recovered only when the fields look like a fact.

## [@vortex-os/base 0.18.41] — 2026-09-06

- **The handed-off-task rule no longer contradicts the worklog-timing rule about which day an entry belongs to.** 0.18.40 introduced `started:` / `finished:` / `spans:` and stated plainly that a span crossing midnight is date-qualified and the entry stays filed under the **start** day. But the older handed-off-task paragraph — written before any of that existed — still ended with "log it under the finish day", and both sentences shipped in the same `AI-RULES.md`. An agent following the file could file the same 23:50 → 00:10 session under either date depending on which paragraph it read last, which is exactly the ambiguity the timing rule was added to remove. The sentence now says to date-qualify the finish and file under the start day, and names the rule it defers to.
- **Time-recording is stated once, in one place.** The same paragraph re-specified the whole format (elapsed time, finish time, the `started HH:MM → finished HH:MM` line) alongside the Worklog-timing section that owns it — two copies of one contract, which is how the contradiction above got in. It is now explicitly the *reported-to-the-user* layer on top of the always-on stamps and refers to that section instead of restating it.

Both are template-only edits (`plugins/session-rituals/templates/routers/AI-RULES.md`); `npx vortex update` picks them up, and an instance that edited its own copy keeps it (the change is parked as `AI-RULES.md.new`).

## [@vortex-os/computer-use 0.9.6] — 2026-09-05

- **The spoken reply no longer says its opening twice.** A reply that begins with a bold-only line — the shape the agent uses constantly for a lead ("**첫 번째 — 네, 맞습니다.**") — had that line parsed as a heading, which made the paragraph under it `paras[0]`, the very paragraph the conclusion is built from. The outline pass then walked the blocks from index 0, found that same heading, and emitted it again with the same paragraph: the listener heard the opening, then the title, then the opening again (owner report 2026-09-05, reproduced verbatim from the live reply). The opening title is now folded into the conclusion as its headline and its heading is skipped when the outline is built. The skip is unconditional — that is what removes the duplication — while folding the title in is conditional: a title too long for the conclusion cap is dropped rather than pushed past it, so the composer honours `conclusionCap` exactly as it did before. A title that already ends in terminal punctuation no longer gets a second stop appended (`…맞습니다.. 대표님…`), via a small `joinSpoken` helper shared with the outline items.

  Five regression tests cover it (53 total, all passing): the opening paragraph is spoken exactly once, the opening title survives as the conclusion's headline, later section titles still read, no doubled stop, and an over-long opening title is dropped without the duplication coming back. Cross-checked on a local model after the usual cross-model reviewer hit its usage limit; all four of its findings were refuted against the running code — two claimed `TypeError`/`"undefined"` paths that the existing early return and the `|| ''` fallback already close, and its proposed `blocks[0]` "optimisation" would have picked the wrong heading when two headings precede the first paragraph (verified: current code picks the nearer one, the shortcut picks the further one).

## [@vortex-os/code-map 0.2.0] — 2026-08-28

- **`impact <symbol>` answers instead of listing.** It printed a flat set of candidate file names, every line tagged `(file-level, over-approximate)` — 43 names for one symbol, no order, and no way to tell how much of the answer was missing. A reader takes that list for the whole answer, which is precisely how a thin result gets read as "nothing else is affected". A symbol query now leads with **confirmed use** (exact `file:line` sites, calls *and* references, grouped by file and ranked by site count, each carrying its resolution grade), **areas touched**, **blind spots** (other definitions sharing the name, sites the index could not pin to any definition with their reasons and counts, and whether the symbol is re-exported), and a closing **verdict** — `N confirmed / M unknown` — that says plainly when the list is a LOWER BOUND. Measured on the framework's own `parseFrontmatter`: 20 confirmed sites in 18 files, plus a warning that two other definitions share the name and 6 sites could not be pinned to any of them. The 2-hop file-level expansion is unchanged and still printed, now labelled as the wider net instead of mixed into the precise part.
- **An ambiguous symbol name no longer reports a missing file.** `impact parseFrontmatter` (three definitions in the tree) fell through to the file branch and answered `no file matching 'parseFrontmatter'` — which reads as *not indexed* when the real answer is *say which one*. It now lists the candidate definitions, the way `callers` already did.
- **The declaration site is no longer counted as a use of itself.** The defining file appeared in its own impact list as a one-line "reference". Excluded by exact position, so a recursive call elsewhere in the body still counts.
- **`code-map remove-target <name|root>`** — until now a repo could be registered and indexed but never removed, so a repo tried once stayed in the target list and in the index forever. Destructive, so it is a **dry run unless `--yes`**: without the flag it only reports what would go. `--keep-index` unregisters but leaves the rows; `--vacuum` returns the freed pages to disk (a plain delete leaves them on SQLite's free list). The registry entry and the indexed rows are looked up independently — an analysis can outlive its registration and a target can exist with nothing indexed, and reporting them as one thing hides both cases. A vacuum that loses the race against another reader is not fatal: the DELETE has already committed by then, so failing there would report a successful delete as failed.
- API: `store.ts` gains `projectFootprint` and `deleteProjectRows` (one `DELETE FROM projects`; the rest follows through `ON DELETE CASCADE`, with `PRAGMA foreign_keys = ON` set at open), `scan.ts` gains `removeTarget` (the selector is matched as a solution NAME first and treated as a path only when it looks like one, so a bare name can never be path-resolved against the instance root and hit an unrelated target).

## [@vortex-os/base 0.18.40] — 2026-08-29

- **Worklogs now record when the work started and finished, so working time can actually be summed.** The owner tracks their own utilization from the worklog, but nothing in the framework recorded a clock: the only timing rule covered *handed-off, unattended* tasks, and the worklog scaffold wrote `created` / `updated` / `tags` and nothing else. In practice the agent improvised — six entries between June and August carry ad-hoc spans like `## 0.14.3 배포와 실전 판정 (00:20~02:50)` or `핸드오프 총 소요 04:01→04:31 = 31분`, each in a different shape, none of them addable. `ensureWorklogEntry` now stamps `started: "HH:MM"` (the creation clock), `finished: ""` and `spans: []` into every new entry's frontmatter, and a new always-on rule makes the agent responsible for the two values being *true* rather than merely present: correct `started:` when the file was written later than the work began (wind-down writes, backfills) by taking the clock from the session-start report rather than reconstructing it afterwards, fill `finished:` when the unit ends, leave it `""` while the work is open rather than inventing a value, and open the body with one human-readable `⏱️ 06:26 → 06:39 (13분)` line. The rule applies to **every** worklog including short ones — for a utilization total, a skipped short entry is an error, not a tidy omission — and the handed-off-task rule is now explicitly the *reported-to-the-user* layer on top of it, not a replacement. Verified by running `ensureWorklogEntry` against a scratch data dir: the file's `started: "06:45"` matches its own `_0645` filename stamp.

  A cross-model review of the first cut caught four defects, all fixed before release. **Midnight spans were wrong by a day**: the draft inherited "log it under the finish day" from the handed-off-task rule and also said to write `익일 HH:MM`, so 23:50 → 00:10 produced an entry dated to the finish day claiming a span that started that evening and ended the *next* night. A crossing span is now date-qualified (`finished: "2026-08-30 00:10"`) and the entry stays filed under the **start** day. **Clock values are quoted**, because unquoted `12:34` is a sexagesimal integer (754) under a YAML 1.1 loader while `06:45` stays a string — the same field handed consumers different types depending on the time of day. **Concurrent sessions must be unioned, not summed** — this instance supports concurrent sessions, and two of them each recording 10:00–11:00 is one hour of the day, not two. And **backfills no longer manufacture a lower bound**: a commit timestamp bounds the finish, not the start, so an unsupportable start is now recorded as `started: ""` and declared unavailable rather than guessed into a plausible-looking number. Known limitation, documented rather than engineered around: local wall-clock `HH:MM` cannot represent a DST transition (irrelevant in KST, where this is used).

  The owner then caught the remaining hole before release: **one worklog usually holds several work units, and a single start/finish pair counts the gaps between them as worked time.** The 2026-08-29 entry that prompted this held five units across a session with real breaks in it, so its envelope overstated the work by roughly the length of those breaks. Entries therefore also carry `spans:` — one `{start, finish, what}` block per unit — and a utilization total is computed from `spans` **when it has entries**, from the envelope otherwise. The owner's second condition shaped the rule more than the format did: **every endpoint must be observed, not estimated.** A second cross-model pass over that draft returned three more blockers, all fixed. The scaffolded `spans: []` **defeated the fallback it was supposed to trigger** — a presence-based reader would union zero entries and report a 60-minute day as zero — so the condition is now "has entries", stated in the rule and in a note to consumers in the code. **Cross-midnight was fixed for the envelope but not for spans**, which had no dated form at all, so a 23:50 → 00:10 unit was indistinguishable from reversed garbage; endpoints now accept `"YYYY-MM-DD HH:MM"` and a unit running past midnight must use it. And the observation rule **could not actually be followed in the most ordinary case**: the injected clock marks user *turns*, so two units completed inside one turn have no clock at the boundary between them, and the rule as written left the agent choosing between a fabricated number and marking everything unmeasured — it now requires running a real time command *at* each boundary, with the turn stamp valid only when the boundary genuinely coincides with it. A `- "06:26-06:39 이름"` packed string was also replaced by the structured block, because a name containing a quote produced invalid YAML. An endpoint that was not observed is left `""` and excluded from any reported total (a half-measured span still tells the truth about its measured half), and the union-not-sum rule for concurrent sessions applies across `spans` entries as well as across files.

## [@vortex-os/base 0.18.39] — 2026-08-28

- **Code-map visualisation: changing the repository now redraws the call graph.** In 함수 호출 지도 mode the project picker only refreshed the function list — the canvas kept the previous repository's graph and the search box kept its symbol, so switching repositories looked like it did nothing (owner report 2026-08-28). Two causes: the change handler redrew for the file view only, and  stops the animation loop when the graph is cleared without erasing the last frame, so the old picture stayed painted. Switching now discards the graph, the seed, the zoom, the navigation history and the search box, clears the canvas explicitly, and — as the page already does on boot — seeds from the new repository's most-called function so the view is never blank. Verified by driving the real page: with the old handler the search box stayed on the previous repository's symbol and the canvas pixel count did not move; with the fix both change.

## [@vortex-os/base 0.18.38] — 2026-08-28

- **The code-map delete confirm no longer reads as "delete 35 files".** 0.18.37 shipped the confirm step as `<repo> · 35개 파일 삭제?`, and the owner asked the obvious question within minutes of seeing it: *which* files? The number is how many file records the index holds for that project, but on a red button next to a repo path it reads as the repo's own files — and for the instance target (root `.`) that is a genuinely alarming sentence. It now says `색인 35개 파일분 삭제?` ("delete the index entry covering 35 files"), and an unanalyzed target reads `아직 분석 안 함` instead of `미분석`. Nothing about the behaviour changed: the delete removes rows from `data/_indexes/code-map.g<N>.sqlite` and the entry in `code-map.targets.json`, and never touches a source file — verified by registering a throwaway repo, deleting the analysis, and confirming all three of its files were still on disk.

## [@vortex-os/code-map 0.2.1] — unreleased

- CLI help now describes what `impact` actually does. 0.2.0 changed the behaviour and the README, but left the built-in usage line reading `change-impact candidates (2 hops)` — so `code-map` with no arguments contradicted both the README and the command. Caught in the clean-room check right after publishing 0.2.0; not worth a release on its own, so it rides the next bundle.

## [@vortex-os/base 0.18.37] — 2026-08-28

- **The code-map dashboard can delete an analysis.** The page could register a repo and run an analysis but never remove either, so a repo tried once stayed in the target list and its rows stayed in the index — invisible weight that only grew. The target table now carries a delete control with an **inline two-step confirm** (a browser `confirm()` blocks the whole page, and an accidental single click is unrecoverable); the confirm step names what is about to go — the repo and its file count — and reverts on its own after eight seconds of no answer. **An analysis whose registration is already gone is listed too**, marked "등록 없음": drawing only the registered targets left those rows unreachable forever while still occupying the database.
- The route (`POST /api/code-map/remove-target`) carries the same protections as the other mutating routes (POST + the dashboard's own header + same-host origin), accepts a **name only** — never a path, so it cannot address anything the target list does not name — verifies the name matches a real target or a real indexed project before acting, and then delegates to the CLI. Store-schema knowledge stays in one place; the dashboard never deletes rows itself.
- Requires `@vortex-os/code-map` ≥ 0.2.0 for the delete control. With an older add-on the command is unknown and the CLI exits non-zero, so the job log shows a visible failure rather than a silent no-op.

## [@vortex-os/base 0.18.36] — 2026-08-24

- **`/ontology` now draws the SCHEMA, not a second copy of the knowledge graph.** 0.18.35 added the page but fed it the same instance data as `/graph`, which the owner caught immediately: both headers read "857 objects", so one of the two pages was redundant. The page now draws the vocabulary — object types as nodes carrying their live counts, and each RELATION as a node between them. Making relations nodes was the second attempt: with only types as nodes, a same-type relation (problem --recurs-as--> problem, 229 of them, the largest fact in the graph) has zero length and cannot be a line, so the first version drew concentric rings tangent to the node and the owner's reaction was "I have no idea what those circles are". As a bipartite graph the round trip becomes an ordinary path (`problem → recurs-as → problem`), the special geometry disappears, and the picture stops understating itself — 7 nodes/8 edges became 21/24, with the four allowed-but-never-used relations finally visible as unconnected nodes instead of zeroes in a table. Edges are the type pairs actually OBSERVED, not the rule table expanded: expanding an open domain (`relates-to`: anything → anything) connects every type to every type and reads as noise, while dropping those relations made the `doc` type vanish from the canvas entirely.
- **The schema is not a dead end: clicking a type or relation lists its real instances (`/api/ontology/instances`).** An ontology holds no individual facts — that is what it IS — but two layers with no door between them make one of them a closed room: 281 documents on screen and no way to reach any of them. The new endpoint reads the trusted layer only (proposals would contradict the page's premise) and returns a type's objects or a relation's actual pairs; picking one opens `/graph` with that node selected (`?focus=`), and a type's whole set is one click away (`?types=`). Arriving via `?focus=` skips the opening animation, because "show me this node" and "show me the shape of everything" are different intentions. Rows whose object has no relations are dimmed, unclickable and explain themselves on hover — the graph only draws what is connected, so those would have zoomed into empty space, and finding that out after a new tab opens is too late (4 of a 6-row sample were in that state, so it is common, not an edge case).
- **Dashboard: the superseded hand-written `ontology.html` is gone.** The page was replaced by the generator in ontology mode and nothing referenced it any more. Keeping a second renderer alive was itself the bug: it drifted from the real viewer on node shape, size, intro length and performance across three rounds of owner reports before the switch, and leaving the file behind would invite the same confusion about which one is the real screen.

## [@vortex-os/ontos 0.4.1] — 2026-08-24

- **Schema synthesis and the drill-down live in ONE file each, because the same class of mistake happened five times in one session.** Every screen-level change went into one of the two renderers and not the other: always-on labels (2D only), edge relation names (switched off in 3D only), the drill-down (2D only), `?focus=` handling (2D only), and then a hook attached to one of two intro-completion branches inside a single file. A rule saying "change both" was already implied and lost five times, so the answer is structural rather than procedural: `schema-graph.mjs` owns the data synthesis and `drilldown.js` owns the shared screen behaviour (instance lookup, `?focus=`/`?types=`, the tooltip, and its own stylesheet — the viewers' CSS is split across two files too). Both generators embed the same file, so building it for one renderer only is no longer possible. Three display rules (label condition, isolated-node handling, edge-label condition) are still duplicated and are the honest next candidate.
- **3D node size is scaled to the layout, not fixed in world units.** On a 7-node schema the nodes covered five times more screen than on the 858-node graph, and the reason was not the size constant — replicating the force layout in Node and measuring it showed the overview camera distance is `LR * 2.2`, proportional to the layout radius, while sprite size is absolute: a small graph pulls the camera in and the same sprite fills far more of the frame. `baseScale` is now multiplied by `min(1, LR/1100)`, which is a one-way correction — the large graph's coefficient is exactly 1.0 and nothing about it changes. Shrinking the constant instead, the obvious guess, would have shrunk the knowledge graph too (its `baseScale` is the LARGER of the two).
- **3D edges carry their relation name, and selecting an unconnected node no longer freezes the view.** In 3D a relation was only distinguishable by colour, so the legend had to be memorised; a pool of 40 reused labels covers the focused node's edges (all edges in schema mode, matching 2D) without creating one object per edge in a 398-edge graph. Separately, sprites are only built for connected nodes, and `?focus=` made it possible for the first time to select a node that has none — `updateLock()` dereferenced `selected.sprite` unguarded, the animate loop died mid-frame, and the last rendered frame (the intro spiral) stayed frozen on screen while the detail panel looked perfectly fine. A new entry path widened an assumption the old code was entitled to make.
- **2D: clicking empty space returns to the full view, and focusing a node actually zooms.** The background click cleared the selection but left the camera where it was, unlike 3D. The zoom floor was also `max(view.k, 1.5)`, which does nothing when the fit zoom already exceeds 1.5 — true for any small graph, so the schema view centred without magnifying. It is now relative to the fit zoom (1.9×) with the old floor kept for large graphs, so the behaviour is unchanged where it already worked.
- **Vocabulary display gaps: `sibling-of`, `enforced-by` and `documented-in` had no Korean labels in either viewer** (added in 0.4.0 to the model but not to the label maps), and `doc` was missing from the type colour/label maps, so documents fell back to grey and got no filter chip.

## [@vortex-os/base 0.18.35] — 2026-08-23

- **A worklog's HEADING carries its topic, not just its filename.** `vortex log <section>` passes the section title as the filename keyword, so the file was named after the work while the document opened with a bare `# <date> worklog` — the generic-FILENAME guard added in 2026-06 had only fixed half of the problem, and the other half went unnoticed for months (owner report 2026-08-23). `ensureWorklogEntry` now derives the default title from the same source that named the file, keeping the raw text rather than the slug and capping it, so a day's entry reads as what it was about. A body-only auto-net create keeps its previous behaviour.
- **Dashboard: an ONTOLOGY view beside the knowledge graph (`/ontology`).** `/graph` draws everything the instance knows; the new page draws only what CONFORMS to the ontology — canonical typed ids from the trusted relations, each edge labelled with its relation type in English and Korean — and puts the domain/range rule table on screen next to the picture, because the vocabulary and the rules are what make a graph an ontology and hiding them makes the two indistinguishable. Proposals are counted but never drawn. Interaction mirrors the existing viewer on purpose (2D/3D switch, fit, collapsible legend, type and relation filters, label search with Enter-to-jump, node dragging, click to pin focus which recentres and dims non-neighbours, Esc to clear); labels scale with zoom, sub-linearly and clamped, because a fixed screen-space size stayed unreadable however far you zoomed in. Served from `/api/ontology/graph`, which reads the rule table from the installed ontos add-on rather than restating it, so the two can never disagree.
## [@vortex-os/ontos 0.4.0] — 2026-08-23

- **Wikilink candidates are STORED instead of counted and dropped, with a lifecycle contract.** The extractor always found the `[[wikilinks]]` in a record's prose and the rebuild only counted them, so a connection the author had already written was discovered and discarded on every run (measured on the maintainer instance: 221 distinct pairs, 151 of them with a resolvable target). Two new tables: `link_candidates` (canonical key, the anchor LINE the link sits on, occurrence count, generation, `stale_at`) and `link_adjudications`. The lifecycle is specified beside the tables rather than implied — a rebuild bumps a generation, upserts every sighting and stamps whatever it did not see as stale (never deletes: the row carries a human verdict and the link may come back), and the ACTIVE set is a defined predicate. A human verdict is keyed to the ANCHOR HASH, not the file: editing an unrelated paragraph keeps a dismissal, rewriting the sentence that carried the link re-surfaces it for a fresh look, and reverting restores the old verdict. `enrich.pendingLinkCandidates()` is the typing worklist — it drops candidates whose target does not resolve and those already connected in the trusted graph (32% of resolvable candidates were duplicates of relations the author had declared elsewhere; an unfiltered pilot spent 3 of 8 passes re-deriving existing edges). Anchors are a WINDOW around the occurrence, not the head of the line: a long bullet ran past the cap and cut off the very link the anchor was supposed to explain (4 of 92 candidates unjudgeable until fixed).
- **Three relation types and one object type, each added from measurement rather than taste.** Of 92 candidates typed by hand, 42 could not be expressed at all. `sibling-of` (rule↔rule, symmetric) covers the 36 that said "same family / boundary drawn between these two rules"; `enforced-by` (rule|decision → action) covers "what actually stops this from recurring" and is the neighbour of `resolved-by`; `documented-in` (anything → doc) covers every one of the 74 links that pointed at a document for detail. The new `doc` object type is the user's own documents — project, reference, report and personal-record roots — and exists because those 74 links had nothing to attach to. Every addition is narrow in domain/range so none can drift into a second catch-all, which also means the existing checks (deterministic extract / proposal validate / promote) reject a wrong-typed pair with no new machinery. Compile-time exhaustiveness now guards the runtime vocabulary lists: `DOMAIN_RANGE` was already forced by its Record type, but a missing entry in `RELATION_TYPES`/`OBJECT_TYPES` would have made the vocabulary check reject a legal relation while everything still compiled.
- **Nested source trees are collected, and ids stay stable while doing it.** The walker was a flat readdir, so a nested root contributed nothing — measured, `Projects/` had 0 files at its top level and 223 below it. It is now a sorted recursive walk that never follows symlinks (`withFileTypes` uses lstat semantics, so a symlinked file is not `isFile()` and a symlinked directory is not `isDirectory()`; nothing outside the root is reachable and a self-pointing link cannot loop, without a realpath check). The identity slug is the path RELATIVE to the source root, which makes a file sitting directly in a root keep its exact legacy basename id while nested files get a path-shaped slug — the 12 measured basename collisions (README.md, SKILL.md, _TRACKER.md …) stay separate objects instead of merging. A global preflight refuses the whole rebuild on an id collision before opening the store, rather than discovering it mid-insert with a merged graph already written. Because path ids broke the way a human writes a reference, the resolver now also indexes the last path segment and strips a trailing `.md` from a ref: without that, `[[작성필요-문서-리스트]]` and `"Projects/…/방향검토.md"` silently failed (15 of 19 rejected `relations:` entries on the maintainer instance were only this).
- **A record's privacy travels with its objects, and the cross-vendor gate enforces it.** The egress gate only ever sees a triple and a short quote, so it could not know that a label came out of a personal record — "never send personal records" was a promise nothing enforced. Objects now carry the source record's privacy class, `store.egressBlockedFor()` resolves a triple back to a verdict, and the gate consults it before the content scan: a private endpoint keeps a cross-model proposal at self/LOW even with egress switched on. Relations deliberately have no privacy column of their own — deriving it from the endpoints removes any path for a denormalised copy to go stale. Two different unknowns are separated on purpose: an unrecognised frontmatter value (`private`, `confidential`, a typo) is treated as PRIVATE, while an ABSENT field falls back to the source root's declared default. Failing closed on the absent case would have blocked the entire failure ledger (227 of 227 entries carry no privacy field) and with it the cross-model verification that ledger benefits from most. Worklog and personal-record roots default to private.
- **The graph is consulted automatically, not when the agent remembers to.** A standing instruction loses against task focus, which this instance's ledger records repeatedly, and the existing prompt router only ever injected directives ("go look this up"). `scripts/prompt-context.mjs` is a UserPromptSubmit hook that looks the prompt up and hands over the facts: matched objects with their typed relations, a failure class's recurrence count and covering rules, and proposals labelled as proposals so they are hedged rather than asserted. It searches the graph AND, when the recall add-on is present, memory bodies and past-conversation chunks — the graph knows typed relations, recall knows what was actually said. Quiet by design (nothing matched ⇒ no output), capped (2 objects / 3 relations / 2 proposals), ranked by how many distinct prompt terms pointed at an object, and silent on every failure path. Measured: "연구소 증빙 신성장 항목 어떻게 했었지" returns the 8/14 decision, its 7/30 basis and the relevant conversation in 1.4KB and ~150ms.

## [@vortex-os/computer-use 0.9.5] — 2026-08-23

- **Packaging fix: two runtime modules were missing from the published tarball, which silently killed both the MCP server and reply-voice.** This package lists its ship-set file by file, and `scripts/proc-ancestry.mjs` (added 2026-07-21 for the session-accurate voice lookup) and `scripts/num-hangul.mjs` (spoken Korean numerals) were never added to that list — so 0.9.4 shipped without them while the shipped `scripts/mcp-stdio.mjs` imports the first and `scripts/speak-reply-hook.mjs` imports both. On a clean install the server aborted at startup with `ERR_MODULE_NOT_FOUND` (no `speak` tool, and no published TTS settings for anything else to key off), and the Stop-hook backstop died the same way *before* it could append its `reply-voice-diag.jsonl` line — so replies just went silent with no trace to read, which is how it stayed unnoticed. Found 2026-08-23 from an owner report ("the reply voice hasn't been working lately"); the diagnostic file's last entry predated it by days, which is what pointed at the hook dying rather than staying deliberately silent. `npm pack --dry-run` now lists both files. A repo-wide sweep found no other package shipping code that imports a file left out of its ship-set — the other modules list the whole `dist` directory, so the same slip is structurally impossible there; only this package enumerates individual files.

## [@vortex-os/base 0.18.34] — 2026-08-22

- **`/reindex` accepts a folder case or a path, not just the exact category name.** `reindex Projects` or `reindex data/_memory` errored `Unknown reindex target` because the argument was matched case-sensitively and exactly against the lowercase category names (`projects`, `_memory`, …) — yet those are the natural things to type (the on-disk folder is `Projects`; a path is the obvious way to point at it). The command now normalizes the argument (path basename + lowercase) before matching, so `Projects`, `PROJECTS`, `data/_memory/`, and `Decision-Log` all resolve. A non-blank argument that normalizes to empty (e.g. `/`) still hits the unknown-target error rather than silently reindexing everything, and a missing/blank argument still reindexes all targets. (Promoted upstream from a wrapper the maintainer instance had put around the CLI, so every instance gets the fix. Verified with a clean typecheck+build, a Codex static pass that caught a slash-only regression in the first cut, and an empirical run across the full argument matrix.)

- **`CLAUDE.md` router template: the "pass source on stdin" note is no longer fused into the "Privacy note (cross-vendor)" paragraph.** 0.18.33 prepended the new stdin instruction to the front of the existing privacy paragraph, so two unrelated topics read as one dense block. Restored to separate paragraphs — pure reflow, no content change.

## [@vortex-os/base 0.18.33] — 2026-08-21

- **Working loop: two reviewer kinds, one that reads and one that runs (promoted from measured evidence, 2026-08-20~21).** The loop already told agents to have a *separate* skeptic check significant work and to prefer model diversity; overnight measurement showed model diversity is not the only axis. A silent UTF-8 corruption bug — buffers concatenated onto a string, mangling every multi-byte character that straddled a 64 KB chunk boundary while `JSON.parse` still succeeded — survived a full static cross-model code review and was caught by a tool-capable reviewer that ran the code and counted bytes; the static reviewer, in the same session, found cache-invalidation and lock-race defects that no test exercised. So the loop now names both: a **static** reviewer that reads design / contracts / logic, and an **empirical** reviewer instructed "when you suspect something, run it and measure". It also warns against removing a reviewer's ability to verify — telling a tool-capable reviewer "just judge the text below, no need to open files" strips the exact capability you are paying for. `CLAUDE.md` maps the two onto `codex exec -s read-only` (static) and a Task sub-agent with tools (empirical), and asks for non-overlapping lanes so the two results stay independent.

- **The completion criterion is BLOCKER = 0, not "zero findings".** Four consecutive adversarial rounds on one tool never once returned "good to go" — each found something new — so a zero-findings bar is unreachable and in practice becomes a bar quietly lowered. Check loops now grade every finding **BLOCKER** (stop: data loss, corruption, unrecoverable state) / **SHOULD-FIX** (usable; record and fix) / **MINOR** (backlog), require the reviewer to grade its own findings, and exit on BLOCKER = 0.

- **Verification asks for refutation; discovery asks for defects.** "Confirm these six are resolved" invites a plausible yes about your own fix. The cross-check rule now separates the two phases: when checking a fix you claim to have made, instruct the reviewer that the default verdict is *refuted* and that a finding counts only with a concrete reproduction (inputs/state → wrong result). It also says to put the verdict in a fixed line at the END of the output and read it from the tail — scraping it with a keyword search misread a negated sentence as its opposite, a recorded and repeated miss.

- **Run the cheapest real thing before reviewing the plan.** Three rounds of design review over a 400-line spec missed two defects that one 19-second real input surfaced immediately. The loop now puts one real end-to-end execution of the smallest real case ahead of further prose review, and spends the review effort on what that run did not settle.

- **`CLAUDE.md`: pass source to `codex exec` on stdin, not as an argument.** Tens of KB of source in the prompt argument dies with "Argument list too long" and wastes a whole round.

## [@vortex-os/code-map 0.1.2] — 2026-08-13

- **P1b: package/absolute import resolution — bare specifiers now resolve through project configuration (owner-directed 2026-08-12 morning).** New `projconfig.ts` loads a per-project resolve config at index time: **tsconfig/jsconfig `baseUrl`+`paths`** (JSONC with string-aware comment/trailing-comma/BOM handling; `extends` chains resolved with each option kept relative to its ORIGINATING config; the DEEPEST config governs its subtree — an alias-less nested config shields it — and within it the most specific single pattern wins, never tried cumulatively; explicit `paths:{"*"}` outranks the synthesized baseUrl rule; an invalid explicit baseUrl discards its dependent mappings rather than silently rebasing), **workspace package names** (package.json name → dir + main/module/types + index fallbacks), **Python absolute imports** (project root + conventional src roots first, importer-dir heuristic last; relative imports now refuse to climb past the root and prefer packages over same-name modules), and **PHP PSR-4** (composer autoload+autoload-dev, empty-prefix `use` for global classes, all matching prefixes as fallbacks, case-insensitive per PHP semantics). Everything generates CANDIDATES only — a wrong alias can at worst propose a file that does not exist; absolute/drive/UNC targets are rejected, never re-rooted; Node builtins (from `node:module`) are excluded. **The resolve config is hashed into `projects.config_hash` and recorded only together with the resolution it produced** (crash-safe), so editing tsconfig/composer re-resolves the whole project on the next incremental run — including the zero-source-files-changed case; a NEW file re-resolves unresolved and non-relative (multi-candidate) imports, so late-arriving alias targets attach. Codex adversarial rounds: 3 (10 → 9 → 2 findings, all 21 applied; workspace dependency boundaries / `exports` maps / `moduleResolution` modes documented as v2). Verify suite 79 → **87 checks** (alias/baseUrl/extends-origin/absolute-import/PSR-4 resolution, tsconfig+composer edit re-resolution, late-file re-attach). Measured on the real corpus: typed receiver resolutions 530 → **634** (framework TS 112 → 216 — the `@vortex-os/*` cross-module imports now bind), 3,421 imports pinned to files.

- **P1a: declared-type receiver resolution — `obj.method()` now resolves when the receiver's type is statically PROVABLE (owner-directed overnight run 2026-08-12; index v4 → v5, first `index` fully rebuilds).** The single biggest fidelity gap ("in OO code the call graph looks empty") gets its first real cut: extraction records `edges.receiver_type` when a receiver's type is visible — JS/TS: parameter/variable type annotations, `new T()` initializers (function/block/module scope), class field types (declarations, TS constructor parameter properties incl. `readonly`, single-write constructor inferences); Python: annotated params/assignments, `x = T()` bindings, `self.x` field types; PHP: typed params, `$x = new T()`, typed/promoted properties, `Foo::bar()` static scopes (case-insensitive lookups per PHP semantics) — and the resolver grades the edge `resolved`/`receiver-typed` only when the type name provably maps to a class (same-file unique class or import binding through the effective-export chain; NEVER global inference) and the method exists on it; a known class without the method becomes `typed-method-not-found` (needs-type bucket, inheritance is v2). **The safety spine — "no type beats a wrong type" — was forged across 3 adversarial Codex rounds (11 → 8 → 7 findings; 23 applied, 3 declined as safe-direction misses):** qualified names are dropped, never shortened (`ns.Foo` ≠ local `Foo`); a type name shadowed by any value binding or type parameter (function OR class level) is untrusted; constructor-inferences die on ANY second write (reassignment, `x++`, destructuring, arrow-body writes, other-method field writes, Python `global` writes, module-level rebinding) while annotation types survive where the language enforces them (TS) and die where it doesn't (Python/PHP); `this.x` applies only where `this` is provably the instance (class-body non-static methods and arrows within, object-literal methods excluded); PHP frames are opaque (no implicit capture; arrows transparent but still shadowing). Incremental correctness: `receiver_type` participates in name-level invalidation (renaming class T re-grades every edge typed through T — proven by the fixture that ONLY this condition can re-grade). Verify suite 54 → **79 checks**. Measured on the real 5-repo corpus (862 files): **530 calls newly pinned** `receiver-typed` + 53 upgraded to precise `typed-method-not-found` pointers, out of 3,243 captured types — the uncaptured remainder overwhelmingly awaits P1b package/absolute-import resolution (the types come from bare/aliased imports v1 cannot map to files yet). Documented residuals (declined or v2): TDZ-before-init mis-grades runtime-broken code, static/instance method distinction, inheritance, PHP closure `use`, Python own-`self`-param shadow, module TS annotation over-poisoning (conservative miss), PHP case-insensitive import lookups, field-initializer arrow `this`.

- **P0 of the direction shift "from viewing pictures to answering questions with artifacts" (owner decision 2026-08-12, decision-log `2026-08-12-codemap-direction-outputs-over-viz`): trust foundations.** Market evidence (Sourcetrail/CodeSee dead; CAST/CodeScene/Sourcegraph sell impact-analysis/hotspots/search, not graphs) + a Codex adversarial round ("don't wrap an incomplete graph in pretty reports — agents read an empty callers list as 'no impact', humans don't") set the order: accuracy/uncertainty semantics FIRST, fidelity next, reports after. This release ships the semantics: (1) **Reproducibility stamp** — `status --json` (new) and `export` now carry `schemaVersion`, `generation`, `codeMapVersion`, `analyzerVersion`, and per-project `indexedHead`/`dirtyAtIndex`/`parseStatus` buckets, so two artifacts are comparable and an old one is explainable. (2) **Verified freshness** — `status` and symbol queries now run one cheap `git rev-parse` per project and say `STALE (indexed abc123, repo now at def456)` instead of the old "probably-fresh, not verified" shrug. (3) **Blind-spot notes** — `callers`/`impact` on a METHOD warn that v1 does not type-resolve receivers (with the count of same-name unresolved receiver sites that MAY belong to it); queries seeded in php/java/go state that cross-file resolution is structurally under-connected in v1; an empty answer distinguishes "no such symbol" from "the index is EMPTY". Together these make a thin answer read as *thin analysis*, never as *no callers* — the precondition for the P2 impact-report artifact.

## [@vortex-os/base 0.18.32] — 2026-08-13

- **Dashboard code-map graph: nodes no longer vanish on link-dense projects (owner report 2026-08-12).** The force layout's link impulse grew with (distance−110)×distance, so a high-degree hub file (measured: one framework file with 367 connections after P1b import resolution multiplied the links) blew the velocities up to Infinity → every node's position went NaN → the whole graph appeared briefly and then disappeared. Reproduced headlessly with the REAL project topology (uncapped: all 260 nodes NaN; capped: stable at ≤13px/frame). Fix: per-link impulse capped (±6) and per-node velocity capped (±16/frame) — layouts on sparse graphs are visually unchanged, dense graphs now settle instead of exploding.

- **source-map ↔ code-map layering (owner decision 2026-08-12): the two indexes now point at each other instead of ignoring each other.** `vortex source-map find` detects an ACTIVE code-map graph index (file-existence probe of `data/_indexes/code-map.active.json` — no code dependency on the add-on) and appends a `[deeper]` pointer to the call-graph commands (`--json` gets `codeMapActive`); source-map stays the always-on base layer. First step of the layering decided in decision-log `2026-08-12-codemap-direction-outputs-over-viz` (code-map answers when installed and fresh; source-map is the free fallback).

- **Dashboard no longer depends on author-machine-only files (colleague install report 2026-08-13).** Two shipped features silently required files that existed only on the author's instance: `/api/extraction/run` looked for the extraction runner at `data/Tools/ontos-extract-runner.ps1` (every other install → 500 "runner script not found") and `/graph` looked for its generators in `data/Tools/ontos-graph-viewer/` (→ 404). Both now resolve from the installed `@vortex-os/ontos` package first (`scripts/` — see ontos 0.3.15, which ships them) with the legacy `data/Tools` copies kept as a fallback; the server passes `-DataDir` explicitly since a packaged runner cannot derive the instance root from its own location.

- **Add-on-dependent features now say so instead of erroring (same report).** With base installed but the ontos add-on absent, the extraction page shows an install notice panel (and hides the controls), `/api/extraction/run` answers 424 with a plain-Korean "install `@vortex-os/ontos`" message (424 with an update message when the installed ontos is too old to carry the runner), and `/graph` serves a styled notice page — no more raw 500/404 for a missing optional add-on. An installed add-on without an index gets a softer "index not built yet" note (`npx rebuild-ontos`).

- **Dashboard menu: clicking an item now closes the drawer (owner report 2026-08-13).** The drawer persisted its open state across navigation, so choosing a page loaded it dimmed under the overlay until a second click. A menu-item click now closes the drawer (and remembers closed); the hamburger toggle still persists its state.

- **The internal-structure pipeline docs now ship with the package.** Six pages (session lifecycle, transcript flow, overall flow, ontos extraction flow, extraction tiers, coach flow) are included as snapshots under `dashboard/pages/` and served at `/pages/<slug>` on every install; an instance-authored copy in `--pages-dir` still overrides per file (the author's live originals win). Menu divider renamed 내부 구조 · 개발자용 → 내부 구조 · 동작 원리.

## [@vortex-os/ontos 0.3.15] — 2026-08-13

- **The dashboard extraction runner and graph generators now ship in the package (2026-08-13).** `scripts/ontos-extract-runner.ps1` + `scripts/ontos-model-resolver.psm1` (the per-item worklog/conversation mining batch the dashboard buttons drive) and `scripts/graph-viewer/` (`gen.mjs` 2D · `gen-edgeflow-webgpu.mjs` 3D · `render-webgpu.js`) were previously author-instance files under `data/Tools/`, so the base dashboard's extraction and `/graph` features worked only on the author's machine. The runner resolves both layouts (packaged: enrich CLIs as siblings, policy at the package root `model-policy.json`; legacy `data/Tools`: own copies) and takes an explicit `-DataDir`; the generators' default output paths were de-personalized (explicit args always given by the dashboard).

## [@vortex-os/code-map 0.1.1] — 2026-08-11

- **Analysis targets are now machine-local, not synced (owner-directed 2026-08-10; shipped with this release).** The target list ("which repos does this PC analyze") used to live in `.agent/vortex.json` → `codeMap.targets[]`, which git-syncs across the instance's machines — so registering `C:\Users\<home-user>\…` on the home PC handed the office PC a list of paths that do not exist there (and vice versa), breaking `index`/`status` on every other machine. The authoritative list now lives NEXT TO the (equally machine-local) index DB as `data/_indexes/code-map.targets.json`; a legacy `codeMap.targets[]` is migrated once — keeping only targets whose roots resolve on THIS machine — and then ignored. `add-target` writes the local list atomically (dedup included); the status dashboard reads the same file with the same legacy fallback, so both always show this PC's real targets. Codex-reviewed (2 rounds) with 9 functional checks on top of the 35-check verify suite (per the 2026-08-10 worklog record).

## [@vortex-os/base 0.18.31] — 2026-08-11

- **The status dashboard now ships inside base — `vortex dashboard` (promotion of the maintainer-instance prototype; owner-directed 2026-08-11).** The local, loopback-only (127.0.0.1), READ-ONLY status dashboard (instance counts · handoffs · recurring failures · ontos knowledge graph · code-map visualization · health checks) previously lived only in the maintainer's instance under `data/` and was launched by a machine-local gitignored hook — so no npm-installed instance ever saw it. It now ships as `dashboard/` inside the package (copied by `prepare-assets` next to `templates/`; NOT a template — it runs from `node_modules`, is never copied into instances, and takes no part in the update/manifest lifecycle, so updates arrive with the package). New CLI: `vortex dashboard` (start, with a bounded readiness handshake — success is reported only once the server actually answers), `status`, `stop`, `enable`/`disable` (the last two atomically record `dashboard.autoLaunch` in `.agent/vortex.json`). Session start honors that key: `true` → the singleton launcher runs with `--auto-exit` (the server self-terminates when the last AI session closes) and its one-line outcome lands in the start report as a 📊 line; ABSENT → the report carries a one-time offer (either answer is recorded, so the offer never repeats — same pattern as the global-setup offer); `false` → silent. Multi-instance safety (Codex round-1 critical): the server's `/api/server` identity now carries `dataDir`/`pagesDir`/`version`, and both the launcher and `stop` act only on a server whose `dataDir` canonically matches THIS instance (realpath, case-insensitive on Windows) — a server for another instance on the same port is left alone with a `--port` hint, never killed; version mismatch (npm upgrade with inconclusive mtimes) also triggers the stale restart. Security hardening (Codex round-1): Host-header allowlist (`127.0.0.1`/`localhost`/`::1`) → 403 blocks DNS-rebinding reads of the loopback server; `x-content-type-options: nosniff` + `cache-control: no-store` on every response; the optional instance-authored docs pages dir (`dashboard.pagesDir`, also `--pages-dir`) resolves against the instance root with realpath containment — an outside dir (symlinks included) is refused, and only manifest filenames ever reach the filesystem. The docs/diagram page list that previously drifted across three files (server routes, hamburger menu, launcher self-check) is now one manifest (`dashboard/pages.mjs`); the served `/menu.js` gets the availability injected (`window.__vxPages` — only pages that exist on THIS machine), so an instance without the authored pages simply hides those menu entries. The launcher forwards `--data-dir`/`--pages-dir`/`--port` (port validated 1–65535, flag > config > env > default), drops the maintainer-specific 1M context-window pin (the server auto-infers), and `--auto-exit` is passed ONLY by the session-start path — a manual `vortex dashboard` from a terminal without a live AI session no longer watches its server immediately kill itself (Codex round-1 high). Verified from the packed tarball in a clean-room install: start/identity/singleton/status/enable/stop, cross-instance status/stop/start refusals, Host-guard 403, and the maintainer instance migrated onto the packaged copy (old local hook removed, old server replaced) with all extra pages serving. Codex round 2 (16 findings on the diff) hardened it further: an existing-but-unparseable `vortex.json` is refused instead of overwritten by enable/disable; an EXPLICIT invalid `--port`/`--data-dir` aborts instead of silently falling back (a fallback could aim `stop` at the wrong server); `stop` confirms the port actually freed (bounded) before reporting success; the readiness wait has an absolute deadline; a served pages FILE is realpath-contained too (a symlink inside the pages dir can't escape the instance); a versionless-yet-owned server counts as stale; a same-instance server serving a different pagesDir restarts (config drift); the fire-and-forget path says "launching", not "started" (unverified success is not reported as fact); `--open` also opens an already-running dashboard. Known deferred items, documented in `dashboard/README.md`: no bootstrap token (read-only loopback page; Host guard + loopback bind carry the risk today), pid-reported kill inside the loopback trust boundary, missing-Host requests allowed (non-browser tools), enable/disable read-modify-rename race, no auto-exit↔persistent mode reconciliation, the sub-second mixed-version window during an npm package replacement (bounded by the version-mismatch restart), and build-time page syntax gating (the launcher still compile-checks served pages every pass).

## [@vortex-os/code-map 0.1.0] — 2026-08-10

- **Doc extraction + per-run history (owner-directed, dashboard-driven refinement).** `symbols.doc` carries the comment block sitting immediately above each definition (`//`, `/* */`, `#` — a blank line breaks the chain; climbs export/lexical/decorated wrappers) plus Python docstrings, so a UI can show what a function is FOR next to its call counts (the maintainer status dashboard's hub table uses it as the description column). Measured on the framework corpus: 77 of the top 200 hub functions carry a doc. Every `index` run also appends one JSON line (target, durations, counts, outcome) to `data/_indexes/code-map.runs.jsonl` — append-only, 200-line cap, kept OUTSIDE the sqlite on purpose so full rebuilds preserve run history. `CODE_MAP_VERSION` 3 → 4 (first `index` after upgrading discards and rebuilds the derivative index, by design). Verify suite 35 → **37 checks**.

- **Scope-aware extraction + honest stat taxonomy — the "90% unresolved" headline was mostly self-inflicted noise (owner-directed refinement, 2026-08-09).** The extractor emitted a `reference` edge for EVERY bare identifier, so function-local names (params, locals, loop vars) flooded the resolver as fake `no-candidate` failures: measured on the framework corpus, 26,834 of 28,491 no-candidate rows were locals like `e`/`p`/`r`, and TypeScript read "90% unresolved" while the call graph underneath was actually healthy. Extraction (JS family + Python) now tracks lexical scopes with real JS granularity — function frames hoist params (incl. TS `required_parameter`/`optional_parameter` wrappers, destructuring left-sides only, `object_assignment_pattern` defaults), `var` declarators and DIRECT-body function declarations; **block frames** own `let`/`const`/`using`/`class`/catch/declared-for-of bindings AND block-nested function declarations (modules are strict mode — hoisting those to the function frame silently swallowed same-name imports used elsewhere in the function; `switch_case` declarations share one `switch_body` frame). Python frames track params/assignment/walrus/for/as-pattern targets, with `global` STOPPING the local lookup (reaches module scope through enclosing same-name locals) while `nonlocal` stays closure-local, and comprehensions get their own frame whose LEFTMOST iterable is still visited in the enclosing scope (PEP semantics). References to locally-bound names are suppressed at the source; CALLS to/on them survive tagged `+local`/`+rlocal` (first-provenance-token match) and grade as `local-binding`/`receiver-local`. The resolver classifies platform surface instead of shrugging — receiver order: self → local tag → import binding (resolved → `receiver-unknown`; unresolved bare → `receiver-external`; unresolved RELATIVE → `module-unresolved`, kept actionable) → same-file top-level symbol → builtin set (`receiver-builtin`) — plus `external-module` for bare-specifier imports (v2 package resolution) and `global-builtin` for known JS/Python globals, both checked only after every project candidate misses. The TS ESM idiom `import './x.js'` now resolves to `x.ts` on disk via extension-SPECIFIC swaps (`.mjs`→`.mts`, never `.ts`; the literal file wins when both exist). The bin shim REFUSES to run outside an instance instead of planting a `data/_indexes` tree at whatever cwd it ran from (the same defect class base 0.18.30 fixed; `--help` stays available, `VORTEX_REPO_ROOT` overrides). `status` reports per-language buckets — ok · external · local · needs-type · ambiguous · broken · unknown — and `index` prints **actionable-unresolved** beside the raw figure. Adversarially reviewed by Codex over **3 rounds to the iteration cap** (round 1: 11 findings — block-scope promotion, comprehension folding, nested-global, builtin-receiver misclassification all real and fixed; round 2: 9 more — strict block fn decls, leftmost iterable, `nonlocal`-as-`global` regression, module-level builtin-name receivers, broken relative receiver imports laundered into needs-type — all fixed; declined-with-rationale residuals documented in code: param-default vs body-hoist collisions, Python match/local-import under-suppression, method-not-found kept under needs-type). Measured on the framework corpus (268 files): edges 59,295 → 27,891 (53% pure noise gone), TS unknown bucket 48% → **1%**, TS broken 4% → **0%** (all of it the `.js`→`.ts` idiom), actionable-unresolved **3.3%** vs the old undifferentiated 79%; DB 26.6MB → 14.4MB; spot-checked `callers` now finds a previously-missed call site with no false additions. Verify suite grew 18 → **35 checks** (scope boundaries, shadowing, classification, TS-ESM resolution). `CODE_MAP_VERSION` 2 → 3 — first `index` after upgrading discards and fully rebuilds the derivative index, by design.

- **`@vortex-os/code-map` 0.1.0 — multi-language code graph for large service codebases** (Phase 2 of the dev-addon roadmap; owner decision 2026-07-16: full graph including call sites and references, multi-language from day one). Indexes files / symbols / raw import·export facts / call+reference edges into a local SQLite (`node:sqlite`, zero native deps) at `data/_indexes/code-map.g<N>.sqlite`, parsed by web-tree-sitter WASM with the official per-language grammar packages (JS/TS/TSX/Python/PHP/Java/Go — the 52MB `tree-sitter-wasms` bundle was rejected: its grammars fail web-tree-sitter 0.26's loader; measured live). Honest resolution grades on every edge — `resolved` (same-file def / relative-import binding through the effective-export fixpoint incl. barrels+aliases / self·this methods) · `inferred` (single global candidate, never for receiver calls) · `unresolved` (name+reason+candidate count preserved). Incremental indexing is manifest-based (size/mtime hint, sha256 confirm from the parsed buffer) with name-level invalidation — adding/removing a same-name export demotes/re-promotes existing edges across files (verified in the release gate). Full rebuilds build a NEW generation file and atomically swap a pointer (Windows-safe; grace-period GC), guarded by a heartbeat lock (takeover only when the holder is provably dead). CLI: `code-map index|find|callers|callees|refs|impact|status|add-target|export`. Design cross-checked by Codex (2 rounds, conditional-approve conditions B1–B3 all implemented); release gate `scripts/verify.mjs` exercises grammar ABI loads + a 3-language fixture E2E incl. the demote/re-promote cycle. Real-repo smoke: 293 files / 11.3k symbols / 68k edges in 5.6s full, 0.2s no-op incremental, 26MB DB. v1 limits (by design, surfaced in `status` as unresolved ratios): package-name/tsconfig-paths/PSR-4/classpath/Go-module resolution is v2; dynamic imports/reflection stay unresolved with reasons.

## [@vortex-os/computer-use 0.9.4] — 2026-08-09

- **Reply-voice: a second same-dir session no longer flips the first session's reading voice (owner report 2026-07-21, session-accurate voice lookup).** The `auto` voice pool correctly gives each session a distinct voice (M1, F1, M2, …), but the turn-end reading hook resolved its voice from a CWD-keyed file (`active-tts-<cwdkey>.json`) that every same-dir server overwrites at startup — so opening a second session in the same instance dir made the FIRST session's readings switch to the newcomer's voice (the code comment had called this collision "rare, benign"; with the post-2026-07-14 backstop reading most replies it is neither). Fix: the server now also publishes `active-tts-pid-<pid>.json` carrying its **ancestor process chain and creation stamp** (new shared module `scripts/proc-ancestry.mjs`: ONE process-table snapshot per call — Windows: a single PowerShell/CIM query; POSIX: /proc scan → one `ps -eo` — yields chains, creation times, and the startup prune together), and the hook picks the live publisher sharing the **nearest common ancestor** with itself — both descend from the same AI-host process, the only session-accurate key available (Claude Code passes no session id to MCP servers). Codex-reviewed (round 1: 8 findings, all judged — mere chain *intersection* is not a session id since same-terminal sessions share every ancestor from the terminal up, hence nearest-depth scoring with tie→silence; while live pid-keyed publishers exist the overwrite-prone legacy cwd file is off limits, so a failed match means silence, never another session's voice; publisher identity is the (pid, creation-time) pair, so a reused PID can't impersonate a dead server; publications are temp-file+rename atomic, pid-keyed file first). Legacy lookups (cwd → install root → single live publisher) serve only when no pid-keyed publisher is alive. Known structural limit, documented in-module: a host that parents every session's server and hook from one long-lived process leaves all candidates at equal depth — that tie reads as ambiguity and stays silent. Integration suite `npm run test:activetts` (12 checks: the exact reported scenario with the legacy file under its real key, PID reuse, same-depth tie, disjoint chains, pure helpers).

- **Reply-voice: spoken Korean numerals + lexicon additions (owner corrections 2026-07-21, failure-ladder PROMOTE ×7 → deterministic guard, owner-approved).** Digits in front of a native-numeral counter were read Sino by the TTS ("6번째" → 육번째, "85개" → 팔십오개, "4~5개" → 어색한 범위 낭독). New pure module `scripts/num-hangul.mjs` converts them right after the lexicon and before G2P: counting forms (85개 → 여든다섯 개; 145개 → 백마흔다섯 개 mixed reading; 20개 → 스무 개), ordinals (6번째 → 여섯 번째, 1번째 → 첫 번째), fused adjacent ranges (4~5개 → 네다섯 개, hyphen/tilde/both-sides-counter forms), clock hours 1–12 only (3시 → 세 시; 16시 stays Sino), and leftover number~number tildes read as "에서". Deliberately conservative counter set (Codex-reviewed, 3 rounds to the iteration cap: 9 findings → 8 applied + fullwidth-digits declined; 5 → all applied incl. the 제-guard wrongly blocking 문제/과제-final words and ordering the tilde pass before single-count; 2 → all applied): ambiguous counters where a NUMBER reading is common in technical prose (번·장·대·판·권 — "3번 포트", "20대 사용자") are excluded, 제-prefixed ordinals (제3장, 제 3장), decimals, leading-zero identifiers (03번) and thousands-commas outside a counter match are left untouched, and clock-시 converts only before a boundary or particle (6시그마 never splits). `replyVoice.spokenNumerals: false` disables. Unit suite `npm run test:num` (56 checks). Lexicon: `package-lock` → 패키지락, `package` → 패키지 (owner-pinned pronunciation — the CMU-derived 패커지 was wrong to the ear).

## [@vortex-os/base 0.18.30] — 2026-08-09

- **A cwd inside a SUBDIRECTORY of an instance wrote a nested `data/` tree instead of using the instance (found in the maintainer instance 2026-08-09, damage dated 2026-06-23).** `resolveRepoRoot()` — which decides where every CLI command and the SessionStart hook records — carried the doc comment "running INSIDE an instance uses that instance", but only ever tested cwd ITSELF via `isInstanceRoot(cwd)`; no ancestor was consulted. So a command run from `<instance>/data/Projects/foo` treated `foo/` as the root: `vortex status` there reports `dataDir=foo/data` and "uninitialized", and every write-producing entry point created a whole nested `data/` tree inside the instance's own content. Observed damage: a nested `data/_session-archive/` holding three `codex_exec` worker sessions — swept into git by the archive sync's OWN auto-commit, so it read as deliberate rather than accidental — plus a stub worklog under a second project folder. Codex sessions are the ones that hit it: `CLAUDE_PROJECT_DIR` is absent for them and the start hook used raw `process.cwd()`. Fix: a new step 3 in `resolveRepoRoot()` walks up to the nearest ancestor carrying `.agent/vortex.json`, placed between "cwd is itself an instance" and the global pointer; the SessionStart hook now calls `resolveRepoRoot()` instead of `process.cwd()`. Three deliberate constraints, each from an adversarial finding: ancestor discovery uses ONLY the `.agent/vortex.json` manifest and never the legacy `data/_memory/user_profile.md` marker (projecting that onto every descendant would let a test fixture, an archived copy, or a template capture the projects beneath it — step 2 still accepts it for cwd itself, documented as a compatibility exception); there is NO depth cap, since `dirname(dir) === dir` already terminates at POSIX, Windows-drive and UNC roots while a cap would silently restore the bug for exactly the deep paths that need this most; and a junction/symlink has both spellings walked, with the PHYSICAL root winning on disagreement because the files a command reads and writes live at the real path. **BEHAVIOR CHANGE:** a subdirectory of instance B used to fall through to the `global-setup` pointer (instance A) and now resolves to B — "global" was never meant to outrank the instance you are standing in, and `VORTEX_REPO_ROOT` still outranks everything. Regression cases added to `verify.mjs`: 40 levels deep, nested instances (nearest wins), env override from inside an enclosing instance, profile-only-marker-not-inherited (and still honored for cwd itself), and two real junction cases. Ground truth: the exact folder that caused the incident now resolves to the instance root. Codex adversarial review, 3 rounds (round 1 REQUEST CHANGES ×6 → depth cap removed, marker narrowed, precedence documented, realpath added, entry-point audit run; round 2 REQUEST CHANGES ×3 → physical-wins-on-disagreement + link tests + legacy-exception wording; round 3 implementation confirmed correct, one test-hygiene fix applied).

- **`vortex log` silently dropped the section body — a worklog write reported success while recording only its heading (found in live use 2026-07-26).** Writing an incident record with `npx vortex log "<multi-line section>"` produced a file holding just a mangled heading (`## "## title"`) and no content. Three causes stacked: (1) on **Windows** `npx`/`vortex` resolve to a `.cmd` batch wrapper, and cmd.exe's `%*` forwarding **truncates an argument at its first newline** — silently, before node starts, so nothing downstream can recover or even detect it (reproduced with a minimal batch wrapper); (2) `logCommand` never accepted a body at all — it called `appendSection(entry, title, "")`, so the CLI had no way to write section content; (3) `argvToSlash`'s `requote` wrapped the whitespace-containing title in quotes the non-quote-aware `runSlash` never stripped, leaving them in the heading. Fixes: a new optional `CommandInput.stdin` (threaded through both `runSlash` and `runSlashArgv`) carries a **piped** body — the only channel a `.cmd` wrapper cannot truncate — so `cat note.md | vortex log "title"` records content verbatim; a multi-line title now splits (first line heading, remainder body); the title is normalized (wrapping quotes and leading `#` markers stripped, so no more `## ## …`); `log` moved to the `runSlashArgv` path to skip the lossy requote round-trip; and the result reports **`bodyChars` / `bodySource`** so a caller can SEE that nothing landed instead of trusting a bare success — on the still-truncating Windows *argument* path the same call now returns `bodyChars: 0`, which is what makes the loss visible rather than silent. stdin reads skip a TTY and are bounded by a 2s timeout, so a plain `vortex log "title"` never hangs waiting for input that will not come. Regression suite: 4 new checks in `verify.mjs` (piped body, multi-line split, quote/heading normalization, title-only reporting `bodyChars: 0`). Verified by full-workspace typecheck + verify and an end-to-end run through a real `.cmd` wrapper; **not** cross-model reviewed.

- **New publish gate: the artifact that ships must be the artifact that was verified (owner-approved deterministic defense, 2026-07-15).** Direct consequence of the 0.18.28 incident (below): the artifact verified was not the artifact shipped. Three pieces, Codex-reviewed (round 1 NO-GO ×5 must-fix — all applied; round 2 below): (1) `scripts/verify-tarball.mjs` builds, packs the REAL tarball, installs it into a clean temp dir with a fixture repo, smoke-runs the CLI end-to-end (`--list`; `source-map index` asserting ≥1 indexed symbol — the exact bundled `node:sqlite` path that broke; `find` asserting the fixture symbol WITH a file:line pointer), then stamps `.tarball-verified` (gitignored; the `files` whitelist keeps it out of the package) with the tarball's content hash — a failed run removes the stamp, and the verified `.tgz` is kept. (2) **Preferred release path `npm run release`** (`publish-verified.mjs`): runs the changelog/docs/release-verification/leak gates explicitly, byte-checks the kept tgz against the stamp, and publishes THAT file — zero repack window between verification and upload. (3) A habitual folder `npm publish` is now **default-denied** by `require-tarball-verification.mjs` in `prepublishOnly` (a folder publish re-packs AFTER every gate — a repack window the verified-tgz path does not have); `VORTEX_ALLOW_FOLDER_PUBLISH=1` forces the route consciously, and even then the gate refuses if any `prepack`/`prepare`/`postpack` script exists and on any dry-run pack integrity difference from the stamp. The leak scan runs INSIDE verify-tarball immediately before packing, so the byte-checked tgz is the leak-scanned content. Child processes never use `shell:true`+args (deprecated, quoting hazards): the shared `npm-exec.mjs` runs npm as its JS entry under `process.execPath` (POSIX falls back to a no-shell args-array spawn), and the smoke-tested CLI runs as `node <bin js>` directly. Negative-tested live: a one-byte README change flips the gate to REFUSING; the release wrapper runs to the npm upload boundary. Codex rounds: 1 NO-GO (×5 must-fix, all applied) → 2 FAIL (×2 + 1 new, applied: default-deny, npm-exec helper, scan-before-pack) → 3: two RESOLVED, one held at the iteration cap with the actionable core applied (verify-tarball also asserts no prepack/prepare/postpack before packing) and the residual documented in-code (a concurrent external edit in the ms between scan and pack; tgz-content scanning is the future hardening). Known follow-ups: the `risky-action` publish-ask guard matches `npm publish` literally — `npm run release` should be added to its patterns. Failure-ledger trace: `verified-against-wrong-directory` ×6 → PROMOTE → this guard.

## [@vortex-os/ontos 0.3.14] — 2026-08-09

- **The same subdirectory-cwd defect, ported to the shipped CLI scripts (2026-08-09).** `rebuild-ontos`, `enrich-ontos` and `enrich-conversation` defaulted their data dir to `<cwd>/data`, so running them from a subdirectory of an instance — which is where you are whenever you are working on a project the instance holds — pointed at a folder that is not the instance: reads found nothing, and anything that writes created a nested `data/` tree. New `scripts/instance-root.mjs` resolves `VORTEX_REPO_ROOT` > cwd itself > the nearest ancestor carrying `.agent/vortex.json` (both path spellings walked, physical winning on disagreement, no depth cap) and otherwise returns each script's OWN historical fallback, so behavior outside an instance is byte-for-byte unchanged. Explicit `--data-dir` / `--memory-dir` / `--db` still override everything. Deliberately a per-package copy rather than an import: ontos does not depend on `@vortex-os/base` and must not start to for six lines of path logic — the precedence is kept identical so a guard and a writer never disagree about which instance is current. Counterpart to the base 0.18.30 fix; Codex-reviewed (APPROVE), and the helper is verified present in the packed tarball.

## [@vortex-os/memory-extended 0.7.6] — 2026-08-09

- **The same subdirectory-cwd defect, ported to the shipped CLI scripts (2026-08-09).** `rebuild-memory-sqlite` (two independently cwd-derived paths), `rebuild-memory-vector`, and the `vortex-mcp-recall` MCP server (whose fallback treats cwd AS the data dir, so the instance lookup sits between `VORTEX_DATA_DIR` and that fallback) defaulted their data dir to `<cwd>/data`, so running them from a subdirectory of an instance — which is where you are whenever you are working on a project the instance holds — pointed at a folder that is not the instance: reads found nothing, and anything that writes created a nested `data/` tree. New `scripts/instance-root.mjs` resolves `VORTEX_REPO_ROOT` > cwd itself > the nearest ancestor carrying `.agent/vortex.json` (both path spellings walked, physical winning on disagreement, no depth cap) and otherwise returns each script's OWN historical fallback, so behavior outside an instance is byte-for-byte unchanged. Explicit `--data-dir` / `--memory-dir` / `--db` still override everything. Deliberately a per-package copy rather than an import: memory-extended does not depend on `@vortex-os/base` and must not start to for six lines of path logic — the precedence is kept identical so a guard and a writer never disagree about which instance is current. Counterpart to the base 0.18.30 fix; Codex-reviewed (APPROVE), and the helper is verified present in the packed tarball.

## [@vortex-os/base 0.18.29] — 2026-07-15

- **Hotfix: `vortex source-map` was broken in the published 0.18.28 bundle (every runtime).** tsup 8.x strips the `node:` prefix from literal dynamic imports even at `target: node18`, so the shipped bundle called `import("sqlite")` (a nonexistent package) instead of `import("node:sqlite")` and every `index`/`find` failed with a misleading "needs Node >= 22.5" error. The repo-side plugin dist — what the verify suite exercises — was correct, which is exactly how the break slipped through: the artifact verified was not the artifact shipped. Fixes: the specifier is now assembled at runtime (`"node:" + "sqlite"`, opaque to bundlers), `_publish/tsup.config.ts` pins `target: node18`, and the release was verified from the packed tarball end-to-end this time (`add-target` → `index` (225 symbols) → `find` on a real repo). 0.18.28 is deprecated on npm in favor of this release.

- **Reply-voice backstop: reads the real answer, not a mid-turn note — and reads enough of it.** Observed 2026-07-14 (maintainer instance): the turn-end Stop hook read a turn-START status line aloud ("still searching…" while the on-screen answer was long complete), because it trusted whatever text the transcript file happened to hold at fire time. The hook now (1) **settles before reading** — polls until the turn's last text is genuinely CLOSING (no tool activity after it, not sharing a message with a tool call) and the file has stopped growing, and stays silent past the settle timeout (`VORTEX_CU_REPLY_SETTLE_MS`, default 7s) rather than voice a mid-turn note; (2) **composes instead of truncating** — conclusion → section outline (title + first sentence each) → the closing question, extracted from the reply's own markdown structure (tables/code dropped whole), filling a spoken-time budget (`replyVoice.budgetSeconds` in the instance config, default 35s → chars via the measured speech rate — Supertonic ko ≈ 6.3 chars/s at speed 1.0 — × the session's speed; env `VORTEX_CU_REPLY_VOICE_BUDGET`); small budgets collapse to conclusion+question, and the old 3-sentence lead is the floor, never less. The `replyVoice` config section is hot-read every turn (no server restart). (3) **Progress narration and the final reading now coexist**: `speak` gained an optional `coversReply` flag — a mid-turn progress note passes `false` and no longer suppresses the turn-end reading; a bare/`true` speak still does (no double-speak). (4) If the speakers are busy, the reading **waits its turn** up to `replyVoice.lockWaitMs` (default 15s; `0` restores drop-when-busy) instead of being dropped outright. (5) Every firing appends a one-line diagnostic (`reply-voice-diag.jsonl`, state dir, self-capped) recording what was picked or why it stayed silent — content-redacted to a short hash of the picked text (plaintext lead opt-in via `VORTEX_CU_REPLY_DIAG_TEXT=1`) — so the next wrong-line report is a file read, not a reproduction hunt. Settle polls read only the transcript's tail window (2MB, escalating once per poll only if the turn's start wasn't reached), not the whole late-session file. A code-/table-only reply composes to silence by design (the screen carries what a voice can't; recorded as `empty-composition`). The voice/config lookup survives session cwd drift: the Stop hook's `cwd` follows the agent's persistent shell, so a mid-session `cd` into another repo made the cwd-keyed `active-tts-*` lookup (and the config read) miss — three consecutive replies went silent as `no-published-voice` (caught same-day via the new diagnostic file). Both lookups now fall back to the hook's own INSTALL root (`node_modules/@vortex-os/computer-use` → instance root), and, for the voice file only, to the single still-running publisher (exactly one `active-tts-*` with a live pid; several live hosts stay conservative — silence rather than a guessed voice). An outline item ships only as title + first sentence TOGETHER: first live use surfaced a reading that ended on a dangling section title ("남은 것." then silence — the section's long first sentence had been dropped separately), so an item whose sentence can't fit whole is now dropped entirely and the reading ends at the previous complete segment; a headed reply whose outline all dropped collapses to conclusion(+question) rather than untitled body fragments. **Automatic English→Hangul transliteration** (owner-approved follow-up: per-word lexicon maintenance doesn't scale): after the lexicon, remaining Latin tokens are converted with no registration — dictionary words through their CMU-Pronouncing-Dictionary phonemes via 외래어-표기법-style syllable rules (new pure module `scripts/g2p-hangul.mjs`: glide fusion 퓨/퀴, liquid doubling 클로드/리플라이, short-vowel stop codas 훅/커밋/텍스, epenthetic 으/이-rows 테스트/푸시; camelCase splits first — `replyVoice` → 리플라이 보이스), acronym-ish leftovers (all-caps/≤3 letters) spelled as Hangul letter names (`MCP` → 엠시피), anything else left as-is rather than guessed. Needs a one-time `node scripts/fetch-cmudict.mjs` (~3.5MB, BSD-2-Clause, attribution stored beside the data; without it the automatic layer is simply absent). `replyVoice.autoTransliterate: false` disables. Unit suite `npm run test:g2p` (23 checks). A **pronunciation lexicon** runs right before the TTS: Latin-script terms left in Korean prose were spoken with native-English phonology (recurring owner complaint, failure-ladder PROMOTE → deterministic guard, owner-approved), so known terms are swapped for Hangul readings — built-in defaults for common tech terms (commit → 커밋, hook → 훅, MCP → 엠시피, …; "vortex" deliberately absent, its English pronunciation is owner-pinned), per-instance overrides via `replyVoice.lexicon` (`{"term": "한글 읽기"}`, case-insensitive whole-Latin-run match, longest key first; `""` opts a default out). Composition/turn-parsing logic lives in a new pure module (`scripts/reply-voice.mjs`) with a unit suite (`npm run test:reply`, 43 checks). Codex-reviewed (round 1 GO-WITH-FIXES ×5, round 2 ×2 — all applied; round 3 GO).

## [@vortex-os/ontos 0.3.13] — 2026-07-15

- **Agent-mediated mining now resolves an economy model at run time instead of pinning a generation-specific model ID.** The new pure `enrich` policy API validates a provider-neutral role policy, selects a Codex model from the active account's `codex debug models` catalog using literal economy signals (never policy-supplied regex), and fails closed when no economy model can be identified. Claude uses the policy's moving family alias. The shipped `resolve-ontos-model --backend claude|codex` helper exposes the same behavior to dashboard/batch drivers; on Windows it invokes a native Codex executable or the npm package entry directly, never through a command shell. Extraction-run markers can now report `backend`, actual `model`, and `modelPolicy` for UI/audit visibility.

- **A per-item mined conversation now completes immediately (no more "pending forever" after a clean mine).** The completion stamp (`extracted_at`) was written ONLY by `--scan`, so a per-item driver (`--emit --transcript` → mine → `--ingest`, the dashboard-button flow) left the transcript LOOKING un-extracted until some unrelated later scan — observed 2026-07-13 on the maintainer instance: a freshly mined conversation stayed "미추출" with the backlog count unchanged. Two coordinated changes, both idempotent and race-safe: (1) `--emit` (pinned AND bulk) now maintains the SAME transcript watermark lifecycle as `--scan`, via one shared code path — up-to-date skip, wipe of untrusted chunk states, exact-set finalize, else an in-progress watermark. (2) `--ingest` may now finalize a transcript, but only under three guards that make the old scan-params race impossible: an in-progress watermark must exist **carrying the same chunk-params signature** (new `chunk_sig` column, additive migration — positional chunk ids like `c0` are only comparable when cut with the same `--max-chars/--overlap`, so a partial mine under other params can numerically alias the default id space; Codex round-1 catch), the watermark hash must equal the file's CURRENT hash, and re-chunking with the ingest invocation's own params must reproduce EXACTLY the stored chunk-state ids with every one processed. Chunk states that cannot be attributed — content hash changed, params sig differs, NO sig-carrying watermark at all (raw ingests, pre-sig mines; Codex round-2: trusting them would launder alien ids into the current sig), or alien extra ids that would wedge the transcript — are wiped and re-mined instead of trusted; a finalized watermark with an unchanged hash stays grandfathered. Verify suite updated to the new contract, with guard, params-alias, and laundering regression coverage.

- **Cost warning on every mining emission.** `--scan`/`--emit` now print a stderr cost line whenever they emit chunk requests (`fulfilling these costs ≈ N LLM call(s) (1 per ~6000-char chunk)`), so the token-heavy path announces itself at the exact moment the requests are produced — not only in the opt-in gate message.

## [@vortex-os/base 0.18.28] — 2026-07-15

- **New command `vortex source-map` — a queryable map of the user's own source code.** "Does my X do Y? Where is it implemented?" becomes an indexed lookup instead of an ad-hoc grep (or an unverified assertion — the recurring failure class this makes structurally cheaper to avoid). `index` scans the repos listed in `.agent/vortex.json` → `sourceMap.targets` (zero config: the instance's own code folders) into `data/_indexes/source-map.sqlite` — a disposable, machine-local derivative built on `node:sqlite` (Node ≥ 22.5; the command reports a clear error on older runtimes, nothing else is affected). GENERIC discriminator columns so one DB serves many programs: `solution` (bundle) · `system` (nearest package.json name) · `feature` (per-target regex rules, else file stem) · `kind` (function/class/const/interface/type/cli-command), plus file:line, signature, and the preceding JSDoc/`//` summary as a primary-source pointer. `find <term>` filters on any of them (`--json` for agents); `stats` shows freshness and per-bundle counts. The shared `AI-RULES.md` template now points agents at it before they grep — and before they assert what the user's code does.

- **source-map self-activates (owner directive: a feature must ship with the structure that FIRES it).** (1) `add-target <repo-root>` registers a repo into the user-owned config mechanically and indexes it — the AI-RULES template has agents propose it (default-yes) the moment code work or a capability question touches an unmapped repo, so users who never read docs still get mapped. It refuses to touch an unparseable `vortex.json`, dedups on the same root, and writes atomically. (2) Freshness is automatic: each target's git HEAD is fingerprinted at index time; `find` answers from the current index, marks stale targets, and kicks a detached background reindex — session start does the same check. A lock file serializes concurrent index runs. (3) `note --feature --claim` records a capability Q&A the agent just answered from code into a SEPARATE overlay db (`source-map-notes.sqlite`) — surfaced under `find` after the machine-derived rows, stamped with the repo fingerprint and marked STALE once the code moves; conversation/LLM output never lands in the canonical index (Codex-reviewed boundary). (4) Worklog/conversation mining acts as a SIGNAL only (propose `add-target`), never as an index writer — narrative knowledge stays in the knowledge graph.

- **Failure ladder: guard-denied blocks no longer escalate (the guard_denied paradox).** A `guard_denied` ledger entry records a deterministic guard BLOCKING the mistake — the defense working — but it counted like any occurrence, so the better a guard worked, the sooner the ladder demanded "propose a deterministic guard" for a class that already had one (observed with `literal-control-bytes`: 4 blocked attempts surfaced as stage PROMOTE). The ladder stage, the session-start warnings, and the hot-slice filter now run on the ESCALATION count (open occurrences minus guard-denied blocks); blocked attempts stay visible as an explicit `guardDenied` split (`×2 (+4 guard-blocked)`) and `vortex failure record` returns a "defense held" note instead of an escalation demand when a pure block is recorded.

## [@vortex-os/memory-extended 0.7.5] — 2026-07-04

- **Recall index: long memories stop re-embedding on tail-only edits (content hash now covers exactly the capped embed input).** The 0.7.3 input cap made the model see only the first 8,000 chars, but the incremental-skip hash still covered the FULL text — so editing a long memory past the cap re-embedded it into an identical vector on every rebuild (harmless, wasted model runs). The hash is now computed over the same capped input the model sees (`embedInputText`); a >cap memory re-embeds once after upgrading (hash basis changed), then stabilizes. In-window changes still re-embed as before.

## [@vortex-os/base 0.18.26] — 2026-07-04

- **Two instance-proven hooks promoted into base, wired by `vortex init`/`update`: a risky-action guard and a records-first memory router.** `vortex guard risky-action` (PreToolUse, Bash) turns `npm/pnpm/yarn publish` and `git push` into a USER-confirmation dialog that carries the instance's failure-ledger context (related open recurrence counts) plus a checklist — the knowledge the loop accrues gets consumed at the decision point, not just stored. Segment-scoped, subcommand-aware matching (a valueless flag can't swallow a following subcommand, so `pnpm -r list publish` / `git --no-pager log push` don't fire; benign `npm install/view publish` and `git log --grep push` don't either), "ask" never "deny", fail-open, and per-rule config gates (`.agent/vortex.json → guards.publishAsk/pushAsk`, absent = on). It is a best-effort tripwire, not a shell parser — an unknown value-taking flag before the subcommand can miss (a cheaper failure than nagging, and the release-verification stamp gate remains the real mechanical block). `vortex guard memory-router` (UserPromptSubmit) detects three narrow intents — decision-why, recurrence-why, past-record — in Korean and English and injects a directive to ground the answer in the decision chain / failure ledger / `/recall` BEFORE replying (a forcing function against standing directives dropped under task focus; it runs nothing itself). Both promoted 2026-07-04 from maintainer-instance hooks in daily use since 2026-06-27.

- **Session-start 🧠 line states the last extraction scan (`curated-mode skip (mining off by design)` / `mined`).** Pairs with ontos's new `extraction_scan_status`: a never-mined index now reads as intentional, not as a broken scan. Guarded for older installed ontos versions without the status API (the note is simply omitted).

- **SessionEnd: `vortex session-end` self-detaches, so the host's quit-time hook cancellation stops killing the archive sync (and stops printing the error).** Claude Code cancels a still-running SessionEnd hook when the user quits with Ctrl+D/Ctrl+C, so the inline archive sync was killed mid-run on the most common exit path and every quit printed `SessionEnd hook … failed: Hook cancelled`. The command now normally returns right after handing the real work to a fully detached child (hook stdin payload forwarded, so the ending-session finalize still applies) and the child finishes the archive/commit/push on its own; hook output moves to the machine-local `data/_indexes/.session-end.log`. Observed on the maintainer's Windows instances (the same spawn shape ran as a per-instance wrapper since 2026-06-28 with completed post-teardown runs on every session end); the POSIX detach mechanism (a `setsid` child — Node `detached:true` — orphaned but completing after a hard parent exit) is confirmed on Linux (WSL2 Ubuntu 24.04) via a standalone smoke test, though the full macOS/Linux Claude Code teardown path is not yet field-verified on a real host. On a platform that still kills the orphan, behavior degrades to the long-standing self-heal (the next session-start ingests everything) — the same data outcome the cancelled inline run already had, minus the noise; concurrent runs stay serialized by the existing archive sync lock. Escape hatches: a TTY stdin or `VORTEX_SESSION_END_INLINE=1` runs the original inline path. Existing instances need no re-wiring (`vortex init`'s hook command is unchanged); an instance-local detach wrapper that forwards stdin becomes a redundant extra hop it can now drop.

- **Statusline: shows the active TeamClaude account when the multi-account proxy is in use.** [TeamClaude](https://github.com/KarpelesLab/teamclaude) pools several Claude accounts behind a local proxy and switches between them silently as one nears its quota — so *which* account a session is currently spending is exactly the kind of state a status bar should surface. The bar's session line now appends `🔑 <account>` (full mode line 3 and lite mode) with the active account read from the proxy's localhost status endpoint. Detection is double-gated and fail-open: machines without a teamclaude config never attempt the lookup (zero added cost), and the segment shows ONLY for a session whose own env actually routes Anthropic traffic through the proxy — effective https proxy (the https var wins over http; a `NO_PROXY` exempting the API host disables it) or the `--no-mitm` base-URL mode (`ANTHROPIC_BASE_URL` → loopback on the teamclaude port). A machine merely running the proxy next to a direct-connect session stays unlabeled, since that mislabeled the session's real account (observed 2026-07-04); an env-sanitizing launch wrapper degrades the same safe way (no label). A stopped/wedged proxy is bounded by a 300 ms abort — the bar renders unchanged, never blocks. The account string crosses a process boundary and is rendered into an ANSI bar, so it is sanitized (control chars and bidi/zero-width format chars neutralized, length-capped) before display. Grew out of a per-instance wrapper script proven in daily use on the maintainer's instance.

## [@vortex-os/base 0.18.25] — 2026-06-30

- **Windows: the recall-index worker no longer flashes a console window at session start.** Since 0.18.23 the worker is launched via WMI `Win32_Process.Create` so it breaks out of the host app's kill-on-close Job Object and survives a quit — but a WMI-created console process (node) is handed a brand-new console window, so a black terminal popped up at every session start (one per open session, so several sessions showed several windows). The WMI call now passes a `Win32_ProcessStartup` with `CreateFlags = DETACHED_PROCESS (0x8)`, launching the worker with **no console — no window** — while leaving the WMI parentage (the job-breakaway) completely untouched. (`CREATE_NO_WINDOW` (`0x08000000`) is **not** usable here — `Win32_Process.Create` rejects it with `ReturnValue 21`; `DETACHED_PROCESS` is the one WMI-accepted `CreateFlags` value that suppresses the console. A non-zero `ReturnValue` still falls back to the existing hidden plain detached spawn.) Verified on Windows 11 by screen-capture (window before, none after; the worker still runs and survives writing to a now-absent console) and cross-checked with Codex.

## [@vortex-os/ontos 0.3.11] — 2026-07-04

- **Deterministic evaluation harness (`npm run eval`, dev-only) — the curated-first decision now has a scoreboard.** One synthetic saga told twice (curated records vs a transcript plus a canned miner extraction) with a ground-truth table measures: curated vs mining fact coverage (and the honest headline — how many facts are conversation-only, i.e. what the mining-off default forgoes), merge precision over labeled resolver cases (gate: zero wrong merges, zero missed on the labeled set), and lazy-detail hit rate (every stored fact's source pointer must dereference — curated evidence matches a fixture record path, a mined anchor quote re-verifies against the cited message, the date anchor survived). Endpoint matching is exact against accepted-value sets and both stores are checked closed-world (no unexpected rows), so a vague match or a spurious accepted fact fails the gate. No LLM anywhere: the canned miner output stands in for the model, so the harness regresses the PIPELINE (validation, resolution, ingest, evidence) repeatably; `npm run eval` builds first, and `npm run verify` runs it as a gate. Closes the last 2026-06-29 review condition.

- **Conversation facts carry a date anchor: the cited message's own timestamp now survives into the evidence.** Message timestamps were parsed from transcripts but dropped when building the extraction request, and `proposal_evidence` had no time column — so an extracted fact's only date was the day it was INGESTED, not when it was said (weakening "why did we decide X?" chains). Requests now carry each message's `at` (temporal context for the worker), and the stored evidence row gains `message_at`, taken from the PARSED transcript at ingest — never from the LLM output, which could misstate it. Additive column migration (existing indexes upgrade in place); pre-existing evidence rows gain the anchor on their next re-ingest — a backfill that never overwrites an anchor already present.

- **The opt-in mining gate now leaves a visible trace (`curated-skip`) instead of silence.** With conversation mining off (the default), `enrich-conversation --scan/--emit` recorded nothing — "mining is off by design" and "the scan never ran / broke" were indistinguishable from the index. A single-row `extraction_scan_status` now records each scan/emit attempt when the index exists (`curated-skip` when gated, `mined` with counts on a real pass; `OntosStore.setScanStatus`/`getScanStatus`, stale writers can't clobber a newer status). The skip never bootstraps an index on a machine that never built one, and the CLI notice says "recorded" only when it actually was. Closes the 2026-06-29 review condition on skip visibility; the base session-start 🧠 line surfaces it (see the base 0.18.26 entry).

- **Extract-then-merge: extraction requests no longer carry the known-object catalog; candidates merge locally at ingest.** Every request (conversation chunk AND record enrichment) used to embed the full `knownObjectIds` list so the LLM could reuse canonical ids — ~5,100 tokens per chunk at ~336 objects, growing with the graph and paid again on every chunk. The catalog is gone from both request builders (`knownObjectIds` removed from `ConversationExtractionRequest` / `EnrichmentRequest`; the rules now tell the worker to use short, stable, natural labels). A new local resolver (`createLocalResolver`, `src/enrich/resolve.ts`) merges candidates onto existing objects at ingest with a deliberately NARROW ladder — exact id, exact alias, typed slug equality (id slug part or display label), then a bare label only when its slug matches exactly ONE object/alias graph-wide; ambiguity and anything fuzzier stay unmerged (a wrong auto-merge poisons the graph; an unmerged candidate is just a pending proposal). Resolver normalization is untruncated (no 60-char-cap collisions), any same-type slug tie is treated as ambiguous, and an object candidate's proposed id alone never merges unless its label is content-free or corroborates the same object. Object candidates that resolve to an existing trusted object are now MERGED (no duplicate proposal row — `ObjectIngestReport.merged`); it is the new default endpoint resolver for both ingest paths (per the 2026-06-29 review conditions: exact/approximate-slug auto-merge only; embeddings, if ever, are hints — never merges). Also fixes the conversation CLI's old `resolveAlias(x) ?? x` override, which mis-marked unknown labels as RESOLVED and blocked later re-resolution.
- **Verify suite: three stale tests repaired (pre-existing debt).** The 0.3.9 oversized-message split and the 0.3.10 opt-in gate had changed behavior without updating three tests (chunking expected the old single-giant-chunk behavior; the two `--emit`/`--scan` CLI tests ran against a closed gate and asserted on empty output). All 130 checks pass again, including new coverage for the resolver ladder and object-candidate merging.

## [@vortex-os/base 0.18.24] — 2026-06-29

- **Conversation-transcript mining is now OPT-IN; the knowledge graph defaults to curated records.** Mining every closed transcript (one LLM call per ~6000-char chunk, plus the whole known-object list per chunk) was a token-explosive default — it compounded as the graph grew and could surprise anyone who simply ran `vortex update`. The `AI-RULES` template now directs agents to build the ontos graph from the **deterministic records extractor** (`rebuild-ontos`: decision-log, failure ledger, `_memory`, runbooks — free) plus richer **worklog traces**, and to fetch conversation *detail* on demand (`/recall` / `metadata.sqlite` FTS) instead of pre-mining it. Conversation mining runs only when opted in (`ontos.conversationExtraction: true`, paired with the ontos 0.3.10 gate). (Includes 0.18.23:) the recall-index worker now actually spawns at session start on Windows — see the 0.18.23 note below.
- **Worklog guidance strengthened for clean graph extraction (5W1H + event traces).** Worklogs (the curated graph source) should capture each item as *what · why · how* (why/how → the graph's `causes` / `resolved-by` edges) and leave a one-line trace of decisions / failures / recurring-failure-then-mechanical-defense, while those still get their own authoritative files. Powers the "you've hit this before, now guarded by X" check from curated records.

## [@vortex-os/ontos 0.3.10] — 2026-06-29

- **Conversation extraction is gated OPT-IN (default OFF) — stops the token explosion.** `enrich-conversation --scan`/`--emit` now read `.agent/vortex.json → ontos.conversationExtraction` (fail-closed: only the literal `true` enables) and, when off, emit an empty request set + a one-line notice instead of mining transcripts. So an agent that auto-runs `--scan` every session per AI-RULES spends ~0 tokens by default; the graph is built from the free deterministic records extractor (`rebuild-ontos`). One-off deep mine still available with `--force`. The heavy per-chunk + known-object-list cost only happens when explicitly opted in.

## [@vortex-os/base 0.18.23] — 2026-06-29

- **Fix: the recall-index background worker now actually spawns at session start on Windows.** `spawnDetachedWorker` (used by `spawnVectorizeRefresh` / `spawnVectorizeSetup`) launched a `powershell.exe` with `{ detached: true }` to issue the `Win32_Process.Create` job-breakaway. Empirically confirmed: a **detached** `powershell.exe` on Windows silently exits 0 WITHOUT running its `-Command` (no console to attach) — so (a) the CIM call never ran and no worker was created, and (b) because it exited 0, the exit-code fallback treated it as success and never ran the plain-spawn fallback either. Net effect: the recall vector index silently stopped building at session start (manual `vortex vectorize` still worked, masking it). Fix: spawn that PowerShell **non-detached** (the one-shot CIM call runs in ~sub-second; the WMI-created worker is breakaway and outlives it). The exit-code fallback is now meaningful again. Real-host verified (the fixed path spawns a live `vortex vectorize --refresh` worker parented to WmiPrvSE) + cross-model (Codex) reviewed → ship.

## [@vortex-os/memory-extended 0.7.4] — 2026-06-29

- **Fix: extraction-worker and trivial-probe sessions are no longer archived (they polluted recall and re-ingested forever).** The session-archive ingest gate now skips two non-conversation classes: ontos extraction-worker sessions (prompt tagged `VORTEX_ONTOS_WORKER_SESSION`) and trivial health-probes whose whole prompt is a short single-token directive like `Respond with exactly: OK`. It inspects the first TWO user messages — Codex CLI auto-loads `AGENTS.md` as message #1, so the real prompt is #2, which the old first-message-only check missed for every Codex worker/probe — and the probe match is tightly `$`-anchored to a short single-token directive, so a real prompt such as "Respond with exactly the SQL for X" is never dropped. Without this, a probe whose host log survives re-ingested on every sync, inflating the archive/recall counts indefinitely. Cross-model (Codex) reviewed — it caught, and we fixed, a data-loss-prone loose regex → ship.

## [@vortex-os/ontos 0.3.9] — 2026-06-29

- **Fix: an over-long single message no longer becomes one un-processable giant chunk.** A single conversation turn larger than the chunk cap (seen in the field: a ~480k-char message) previously became its own chunk that no extraction worker could process — it failed every cycle, stalling that transcript's extraction forever. `chunkMessages` now splits an oversized message in place into sub-chunks (`cN_0`, `cN_1`, …), each under the cap and each watermarked independently, while keeping the same `messageId` so ingest-time anchor validation still matches against the full message text. Verified live: a 518k-char message → 93 sub-chunks ≤ 6000 chars. Cross-model (Codex) reviewed → ship.

## [@vortex-os/base 0.18.22] — 2026-06-27

- **Fix: vectorize lock — a hung-but-alive (or PID-reused) index worker no longer blocks recall indexing for up to 6 hours.** The lock holder now HEARTBEATS — it refreshes the lock file's mtime every ~2 min while building — so "lock age" tracks time-since-last-progress, not time-since-acquire. That let the stale-reclaim TTL shrink from 6h to 30 min WITHOUT ever reclaiming a legitimately long live build (a live build keeps its lock fresh; a truly hung worker stops heartbeating and is reclaimed in minutes). The PID-dead fast reclaim is unchanged. Cross-model (Codex round-2) reviewed → ship.

## [@vortex-os/memory-extended 0.7.3] — 2026-06-27

- **Fix: a single huge input no longer stalls the whole recall-index build.** The embedding tokenizer is O(n²) on one giant string, so a pathological input (e.g. a ~480k-char conversation turn) spun for ~1.5h / overflowed the stack BEFORE the model ever truncated — blocking the entire index build and thus recall. Embed input is now capped at 8000 chars at the single embed choke point, covering session chunks, memories, AND queries; since the model truncates to its ~512-token limit regardless, the kept tokens are identical (no quality loss). Verified: a 480k-char turn went 1.5h-hang → ~8 s. Cross-model (Codex) reviewed → ship.

## [@vortex-os/computer-use 0.9.2] — 2026-06-27

- **Fix: long agent voice replies are no longer cut off at 30 seconds.** A fixed 30s TTS watchdog (`MAX_SPEAK_MS`) truncated long agent speech, contradicting the `AGENT_MAX_CHARS` allowance. The agent's own replies now scale their kill timeout to the utterance (~0.22 s/char + 15 s slack, capped at 5 min); reflex/OCR speech keeps the 30s cap. The cross-process speak-lock stale-backstop moved in lockstep (60s → 6 min) so a long, LIVE agent reply is never reclaimed mid-speech by another host — PID-dead/PID-reuse reclaim stays instant. Cross-model (Codex round-2) reviewed → ship.

## [@vortex-os/base 0.18.21] — 2026-06-26

- **Fix: `/recall` no longer embeds before searching — search is read-only and fast even with a large unembedded backlog.** The recall handler called `vecStore.rebuildSessions(archive, embed, { onlyMissing: true })` before every search to fold not-yet-vectorized archived sessions into the semantic lane — turning recall into a WRITE/embed path. With a big backlog (and especially several `/recall` calls at once), each call spent minutes embedding before it could search: multi-minute stalls and sustained CPU/fan load (field-diagnosed: 3 concurrent recalls each ~77 min, fan overheating). Recall now only READS the existing index; embedding newly-archived sessions is left to the background vectorize worker session start already spawns (`spawnVectorizeRefresh`). Trade-off: a just-archived session may not appear in the SEMANTIC session lane until the worker embeds it, but the keyword lane (`searchEvents` over the archive) covers archived sessions independently, so they stay findable by keyword meanwhile. Docs updated: recall no longer "sets up" the index — `vortex vectorize` / the background worker own indexing. Cross-model (Codex) reviewed → ship.

## [@vortex-os/ontos 0.3.8] — 2026-06-26

- **Fix: the agent-mediated extractor no longer re-processes its OWN worker sessions (self-feeding loop).** The autopilot pattern spawns a headless model call (`claude -p` / `codex exec`) per chunk; those calls self-archive as new host sessions, which then become extraction targets — so the backlog grows instead of draining and the archive fills with throwaway worker transcripts (observed in the field: 260 junk worker sessions, the deferred-chunk count rising while completions advanced). `enrich-conversation --scan`/`--emit` now skip any transcript identified as the extractor's own worker session, in both loops, via `isWorkerTranscript()`: the **primary** signal is a stable sentinel token (`VORTEX_ONTOS_WORKER_SESSION`) the worker prompt embeds, matched anywhere in the first few messages **regardless of speaker** — so it is host-agnostic (covers claude-code AND codex archive shapes) and survives prompt-wording drift, with a unique token so false-positives are ~nil; a narrow legacy fallback (first user message *starts with* the exact prompt opening) catches pre-sentinel worker sessions without skipping real conversations that merely discuss the extractor. Skipping (not watermarking) in `--scan` keeps "ignored" distinct from "done". Verified by unit + integration tests and a two-round cross-model review. (Residual, monitorable: a host that prepends >4 wrapper messages before the prompt could push the sentinel out of the scanned window.)

## [@vortex-os/computer-use 0.7.4] - 2026-06-23

- **Fix: the 0.7.3 PowerShell 5.1 fallback crashed at launch on PowerShell-7-less machines -- the very users 0.7.3 was meant to support.** The `.ps1` scripts carried non-ASCII punctuation (em-dash, section sign, middle dot, multiplication sign, ellipsis) with no UTF-8 BOM. Windows PowerShell 5.1 reads a BOM-less script in the system ANSI codepage (not UTF-8), so those bytes were mojibake'd, broke tokenization, and `lib.ps1` failed to parse -- the worker died before emitting `ready` (every capture returned `worker exited code 1`). The 0.7.3 code audit could not catch this because it ran on a pwsh-7 host (pwsh 7 defaults to UTF-8). All nine scripts are now pure ASCII; the one functional multiplication-sign separator in a region-split regex is preserved as its ASCII regex escape, verified to still split a `640x480`-style value. Reproduced and fixed against Windows PowerShell 5.1 (`lib.ps1`: 5 parse errors -> 0; all 9 scripts 0); pwsh 7 behavior unchanged. Surfaced by a real PowerShell-5.1 field test -- the runtime check the 0.7.3 note flagged as still-pending.

## [@vortex-os/ontos 0.3.12] — 2026-07-09

- **`recurringFailureGuard` now returns the remedy alongside the recurrence — the graph consumed at the decision point (2026-07-09 ask).** Completing the phase-1 TODO: a guard hit carries `coveredBy` (rules the failure class is `covered-by`) and `resolvedBy` (actions/guards it is `resolved-by`), joined from the TRUSTED graph only — direction-exact (outgoing edges), type-filtered (a mis-typed edge is dropped rather than shown as a false remedy), deduped, and id-sorted for deterministic output; labels come from the stored objects. New `OntosStore.openReadonly(dbPath)` opens an EXISTING index strictly read-only (`readonly` + `fileMustExist` + `timeout: 0`; no schema exec, no migration, no mkdir) for hook-latency readers that must never create the db or its `-wal`/`-shm` sidecars, and never wait on a writer. Verify 142/142 (remedy join incl. type-filter/dedup/sort, occurrence-id resolution, readonly open incl. live-writer coexistence).

- **`enrich-ontos --ingest` learns the "reviewed, nothing found" stamp (`reviewedEmpty`), closing the forever-pending record gap (2026-07-08).** A record with genuinely zero extractable facts could never be marked enriched — ingest stamped `enrichment_state` only when `accepted > 0` (deliberate: a failed/garbage agent run must not suppress future `--emit`) — so such a record re-emitted and burned a worker call on EVERY batch, and its UI row sat "pending" forever (user report: clicking extract on a placeholder worklog never flipped it). An ingest item may now carry `reviewedEmpty: true` with an empty `proposals` array — the caller's affirmation that the worker reviewed the record and cleanly replied NONE — and that stamps the record as reviewed-but-empty (the same principle `conversation_extraction_state` already applied to empty transcripts). A failed/hallucinated reply still never stamps: the maintainer runner sets the flag only for a well-formed NONE (and treats "NONE plus stray prose" as unparseable — Codex hardening), and an all-rejected reply without the flag keeps the old no-stamp behavior. Root cause of the stuck rows was a PowerShell pipeline-unrolling bug in the runner (a clean NONE's empty array arrived as `$null`); fixed alongside. End-to-end verified on the live instance; ontos verify 139/139; Codex review GO.

- **Tiered extraction: worklog mining becomes a first-class, scoped middle tier (decision 2026-07-06).** Three tiers now share one goal (the knowledge graph) at different token intensities — full conversation mining (LLM, opt-in), worklog mining (LLM over worklogs only, ~1/20 the cost), curated extraction (deterministic, free, always on; the default). New `enrich/status` module: `enrichmentStatus()` (per-category backlog with a recent/older split — the session-report proposal horizon), `conversationBacklog()` (id-level transcript backlog), `recordDate()`/`localToday()` (local-calendar dating: frontmatter → filename basename → mtime), and an advisory extraction-run marker (`read/write/clearExtractionRun`, `_indexes/ontos-extract-run.json`) with fail-open semantics — stale heartbeat (10 min), provably-dead pid, malformed or FUTURE-dated file all read as "not running", so a crashed runner can never wedge proposals. `OntosStore.extractedTranscriptIds()` added. `enrich-ontos --emit` gains scoping — `--category worklog|decision|memory`, `--days N` (last N local calendar days incl. today), `--limit N` (newest first), `--record <path>` (per-item, for dashboard buttons) — plus a soft single-process gate: a live run marker refuses a second batch (exit 3) unless `--force`. Adversarially reviewed (Codex, 2 rounds): future-heartbeat block, day-window off-by-one, dated-parent-dir misparse, UTC/local day boundary all fixed in-review; verify 139/139.

## [@vortex-os/base 0.18.27] — 2026-07-09

- **Risky-action guard consumes the knowledge graph: "you've hit this before — and it's guarded by X", said at the decision point (2026-07-09 ask).** When a publish/push rule fires, the ask dialog now ALSO queries the optional `@vortex-os/ontos` index for the rule's failure classes and appends recurrence + remedy lines — e.g. `verified-against-wrong-directory — recurred ×5; covering rule: feedback_verify_against_intended_target` — plus a directive that is emitted only when a shown hit actually carries a covering rule. This is the knowledge graph's first productive surface at a risk moment: the accumulated failure knowledge is consumed where the decision is made, not just stored. Strictly best-effort at hook latency: the graph work runs only AFTER a rule fired; the index file must already exist; it is opened READ-ONLY via the add-on's `OntosStore.openReadonly` (an older ontos without that API is skipped entirely — never opened writable); the add-on resolves instance-root-first (`createRequire(<root>/package.json)`) with the bare specifier as fallback; remedy labels are sanitized (control chars stripped, whitespace collapsed, length capped) so a bad graph row cannot distort the dialog; hits cap at 3, labels at 2; per-key failures are isolated; `.agent/vortex.json → guards.graphContext: false` is the kill switch (absent = ON); and every layer fails open to exactly today's dialog. The graph block is labelled a session-start snapshot — the live ledger counts above it can be fresher, deliberately shown side by side rather than merged. Codex ×2 (round 1 GO-WITH-FIXES: readonly open, root-first resolution, direction/type/dedup/sort determinism, directive gating, label sanitization — all applied; round 2 GO-WITH-FIXES: caller-await audit confirmed safe end-to-end, sanitization + stub-based resolution/sort tests added). Live-verified on the maintainer instance: the publish dialog shows the graph block with the covering rule; a below-threshold class (push) correctly stays silent; benign commands emit nothing.

- **Session start auto-rebuilds the ontos trusted knowledge graph when records changed (2026-07-08 ask).** The graph is derived deterministically from curated records (decision-log, failure ledger, memory, runbooks), but nothing ran that rebuild automatically — records written during the day never reached the graph (or the dashboard/graph view) until someone remembered `rebuild-ontos`, so "I logged decisions all day and the graph didn't move" was the norm. The session-start ritual now compares a cheap fingerprint of the record sources (newest mtime + file count + sorted-path hash, so edits, deletes and renames all trigger) against `data/_indexes/.ontos-rebuild.json` and, when they differ, runs the installed add-on's `rebuild-ontos` script (package-resolution first, node_modules fallback; 30s cap; stdio ignored). Deterministic + idempotent + seconds-fast, and it writes only the disposable machine-local index — mined proposals survive — so the safe default is on (`autoRecord.ontosRebuild`, fail-closed boolean like its siblings). Skipped while a live extraction batch runs (same sqlite — verified live: a running dashboard batch correctly suppressed it); a failed rebuild records the failed fingerprint so a persistent failure stalls once per record change, never every session. The 🧠 report line gains a calm "auto-rebuilt from records just now" suffix. Codex ×2 (round 1 GO-WITH-FIXES: fingerprint over newest-mtime-only, package-resolution, failure backoff — all applied; round 2 GO); core + session-rituals verify suites green.

- **Statusline ⧉ session count now separates human sessions from Claude Code's own background processes (2026-07-08 ask).** The count read "⧉ 4" with ONE real conversation open: Claude Code also runs its infrastructure as `claude.exe` — a background daemon (`daemon run`), its pty host (`--bg-pty-host`), daemon-spawned helpers (their parent process is another claude.exe), plus VortEX extraction workers (`VORTEX_ONTOS_WORKER`) — and all of them counted as "sessions", which read as four user-driven conversations. The win32 counter now classifies in ONE PowerShell query (human = terminal-launched top-level; background = the rest) and the bar renders `⧉ 1` with a dim `+3` suffix only when background processes exist. Cache stays backward-compatible (still writes the legacy `count` field for older bundles reading the same temp file); POSIX keeps the human-only count (no daemon classification there yet). Verified against the live process table (exact split confirmed) and Codex-reviewed (GO).

- **Session-start report gets its sectioned look back: emoji-led groups separated by blank lines (2026-07-08 ask).** The report the SessionStart hook injects (and the agent relays) had flattened into one undifferentiated line list as it moved from hand-written reports into code; it is now grouped into scannable sections — an emoji-labelled status header (🕐 time / 🔄 git / 🏷️ version / 🗂️ data / 📚 always-on rules), then 🎯 goals, ↩️ resume (hand-offs), ✅ recent worklogs, carryover, 🔁 recurring failures, housekeeping (🗃️/🧹/🔎), 🧠 knowledge graph, and updates & offers (📦/⬆️/🌐) — each its own blank-line-separated block via a collapsing separator (empty sections never stack blanks). The relay preamble now also tells the agent to mirror that shape when relaying, so the user-facing report keeps the structure. Presentation-only (no collector/sanitization changes); repo-wide grep confirmed nothing parses the old `- time:`-style prefixes, and a new verify test pins the sectioned layout (emoji labels, blank-line sections, no stacked separators, relay hint). Codex cross-review ×2 (round 1 GO-WITH-FIXES → brittle test anchor fixed, preamble shortened; round 2 GO).

- **Session-start report proposes worklog mining instead of silently accruing a backlog (tiered extraction, decision 2026-07-06).** When the ontos add-on ships the new status helpers, the 🧠 block gains a ⛏️ line: with recent (~10 days) unmined worklogs it tells the agent to OFFER a light mining pass ONCE (`enrich-ontos --emit … --category worklog --days 10`, agent-mediated on a cost-efficient tier, then `--ingest`), stating the small token cost and the compounding value; with the recent window fully mined it offers continuing the older backlog a few at a time; with a live extraction batch (fresh run marker) it shows progress instead and forbids starting a second batch. Curated extraction stays the free always-on default; declining is respected. Fully guarded for older installed ontos versions (line simply absent).

## [@vortex-os/computer-use 0.9.1] — 2026-06-25

- **Fix: a console window flashed on screen during voice replies (and screen-watch) on Windows.** The 0.9.0 voice path spawns helper processes — the Supertonic neural-TTS renderer, the PowerShell audio-duck/playback host, the auto-reply Stop hook, plus the capture/worker/OCR helpers — and several of those `spawn()` calls omitted Node's `windowsHide: true` flag. On Windows a child process spawned without it (especially `detached: true` ones) gets its own console window, so a black terminal window appeared for the duration of the audio and vanished when the voice finished. Added `windowsHide: true` to all nine shipped runtime spawns (`mcp-stdio.mjs` ×6, `speak-reply-hook.mjs` ×2, `speak-supertonic.mjs` ×1); the synchronous probe spawns already had it. No behavior change beyond the window no longer appearing. (Dev-only `verify-*.mjs` scripts are excluded from the package and left as-is.)

## [@vortex-os/computer-use 0.9.0] — 2026-06-25

- **Cross-process speech coordination — multiple AI hosts (Claude Code / Codex / Gemini) running side by side no longer talk over each other or compound-duck other apps' volume to silence.** Each host launches its OWN computer-use MCP server, but they share one set of speakers; the in-process no-overlap gate (`SpeechBudget`) only coordinated within a single Node process, so two hosts speaking at once (a) overlapped audibly and (b) each multiplied the *current* per-app volume by the duck factor, compounding `0.3 × 0.3 = 9%` and — worse — if a speaker was hard-killed mid-duck (the 30 s watchdog, a closed terminal, a crash) its restore never ran and other apps stayed quiet forever (the baseline lived only in the dead process). A new per-USER coordination layer (`scripts/speak-coord.ps1`) fixes all of it; both engines converge on it (Heami dot-sources it via `audio-duck.ps1`; the Supertonic path spawns `audio-duck.ps1 -WavPath`), so it is count-agnostic and covers every render path:
  - **One cross-process speak lock** held for the whole audible region, so only one host speaks — and ducks — at a time (kills the overlap and the compounding). Atomic acquire (`FileMode.CreateNew`); a stale lock is reclaimed only when its owner PID is **gone or reused** (start-time mismatch), with a long backstop for a hung-but-alive holder — never a bare timeout. Agent-authored speech (the `speak` tool) **waits** for the lock; automatic reflex/OCR lines **skip** if it's busy (no stale screen reads queued).
  - **Durable, crash-safe duck baseline + orphan recovery.** The duck plan (each session's TRUE original, keyed by audio-device-id + session-instance-id — not PID, which reuses) is persisted **before any volume is changed**, with a crash-atomic write (`File.Replace`); a host killed mid-duck is healed by the next speaker (and at server startup, even when ducking is disabled) which restores any orphaned plan. Restore is **conditional** — a session is pushed back only if its live volume still matches what we set, so a volume the user changed mid-duck is left alone. A duck is never applied unless its undo plan was durably recorded first.
  - **Global reflex rate cap** enforced under the lock (summed across hosts), so N hosts can't each spend the full per-minute reflex budget; agent speech is never rate-dropped.
  - Per-host voice selection is unchanged but now genuinely useful: set `VORTEX_CU_TTS_VOICE` in each host's own MCP launch env to give Claude / Codex / Gemini distinct voices.
  - Designed and verified across **three Codex adversarial rounds** (round 2 caught 5 real defects — plan written after the duck instead of before, a dot-source clobbering the reflex priority back to `agent`, a non-crash-atomic state write, startup recovery skipped when ducking was off, and a skipped utterance reported as success; round 3 caught that a *failed* state write was swallowed so a duck could still apply with no undo plan — all fixed and re-verified). New `scripts/test-speak-coord.ps1` (16 checks: lock acquire/skip/reclaim/backstop, owner-only release, global rate cap) plus live verification on a real two-voice concurrent run (serialized, volumes restored to 100%); the self-test caught a real `File.Replace` regression the code-only review could not. Existing suites unchanged (speech-safety / noise-filter / activity: 62 green).
- **New `tts.volume` (env `VORTEX_CU_TTS_GAIN`) — a loudness control for the neural voice.** Some Supertonic voices sit quieter than others at the same peak-normalized level; `volume` (default `1.0`, clamped `0.1..4.0`) multiplies the rendered voice, with a soft knee above 0.9 so a boost raises perceived loudness without hard-clipping into harshness. Supertonic only — the built-in Windows voice already renders at max. Threads through the same config→env→renderer path as `speed`.
- **`tts.voice: "auto"` (now the default) — each session claims a DISTINCT voice so multiple AI hosts/sessions sound different.** Previously the voice was a single fixed config value, so every Claude/Codex/etc. session that didn't hand-pick one spoke in the same voice — indistinguishable by ear when run side by side. Now `auto` makes each computer-use server, at startup, claim the next free voice from the pool in **alternating male/female order** (`M1, F1, M2, F2, … M5, F5`), keyed by the server's PID and freed implicitly when it exits (the next claim prunes dead owners — a crash can't leak a voice). The claim is serialized by its own per-user lock (separate from the speak lock, so a startup claim never waits on an in-progress utterance) and reuses the same atomic-create + PID-liveness reclaim as the speak lock; if all ten are taken it cycles. Works across every host with no setup; pinning a literal `F1..M5` (config or `VORTEX_CU_TTS_VOICE`) still overrides. Any claim failure falls back to a default voice — never mute. Self-test extended (alternating order, dead-owner reclaim, owner-pid recorded); the prior fixed per-host assignment is revoked.
- **Agent voice replies — the agent speaks each reply aloud (opt-out), so you can work by ear.** Born from real daily use (reading 150k+ chars/day is tiring; hearing replies + running Claude & Codex side by side is markedly easier, and the distinct per-host voices tell them apart). Three parts:
  - **The agent's own replies are EXEMPT from the reflex speech budget.** That per-minute utterance/seconds cap + auto-mute (`SpeechBudget`) exists to stop AUTOMATIC screen-watch alerts from flooding you on a noisy game/video — it was never meant for the agent's deliberate replies, but they shared it, so frequent or longer replies were silently dropped as `time-budget`. Now `kind:'agent'` speech bypasses the budget entirely (overlap is already prevented by the cross-process speak lock); reflex/OCR speech stays fully budgeted. Per-reply length cap raised to `VORTEX_CU_AGENT_MAXCHARS` (default 2000; reflex keeps the short ~300 default so an untrusted screen blob is never voiced at length). The reflex budget is now itself **configurable** (`VORTEX_CU_SPEECH_MAXPERMIN/MAXSECPERMIN/MUTE_DENIES/MUTE_MS`) so a game-companion's cadence can be tuned by play-testing instead of being locked in code.
  - **A `Stop`-hook backstop (`scripts/speak-reply-hook.mjs`) speaks the reply if the agent forgot to.** The agent is supposed to call the `speak` tool each turn, but reliably forgets under heavy tool work (a recurring, ledgered failure). The hook fires at turn end, reads the transcript's current turn, and — only if the agent did NOT already call a speak tool this turn — speaks a concise lead of the reply through the same coordinated renderer (so it never overlaps or double-speaks). Fire-and-forget (async, exits 0, never blocks the turn); fails silent on any parse surprise. Toggle with `VORTEX_CU_REPLY_VOICE=off`.
  - **Voice consistency across the process boundary.** Claude Code passes no session id to MCP servers, so the hook (a separate process) can't be handed the session's claimed voice; the server publishes its resolved voice/gain/speed to a cwd-keyed `active-tts-<key>.json` that the hook reads back, so hook-spoken and tool-spoken lines match.
- **The MCP server now ships `instructions`** — auto-injected into the agent's context when the server connects (the same channel other MCP servers use; the add-on-scoped place for usage guidance, NOT the core `AI-RULES.md`, which ships even without this add-on). It tells every host (Claude/Codex/Gemini/Cursor) to: call the `speak`/`beep` tools directly and treat them as **fire-and-forget** (don't block the turn, poll, or wait on the audio); **never shell out** to the internal renderer scripts (`speak.ps1` / `speak-supertonic.mjs` / `audio-duck.ps1`) — that blocks and bypasses the cross-process coordination; speak the agent's **own judged words** (never raw screen text); and that **multi-host speaker coordination is automatic**. Closes a real gap (the server previously gave no usage guidance, so an agent could wrongly drive the blocking renderer scripts instead of the non-blocking tool).

## [@vortex-os/base 0.18.20] — 2026-06-25

- **Cross-check resilience — on a tool usage/rate limit, fall back instead of skipping (applies to every user who runs a cross-check).** `AI-RULES.md` → "Cross-check significant decisions" (and the Claude-Code `CLAUDE.md` "Cross-check tool" section) now say: if the cross-check tool (e.g. Codex) hits a usage / rate limit, **don't silently drop the check** — fall back to a lower-tier model (or lower reasoning effort), treat that verdict as a *weaker* signal (lean harder on ground truth), else use the clean-context sub-agent and say plainly the cross-*model* check was unavailable. And **don't pin a model name in the rule** — model names churn; keep the model in the tool's own config (which you keep current). Codex specifics in `CLAUDE.md`: use the Codex config's default model at `model_reasoning_effort=high`, and on a limit retry once via a `-p <fallback>` profile (the lower model name lives in `~/.codex/<fallback>.config.toml`, not the rule) or at one notch lower effort on the same model.
- **Hand-off cadence is now event-based, not per-session.** `AI-RULES.md` → "Session hand-off" was reframed: write a hand-off **only when there's a real baton to pass** (unfinished work to resume / "continue later" / context about to overflow), **not reflexively at every session wind-down** — the worklog (always) already records what happened. Removes the long-standing "hand-off-by-default" framing that produced piles of near-duplicate per-session batons cluttering the start report, and aligns the rule with the existing *no-reflexive-wrap-up* norm. (Decision-logged 2026-06-24; the rest of the hand-off bullet — one-file-per-session, evidence-based archive, consolidation — is unchanged and applies when there IS a baton.)

## [@vortex-os/base 0.18.19] — 2026-06-24

- **`@vortex-os/base`** — the decision-log template now seeds a `relations:` frontmatter field (the typed cross-references ontos reads). Bundled inside base, so it ships with the next base release; no functional dependency (the field is read by ontos ≥ 0.3.6 whether or not the template seeds it).
- **`@vortex-os/base`** — new Stop-hook guard `vortex guard unverified-assertion`, wired by `vortex init` alongside the write-guard and the self-admission nudge. It is the failure-ladder's "deterministic defense" rung for `unverified-mechanism-asserted-as-fact` — a failure that recurred 9× with a covering rule but no mechanical guard (a judgment slip, not a syntax one, so a write-boundary check can't catch it). It NUDGES once (decision:block, loop-safe via `stop_hook_active`, fully fail-open) when the final message (1) makes a committal CHECKABLE claim (repo/package visibility, "latest/current/installed … is vX.Y", a tool/version support-or-compatibility claim), (2) is NOT hedged IN THE SAME SENTENCE, and (3) the turn used NO tool at all — the precision lever, so real work turns (which read/run to verify) never trip it and it lands only on pure-conversation turns asserting from memory. The reason text tells the agent to confirm against the PRIMARY source this session (a handoff/memory/summary is a lead, not evidence) or hedge explicitly. i18n mirrors the self-admission guard: base ships English regex defaults; an instance adds its language's claim substrings via `unverifiedAssertionGuard.extraPatterns` and hedge substrings via `extraHedges` (literal, never compiled — no ReDoS from user config), and disables with `enabled: false`. Designed against the real code and cross-checked with Codex (round 1: dropped an over-broad "in fact/actually" pattern, made hedge-matching sentence-local so an unrelated hedge can't exempt a claim, added tool-support coverage; the total no-tool exemption was kept as the deliberate precision-over-recall lever for a per-turn nudge). Self-test covers the three gates + wiring (synchronous, idempotent, opt-in).
- **`@vortex-os/base`** — the session-start report now carries a standing `🔐 cross-vendor verification is ON` privacy notice when `ontos.verify.crossVendorEgress` is opted in (and the ontos graph is active). It plainly states that a small fragment (one relation triple + a short anchor quote ≤240 chars, never the transcript) may be sent to a SECOND AI vendor to raise a candidate's trust, tells the user to turn that vendor's model-training OFF first (and, on a consumer plan, not to rate the responses — feedback can route the whole chat into training even with training off), and how to disable it (`crossVendorEgress: false`). A persistent transparency line, not a one-time offer; absent when egress is off (the default), so a default / self-verification-only install never sees it.

## [@vortex-os/ontos 0.3.7] — 2026-06-24

- **`@vortex-os/ontos`** — the cross-vendor egress sensitivity FLOOR (`enrich/sensitivity.ts`) now catches natural-language and Korean credential disclosures the format-oriented rules missed. The prior `secret-assignment` rule only matched machine `key:value` / `key=value` with English keys, so a secret SPOKEN in chat — "the admin password is hunter2", "비밀번호는 1q2w3e", "비번 hunter2", "OTP 482 913", "access token is abc123", "API 키는 abc123" — slipped the deterministic floor and could reach the second vendor on a careless `sensitive:false`. Three rules added: `nl-credential` (password/PIN/code noun + copula or KO particle 은·는·이·가 + any value), `nl-credential-phrase` (multi-word api/access/refresh/secret key·token·secret + connector + a digit-bearing value — gated on a digit so dev chatter like "the API token is expired" / "the cache key is wrong" is NOT starved), and `credential-note` (a password noun directly before a digit-bearing value — the "비번 hunter2" note style). Single generic words (key/token/secret) are deliberately excluded to keep the feature usable. Aligned with the fail-toward-flagging asymmetry (a false positive only costs a candidate its cross-vendor upgrade; a false negative leaks irreversibly). Designed against the real code after a Codex round-1 design review (which corrected the "already-spoken ⇒ no new exposure" framing — written `data/` records incl. plaintext credentials are never spoken yet feed the LOCAL graph) and a Codex round-2 regex review (broadened nouns, spaced-digit OTPs, Korean note style; the over-broad bare-word and field-aware suggestions were declined with reasons). Self-test 128/128 (3 new sensitivity checks incl. must-NOT-flag dev chatter).

## [@vortex-os/ontos 0.3.6] — 2026-06-23

- **Three relation types — `applies`, `builds-on`, `relates-to` — and a record `relations:` frontmatter field, so the decision graph finally carries the cross-references decisions actually make.** The vocab's eight relation types only modelled decision↔decision links as `supersedes`/`contradicts`, but real decision-logs overwhelmingly reference each other as *applies-a-rule*, *builds-on / precedent*, or *generic association* — none of which had a slot, so the decision/action graph stayed empty while only the failure subgraph filled. A record's `relations:` field (e.g. `- builds-on: decision:<slug>`, `- applies: rule:<slug>`) is now read into TYPED, deterministic (`confidence: 1`), durable relations — the same proven pattern the failure ledger already uses for `recurs-as`/`covered-by`. Because the store does not domain/range-check a deterministic upsert, the extractor validates each entry itself: an unknown relation type, an untyped/ambiguous target, a malformed typed id (typo'd prefix or empty slug), a domain/range violation, or a non-list field all become a loud diagnostic rather than a silent drop; a well-formed target that points at a missing record FK-orphans and the rebuild lists it (endpoint-neutral, with the source path). `relates-to` is deliberately NOT symmetric (so a cross-type decision↔rule association is legal). `why()` (decision archaeology) now walks `builds-on` + `applies` and still excludes `relates-to` (a generic association is not a rationale). Body `[[wikilinks]]` remain untyped candidates — auto-promotion was deliberately deferred to keep the trusted graph clean. Designed and verified across two Codex adversarial rounds (round 1 reshaped the vocab + caught the "wikilinks already resolve" false assumption; round 2 on the implementation caught the malformed-typed-id hole + the non-list silent drop — both fixed). Suite 127/127 (6 new).

## [@vortex-os/base 0.18.18] — 2026-06-22

- **New Stop-hook guard `vortex guard failure-admission`, wired by `vortex init` on every instance — it nudges the agent to log a self-corrected failure.** When the model's final message admits its own mistake but no `vortex failure record` ran in the same turn, the guard blocks the turn-end ONCE and nudges to record it — so a self-corrected slip still accumulates a recurrence count and links to a covering rule (otherwise the self-improvement ladder can never escalate it). One hook covers both "the user pushed back and the agent answered with an admission" and "the agent quietly self-corrected". It is a NUDGE, not an auto-record (a regex cannot pick the recurrence_key — the agent judges whether it is a real ledgerable failure), blocks at most once per turn (loop-safe via `stop_hook_active`), and is fully fail-open (any error → no block, never bricks the turn). i18n: base ships ENGLISH admission patterns only (framework content is English); an instance adds its own language's patterns via `.agent/vortex.json` → `failureAdmissionGuard.extraPatterns`, and can disable the guard with `failureAdmissionGuard.enabled: false`. Wired idempotently and opt-in (the same `init`-only gate as the write-guard; `global-setup` does not add it), as a synchronous Stop hook so it can hold the turn-end. Verified on a real host (guard logic, config-driven non-English patterns, and idempotent/synchronous/opt-in wiring) and Codex cross-checked.

## [@vortex-os/computer-use 0.7.3] — 2026-06-22

- **The screen/voice tools no longer hard-require PowerShell 7 (`pwsh`) — they fall back to the in-box Windows PowerShell 5.1 when pwsh 7 is absent.** Previously every `.ps1` helper (probe / read_ui / classify / capture, the resident UIA worker, and the Heami TTS speaker) was launched via a hard-coded `pwsh`, so a Windows box with only the built-in Windows PowerShell 5.1 (`powershell.exe`) was hard-blocked with "pwsh not found". The scripts are 5.1-compatible (no pwsh-7-only syntax; inline C# stays C# 5; the assemblies are .NET-Framework in-box), so the MCP server now resolves a PowerShell host **once at startup — prefer pwsh 7 (the tested path), fall back to Windows PowerShell 5.1, and if neither exists emit a clear "install pwsh 7" message** instead of a bare ENOENT. `VORTEX_CU_PWSH` overrides the choice explicitly (a trusted config override, same trust level as PATH). OCR stays pinned to 5.1 (pwsh 7 can't load the WinRT OCR projection); the Supertonic audio-duck helper inherits the resolved host via env and self-resolves on direct invocation; the dev `verify*.mjs` harnesses became env-overridable too. Cross-checked with Codex over two adversarial rounds (round 1 flagged the verify-script gap, the speak-supertonic direct-invocation gap, and comment/doc accuracy — all addressed). **NOTE: 5.1 compatibility is established by code audit; actual 5.1 runtime behavior (DPI / coordinates / UIA / capture) is to be confirmed on a 5.1-only machine.**

## [@vortex-os/base 0.18.17] — 2026-06-22

- **A host-killed session no longer leaves a `.git/index.lock` that blocks the archive auto-commit and shows a false ⚠️ every session.** When Claude Code SIGKILLs the session hook at its 60s budget mid-`git commit`, an orphaned `.git/index.lock` is left. git stamps no PID into it, so the existing reclaim only removed locks older than a 10-min TTL — a still-FRESH leftover therefore survived across sessions, made the archive auto-commit skip (`git-busy`), and surfaced a false "index.lock present / diverged" warning until the TTL elapsed (observed recurring). The same killed run also leaves its archive `.sync.lock`, which *does* carry a PID: when `runArchiveSync` reclaims that dead-holder lock and now HOLDS it, the adjacent fresh git lock is provably that dead session's debris and is reclaimed at once (ownership-backed — a bare unowned peek is explicitly NOT trusted, so a live concurrent git op is never clobbered; the TOCTOU re-stat guard and git's atomic lock→index rename keep even the external-process edge benign). Session start then surfaces the calm 🔓 line and drops the now-stale ⚠️. Regression tests added (`session-rituals` verify: dead-holder fresh-lock reclaim, ownership-backed commit-proceeds, `gitLockReclaimedMs` surfaced); Codex cross-checked across two rounds (round 1 flagged and removed an unowned-peek variant; round 2 SHIP).

## [@vortex-os/base 0.18.16] — 2026-06-21

- **data-lint (the `vortex doctor` frontmatter / privacy / wiki-link check) now skips `node_modules`, `.git`, and `.vortex`.** A project PoC committed under `data/` can carry a whole `node_modules` tree, and `.vortex` holds framework backups (e.g. of `CLAUDE.md`, which legitimately have no `type:` frontmatter) — scanning either flooded the report with errors for files that are not the user's records (a real instance showed 28 errors, 19 of them pure node_modules/backup noise that no user would ever "fix"). The directory walk now skips these. Regression test added (`node_modules` / `.git` / `.vortex` excluded, only real records scanned); data-lint suite passes.

## [@vortex-os/base 0.18.15] — 2026-06-21

- **`vortex doctor` now flags dependency vulnerabilities (`npm audit`).** A new read-only check runs `npm audit --json` in the instance and WARNs with the severity counts + a `npm audit fix` hint — so advisory-flagged **transitive** deps (e.g. inside the MCP SDK or the ONNX runtime), which a user would otherwise never see, are surfaced. It is `info` (not warn) when there's nothing to report / no lockfile / offline / `updates.check: "off"`, **never FAILs**, and **never auto-runs** `npm audit fix` (that rewrites the lockfile — the user's call). Same gating as the add-on freshness check: respects `updates.check`, offline-silent, fail-fast timeouts, bounded. Doctor check count 11 → 12; Codex-reviewed. (Background: today a fresh instance carried a `high` hono advisory + two moderate ONNX-runtime ones — not in an exploited path for VortEX's stdio usage, but invisible until you ran `npm audit` by hand; this makes `vortex doctor` say so.)

## [@vortex-os/base 0.18.14] — 2026-06-21

- **Worklog auto-create is now race-safe (data-loss fix).** `ensureWorklogEntry` did a check-then-write (`get(date)` then a plain `writeFile`), so two concurrent sessions (a supported mode) creating the same date+keyword+minute could silently clobber each other. It now uses an EXCLUSIVE create (`flag: "wx"`) and, on a same-path collision, re-checks the day and returns the existing entry instead of overwriting — matching the hardening already in the handoff/failures create-primitives. Found by a pre-release sweep; no API change.
- **`/agenda` open-task counting matches "next up".** `extractOpenTasks` recognized only `-`/`*` bullets while `extractNextUp` also accepts numbered checkboxes (`1. [ ]`), so a numbered task was aggregated one way but missed the other. Aligned the prefixes.

## [@vortex-os/ontos 0.3.5] — 2026-06-22

- **Failure objects are now labeled with the record's human `what` (its H1, usually the user's language) instead of the English `recurrence_key`.** A graph/why reader saw failure nodes as English kebab keys (`unverified-mechanism-asserted-as-fact`) they couldn't read; they now show the readable one-line "what happened" from the record's heading. Display-only: the object **id stays the key**, so identity, relations, dedup, `why`, and the recurring-failure guard are unchanged (labels aren't used for matching). Falls back to the key when a record has no H1. Suite 121/121.

## [@vortex-os/ontos 0.3.4] — 2026-06-21

- **README: removed all version numbers from the body (docs-only).** 0.3.3 still carried version labels — `Status — Phase 2 stable (since 0.3.0)`, `## Phase 2 — … (0.3.0)`, `Cross-model verification (0.3.0)`, and inline `(0.2.0)`/`(0.3.2)` tags — which render on the npm page and read as the package being 0.3.0, while the only accurate marker (the `docs-version` stamp) is an HTML comment invisible there. The README body now describes the CURRENT state only; the version lives in `package.json`, the `docs-version` stamp, and this CHANGELOG. This also brings ontos in line with the other packages' READMEs (no version numbers in the prose). No code change.

## [@vortex-os/ontos 0.3.3] — 2026-06-21

- **Confirmed record-sourced relations now survive a `rebuild-ontos` (fixes a silent loss in the 0.3.2 writeback feature).** The C4 writeback wrote a confirmed relation into the source record's `ontos:` frontmatter, but nothing read it back: the rebuild reader ran only for `category === "ontos"` records and looked at different keys (`ontos_objects`/`ontos_relations`), and the block entry didn't even carry the relation's source NODE id (it was left implicit). So after the next rebuild, a confirmed relation mirrored into a decision/memory record vanished from the index. Fixes: (1) the writeback entry is now self-contained — it persists source + target node ids and a `provenance` field; (2) a new `fromOntosBlock` reads the `ontos:` block from records of ANY category into confirmed relations, skipping legacy 0.3.2-shaped entries and de-duping by relId; (3) `rebuild-ontos` is now two-pass (all objects, then all relations) so a relation whose endpoint lives in another file can't FK-abort the rebuild, and a genuine orphan relation is skipped+counted rather than aborting the whole index. Round-trip + FK-safe rebuild tests added (suite 121/121); Codex cross-reviewed (3 rounds — FK ordering, legacy-shape handling, narrowed the orphan catch to FK errors only).
- **Hygiene:** added the missing `LICENSE` file (package declares MIT); refreshed README status/writeback wording to the current release (the docs-version gate only checks the stamp).

## [@vortex-os/computer-use 0.7.2] — 2026-06-21

- **Config file is now read from the instance root, not from inside `node_modules` — fixes a silent privacy-control failure.** All three config sections (`redaction`, `tts`, `companion`) were read only from `<package>/scripts/computer-use.config.json` (inside `node_modules`) — a path the docs never named and that npm wipes on every reinstall. So a user who followed the README and filled in a **redaction denylist** (the primary control against capturing a password manager / banking window) got it **silently ignored** — configured, documented, and inert. A shared `resolveConfigPath()` now resolves in order: `VORTEX_CU_CONFIG` (explicit path) → `<cwd>/computer-use.config.json` (the instance root, where the MCP host launches the server — durable, outside `node_modules`) → the legacy `scripts/` path (back-compat). README, the example file, and the env docs now state the instance-root placement.
- **MCP server reports its real version.** The server identified itself as `0.5.0` (hardcoded, long stale) to every host; it now reads the version from `package.json`.
- **Docs corrected to match the package:** tool list says **eleven** tools and the table includes `classify_activity` and `speak` (was "nine", omitted both); stale in-body version mentions removed; `voice`/`F1..F5` noted as Supertonic-only.
- **Robustness:** `tts.duckFactor` is clamped to 0..1 (a typo like `30` no longer reaches the duck script), matching how `tts.speed` is already clamped.
- No change to the perception/watch/reflex machinery. Speech-safety suite 22/22; config-resolver unit-checked; Codex cross-reviewed (config-loading is security-relevant).

## [@vortex-os/base 0.18.13] — 2026-06-21

- **AI-RULES: "veteran dividend" — proactive automation proposals for established users.** The first-steps coach lands value for NEW users; nothing did the same for veterans, so the payoff of `/recall`, `/agenda`, hooks, and runbooks only reached users who already knew to ask. A new rule (in the "auto the plumbing, propose the prose" section, paired with the coach) tells the agent: when it notices — from the session's requests, recent worklogs, or recall — the user repeating a MANUAL action across sessions, propose ONCE turning it into a reusable artifact (hook/script/`/`-command/runbook), evidence-led and skippable, **propose-never-auto-install** (mirrors the failure-ladder defense) and lead-with-their-records (mirrors the coach's dividend rule). Deliberately an instruction over records the agent already loads, not a new prose-mining detector — a deterministic detector is named only as a later escalation. Template/router doc only. **Phase 2** (same batch) extends the existing "Ambient recall" rule with an **"ambient agenda"** clause: at a genuine focus-setting moment (a task finishes with nothing queued, or the user asks what's next), synthesize the open tasks / pending decisions / recent thread (`/agenda`'s view) *unprompted* in a line or two — same restraint as ambient recall (once, short, skippable), explicitly NOT a repeat of the standing session-start version. Together the two phases close the veteran-efficiency line: the payoff of hooks, runbooks, `/recall`, and `/agenda` now reaches users who never learned the commands.

## [@vortex-os/base 0.18.12] — 2026-06-21

- **AI-RULES: clarified compaction vs handoff.** Added a line so the agent doesn't confuse in-session context **compaction** (ephemeral — for mid-task overflow; don't break a live flow to write a handoff, that only adds rebuild cost) with a **handoff** (the only memory that survives across sessions — for task/phase boundaries, end of day, anything worth keeping). Adds to, does not replace, the handoff-by-default norm. Template/router doc only.
- **`vortex doctor` + session start now warn when an installed add-on is behind npm — including when a version pin silently blocks the update (the 0.x caret trap).** In 0.x a caret pin caps the minor (`^0.7.0` = `>=0.7.0 <0.8.0`), so a published `0.9.0` is never picked up by `npm i` — the "I bumped it but nothing changed" trap. A new read-only check (`addon-check.ts`) compares each declared `@vortex-os/*` add-on (≠ base, which has its own check) — installed version vs npm latest — and decides whether the declared range even admits latest (`rangeAllows`: caret incl. the 0.x cap, tilde, exact; a compound/comparator/hyphen range → "can't decide", never a false block). Surfaced in `vortex doctor` (always) and the session-start report (a ⚠️ line, only when something is behind). Reuses the base update-check envelope: gated on `updates.check` (so "off" = zero network), offline-silent, fail-fast timeout, never auto-bumps a pin; the per-session network cost is bounded (≤ 8 add-ons queried). Codex-cross-checked (3 rounds: compound-range misread, unbounded session-start cost, and an unparseable-exact edge — all fixed). 17-case `rangeAllows` unit test; doctor check count 10 → 11.
- **The 📦 "template update ready" line now spells out the update trap.** A version bump via `npm i` alone does NOT apply templates, so new template-delivered features (the coach guide, commands, AI-RULES) stay INACTIVE until `npx vortex update` — the cause of "I bumped the version but nothing changed." The session-start line now says so explicitly (the detection already existed; this is wording only).
- **New worklogs always get a TOPIC keyword — no more generic `…-worklog.md` files.** `ensureWorklogEntry` defaulted a missing keyword to the placeholder `"worklog"`, so creating a day's entry without a topic produced `YYYY-MM-DD_HHMM-worklog.md`, breaking the `…-<topic>.md` naming convention (recurred 3× in 2026-06). On the CREATE path it now derives the keyword in order — explicit non-generic keyword → slug of a real title → slug of the body's first line — and REFUSES (throws) only a truly info-less call (no keyword, no title, no body) or an explicit generic `"worklog"`. `/log <section>` now passes the section title as the keyword, so a new day's file is named after the work, not "worklog". Unicode-preserving slug (Korean topics survive). Existing-day appends are unaffected (keyword ignored when the entry exists). Verified: full session-rituals suite + a 5-case smoke test (keyword/title/body derive; no-info and explicit-generic rejected).
- **`vortex log --help` no longer creates a junk `## --help` worklog entry.** The `log` command took the rest of the input as the section title verbatim, so a help flag (`--help`, `-h`) — or any bare `-…`/`--…` token — was written as a `## --help` section instead of showing usage. It now rejects a flag-like section title with a usage message and writes NOTHING. Regression test added (`/log --help` → rejected, no entry created).

## [@vortex-os/ontos 0.3.2] — 2026-06-21

- **Writeback wired into confirm — a confirmed relation now persists into its source record's `ontos:` frontmatter (syncs across machines via git, not just the machine-local index).** `enrich-conversation --confirm` of a relation whose source is a markdown record (`.md`) now calls `confirmAndWriteback` (previously dormant — only the test invoked it): an idempotent, format-preserving `ontos:` block, atomic write, bounded to the data dir with **symlink-safe** (`realpathSync`) containment so a record whose real path is outside data/ (incl. via a symlink) is never written. Conversation-sourced relations (transcripts, `.jsonl`) are NOT written back — no frontmatter, so a fence would corrupt them; they persist in `conversation-confirmed.md` as before. Scope = all markdown records under data/ (operational + hand-authored). Codex-reviewed (2 rounds — symlink containment hardened); smoke-tested (.md gets the block, transcript untouched); ontos suite 119/119.

## [@vortex-os/computer-use 0.7.1] — 2026-06-21

- **Spoken-voice speed is now configurable (`tts.speed`).** The speech rate was hard-wired (Supertonic fixed at its 1.05 default; the Windows-voice fallback at the system default), so there was no way to slow down or speed up the companion's voice. A new `tts.speed` config option (env `VORTEX_CU_TTS_SPEED`) sets a rate multiplier (~1.0 = normal): it flows verbatim to Supertonic's `--speed`, and is mapped onto the Windows voice's integer SAPI rate (−10..10) so both engines respond consistently. The multiplier is clamped to 0.5..2.0 (a config typo like `18` can't produce unusable audio) and an invalid/empty value falls back to the engine default, so existing setups are unchanged. The two speak helpers already accepted the rate; this wires the config through `mcp-stdio.mjs`. Config example + README document the option; default left at the neutral 1.05. Speech-safety suite 22/22; mapping unit-checked; Codex cross-reviewed (one empty-value bug fixed).

## [@vortex-os/ontos 0.3.1] — 2026-06-21

- **README brought current + two mechanical pre-publish gates so docs/leaks can't be skipped again.** `0.3.0` shipped with a stale README (still "Phase 1 (0.2.0) / beta", and — wrongly — "cross-model not yet auto-wired", the actual headline feature) and, separately, ontos's `prepublishOnly` ran NO leak scan (only base did), so the release went out unverified for leaks. Fixes: (1) README rewritten to the 0.3.0/0.3.1 reality (cross-model verification + the fail-closed egress gate + the F3 demotion + the hedged trust model). (2) A **docs-version stamp gate** (`require-docs-current.mjs`): the README must carry `<!-- docs-version: <version> -->` for the published version, so a version bump cannot ship without opening (and updating) the README. (3) A **leak scan** (`scan-leaks.mjs`, the sibling of base's) is now wired into ontos `prepublishOnly` — secrets / never-publish files / stray control bytes / the PII denylist are checked on every ontos release. No code/behavior change to the library itself.

## [@vortex-os/ontos 0.3.0] — 2026-06-21

Promotes the Phase-2 conversation-extraction line (`0.3.0-beta.0` → `beta.2`, below) to **stable**, after a real-data dogfood of the cross-model verification + privacy gate, plus the F3 demotion fix.

- **Phase-2: mine CLOSED session transcripts into proposals.** `enrich-conversation --scan/--emit/--ingest` extracts committed-fact triples (each anchor-validated against the source message) into `relation_proposals` / `object_proposals` — NEVER the trusted graph. Host-scoped (`--host`) so an agent never mines another vendor's transcript; per-run capped (`--limit`); a content-hash watermark prevents re-extraction. Conversation-sourced trust is capped at MEDIUM (circular-corroboration guard).
- **Cross-model verification behind an airtight, fail-closed egress gate.** A second vendor (e.g. Codex) can raise a self/LOW candidate to cross-model/MEDIUM. Egress is OPT-IN (`.agent/vortex.json → ontos.verify.crossVendorEgress`, read at the script level so a set-once choice is honored every run) and every candidate must clear a 5-layer gate: config on · deterministic secret/PII filter · the extractor's affirmative `sensitive:false` · only the triple + a ≤240-char quote ever leaves the host · ingest re-checks the WHOLE gate and silently downgrades any `cross-model` verdict that fails it. A block on any layer keeps the candidate self/LOW.
- **Used-by-default, hedged trust model.** Extracted knowledge is used immediately, scaled by `conversationUse` (high/medium/low), never asserted as fact; the user corrects rather than approves. It earns confidence from salient un-objected use and loses it from a correction. A RISK guard may rest only on guard-eligible (deterministic/explicit, record-sourced, uncontested) knowledge — never conversation-derived facts.
- **Session-start surfacing + fresh-install bootstrap.** A `🧠 ontos:` line (object/relation/proposal counts); a fresh install shows a one-time `rebuild-ontos` cue instead of sitting dormant.
- **F3 — a re-ingest can now DEMOTE a proposal (new in 0.3.0).** Trust upsert was monotonic (upgrade-only), so a row stored cross-model/MEDIUM could not drop to self/LOW when the SAME conversation source re-extracted under stricter rules (egress turned off, or the candidate is now judged sensitive → the gate returns `self`). `upsertProposal` / `upsertObjectProposal` now allow a same-source downgrade, tightly scoped so it can NEVER demote: a different transcript's corroboration (`NOT EXISTS` other-transcript evidence — relations), a row since upgraded by a record/cross source (`evidence_path` moved off this transcript), a HIGH/record row (`trust_rank <= 2` + `source_kind`), or a confirmed/rejected row; it returns `"demoted"`. Objects lack a per-source evidence table, so their guard is `evidence_path` only (a documented narrow limitation). Because conversation rows are never guard-eligible, this is a dialogue trust-accuracy fix, not a safety change. Codex-cross-checked (design + diff); tests 117 → 119.

## [@vortex-os/base 0.18.11] — 2026-06-21

- **Background index workers now survive a host-app quit on Windows (Job-Object breakaway).** The detached vectorize workers (`spawnVectorizeSetup` / `spawnVectorizeRefresh`, unified into a `spawnDetachedWorker` helper) already outlived the short-lived session-start hook, but on Windows a host app (e.g. Claude Code) may wrap its whole process tree in a Job Object that kills every descendant on exit — and Node exposes no `CREATE_BREAKAWAY_FROM_JOB` flag, so a plain detached child could still be killed when the app closed. (Safe either way — the index just resumed next session — but a long first-time backlog wouldn't finish in one go if you quit mid-run.) The worker is now created via the WMI service (`Win32_Process.Create`), which parents it to **WmiPrvSE** instead of us — outside our job entirely — so it runs to completion regardless of the host quitting. CurrentDirectory carries the instance root (`resolveRepoRoot` recovers it from cwd, since the WMI child doesn't inherit our env). Fully fail-safe: no PowerShell / a WMI error falls back to the plain detached spawn, so it is never worse than before; non-Windows is unchanged. Real-host verified on Windows 11 (a `Win32_Process.Create` child is parented to WmiPrvSE, outside the spawner's tree/job).
- **A killed index worker's lock no longer blocks the next run for hours (PID-liveness reclaim).** `acquireVectorizeLock` reclaimed a stale lock only after a 6 h TTL — so a worker killed before it released (machine sleep, a `kill`, a host quit on a pre-breakaway build) left a lock that made the next vectorize skip with "already in progress" until the TTL elapsed. The lock's owner PID is now probed (`process.kill(pid, 0)`); a provably-dead owner is reclaimed immediately, while a live (or possibly PID-reused, or permission-denied) owner still defers to the TTL — so concurrent real workers are never stolen from. Applied consistently to the session-start gate (`vectorizeSetupInProgress`) so it likewise treats a dead-owner lock as "not in progress" and spawns a worker that reclaims it. New `acquireVectorizeLock` test case (fresh lock + dead owner PID → reclaimed early; live owner → respected).
- **The background indexer runs at BELOW-NORMAL OS priority so it never freezes the desktop.** The worker loads a ~2 GB embedding model and pegs a CPU core while it embeds; during a large first-time backlog on a low-RAM / integrated-GPU machine (the iGPU shares system RAM) that sustained load could starve the desktop compositor and make the UI stutter or hang. The `vortex vectorize` worker now drops itself to below-normal priority (`os.setPriority`) at startup, so it always yields to the foreground — and because indexing is now resumable, a slower or paused worker never loses progress. Best-effort (a `setPriority` EPERM just keeps normal priority); paired with memory-extended pinning the embedder to CPU (never the GPU).

## [@vortex-os/memory-extended 0.7.2] — 2026-06-21

- **Session vectorization is now interruption-resilient — per-chunk durable + resumable (no more restart-from-scratch).** `rebuildSessionVectors` embedded ALL of a session's turns into memory and only THEN wrote its chunks, so a session too large to finish in one uninterrupted run (a "book-a-day" mega-session) lost everything on an interruption and restarted from zero every time — a backlog that could snowball and never complete. It now writes each chunk DURABLY as it is embedded and stamps a per-session completion marker (`session_index_state`: expected chunk count + source ingest time, written up front). An interrupted run RESUMES from the last written chunk on the next pass instead of restarting, and `onlyMissing` skips a session only when its marker is reached AND fresh — so progress is always monotonic regardless of session size or crashes (sleep, kill, host quit). Legacy sessions (chunks but no marker) are stamped complete on first sight without re-embedding; a re-ingested session still rebuilds; the default "turn" granularity is fully resumable ("segment" rebuilds whole but still per-chunk-durable). New test: a crash after 2 of 4 turns persists 2 chunks + the marker, and the next run embeds only the remaining 2 (no re-embedding the finished ones). Tests 145 → 146.
- **The local embedder is pinned to CPU.** `createLocalEmbedder` now passes `device: "cpu"` to the transformers pipeline. CPU is already transformers.js's Node default, but pinning it guards against a future default drifting onto a GPU/DML execution provider — which, on an integrated-GPU machine that shares system RAM, could contend with the desktop compositor and risk a driver hang during a long index. Keeps the heavy embedding work off the display path. Pairs with the base 0.18.11 below-normal worker priority.

## [@vortex-os/base 0.18.10] — 2026-06-21

- **Session start no longer blocks on conversation vectorization (8–10 min hang → instant).** The start ritual folded newly-archived sessions into the semantic-recall index INLINE (`await vectorizeIndex(...)`), on the assumption the incremental pass was always cheap. For a heavy user (many large sessions a day) each start re-embedded a large backlog, hanging the prompt for minutes **every** launch — and, by blowing past the hook window, dropping the start report entirely. The incremental refresh now runs in a DETACHED background worker (`vortex vectorize --refresh`), exactly like the first-time setup and TTS-model spawns: session start fires it and returns immediately; the index catches up just after and is ready by the next session. The heavy work is fully OUT of the hook lifecycle, so it can never lengthen the hook or leave it broken mid-run. The worker shares the SAME atomic lock as first-time setup — unified into one `acquireVectorizeLock` helper (ownership token + TTL reclaim) — so a build and a refresh never write the index at once, two refreshes never overlap, and a crashed worker's lock is auto-reclaimed (never a permanent lock). Cache-only (no model download on the refresh path) and best-effort (a throw never escapes the worker). Real-host verified end-to-end (session start ~8–10 min → ~3 s; the detached worker takes the lock and indexes in the background) + a new `acquireVectorizeLock` lock-semantics test (acquire / refuse-while-held / release / stale-reclaim / live-foreign-respected) and updated `decideVectorizeAction` gate cases. `AI-RULES` router wording updated to say vectorization runs in a background worker.

## [@vortex-os/base 0.18.9] — 2026-06-20

- **Cross-vendor privacy notices, surfaced BEFORE any data leaves (AI-RULES + CLAUDE.md template).** Doc-only. Two additions so a cross-vendor data egress is never silent or uninformed. (1) The optional `@vortex-os/ontos` cross-vendor verification is now **PROACTIVELY offered** to the user once (recorded so it's never re-asked) instead of sitting invisible, and the offer explains BOTH what leaves the host (a small non-sensitive triple + short quote to a SECOND vendor) AND turning the receiving vendor's **model-training OFF** first (OpenAI Data Controls / Claude privacy settings) — plus the **feedback loophole**: a thumbs-up/down stores + trains the WHOLE conversation even with training off, on BOTH OpenAI and Claude *consumer* (Free/Pro) tiers (Team/Enterprise/API are training-exempt by default). (2) The Codex cross-check privacy note now fires **BEFORE the first `codex exec` call** — a "first time you used it" notice would already have leaked the diff to OpenAI.

## [@vortex-os/ontos 0.3.0-beta.2] — 2026-06-20 (beta)

- **Cross-vendor egress opt-in read at the SCRIPT level (set-once, no longer agent-dependent).** The extraction scripts (`enrich-conversation`, `enrich-ontos`) now read `.agent/vortex.json` → `ontos.verify.crossVendorEgress` directly (`crossVendorEgressFromConfig`) and OR it with the `--cross-vendor-egress` flag — a user sets the opt-in ONCE and every run honors it, even if the agent never passes the flag. Fail-closed: only the boolean `true` opts in (missing / malformed / non-true → off; no prototype-pollution or coercion bypass, Codex-verified). Tests 114 → 117.

## [@vortex-os/base 0.18.8] — 2026-06-20

- **`@vortex-os/ontos` activates on a fresh install instead of sitting dormant (bootstrap cue).** A fresh ontos install builds no index, and session start emitted the `🧠 ontos:` line ONLY when the index existed — so the agent got no signal and the add-on did nothing (dead on arrival). Session start now detects "installed but unbuilt" and surfaces a one-time "run `npx rebuild-ontos`" bootstrap cue; the `AI-RULES` router tells the agent to act on it without asking, after which the 🧠 status + auto-extraction activate on their own. Real-host verified end-to-end (fresh install + no index → session start shows the cue) + a render regression test. Also: a "set-once" cross-vendor egress opt-in surfaced via `.agent/vortex.json` → `ontos.verify.crossVendorEgress`.

## [@vortex-os/base 0.18.7] — 2026-06-20

- **Ontos cross-vendor verification protocol + a shared "don't manufacture stops" working-style rule (AI-RULES template).** Doc-only. (1) The agent-facing protocol for raising a proposal's trust LOW→MEDIUM via a second vendor, behind a five-layer fail-closed sensitivity gate. (2) A shared rule — don't nudge the user to wrap up mid-task (a recurring user complaint): keep going to completion, delegate heavy chunks rather than ending the session, stop early only for a named hard blocker.

## [@vortex-os/ontos 0.3.0-beta.1] — 2026-06-20 (beta)

- **Cross-model verification behind an AIRTIGHT cross-vendor egress gate.** A self-checked candidate is LOW; an INDEPENDENT second-vendor model agreeing makes it MEDIUM — gated so the user's data never leaks to another vendor. The gate is ONE source of truth, fail-closed, enforced identically pre-egress (`egressPayload` returns null for an ineligible candidate) and at ingest (`gatedVerifier`, on BOTH record and conversation paths): explicit `--cross-vendor-egress` opt-in (default off); a deterministic secret/credential/PII filter (the floor, not trusting the model); the extractor must AFFIRMATIVELY mark `sensitive: false` (a missing judgment blocks); data minimization (only the triple + a ≤240-char quote, every field capped); any doubt blocks. Conversation-sourced cross-model stays MEDIUM-capped and guard-INELIGIBLE (the `conversation_touched` taint). Adversarially hardened across multiple Codex cross-model rounds (critical leaks found + closed to an airtight-in-code verdict).
- **Trust/usage pivot — default-use + hedge + acquiesce (confirm gate dropped).** Extracted knowledge is now USED right away, hedged by a derived `conversationUse` (low/medium/high), instead of sitting as a proposal until a human confirms — the user *corrects* rather than *approves*. Three separate trust axes (`evidenceKind` / `conversationUse` / `guardEligible`) so no single comparison punches the safety line; a RISK guard reads only guard-eligible (deterministic/explicit, record-sourced, uncontested) knowledge. Acquiescence over distinct sessions raises trust; a correction is a strong negative. Tests → 114 across the layer.

## [@vortex-os/base 0.18.6] — 2026-06-20

- **Session start auto-reclaims a stale `.git/index.lock`.** A crashed or force-quit prior session (often an UNATTENDED delegated run whose terminal closed before git released the lock) can leave `.git/index.lock` behind. That lock blocks BOTH the fast-forward pull AND the archive auto-commit, so the next session falsely reported "diverged / uncommitted changes" — every session, until someone deleted the lock by hand. The start ritual (and every archive-sync commit path: end / tick / catch-up) now removes a provably-stale lock — older than a 10-minute TTL, since git holds `index.lock` only for the brief span of an index write, so an older one cannot be a live operation — before pulling, and reports it as a calm `🔓 cleared a stale git lock` line. A FRESH lock is left untouched (a real concurrent op may hold it), only `index.lock` is reclaimed (a genuine interrupted merge/rebase is left for the user), the path resolves via `git rev-parse --git-path` (worktree/submodule-safe), and a re-stat just before unlink narrows the TOCTOU window. Strictly safer than the manual `rm .git/index.lock` remedy.
- **Ontos knowledge-graph status at session start (optional `@vortex-os/ontos` add-on).** When the add-on is installed and its index exists, the session-start report now shows a `🧠 ontos:` line (object / relation / pending-proposal counts), and the `AI-RULES` router documents the agent behavior it drives: auto-extract new CLOSED sessions into proposals with `enrich-conversation --scan --host <host> --limit <N>` — **host-scoped** so an agent never feeds another vendor's transcript into its model, **capped** per run so a first-install backlog spreads over sessions, on a cost-efficient model tier; confirm proposals on demand; answer "why this?" from the decision chain. Lazy-imported and best-effort — base stays fully installable without the add-on (no line when absent).
- **New behavior: consolidate overlapping hand-offs.** Archiving only clears *finished* batons, so several still-open hand-offs on the same theme could pile up (e.g. ten active files that are really four topics) and clutter the session-start report until the 7-day sweep. The agent now proposes merging them: the newest eligible (prior, inactive) baton per theme becomes the survivor, every still-open item is copied in with its pointers, and the absorbed files are archived — leaving one legible baton per live theme. Agent-driven, user-confirmed, prior-sessions-only (never the current or a concurrent session's baton); documented in the `AI-RULES` router template.
- **Ontos add-on usage policy in `AI-RULES` (confirm-gate → default-use + hedge).** Rewrote the `@vortex-os/ontos` add-on entry: use extracted knowledge by default, hedged by `conversationUse` (never assert low/medium as fact); earn trust from salient un-objected use, lose it from a correction; a RISK warning may rest only on guard-eligible (deterministic/explicit, record-sourced) knowledge — never acquiescence- or conversation-derived facts.

## [@vortex-os/ontos 0.3.0-beta.0] — 2026-06-20 (beta)

- **Phase 2 (beta): agent-mediated extraction from CONVERSATION transcripts, surfaced as human-confirmed proposals.**
  ontos can now mine closed session transcripts (not just curated records) for ontology candidates, and propose
  NEW objects — so a conversation's substance (components built, problems hit, decisions made, fixes applied) is
  captured, not just relations between pre-existing objects. On a real conversation this took the yield from ~0
  (relations-only on existing objects) to dozens of objects + relations.
  - **Separate + safe.** Conversation-sourced relations/objects land in `relation_proposals` / `object_proposals`,
    NEVER the trusted graph, until a human confirms. Conversation trust is capped at **MEDIUM** — a "matching"
    deterministic record may itself be a summary derived from that conversation (circular corroboration), so HIGH
    stays human-only.
  - **Anchored + verifiable.** Every candidate cites a verbatim quote from a named transcript message, validated
    against the source text (forged/paraphrased anchors dropped). Cross-conversation corroboration is
    `COUNT(DISTINCT transcript)` over append-only evidence (idempotent under re-runs / overlapping chunks).
  - **Durable.** Confirmed conversation knowledge is written to an ontos-owned record under `data/ontos/` that the
    rebuild reads back — so it survives a deterministic rebuild + syncs across machines via git. (Also closes the
    general gap where confirmed relations were not re-read on rebuild.)
  - **New CLI** `enrich-conversation`: `--scan` / `--emit` / `--ingest` / `--write-record` / `--review` /
    `--confirm <id>` / `--reject <id>` (now shipped via `bin` + `files`). Schema/tier extended additively — Phase-1 unchanged.
  - **Auto-extraction watermark + `--scan`.** A transcript-level extraction watermark (machine-local, keyed by the
    transcript's content hash) records which CLOSED sessions ontos has already mined, so the new `--scan` auto pass
    emits requests ONLY for transcripts not yet extracted (`--limit` caps transcripts per run) — the foundation for
    extracting closed sessions automatically without re-mining them. The watermark survives re-chunking (content
    hash, not the positional chunk id); an edited transcript re-extracts, and its stale *unconfirmed, conversation-
    sourced* candidates are purged (confirmed knowledge and record-sourced proposals are never touched). `--scan`
    owns the watermark lifecycle (ingest only stamps chunk state), so completion is decided with one set of chunk
    params and never races ingest. `--scan --host <name>` scopes the pass to ONE host's transcripts (the file's
    immediate parent dir, e.g. `claude-code` / `codex`) so an agent never mines another vendor's session.
  - **`counts()` now reports pending = relation + object proposals** (an object-only pending state previously read
    as a misleading `0`) — feeds the new session-start `🧠 ontos:` line in `@vortex-os/base`.
  - **Beta limitations (follow-ups):** cross-model verification is supported via the proposal `verifier` field but
    not auto-wired to Codex; sensitive-transcript handling (local model / redaction) is not done — pilot on
    non-sensitive transcripts only; `--scan` is the auto-extraction entry point, but wiring it to fire automatically
    at session start is not done yet.
  - Tests: **63** (Phase-1 regression + Phase-2 data model, tier ceiling, anchor validation, ingest, object
    lifecycle, durability round-trip, extraction watermark + `--scan` lifecycle + `--host` scoping + scoped proposal
    purge + counts). Design cross-checked (Codex); the watermark and session-start wiring each went through
    multi-round adversarial Codex review; validated on a real conversation.

## [@vortex-os/base 0.18.5] — 2026-06-19

- **`@vortex-os/base`: statusline add-on chip aliases `@vortex-os/ontos` as `ot`.** The 🧩 version chip
  abbreviates known add-ons (`cu`, `mx`); `ontos` (no hyphen) fell through to its full name. It now reads
  `ot` alongside `cu`/`mx`. Cosmetic only.

## [@vortex-os/base 0.18.4] — 2026-06-19

- **`@vortex-os/base`: cross-machine archive divergence self-heals; an optional `vortex ontos` surface lands.**
  (1) The start-of-session archive-only auto-seal now triggers when only the **LOCAL** unpushed commits are
  archive-only — the remote may carry real work. The common cross-machine case (one machine accrues only
  conversation archives while the other ships commits) no longer reports "diverged" every session; the local
  archive commits are replayed onto the remote, and a rare same-path conflict aborts cleanly and falls back to
  the report (never data loss). (2) New optional `vortex ontos` command — `check` (index health) and
  `why <target>` (decision trail + unconfirmed hints) — lazily detecting the `@vortex-os/ontos` add-on; base
  is unchanged when it is absent (a store error returns a status, never crashes the CLI).

## [@vortex-os/ontos 0.2.0] — 2026-06-19

- **`@vortex-os/ontos`: agent-mediated LLM enrichment + confirmed-relation frontmatter writeback.** Builds on
  the 0.1.0 deterministic core:
  - **LLM enrichment (agent-mediated)** — `enrich-ontos --emit` produces extraction requests (controlled
    vocabulary + domain/range + what deterministic extraction already found); the running agent fills them;
    `--ingest` validates → tiers → stores them as PROPOSALS in a `relation_proposals` table, kept SEPARATE
    from the trusted graph. Trust tiers: deterministic-corroborated = HIGH, cross-model-agreed = MEDIUM,
    self-recheck = LOW, verifier-disagreed = rejected. A proposal never influences `why`/the recurring-failure
    guard until a human confirms it (structural safety, not a label).
  - **Demand-driven confirm/reject + writeback** — `confirmProposal` promotes a proposal into the trusted
    graph and, auto-on-confirm, **writes it to the source record's `ontos:` frontmatter block** (a
    format-preserving `yaml.parseDocument` round-trip, so confirmed knowledge now syncs across machines via
    git; malformed / colliding / ambiguous frontmatter is left untouched, idempotent, atomic). `rejectProposal`
    is sticky; `proposalHints` lets the actions surface unconfirmed links, hedged. Confirmation is an in-context
    plain yes/no — not a curation chore — and a non-answer leaves a safe-default hint.
  - **Object coverage** — runbooks → `action:` objects (so a failure can be `resolved-by` the runbook that
    fixes it).
  - **`enrich-ontos --gc`** — reconciles orphan proposals / stale state after a record rename or delete
    (confirmed/rejected proposals are kept).
  - Codex-reviewed throughout — the writeback file-mutation path especially (regex-splice corruption and
    collision/path findings closed by the parseDocument rewrite). verify 47/47.

## [@vortex-os/ontos 0.1.0] — 2026-06-18

- **New add-on `@vortex-os/ontos`** — a lightweight, text-first ontology of your operational world
  (objects + typed relations + multi-hop), distinct from `@vortex-os/memory-extended` (which recalls;
  ontos *models* and acts). Independent package (not bundled into base). Initial release:
  - **Deterministic extractor** from existing records: the failure ledger → a recurring-failure subgraph
    (`recurs-as` occurrence→class, `covered-by` →rule), decision-log → `decision:` objects, memory →
    `rule:` objects, `[[wikilinks]]` → untyped candidates (for later human typing). No LLM.
  - **sqlite store** (no graph DB at this scale): idempotent relation upsert (`relId = sha256(triple)`),
    alias-based identity (replaces a `same-as` relation), hop-capped (≤ 3) cycle-guarded recursive-CTE
    traversal, and a `clear()`/transaction true-rebuild.
  - **Two actions**: `recurringFailureGuard` (recognise a recurring failure + its covering rule) and
    `why` (decision archaeology). `rebuild-ontos` walks records read-only and rebuilds the index.
  - Codex-reviewed (2 rounds) and verified on a real instance (e.g. `literal-control-bytes` → 6
    occurrences, guard fires). Deferred to later: `ontos:` frontmatter writeback, LLM enrichment,
    confirmation UX, the `vortex ontos` CLI / session-start wiring, and Phase 2 (vision/daemon).

## [@vortex-os/base 0.18.3] — 2026-06-17

- **`@vortex-os/base`: "it says diverged every session" is now diagnosable — and the agent is told the durable fix.**
  Two paired changes for the most common chronic-divergence cause. (1) When the start-of-session
  fast-forward pull fails and the archive-only auto-seal does not apply, the report no longer says only
  the opaque "diverged or dirty tree". `describePullFailure` (read-only — `git status` + `git rev-list`,
  no mutation) distinguishes a true divergence (`N local / M remote`) from a behind/dirty tree and, when
  the tree is dirty, **names the blocking tracked file(s)** (non-ASCII paths kept readable). (2) The
  shared router rule (`AI-RULES.md`) now tells the agent that a tracked file an external tool perpetually
  rewrites — editor/IDE view-state such as Obsidian's `.obsidian/graph.json` or `workspace.json` — blocks
  both the ff-pull and the silent archive auto-seal *every session*, and to propose the durable fix
  (`git rm --cached <file>` + a `.gitignore` line) rather than reconciling the same churn forever. The
  auto-seal's deliberate clean-tree-only behavior is unchanged; this only makes its "dirty tree is left
  for the user" path actionable instead of opaque.

## [@vortex-os/base 0.18.2] — 2026-06-17

- **`@vortex-os/base`: the pre-publish leak gate also refuses stray control bytes.** `scan-leaks.mjs`
  (the irreversible `prepublishOnly` gate) now scans the whole public tree for literal C0 control bytes
  (except tab/LF/CR, plus DEL) in addition to secrets / never-publish files / PII. The write-guard hook
  already blocks these at write time, but only the per-package `core` verify scanned source for them —
  so a byte that slipped past the hook (a script, a merge, a hand edit) into `plugins/` or `modules/`
  source could reach the registry undetected. This is the whole-tree backstop; a mis-extensioned binary
  fails closed (add its extension to `BINARY_EXT` if a legitimate one is ever shipped).

- **`@vortex-os/base`: invisible sync — archive-only divergence reconciles silently at session start.**
  When the start-of-session fast-forward pull fails because the branch truly diverged AND every diverged
  commit on both sides is an archive-only commit (conversation-archive churn from another machine —
  unique per-session filenames, so the two sides touch disjoint files), session start now replays the
  local commits with a rebase instead of asking the user to reconcile churn they did not create.
  Conservative by construction: it never touches a repo that is already mid-rebase/-merge, freezes the
  exact upstream OID it validated (no `git pull` re-fetch — no TOCTOU), seals only a clean tracked tree
  (no autostash; a dirty tree is left for the user), re-checks HEAD immediately before the one mutating
  call, and rolls back only a rebase it started. Any other divergence (one human commit on a side, a
  dirty tree) is reported as before, now as a calm offer to help reconcile.

- **`@vortex-os/base`: `vortex update` now says what changed *for you*.** After a real update it leads
  with a plain-language line — the version delta, how many framework files were refreshed, and how many
  files you had edited were left untouched (the new version parked beside them as `.new`) — derived from
  data the run already has (no changelog shipping needed). Answers the "I bumped the version but nothing
  seems different" gap.

- **`@vortex-os/base`: the session-start report separates automatic upkeep from decisions you must make.**
  The relay header now tells the agent to present what ran automatically and safely (archiving, indexing,
  committing, any auto-merge) as "taken care of — nothing needed from you", and what needs the user's
  go-ahead (`📦`/`⬆️` updates, the `🌐` offer) distinctly as "this needs your OK". The diverged-pull
  warning is reworded from "resolve manually" to a calm offer to show the difference and help reconcile.

- **`@vortex-os/base`: new shared rule — don't assert an unverified mechanism, cause, or current state
  as fact.** Before stating *how* something works, *why* it happens, or the *current state* of something
  checkable, confirm it against the primary source (the code, the live state, authoritative docs) this
  session — a handoff note / memory / indirect signal is a lead to verify, not evidence. Added to the
  `AI-RULES` working-style section and the pre-send gate. Closes a thrice-recorded failure class.

## [@vortex-os/base 0.18.1] — 2026-06-16

- **`@vortex-os/base`: agents report what an install changed, and flag a stale add-on.** A shipped
  `AI-RULES` rule: when you run `npm i` / an update, report every package npm added / changed / removed
  (not just the one you named — a generic install resyncs the whole tree), and check each installed
  `@vortex-os/*` add-on against its published latest, because in 0.x a caret pin (`^0.2.1`) silently caps
  an add-on below a newer minor (`0.7.0`). Paired with a documented strict-0.x versioning policy
  (`docs/development.md`): compatible change → PATCH, breaking → MINOR — so a compatible add-on release
  is actually picked up by caret-pinned instances. Closes the silent-old-install + stale-pin gap observed
  2026-06-16.

- **Auto-wire add-on MCP servers for Cursor, Gemini, and Codex too (stage 2, multi-agent).** `vortex
  update` previously wired an add-on's declared `vortex.mcpServers` only into Claude Code's
  `.mcp.json`; it now also wires every other agent this instance routes for, each into its own
  PROJECT-LOCAL config (the user's global config is never touched): Cursor → `.cursor/mcp.json`,
  Gemini → `.gemini/settings.json`, Codex → `.codex/config.toml`. The three JSON hosts reuse the same
  pure planner; Codex is TOML and is handled append-only (new `[mcp_servers.<key>]` tables are added,
  an existing hand-maintained file is never parsed/rewritten — no TOML dependency). Security narrowing
  (`node <the add-on's own script>` only), reserved-key refusal, and add-only semantics are unchanged.
  The one-shot state is now PER TARGET (a v1→v2 migration preserves the legacy `.mcp.json` opt-out), and
  a target's state advances only after its own config write succeeds — so one failed write never opts
  another agent out. (commit `7e749c6`)

- **Auto-download the computer-use neural voice model on session start.** When the `@vortex-os/computer-use`
  add-on is installed and its Supertonic TTS model is missing, session start fetches it in the background
  (mirroring the memory-extended vectorize pattern), so the natural voice "just works" with no manual step.
  Opt out with `autoRecord.ttsAutoDownload: false` (or the matching env var). (commit `2e5cb9f`)

- **cwd-safe statusline bootstrap + auto-migration.** The statusline command `install` writes is now a
  `node -e` bootstrap that reads `workspace.project_dir` from the host's stdin payload and resolves the
  `vortex` bin at runtime — so the bar survives both folder moves and cross-machine sync (no absolute
  path is baked in). `vortex update` migrates an existing bar to the new form in place (removal stays an
  opt-out; a foreign bar is preserved; lite/full is kept). (commit `2e5cb9f`)

- **Statusline add-on chip no longer blanks out under disk load.** `detectAddons` reads `node_modules`
  on every render; under heavy disk load that read can transiently fail and blink the 🧩 add-on chip out.
  The result is now cached per dir with a short TTL, and on a transient read failure the last-known list
  is served instead of blanking. A genuine result (including `[]` after a real uninstall) is
  authoritative and replaces the cache. (commit `d9ef631`)

## [@vortex-os/memory-extended 0.7.1] — 2026-06-16

- **The recall index now self-heals on edit and delete.** Two derived-index fixes so the
  semantic/keyword index stays a faithful mirror of `data/_memory` without a manual full rebuild:
  - **Deleted/renamed memories no longer resurface.** `rebuildFromMemoryDir` now *mirrors* the directory —
    in one transaction it upserts the live files and **prunes the orphan rows** a deleted (or renamed)
    memory left behind, with the FTS and tag lanes pruned in lockstep. Previously the scan only upserted,
    so an orphan row lingered in sqlite (and kept its vector alive, since vector pruning keys off the sqlite
    row set) and could still be returned by `/recall` until the whole `memory.sqlite` was deleted and rebuilt.
    The reconcile parses every file *before* writing (a read error aborts with no partial mirror), and a
    wipe-out guard declines to prune when a scan finds zero files while the store is non-empty (a transient/
    partial directory read must never empty the index). `RebuildResult` gains a `deleted` count.
  - **Edited memories re-embed automatically.** The memory vector rebuild skip test is now **content-based**:
    `memory_vectors` carries a `content_hash` of the embedded text, so a rebuild re-embeds only memories whose
    text changed and reuses the rest — an edited memory refreshes on the very next pass (including the cheap
    automatic session-start vectorize) instead of keeping a stale embedding until a manual full rebuild. The
    column is an additive, nullable migration (null = legacy row, re-embedded once to stamp it), mirroring the
    session-chunk `source_ingested_at` pattern. Session-start vectorize drops `onlyMissing` for the memory
    corpus accordingly (sessions keep theirs), so it now picks up edits while still embedding nothing when the
    corpus is unchanged. `MemoryVectorStore.rebuild` gains `{ force: true }` to re-embed everything regardless
    of hash — the escape hatch for an embedder/model change (which content-hash can't detect); the full
    `npx rebuild-memory-vector` uses it. `VectorBackend.listHashes` is optional — a backend without it falls
    back to re-embedding all.

## [@vortex-os/computer-use 0.7.0] — 2026-06-15

Consolidated entry — the version jumped `0.2.1 → 0.7.0` in one release and its changelog entry was missed at the time (backfilled 2026-06-21 from git history when the changelog gate was wired in).

- **Adaptive companion (`classify_activity`).** Detects the on-screen activity from cheap signals (foreground process + window title + notification-state interruptibility + a capped UIA element count for GPU-canvas detection) → an activity class (GAME / DEV / MEDIA / BROWSING / PRODUCTIVITY / UNKNOWN) with a per-class help profile (cadence / triggers / style). Honest about limits (fast-action games are break-gated; DRM media can't be ducked). Hardened per Codex review: a bounded UIA walk + spawn timeout, a UIA failure is `null` (not an empty canvas), and a foreground denylist avoids leaking sensitive window titles.
- **Supertonic neural TTS with per-app audio ducking.** Optional higher-quality local neural voice; ducks other apps' audio while it speaks.
- **Reflex / VLM / watch primitives** (previously-uncommitted dev work, landed here): sub-second reflex alerts (beep / fixed-phrase / OCR or optional local-VLM description) and the noise-filtered background watch with an event buffer.
- **TTS model auto-download on session start**, with a cwd-safe statusline bootstrap.

## [@vortex-os/base 0.18.0] — 2026-06-14

- **Statusline shows add-on VERSIONS.** The VortEX line now renders each installed add-on with its
  version — `🌀 VortEX v0.18.0 │ 🧩 cu 0.2.0·mx 0.7.0 │ last: …` — read from each add-on's
  package.json (null-safe; the bar never throws). Full mode only.

- **Auto-wire add-on MCP servers on `vortex update` (stage 2).** An add-on declares its MCP server
  in its own package.json under `vortex.mcpServers`; `vortex update` reads that from every installed
  `@vortex-os/*` add-on and merges it into the instance `.mcp.json` — so "install the add-on +
  update" registers it with no hand-editing. base hardcodes nothing about its add-ons. Deliberately
  NARROW and safe by construction: ONE-SHOT (a key is wired at most once — `data/.vortex/
  mcp-autowire.json`; user removal is a permanent opt-out), ADD-ONLY (never clobbers an existing
  entry), and the wired entry is constrained to `node <a script under the declaring add-on's own
  node_modules dir>` — no arbitrary command/args, no `..`/absolute paths, `env` dropped, so a
  compromised add-on cannot turn auto-wiring into a persistent host-executed command. Reserved /
  malformed / prototype-polluting server keys are refused (the host reserves `computer-use`); a
  malformed or unreadable `.mcp.json` is reported and left untouched; `.mcp.json` is never
  auto-committed (it is the user's project config). Cross-checked with Codex over two rounds.

## [@vortex-os/computer-use 0.2.1] — 2026-06-14

- **`install` no longer needs the MCP SDK present.** The `@modelcontextprotocol/sdk` import is now
  dynamic, loaded only on the serve path; `vortex-mcp-computer-use install` (self-registration) runs
  with the SDK absent. Internal refactor — the request handler is a standalone function wired to the
  server only when serving. No behavior change to the tools.

## [@vortex-os/computer-use 0.2.0] — 2026-06-14

- **Self-registration: `vortex-mcp-computer-use install`.** Registers the server into the project
  `.mcp.json` under the non-reserved key `vortex-computer-use` (the host reserves `computer-use`).
  Merge-safe: ADD-ONLY (never clobbers an existing entry — re-running reports `already-present`),
  preserves every other server and top-level field, refuses to overwrite a malformed `.mcp.json`
  or a non-object `mcpServers`, and writes atomically (temp + rename). Pairs with base 0.18.0's
  `vortex update` auto-wiring (the package now declares its server under `vortex.mcpServers`), so
  registration is automatic on update or one-line on demand. Cross-checked with Codex over two rounds.

## [@vortex-os/base 0.17.0] — 2026-06-14

- **Statusline shows installed add-ons.** The VortEX line (4th, full mode) now lists installed
  `@vortex-os/*` add-ons between the version and `last:` — e.g. `🌀 VortEX v0.17.0 │ 🧩 mx·cu │
  last: …` — so the version and what's layered on it read as one "installed stack". Detection
  scans `node_modules/@vortex-os`, excludes `base`/`core`, and labels via canonical aliases
  (`memory-extended`→`mx`, `computer-use`→`cu`) falling back to hyphen-part initials for unknown
  add-ons (new add-ons display with no code change). Full mode only; lite unchanged. Render is
  defensive (no segment when none installed, never throws on a missing field). Real-host render
  verified in a clean-room instance.

- **Pre-publish leak scan in the release gate.** `_publish`'s `prepublishOnly` now runs
  `scan-leaks.mjs` over the public file surface — blocks publishing if a secret, a never-publish
  file, or a PII/company-name denylist entry would ship. Denylist is local + example-seeded.

- **Hand-offs: archive a carried-over baton once it's verifiably complete.** A completed
  hand-off previously kept re-surfacing in every start report until it aged out (retention,
  default 7 days). The "Session hand-off" rule now tells the agent to deliberately move a
  PRIOR session's hand-off to `_handoff/_archive/` once **every** unchecked next-step item is
  done with concrete evidence (commit / changed file / passing check / artifact) or explicitly
  obsolete — opening the full file (not the capped start-report summary), leaving it active on
  any doubt, and never touching the current session's own baton (best-effort, non-destructive,
  reported). This is a deliberate, evidence-gated tidy — explicitly NOT the automatic
  carry-forward / archive-on-consume that 0.9.0 rejected as race-prone and unreliable. The
  `/handoff` command template's "you never tidy by hand" note is updated to match. Cross-checked
  with Codex over two rounds.

- **Default working method codified in `AI-RULES.md` (shared across all agents).**
  The router template's "Working style" gains an explicit default working loop
  and a sharper autonomy posture — grounded in adversarially fact-checked
  research (multi-agent practice + requirements-readiness standards: ISO/IEC/IEEE
  29148, INVEST, Definition of Ready, stage-gate, the Cone of Uncertainty) and
  cross-checked with a second model (Codex) over multiple rounds.
  (1) **Default loop** — plan → do → an *independent* skeptical check on
  significant work (an agent over-rates its own output, so the checker is
  separate; reuses *Cross-check significant decisions* / *Security-review*) →
  verify against ground truth → proceed; bounded maker-checker (acceptance
  criteria + iteration cap + defined exit); autonomous-run guards (budget/loop
  awareness, stopping rules) plus a plain outcome report; and a meta-rule that
  harness complexity tracks the current model (propose revising a step that no
  longer pays off — never waive a mandatory check at runtime).
  (2) **Scale the plan to the work** — small reversible changes stay light;
  large/uncertain/high-impact/drift-prone work gathers requirements from
  prompt+evidence first, marks unknowns inline, gates on objective readiness
  (blocking unknowns resolved, success criteria measurable, acceptance tests
  writable) before building, and tracks a living plan against drift; adequacy
  and the holistic "ready" verdict route to the independent check, never
  self-graded (LLM self-preference bias).
  (3) **Own routine sequencing → autonomy posture** — decide the reasonable
  forks yourself and cross-verify, reserving a human checkpoint for
  hard-to-reverse/outward-facing actions, user-owned-content structure, genuine
  intent forks, and high-stakes calls.
  The heavier formal machinery (full scored readiness rubric with pre-set
  thresholds, staged gates, role-separated orchestration) is intentionally
  deferred to a future opt-in dev add-on, not baked into the base.

## [@vortex-os/computer-use 0.1.0] — 2026-06-14

- **New add-on: read-only screen perception (Windows-first).** An MCP server exposing six
  read-only perception tools — `probe`, `read_ui` (structured UI Automation tree, ~0 image
  tokens), `capture_screen` (pixel fallback for canvases/games), `watch_capture`, `poll_change`,
  `beep`. Mouse/keyboard **control is intentionally out of scope**. Structure-first,
  pixels-as-fallback. Volatile captures (held only to send, then deleted — never persisted).
  Ships the `vortex-mcp-computer-use` bin; register manually via `.mcp.json` (auto-registration
  is a later item). `os: win32` (mac/Linux backends not yet implemented). **Security gate
  (§21.4d)**: a backend **denylist** (window-title/process, enforced before capture across every
  mode and every watch frame, fail-closed) refuses any capture whose region contains a listed
  window; `read_ui` masks OS-reported password fields; a metadata+HMAC audit log (no raw images,
  no plaintext titles) is written under user-local app data. Honest limits documented: not
  comprehensive secret-scanning, pixel password-box masking out of scope, macOS/Linux not yet
  implemented. Redaction/audit design cross-checked with Codex over three rounds; verified live
  (20/20) including the non-main-window region-capture bypass.

## [@vortex-os/base 0.16.0] — 2026-06-13

- **First-steps coach (foot-in-the-door onboarding).** Field data: pilot users
  who don't know what to ask an agent stay in chatbot mode, no records
  accumulate, and VortEX's cumulative value never starts. Now the session-start
  report carries a deterministic `🎯` state — `first steps: eligible` (no
  active goal memory `kind: goal`, no decline), an expired-deferral variant
  that mandates the evidence-first "dividend" re-offer, `goals: …` once goals
  exist, and silence after a decline (`data/.vortex/first-steps.json`;
  `declined: true` = off, `declined: "YYYY-MM-DD"` = busy-deferral that
  expires; malformed dates fail open). The flow itself ships as on-demand
  guides in the cross-agent dir: `.agent/guides/onboarding.md` (one proposal
  at a time, ≤3 setup decisions, choices over essays, drag-your-docs-in,
  first mission ends in a ~10-minute artifact from the USER's material,
  knowledge-base writes stay propose-first) plus role playbooks
  (`.agent/guides/roles/` — developer, system-engineer, office-worker;
  multi-select roles blend). Installed by `vortex init`, refreshed
  hash-guarded by `vortex update` (template family `guides/` →
  `.agent/guides/`). The role playbooks' first-steps are RESEARCH-GROUNDED
  (small, novice, artifact-yielding tasks — explain a file, draft a brief —
  not project-sized goals); when the user has usable material the coach derives
  the goal from reading it, otherwise it offers the starter menu. The coach's
  effectiveness is recorded as coded, local-only, self-capping events in
  `first-steps.json` (60-day window + 200-event cap, then frozen), gated by the
  new `autoRecord.coachMetrics` (default on) — a maintainer can ask a pilot user
  to send that one file.
- **`data/` placement convention — a non-organizer never designs folders.**
  Topic docs sort by ACTIONABILITY, not subject — `projects/` (active work),
  `reference/` (look-it-up), `reports/` (deliverables), `tools/` (scripts),
  `personal-records/` (life/admin), with `inbox/` as the no-decision fallback.
  The AGENT picks the bucket and proposes ONE location as a default-yes; it
  never asks the user to design folders or pre-creates empty ones; sub-folders
  and hubs emerge from real piles. Because recall finds files by content, a
  mis-filed file is still found. Codified in `AI-RULES.md` (cross-agent) and the
  coach guide. `vortex reindex` now also covers `tools/` and `personal-records/`
  and resolves bucket dirs case-INSENSITIVELY, so a capitalized or imported
  `Tools/` is indexed on every OS.
- **`vortex update` now leaves NO uncommitted trail** (closing the residue that
  diverged two machines' histories twice on 2026-06-12). On top of the existing
  template auto-commit, ONE combined commit (`chore(vortex): framework update
  (…)`) now also takes: `.claude/settings.json` when the update's own hook /
  statusline / tick wiring wrote it AND the file was clean beforehand (a
  pre-dirty file is left and reported); the statusline one-shot offer state
  (previously its own commit); and the package pins `npm i @vortex-os/…`
  leaves behind — committed only when the diff PROVABLY stays inside the
  `@vortex-os` scope (package.json compared structurally; package-lock.json
  parsed and scope-proven too, including the root entry; a lockfile carrying
  any other change — e.g. the user's own drift, a hoisted transitive — is left
  and reported; pnpm/yarn lockfiles ride only when brand-new). Same opt-out as
  before: `autoRecord.commitFrameworkChanges: false`.
- **Release gate: the verification stamp now records WHERE and WHAT.**
  `.release-verified` is JSON written by the new `_publish/scripts/
  stamp-release.mjs` (refuses to stamp without at least one check description;
  records host/platform/node/time automatically; re-stamping the same version
  APPENDS, so multi-machine coverage accumulates). At `npm publish` the gate
  prints the full verification scope, warns when publishing from an unverified
  host, and notes single-machine coverage; legacy bare-version stamps and any
  malformed record are refused.

## [@vortex-os/base 0.15.0] — 2026-06-12

Minor. **Opt-in mid-session archive streaming** — the structural answer to
"the day's conversations should reach the remote the same day". 0.14.3/0.14.4
made the SessionEnd hook commit reliably inside the host's exit grace, but a
WAN push physically does not fit those ~3 seconds. The fix is to stop betting
on the exit moment at all: while a session is ALIVE there is no kill window.

- **`autoRecord.archiveTickMinutes` (default 0 = off)**: when set, `vortex
  init`/`vortex update` wire a Stop hook (`vortex session-tick`, `async: true`
  — the user never waits on it) that runs after each assistant turn. At most
  once per the configured interval it archives the live session so far,
  commits the archive subtrees, and — with `sync.autoPush` — pushes. A line
  written after the last tick still lands via the end hook or the next start
  (the standing self-heal re-ingests the complete copy). Setting the value
  back to 0 and re-running `vortex update` removes the hook again; foreign
  Stop hooks are never touched.
- **The tick is the strictest pusher in the system** (it is the most
  autonomous): it auto-pushes ONLY when every unpushed commit is
  archive-only, judged per commit by the PATHS it touches (never by message;
  merge/empty/root commits classify conservatively as human). One human
  commit in the range → the tick commits the archive but HOLDS the push,
  reporting `non-archive-commits-pending` — human work travels on a human
  act or the documented session-boundary autoPush, never on a background
  timer. The push is SHA-pinned (`<checked-sha>:<branch>`), so a commit that
  lands between the check and the push can never ride along; and the tick
  NEVER touches the working tree (no pull of any kind mid-session — on
  rejection it fetches, retries only if the new remote tip is contained in
  what it checked, else reports `diverged`).
- **SessionEnd now waits briefly (≤1.5s) for a held archive lock** instead of
  skipping — with ticks, the likeliest holder at exit is a mid-flight tick of
  the dying session; the wait re-runs the dead-holder reclaim each attempt.
  All other phases keep skip-don't-wait.
- **Worklog-gap detection counts human commits only**: days whose commits are
  all archive-only auto-syncs (ticks can produce many) no longer flag
  phantom "missing worklog" days. Same path-based classifier as the tick.
- Requires `@vortex-os/memory-extended` 0.7.0 for full effect (see below):
  without it, a machine that PULLS mid-life snapshots keeps its search index
  and semantic vectors on the first snapshot it saw.

## [@vortex-os/memory-extended 0.7.0] — 2026-06-12

Minor. Two staleness fixes that mid-session streaming exposed (both apply to
ordinary cross-machine sync too), plus a latent filter bug:

- **Pulled sessions now re-index on update**: `reindexFromNormalized` used to
  skip any `(host, sessionId)` it had ever seen, so a session that kept
  growing on its home machine stayed frozen at the first pulled snapshot in
  the other machine's local index forever. Pulled rows (no raw copy) now
  re-index when the normalized file's mtime is strictly newer than what was
  indexed; locally-ingested rows are untouched (their stored clock is the
  source transcript's — the local ingest path already handles their updates,
  and raw-less local rows now store the normalized file's own clock so they
  can never spuriously refresh).
- **Semantic vectors follow re-ingests**: session chunks now record the
  archive row's `ingested_at` at embed time (additive `source_ingested_at`
  column, auto-migrated), and an `onlyMissing` rebuild re-embeds a session
  whose archive row is newer than its chunks. Pre-migration chunks (no
  marker) keep the old skip behavior until a full rebuild stamps them.
- **`listSessions({ sinceMs })` actually filters now**: the epoch-ms bound
  was compared against an ISO-text column, which SQLite type-orders as
  "every text is greater" — the filter silently matched everything. The
  bound is now converted to ISO before binding, and `ingestedAt` is typed as
  the ISO string it has always been at runtime (was declared `number`).

## [@vortex-os/base 0.14.4] — 2026-06-12

Patch. Follow-up to 0.14.3, from same-day field tests on two machines: one
machine's interactive exit completed the whole finalize (ingest → commit →
push) but the other still lost the commit by about a second. This buys that
second back at the two remaining fixed costs:

- **Hooks invoke the CLI directly**: the SessionStart/SessionEnd commands are
  now `node "node_modules/@vortex-os/base/bin/vortex.mjs" … || npx
  --no-install vortex … || exit 0` — npx bin resolution costs ~0.5-1s of
  startup, paid out of the SessionEnd kill window. The direct call hits an
  instance's local install immediately; in global-setup folders the file is
  absent and the npx fallback resolves exactly as before (same self-silencing
  tail, same byte-identical dedup between instance and global hooks; the
  chain shape is the one the statusLine command already uses). The ≤0.14.3
  npx-only commands joined the legacy-migration list, so existing instances
  are rewritten in place on their next `vortex update` or `global-setup` —
  and `vortex update` now also rewrites the GLOBAL `~/.claude/settings.json`
  hooks when global-setup had written them (migrate-only, never adds): the
  instance and global commands must stay byte-identical or Claude Code's
  hook dedup breaks and every session hook double-fires in the instance
  folder. The global rewrite is gated on the instance hooks having been
  ensured successfully, so a failed instance write can never leave the two
  files mismatched in the other direction.
- **End-phase stability window 1.2s → 0.5s**: at exit the host writes the
  transcript's final lines moments before the hook runs, so the
  already-elapsed-quiet credit (0.14.3) is ~0 there and the wait was paid in
  full. 0.5s of proven quiet still guards the ingest, and a straggler line
  appended after the wait only advances mtime — the standing self-heal
  re-ingests the complete copy at the next sync. The live-guard floor tracks
  the window (1s → 0.5s; they must move together, or the guard can outgrow
  the just-verified age and the ingest's own re-check would skip the session
  the wait admitted).

## [@vortex-os/base 0.14.3] — 2026-06-12

Patch. 0.14.2's session-end finalizer wrote the archive files but never reached
its commit/push: the host kills SessionEnd hooks after a short, undocumented
grace at exit (claude-code #41577 / #32712 — it does not wait), and the hook
spent that grace on a fixed stability wait plus indexing that sat BEFORE the
commit. Field-confirmed on two machines on the same day; a full sync cycle
measures ~2s, so the work fits the window — it was just ordered wrong. The end
path now does the durable work first, and the push step reconciles honestly:

- **Stability wait credits already-elapsed quiet time**: if the ending
  transcript's mtime shows it has been still for the required window, the wait
  returns immediately instead of re-waiting (~1.2s saved at every exit). A
  future mtime (clock skew) earns no credit and polls as before.
- **End phase defers the deferrable**: pulled-file indexing
  (`CatchUpOptions.skipPulledIndex`) and the raw-retention sweep are skipped at
  `phase === "end"` and run at the next session start instead (which already
  repeats both unconditionally). The orphan temp sweep stays — it is commit
  safety, not housekeeping. Order at end: ingest → commit → push; the commit
  is the durability step, a killed push leaves a local commit the next sync
  pushes.
- **Push-first reconcile**: the old push step trusted ahead/behind counts from
  the last-fetched upstream ref, so after the other machine pushed it saw
  "not behind", pushed blind, and surfaced the rejection as an opaque
  `git-error`. Now it pushes first (one network op in the common case); on
  rejection it fetches once and classifies: behind-only → `--ff-only` pull
  (keeping the known-behind realign behavior); both-sides-moved → reported as
  `diverged` (NEVER auto-rebased — a hook killed mid-rebase would leave an
  interrupted-op state that blocks every future auto-commit); remote unmoved →
  one retry. Never force-pushes.
- **Dead-holder lock reclaim**: a lock whose recorded PID provably no longer
  runs is reclaimed immediately, so "exit, then immediately reopen" cannot
  lose the new session's archive sync to a lock the killed end hook left
  behind (the 10-minute TTL stays as the fallback for unreadable locks).
- **Hook-safe git**: all archive-sync git calls set `GIT_TERMINAL_PROMPT=0`
  (a credential prompt inside a hook is a silent hang); fetch/pull/push get a
  15s bound (session-start's pull 30s, so a stalled remote degrades to "pull
  failed" instead of hanging startup). The session-end summary line now prints
  commit/push skip reasons — the 0.14.2 field diagnosis stalled on an output
  that never said which step failed or why.
- Verified by new `verify.mjs` cases (immediate return on already-quiet
  transcript, end-phase deferrals, dead/live lock-holder reclaim, and a
  two-clone push matrix: clean push, stale-ref rejection → diverged with no
  force, post-reconcile push, idle no-commit, known-behind realign) plus a
  live host-exit test where the ending session was committed AND pushed by its
  own SessionEnd hook — the exact path 0.14.2 shipped unobserved.

## [@vortex-os/base 0.14.2] — 2026-06-11

Patch. The day's LAST session now reaches the archive (and, with
`sync.autoPush`, the remote) the same day instead of waiting for the next
session start:

- **SessionEnd finalizes the ending session itself**: the hook now reads the
  host's hook payload from stdin (Claude Code pipes `transcript_path` +
  `reason` into SessionEnd), waits for that one transcript to stop changing
  (size+mtime stable for ~1.2s, polled, hard-capped at 12s — measured ~1.5s
  added to exit), and runs the archive sync with the ingest live-guard lowered
  to the transcript's VERIFIED age (floored 1s, capped at the stock 30s). The
  closing session is admitted in the same hook run. The lowered guard applies
  to that whole ingest pass, so another session AT LEAST AS QUIET as the
  ending one can ride along — the same by-design behavior the stock guard
  already has for any session idle >30s, covered by the same mtime self-heal;
  a transcript still being actively written stays excluded either way. Before
  this, the ending transcript was always <30s fresh at hook time, so "wrap up
  and leave" never pushed the final conversation — the user-visible symptom
  this patch removes.
- **Deliberately NOT a detached background worker** (the design review's first
  suggestion): measured 2026-06-11 on the statusline (0.14.0→0.14.1), a
  detached child is killed the moment its Claude Code host exits — a finalizer
  spawned from a SessionEnd hook would die exactly when needed. Bounded
  in-hook work is the variant that actually runs.
- **Every safety property is preserved**: no payload / junk JSON / missing or
  never-stable file degrade to the exact pre-0.14.2 sync (verified); a killed
  terminal / crash skips the hook entirely and the next session-start net
  ingests as before; bytes the host appends after the hook advance the source
  mtime and the next catch-up re-ingests (self-heal unchanged). A manual
  `vortex session-end` on a TTY never waits for stdin.
- Plumbing: `CatchUpOptions.liveSessionSkipMs` passes through to the ingest's
  existing `liveSessionSkipMs` (memory-extended API, already published — no
  add-on release needed). New `finalize.ts` helpers (`readHookStream`,
  `parseHookStdin`, `waitForTranscriptStability`, `liveSkipForFinalize`) are
  exported and covered in verify (stream cap/timeout/TTY, parse tolerance,
  clamp bounds, quiet/busy/absent/cap stability, end-to-end override through
  `runArchiveSync`). Only absolute `transcript_path`s are honored.
- **statusLine command is machine-neutral now**: `statusline install` (and the
  init/update one-shot wiring) used to embed the installing machine's ABSOLUTE
  bin path — but `.claude/settings.json` is git-synced, so on every OTHER
  machine of the same instance the `node` leg could never succeed and the bar
  degraded to the slow npx leg or vanished (measured 2026-06-11: machine B's
  bar disappeared mid-session right after pulling machine A's path). The
  direct leg is now cwd-RELATIVE (`node "node_modules/.../vortex.mjs"`) —
  identical on every machine, same ~180ms in-project speed; npx stays chained
  behind it. Accepted residual: with the session shell parked OUTSIDE the
  project both legs can miss and the bar blanks until the shell returns.
  Legacy absolute commands (≤0.14.1, any machine's) are still recognized as
  ours — **existing instances: run `vortex statusline install` once** (the
  one-shot init/update wiring deliberately won't re-touch a configured bar)
  and commit; the same settings then work on all machines, ending the
  path ping-pong.

## [@vortex-os/base 0.14.1] — 2026-06-11

Patch. One fix found dogfooding 0.14.0 within the hour (the 0.13.1 pattern —
live verification caught what the suite could not):

- **Windows ⧉ count refresh actually lands now**: 0.14.0 refreshed the
  session count from a DETACHED background PowerShell so the render never
  waited — measured on the real Claude Code statusLine host, that detached
  child is killed the moment the bar process exits, so the refresh never
  wrote and a stale count pinned forever. The refresh is now a bounded
  synchronous query: at most ONE render per 30s window runs the identity
  query (≤1.5s hard timeout; measured ~1.1s cold, 179ms for every other
  render off the warm cache), the timestamp bump doubles as stampede lock
  and failure backoff, and a failed query never falls back to the bare name
  count (the Desktop ⧉ 10 bug). Self-heals a poisoned/stale cache in the
  first render after expiry.

## [@vortex-os/base 0.14.0] — 2026-06-11

Minor. The status bar now ships wired-by-default, plus two fixes reported from
the field.

### Added

- **Status bar wired by default**: `vortex init` (new instances) and
  `vortex update` (existing instances, on their next update) write the
  `statusLine` entry into `.claude/settings.json` — same merge-safe rule as
  the session hooks: a bar you configured yourself is always kept
  (`vortex statusline install --force` replaces it explicitly). The offer is
  **one-shot** (state in `data/.vortex/statusline.json`): delete the
  `statusLine` entry and it stays deleted on every later update.

### Fixed

- **⧉ session count no longer counts Claude Desktop (Windows)**: the bar
  counted every process named `claude.exe`; Claude Desktop is an Electron app
  that runs 6–12 same-named processes for ONE window, so Desktop users saw
  `⧉ 10` with no CLI session open. The counter now filters by process
  identity (Desktop's `AnthropicClaude` install dir + Electron `--type=`
  child markers) and serves the count **stale-while-revalidate**: the render
  path reads a 30s temp-dir cache and never waits — the identity query runs
  in a detached background process that refreshes the cache for the next
  paint. Known residual: a Desktop installed outside the default dir keeps
  its main process counted (children still drop). macOS/Linux were already
  correct (`pgrep -x claude` never matched the Desktop's process names).
- **`/log` now matches its documentation**: documented as appending to
  today's worklog "creating it if needed", the command errored when the day
  had no entry yet. It now creates the entry first (the same
  `ensureWorklogEntry` primitive the auto-worklog paths use), then appends;
  the result reports `createdEntry` so callers can tell. The
  `vortex --list` / `/vortex help` descriptions follow.

### Upgrade notes

- Existing instances: `npm i @vortex-os/base@latest && npx vortex update` —
  the update wires the status bar once (delete the `statusLine` entry to opt
  out for good; your own bar, if any, is kept).

## [@vortex-os/base 0.13.1] — 2026-06-11

Patch. One fix found dogfooding 0.13.0 within the hour:

- **Archive auto-commit survives a gitignored `raw/`**: `git add` is a fatal
  error when a pathspec names only ignored files, so an instance that
  gitignores `data/_session-archive/raw/` (the local-only raw policy the
  migration notes recommend) lost the whole archive commit — normalized files
  stayed staged but uncommitted. The commit step now only passes subtrees with
  visible `git status` changes, which drops empty and ignored-only pathspecs.

## [@vortex-os/base 0.13.0] — 2026-06-11

Minor. The conversation archive now syncs itself — archived transcripts stop
lingering as "N uncommitted change(s)" noise, and a day's closed sessions land
in the archive the moment you wrap up instead of at the next session start.

- **Archive auto-commit** (`autoRecord.archiveCommit`, default on): after
  catch-up, session start/end commit exactly the archive's `raw/` +
  `normalized/` subtrees — never the whole `_session-archive/` dir, so the
  derived sqlite index, the sync lock, and atomic-write temps are structurally
  uncommittable even on an instance with no `.gitignore`. A user's staged or
  working-tree changes are never swept in (partial pathspec commit). Skipped
  while a merge/rebase/index.lock is in flight or HEAD is detached; a non-git
  instance skips silently (everything else still works).
- **Session end is no longer a no-op** (`autoRecord.archiveAtEnd`, default on):
  a lean best-effort archive sync (ingest closed sessions → sweep → commit →
  opt-in push). Crash-safe by design — if the hook never fires, session-start
  repeats every step. The ending session itself is usually skipped by the
  live-session guard and self-heals via source-mtime re-ingest if not.
- **`vortex catch-up`** — explicit on-demand archive sync; the agent runs it
  first when asked to sync/push, so only the still-open session waits.
- **Raw-copy retention** (`autoRecord.archiveRawRetentionDays`, default 30,
  `0`/`false` = off): raw transcript copies are local byte-for-byte duplicates
  kept for debugging; recall/reindex/cross-machine sync read only the
  normalized files (kept forever), so sweeping raw loses nothing and roughly
  halves archive growth.
- **Opt-in auto-push** (`sync.autoPush`, default off; only an explicit `true`
  enables): the one configured exception to "push stays explicit". Documented
  caveat: git pushes the whole branch, not just archive commits.
- **Carryover noise fix**: the session-start "N uncommitted change(s)" count
  now excludes `data/_session-archive/` bookkeeping.
- Concurrent sessions are serialized by a repo-level lock (atomic create +
  ownership token + 10-minute TTL, rename-based stale reclaim so a reclaim can
  never delete another process's fresh lock). All steps are best-effort; a
  lean install without the add-on still runs the sweep/commit steps.
- Templates: AI-RULES documents the archive-sync behaviors, `catch-up`, and
  the auto-push exception; the config template ships the new keys.

## [@vortex-os/memory-extended 0.6.0] — 2026-06-11

Minor. Companion to base 0.13.0 (the broad base peer range still applies).

- **Empty sessions are no longer archived**: ingest skips sessions with zero
  `user_message` events (`minUserMessages`, default 1; set `0` to restore the
  old archive-everything behavior). An opened-and-abandoned session leaves no
  archive footprint and no recall noise.
- **Atomic archive writes**: normalized/raw files are written to a
  `_session-archive/.tmp/` staging dir and renamed into place, so a process
  killed mid-write (e.g. a hook timeout) can never leave a torn transcript at
  the real name — and a crash-orphaned temp can never sit in a subtree the
  archive sync commits.

## [@vortex-os/base 0.12.1] — 2026-06-11

Patch. Two fixes found dogfooding 0.12.0 within the hour:

- **Upgrade path for EXISTING instances**: the write-guard hook was wired only
  by `vortex init`, which short-circuits on an already-initialized instance —
  so the documented "re-run init" step silently did nothing. `vortex update`
  now also ensures the VortEX hooks are wired (same merge-safe ensure as init:
  only missing entries are added, user customizations and foreign hooks stay
  untouched; skipped on `--dry-run`; a malformed settings file is reported,
  never overwritten). Upgrading is now just the normal
  `npm i @vortex-os/base@latest && npx vortex update`.
- **Statusline identity pinned to the project root**: the renderer used
  `workspace.current_dir`, which FOLLOWS the session shell as it `cd`s — so
  mid-session the bar could show a sibling repo's name/git and silently drop
  the VortEX instance line. It now prefers `workspace.project_dir` (falling
  back to `current_dir`/`cwd`), keeping the project name, git segment, and
  instance line stable wherever the session works.

## [@vortex-os/base 0.12.0] — 2026-06-11

Minor release. Backward-compatible. Headline: the **self-improvement loop** —
a machine-counted failure ledger with an escalation ladder, plus the first
deterministic write guard. Rules registered in `_memory/` are passive knowledge
that slips at action time (the documented repeat-failure mode); this release
makes recurrence countable and escalation automatic-to-propose, while keeping
every promotion human-approved.

### Added

- **Failure ledger — `vortex failure record|list`** and `data/_failures/`: one
  append-only markdown file per occurrence, grouped by a stable kebab-case
  `recurrence_key` naming the ROOT CAUSE. `record` returns the post-write open
  count and the **escalation-ladder stage**: 1st occurrence = recorded; 2nd
  while a covering rule exists = that rule's write-time gate is mandatory; 3rd+
  = PROPOSE a deterministic guard to the user (never self-installed). Resolved
  entries stop counting; malformed files are skipped (the ledger can never
  break session start).
- **Session-start recurrence warnings**: the boot report now surfaces keys with
  2+ open occurrences and their ladder stage (capped, with an omitted count) —
  escalation runs on machine counts, not on anyone's memory. Gated by the new
  `autoRecord.failures` toggle (default on, fail-closed like its siblings).
- **Write guard — `vortex guard write`**: a Claude Code PreToolUse hook body
  that DENIES Write/Edit/MultiEdit/NotebookEdit calls whose NEW text contains a
  literal control character (below U+0020 except tab/LF/CR, or U+007F) — the
  class has zero legitimate uses in text writes (escape notation always works)
  and the documented failures happen exactly when context is too saturated for
  rule recall. `old_string` is deliberately not scanned so cleaning an already
  polluted file stays possible; anything unparseable fails OPEN (a guard bug
  must never block a write). `vortex init` wires the hook into the instance's
  `.claude/settings.json` (matcher-scoped, idempotent, command-keyed so a
  user-customized matcher is respected; remove the PreToolUse group to opt
  out). `vortex global-setup` deliberately does NOT wire it machine-globally.
- **Guard self-recording**: a denial also appends a ledger entry itself
  (VortEX instances only, 10-minute dedup so a retried incident counts once) —
  deterministic failures are counted even when the agent does not notice its
  own miss, closing the self-report gap.
- **AI-RULES template**: a "Failure ledger" default behavior (when to record,
  how to choose keys, the ladder, the promotion checklist — evidence links,
  replay check, conflict check, diff proposal), a `_failures/` row in the
  `data/` layout table, and the new CLI-only commands listed.

### Changed

- **`vortex statusline install` writes a cwd-proof, fast direct command** when
  the package is installed locally: `node "<absolute project path>/node_modules/
  @vortex-os/base/bin/vortex.mjs" statusline || npx --no-install vortex
  statusline || exit 0`. Two observed disappearing-bar failure modes drove
  this: (a) the host runs the statusLine command in the session's CURRENT
  working directory, which follows the shell as it `cd`s — so the old bare-npx
  lookup silently resolved nothing whenever the session worked in another
  folder; (b) npx adds ~0.5s per refresh, enough for the host to skip drawing
  under load. The absolute path is immune to both, the npx lookup stays
  chained as a fallback (e.g. repo moved), and global-only installs keep the
  plain npx form. Re-running `install` upgrades any of our earlier command
  shapes in place — including one written on another machine — while a foreign
  bar is still kept unless `--force`.

### Upgrade notes

- Existing instances: run `npx vortex update` for the refreshed AI-RULES
  template. (This release told you to also re-run `init` for the write-guard
  hook — that step did not work on an initialized instance; fixed in 0.12.1,
  where `vortex update` wires the hook itself.)
- Statusline users (0.11.0): re-run `npx vortex statusline install [--lite]`
  once to switch to the faster cwd-proof direct command.

## [@vortex-os/base 0.11.0] — 2026-06-10

Minor release. Backward-compatible. Headline: the Claude Code status bar
returns to the package — this time as a clean-room TypeScript implementation of
a layout designed in-instance (the earlier prototype was pulled on 2026-06-02
because it adapted an MIT-licensed reference script; this one shares no code
with it, so no third-party notice is needed — see `docs/STATUS.md` P5 history).

### Added

- **`vortex statusline [lite]`** — renders a colored Claude Code status bar from
  the statusLine stdin JSON: model + a one-bar reasoning-effort meter whose
  height/color encode the level (`low ▂` → `max █`, `ultracode █✦`; ultracode —
  which Claude Code reports as plain `xhigh` — is told apart by the last
  `/effort` change notice in the session transcript, best-effort), a
  context-window gauge with used/total tokens, a clock, session cost, the
  5-hour/7-day rate-limit gauges with time-to-reset, cache hit-rate, project +
  git branch/commit, session duration, lines changed, and a best-effort count
  of open Claude Code sessions. Inside a VortEX instance a fourth line shows the
  framework version + the newest worklog file. `lite` renders a compact 1-line
  variant. A render never exits non-zero — bad or absent input draws a blank
  bar rather than an error in the host UI, and every environment probe (git,
  process list, instance files) falls back silently.
- **`vortex statusline install [--lite] [--force]`** — wires the `statusLine`
  entry into the current project's `.claude/settings.json`, merge-safe like the session hooks (bare
  bin-name resolution so a global install covers any folder; `npx --no-install`
  fail-closed; `|| exit 0` self-silencing). An existing differently-configured
  bar is KEPT unless `--force`; re-running is idempotent and switches
  full↔lite in place.

## [@vortex-os/base 0.10.0] — 2026-06-10

Minor release. Backward-compatible. Headline: the SessionEnd empty-worklog "net"
is removed — an empty stub is still a worklog file *by date*, so it masked the
very gap SessionStart's detection was meant to flag. Gap handling now lives
solely at SessionStart, the memory index auto-reindexes when stale, worklog
backfill is an explicit bounded agent protocol, and the start-report wording is
plainer.

### Added

- **Auto-reindex the memory index at session start.** When `_memory/_INDEX.md`
  looks stale (a memory file is newer than the index), the SessionStart ritual
  regenerates it automatically — mechanical and idempotent: it only rewrites the
  index from each memory's frontmatter, and refreshes the index mtime so the
  stale flag clears even when the rendered index was unchanged (a memory body
  changed but its one-line row did not). Runs after a clean pull, never on a
  diverged tree. Replaces the old "memory index may be stale — run …" nudge.
- **`autoRecord.reindex` and `autoRecord.backfill` toggles** (both default on).
  `backfill` is additionally gated by `worklog` — turning worklog off suppresses
  backfill too.

### Changed

- **The SessionEnd worklog "net" is gone — gap handling now lives solely at
  SessionStart.** `vortex session-end` (and the `SessionEnd` hook script) used to
  drop an *empty placeholder* worklog when a day had git activity but no worklog.
  That backfired: an empty stub is still a worklog file *by date*, so
  SessionStart's gap detection (`detectWorklogGaps`) treated the day as logged and
  never surfaced it — the stub masked the very gap it was meant to flag, and left
  empty files to clean up. `session-end` is now a no-op (the command and hook are
  kept so an existing instance's `SessionEnd` wiring still resolves). The net is
  the next session's start report, which flags days that had commits but no
  worklog for the in-session agent to backfill.
- **Worklog backfill is now an explicit, bounded agent protocol.** For each day
  the start report flags, the in-session agent reconstructs the worklog from that
  day's archived session (or its commits/diffs when no archive is present), newest
  first and at most 3 per session, opening the file with a note that it was
  reconstructed after the fact — never an empty placeholder.
- **Plainer, agent-mediated start-report wording.** The carried-over-changes,
  stale-index, and missing-worklog lines no longer tell the user to run a
  slash-command they may not know; the agent explains them plainly and offers to
  handle them.

### Fixed

- **Worklog gap detection now uses one consistent window.** The commit-day lookup
  was hardcoded to `--since=7 days ago` while present-worklog dates were kept for
  30 days, so a gap 8–30 days old was invisible. Both now use the shared
  `DEFAULT_GAP_WINDOW_DAYS` (30) via `gapWindowSinceArg()`. Now that the
  start-report nudge is the only net, this closes the blind spot.

## [@vortex-os/base 0.9.0] — 2026-06-07

Minor release. Backward-compatible. Headline: session hand-offs move into a
dedicated `data/_handoff/` store (one file per session, auto-archived by age),
and worklog filenames gain an optional time segment so same-day entries sort in
order.

### Added

- **Dedicated session hand-off store (`data/_handoff/`).** Hand-offs are now a
  forward-looking baton kept SEPARATE from the worklog (the permanent record):
  one file per session, `YYYY-MM-DD_HHMM.md` (a `-2` suffix is added atomically
  only when two sessions wrap in the same minute, so a concurrent session never
  clobbers another's baton). `/handoff` (and `npx vortex handoff "<title>"`) now
  creates the file safely and the agent fills it; no carry-forward, no per-topic
  splitting. The session-start report surfaces the active hand-off(s) — multiple
  are normal for concurrent sessions — with the same injection-safe sanitization
  as worklog content. Old hand-offs are swept to `_handoff/_archive/`
  automatically at session start (deterministic, age-based — git keeps the
  history), controlled by `autoRecord.handoff` (default on) and
  `autoRecord.handoffRetentionDays` (default 7). Falls back to the legacy
  `## 다음 작업` worklog section when `_handoff/` is empty (backward-compatible).
  Design + rejected alternatives: instance decision-log
  `2026-06-07-핸드오프-세션단위-분리-자동정리`.
- **Optional creation-time segment in worklog filenames.** Worklogs may now be
  named `YYYY-MM-DD_HHMM-keyword.md`, so several entries on the same day sort in
  work order in a file browser. The `_HHMM` is optional and the parser still
  reads the legacy `YYYY-MM-DD-keyword.md` form; same-day entries sort by time
  then keyword. Framework-created worklogs include the time.

### Fixed

- **`/vortex init` verify count.** The init self-test expected 7 created files
  but init has shipped the `/handoff` command (8 files) since 0.8.0 — the
  expectation is corrected so `verify` is green again.

## [@vortex-os/base 0.8.0] — 2026-06-06

Minor release. Backward-compatible. The headline change: when a day has more
than one worklog (one per topic/session is now encouraged), the session-start
report surfaces ALL of them and aggregates their hand-off sections, instead of
showing only one — so a hand-off can no longer be buried behind another. Also
adds the always-visible version line, a "Session hand-off" default behavior, and
hardening of the worklog text that the session report injects.

### Added

- **Current `@vortex-os/base` version shown in the session-start report.** A
  `- version: @vortex-os/base X` line now appears every session — resolved
  locally from the shipped template index (no network) — so the running
  framework version is always visible, not only when an update happens to be
  available (the 📦/⬆️ update notices still appear only then). Honest-empty if
  the version can't be resolved.
- **Multiple worklogs on the same day all surface at session start.** The most
  recent *day* is chosen by the filename date (`YYYY-MM-DD`, stable across
  machines — not file mtime, which a `git` clone/pull does not preserve), then
  **every** worklog sharing that day is listed and their hand-off (`## 다음 작업`
  / `## Next`) sections are aggregated round-robin into the `⏭️ next` pointer, so
  each contributes. Previously only the one lexically-greatest filename showed —
  which silently hid, for example, an English-named hand-off behind a
  Korean-named one written the same day. A folder-consistency guard keeps a
  misfiled or typo'd file from hijacking "latest", and the number of same-day
  worklogs opened is bounded (the rest are still counted honestly). `/agenda`
  aggregates the latest day the same way.
- **"Session hand-off" — a default behavior AND a `/handoff` command.** When you
  wind down or ask to hand off / continue later, the agent ensures today's worklog
  carries a clearly-headed `## 다음 작업` / `## Next` section (concrete next steps
  as unchecked `- [ ]` items, current state, and the pointers to resume from),
  which the next session's start report surfaces automatically. It fires on the
  natural-language signals ("hand off", "wrap up", "인수인계", …) and is also
  available explicitly as the new `/handoff` slash-command (installed by
  `vortex init`; added to existing instances on `vortex update`).

### Changed

- **`AI-RULES.md`: worklog is no longer described as "one entry per day".** The
  `data/` layout now states one **or more** entries per day — one per
  topic/session is fine and encouraged. The worklog module README is updated to
  match.

### Fixed

- **Completed `- [x]` hand-off steps no longer appear as "next up".** The
  hand-off extractor kept checked items; it now skips them (for `- [x]`, `1. [x]`,
  and label-less `- [x]` forms) and surfaces only pending work. Identical steps
  repeated across same-day worklogs are de-duplicated, and a `- [ ]` written
  inside a `## Next` section is no longer double-listed under `/agenda`'s open
  tasks.

### Security

- **Worklog-derived text injected into the session report is angle-bracket
  defanged.** Hand-off lines, worklog titles, and paths shown in the privileged
  session-start report (and `/agenda` output) now have `<` / `>` stripped, so a
  crafted worklog can't forge the report's structural delimiters
  (`<always_on_rules>`, `<critical_rules>`, `<memory_action_triggers>`) — closing
  a prompt-injection vector via untrusted worklog content (e.g. synced from
  another machine).

## [@vortex-os/base 0.7.2] — 2026-06-05

Patch release. Backward-compatible — existing hooks migrate in place on the next
`vortex update` / `vortex global-setup`. Makes `vortex global-setup`'s "use from
any folder" promise actually hold.

### Fixed

- **`vortex global-setup` now fires the session ritual in every folder, not just
  the instance.** The SessionStart/SessionEnd hook command was
  `npx --no-install -p @vortex-os/base vortex …`, but `npx -p <pkg> --no-install`
  resolves only a **local** install and ignores a global `npm i -g @vortex-os/base`
  — so the global hook silently no-opped in any folder without a local install
  (defeating global-setup's one job; it even failed inside the instance for a
  global-only install). The command is now `npx --no-install vortex …`, which
  resolves the `vortex` bin by name: the current folder's `node_modules/.bin`
  first (so the instance's pinned version still wins there), then `PATH` (which
  includes a global install) for every other folder. Hooks already wired with the
  old `-p` form (with or without `|| exit 0`) migrate in place to the new command
  on the next `vortex update` / `vortex global-setup`, kept byte-identical to the
  global hook so Claude Code still de-duplicates them.

### Security

- **The auto-fired hook now resolves `vortex` by bin name** (local
  `node_modules/.bin`, then `PATH`) instead of pinning `-p @vortex-os/base`. The
  command stays static ASCII with no interpolation (no injection), and
  `--no-install` still fails closed rather than installing from the registry on a
  cache miss. The accepted trade: a `vortex` binary an attacker has already
  written into a project's `node_modules/.bin` or earlier on `PATH` could be
  auto-run at session start — bounded by that pre-existing write access, and a
  deliberate trust-boundary choice for the any-folder guarantee.

## [@vortex-os/base 0.7.1] — 2026-06-05

Patch release. Backward-compatible; no migration. Stops `vortex update` from
leaving an uncommitted "trail" and stops session start from mistaking that trail
for the user's carried-over work.

### Added

- **`autoRecord.commitFrameworkChanges` (default `true`).** When `vortex update`
  refreshes framework-owned files it also rewrites the ownership manifest
  (`data/.vortex/ownership.json`); previously those landed as uncommitted
  changes, so the next session reported framework plumbing as carried-over work.
  Now `vortex update` commits exactly the framework files it changed (the
  manifest + the templates it refreshed) and nothing else in the working tree, so
  an update leaves a clean tree. Best-effort — a non-git folder or any git
  failure is a silent no-op and the command still succeeds. Conflicts
  (`<file>.new`) are never auto-committed; they still wait for a manual merge.
  Set `false` to keep the commit manual.

### Fixed

- **Session-start carryover ignores framework bookkeeping.** The "N uncommitted
  change(s) carried over" line now excludes the auto-maintained ownership
  manifest under `data/.vortex/` — it is plumbing the user never edits, not
  work-in-progress — so a freshly-updated instance no longer opens with a
  spurious carryover warning.

### Security

- **`vortex update` commits use literal git pathspecs** (`GIT_LITERAL_PATHSPECS`),
  so a path carrying glob/magic bytes can only ever match the exact file named —
  it can never widen the commit to other files.
- **`templateDestRelPath` rejects `..`/`.` path segments**, so a malformed or
  hostile template index cannot redirect a managed slot onto an arbitrary in-repo
  file (defense-in-depth above the existing repo-root containment guard).

## [@vortex-os/base 0.7.0] — 2026-06-05

Minor release. Backward-compatible; no migration (memories without the new field keep working).

### Added

- **On-demand action-trigger memory catalog at session start.** Session start
  now classifies on-demand memories (those without `scope: always`) and surfaces
  the behavioral ones as a compact `slug — description` HINT catalog, so the
  agent knows a situational rule exists and opens it when its next action
  matches — without paying the context cost of loading every memory body. The
  full bodies still live behind `/recall`; this only adds the one-line pointers.
- **`load_policy` frontmatter field** on memories, the explicit classifier
  override for the catalog: `action-trigger` forces a memory into the catalog,
  `topic` forces it out. With no `load_policy`, classification falls back to the
  memory `type` (`feedback` is included; `project` / `reference` / `user` are
  excluded), so existing memories keep working unchanged. `scope: always` rules
  are never listed here (they are already injected in full, so listing them too
  would duplicate).
- **`<memory_action_triggers>` block** in the session-start report, rendered
  before the `<always_on_rules>` block so the full-body always-on rules keep the
  highest salience (last position). The catalog is double-capped (~15 rows and
  ~1500 total characters, whichever bites first; ~120 chars per row) with a
  separate overflow count, and is deterministically sorted by slug. Rows are
  retrieval hints, not executable rules: each description is neutralized (control
  bytes, table pipes, and angle brackets removed) and quoted as data, so a
  memory cannot forge the report's own delimiters or a fake rules block.

### Fixed

- **Shipped templates were stale since 0.6.0.** The published `templates/` mirror
  (`_publish/templates/`) had not been regenerated when 0.6.0's router-rule
  changes landed, so the pre-send `<critical_rules>` gate and the
  `vortex update --adopt` guidance were present in the source `AI-RULES.md` but
  missing from the package. The release build re-syncs the mirror, so 0.7.0
  ships them.

See [docs/memory-tiers-design.md](docs/memory-tiers-design.md).

## [@vortex-os/base 0.6.0] — 2026-06-04

Minor release (a batch of new features). Backward-compatible; no migration.

### Added

- **`vortex update --adopt <path>`** — re-adopt a framework file that had
  diverged before the ownership manifest existed (recorded as foreign and
  therefore silently skipped by every update). It force-refreshes the named file
  to the current template and re-tracks it, backing up the prior bytes first.
  User-owned config is refused. A foreign file that becomes byte-identical to the
  template is also re-tracked automatically by a plain update.
- **Visible drift reporting** — the session-start report now names diverged
  framework files and points to `--adopt`, split from user-owned config.
- **Tier-1 session-start carryover signals** — cheap, git-only checks surface
  work carried over from a prior session: an interrupted git op
  (`MERGE_HEAD` / rebase / `index.lock`) is flagged as a near-certain crash, and
  uncommitted changes are noted as a quiet informational line. Both point at
  `/resume`.
- **`/resume` skill** — after a crash or abrupt close with no handoff, it
  back-traces git state and the last session transcript to reconstruct what was
  in progress and whether it was wrapped up. Read-only; cheap signals first,
  transcript only if needed.
- **`vortex global-setup`** — use VortEX from any folder by merging an instance
  pointer plus self-silencing session hooks into the global `~/.claude`
  (merge-safe and idempotent; `--decline` to dismiss the one-time offer).

### Changed

- **Pre-send `<critical_rules>` drift gate** added to the shared rules — a short,
  last-position block re-read right before replying to reduce rule drift during
  long, heavy sessions, with the cross-check named as the reliable catch for what
  self-review misses.
- The cross-check guidance in the router files now documents the Windows
  PowerShell `codex exec` quoting caveat (pipe stdin instead of `< /dev/null`;
  use a single-quoted here-string so backticks are not treated as escapes).

## [@vortex-os/base 0.5.0] — 2026-06-03

Minor release (the accumulated batch). Backward-compatible.

### Added

- **Update lifecycle (end-to-end).** `vortex init` writes an ownership manifest
  (`data/.vortex/ownership.json`); `vortex update [--templates-only] [--dry-run]`
  refreshes framework-owned templates (routers, slash-command prompts, config)
  from the installed package, hash-guarded so a file you edited is never
  overwritten (the new template is parked at `<file>.new` and the prior copy
  backed up under `data/.vortex/backups/`). `vortex doctor` reports manifest
  health and gained `--repair-manifest` to adopt instances that predate the
  feature.
- **Version awareness at session start** (both signals on by default, guarded):
  a local "templates not yet applied" notice (no network) and a network "a newer
  `@vortex-os/base` is published" notice (`updates.check: "session" | "off"`,
  fail-fast offline, host disclosed, never installs). A read-only
  `vortex check-updates` probe was added for on-demand checks. Updates are always
  consent-gated.
- **Import attachments (P1+P2).** `vortex import` no longer skips non-markdown
  files: attachments (images, PDFs, docx, scripts) are copied byte-for-byte into
  the preserved layout, credential material and oversized files are skipped and
  surfaced plainly, and the post-import / `doctor` wiki-link checks now resolve
  links to those attachments (`[[contract.pdf]]`, `![[diagram.png]]`).
- **Multi-host session catch-up.** Start-of-session catch-up now archives
  transcripts from every detected CLI host (Claude Code, Codex, Gemini), not just
  Claude Code, into one searchable archive. Absent hosts cost nothing.
- **Automatic session/memory vectorization** after catch-up, so recall stays
  current with no manual `/recall`. Incremental (only new sessions / newly-added
  memories) and gated so it can never trigger an unprompted model download (a
  `localFilesOnly` embedder fails fast on a cache miss with no network).

### Changed

- **`AI-RULES.md` is now the single source of truth for shared rules** (router
  split). Each agent's auto-loaded entry (`CLAUDE.md`, `GEMINI.md`, `AGENTS.md`,
  `.cursorrules`) holds only that agent's supplements and pulls in `AI-RULES.md`.
  The new "Before you modify a repo — check it's current" sync rule lives there.
- **Session-start report is relayed, not assumed displayed** — the report is
  context injection the user has not seen, so the agent is directed to relay its
  key points in its first reply (P6).
- The `_INDEX.md` description extraction (P4) skips non-prose so it picks a
  meaningful one-line description.

### Removed

- **`CODEX.md`** is no longer shipped — Codex CLI auto-loads `AGENTS.md`, not
  `CODEX.md`, so the file is dropped from the template set (existing instances
  keep their copy as untracked / removed-upstream).
- The statusLine auto-install (built and reviewed) was pulled from the package
  to avoid redistributing an MIT-licensed reference script; it stays a documented
  local-only status bar.

### Fixed

- **Session-archive Windows fix** — the Claude Code adapter now reproduces Claude
  Code's project-dir slug exactly (every non-alphanumeric char → `-`, e.g.
  `C:\…` → `C--…`). The drive colon was previously dropped, so the per-project
  match never resolved on Windows and the archive stayed empty there.
- Control characters in instance text files are written as escapes rather than
  literal bytes, and `vortex doctor` flags stray control bytes.

## [@vortex-os/base 0.4.0] — 2026-06-01

Minor release. Released and verified alongside `@vortex-os/memory-extended`
0.5.1.

### Added

- **`/curate` value loop (v1)** — propose capturing the current work into a
  knowledge-base document (create-file / append-section), with a decline path and
  30-day coarse-fingerprint suppression, all behind a path-safety gate enforced
  at preview time.
- **Two-tier memory loading.** `data/_memory/` loads as always-on rules
  (`scope: always` frontmatter — session start injects their bodies) plus
  on-demand (scan the one-line `_INDEX.md`, read a body only when relevant).
  `reindex` emits a `scope` column in `_INDEX.md` and session start flags a stale
  index.
- `vortex init` seeds `AGENTS.md` so Codex CLI auto-loads the VortEX router.

### Changed

- Widened the `@vortex-os/base` peer range so the add-on accepts the new base
  (`^0.3.0 || ^0.4.0`).

### Fixed

- Hardened proactive-curator and consolidate write paths (path traversal, NTFS
  alternate-data-stream, overwrite); model-derived write paths are validated via
  a shared `assertSafeBasename`.
- `/curate` accept-refusal routes a path-safety failure to a path-fix hint rather
  than overwrite advice.

## [@vortex-os/base 0.3.0] — 2026-05-31

First release published as an installable CLI.

### Added

- **Installable as a CLI** — `npm i @vortex-os/base` then `npx vortex init`; the
  `vortex` bin is verified and the package is self-sufficient (bundles everything
  except the optional add-on).
- Start-of-session catch-up engine that auto-archives transcripts, plus session
  rituals and the `SessionStart` / `SessionEnd` hooks.

### Fixed

- First security-audit hardening pass (7 fixes).

## [@vortex-os/memory-extended 0.5.3] — 2026-06-04

### Changed

- **Broadened the `@vortex-os/base` peer dependency to `>=0.3.0 <1.0.0`** (any
  0.x). Base 0.6.0 (a minor) had broken 0.5.2's `^0.5.0` peer and produced an
  `ERESOLVE` conflict when installing base + memory-extended together; the broad
  range resolves the combo again and means no add-on republish is needed on
  future base minors.

## [@vortex-os/memory-extended 0.5.2] — 2026-06-03

### Added

- **Hybrid recall engine (P3)** — keyword lanes (FTS5 over memories and session
  transcripts, with a trigram migration) fused with semantic search via
  reciprocal-rank fusion (RRF), powering richer `/recall` surfaces.
- Automatic, incremental vectorization of pulled / archived transcripts so recall
  stays current.

### Fixed

- Inherits the session-archive Windows project-dir slug fix, so the archive (and
  therefore recall) populates correctly on Windows.
- Cleared a stray NUL byte in a bundled design doc and threaded the MCP `dataDir`
  correctly.

[Unreleased]: https://www.npmjs.com/package/@vortex-os/base
[@vortex-os/base 0.7.0]: https://www.npmjs.com/package/@vortex-os/base/v/0.7.0
[@vortex-os/base 0.6.0]: https://www.npmjs.com/package/@vortex-os/base/v/0.6.0
[@vortex-os/base 0.5.0]: https://www.npmjs.com/package/@vortex-os/base/v/0.5.0
[@vortex-os/base 0.4.0]: https://www.npmjs.com/package/@vortex-os/base/v/0.4.0
[@vortex-os/base 0.3.0]: https://www.npmjs.com/package/@vortex-os/base/v/0.3.0
[@vortex-os/memory-extended 0.5.3]: https://www.npmjs.com/package/@vortex-os/memory-extended/v/0.5.3
[@vortex-os/memory-extended 0.5.2]: https://www.npmjs.com/package/@vortex-os/memory-extended/v/0.5.2
