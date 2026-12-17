# VortEX status dashboard (ships inside @vortex-os/base)

A LOCAL web dashboard over an instance's `data/` — counts, handoffs, recurring
failures, recent worklogs (with their recorded work time), installed add-on
versions, the ontos knowledge graph, code-map visualization, health checks.
Loopback only (127.0.0.1). Browsing it never changes your records; a few
explicit buttons do (see "What it can change").

## What it can change

Viewing pages and the read-only file viewer never modify your records. These
explicit actions do, and each runs only on a button press (POST + the
dashboard's own header + a same-host origin):

- **Health fixes** (`/api/fix`) — `npm audit fix` (changes dependencies /
  `package-lock.json`), `vortex reindex` (regenerates `_INDEX.md` files),
  `rebuild-ontos` (regenerates the derived knowledge-graph index; with
  extraction sync on, its first run on a machine also exports existing
  verdicts to `data/ontos/sync/`).
  `npm audit fix` exits 1 whenever any vulnerability remains, even when it had
  nothing it could change, so after it the dashboard runs `npm audit --json`
  (read-only) and the response adds `result` and `audit`. `result` is `clean`
  (0 left: "done"), `remaining` (a "warning" with the count, how many are high
  and critical, and that package updates are needed; `audit.overridden` names
  vulnerable packages whose version `overrides` in the instance `package.json`
  sets, which can block the fixed version), `unknown` (the fix succeeded but the
  audit could not be read) or `failed` (the fix errored and no audit could be
  read). `ok` is true for `clean` and `unknown`. The raw npm output is still
  shown below.
- **Knowledge-graph extraction** (`/api/extraction/run`) — runs a mining batch
  that spends LLM tokens and records new candidates.
- **Code map** (`/api/code-map/add-target` · `/index` · `/remove-target`) —
  registers a repository (writes the per-machine
  `data/_indexes/code-map.targets.json`, not the synced `.agent/vortex.json`), analyzes it, or removes
  a project's analysis rows and unregisters it.
- **Source approvals** (`/api/now/feeds/approve` · `/revoke`, used by
  `vortex dashboard feeds`, no button) — record or revoke the local approval of an
  authenticated remote source in `~/.vortex/dashboard/` (outside the instance).

One background effect: when extraction sync is on (`ontos.sync.enabled`),
opening the extraction view can start a background `rebuild-ontos` (at most
once a minute) so the knowledge-graph index catches up with synced files.
Usually that only rebuilds the derived index. The FIRST sync reconcile on a
machine also migrates: it backs up the index under `data/_indexes/` and
exports this machine's existing extraction results and verdicts as new files
under `data/ontos/sync/` (shared via git) and `data/ontos/local/`
(machine-only). Your worklogs, decisions, memories and other records are not
edited.

Network: the "newer version" marker on the installed-packages card only reads
`data/_indexes/update-status.json` (written by the session-start update
check) — it never contacts the registry. The health check's "run check now"
button runs `vortex doctor`, which includes `npm audit` (unless
`updates.check` is `"off"`) and so contacts the npm registry; the
"npm audit fix" button does too, and after any fix button (reindex,
rebuild-ontos, ...) the health check re-runs automatically, so its `npm audit`
contacts the registry then as well. The "Active Workloads" slot contacts only the
sources you list in `dashboard.now.sources` and `dashboard.now.feeds` (none by default;
an authenticated one only after you approved it).

## Page name, usage strip and look

The page is titled "VortEX Command Center". The header carries a usage strip: per
provider (Claude, Codex) the tokens used today on this PC and the weekly allowance
left, read from local logs only (Claude's allowance needs `dashboard.usage.claudeLimitsFile`;
otherwise it shows "unavailable"). The page has one look (the `ucf` design, set on `<html data-vx-theme="ucf">`, layered over
the base CSS); light or dark follows the system setting. There is no theme selector; a
`vx_theme` value an older version left in the browser is ignored.

## "Active Workloads" slot (formerly "Running now")

The first section of the dashboard shows what is running right now, so you can
look instead of asking an agent for a progress report. It refreshes every 5
seconds while the page is visible and offers four views of the same data
(buttons at the top right, remembered per browser; `#now-a` / `#now-b` /
`#now-c` / `#now-list` in the address picks one): machines with their slots
and a queue in front (default), a conveyor, a pixel shop, and a plain list.
The machines, conveyor and pixel-shop views share one frame: one row per
resource, with that view's scene on the left and the resource's device card
(state, meters, memory, its running work) on the right edge of the same row.
The meters are on the card, so the scenes do not repeat them as tiles. The
list view keeps the separate device column beside it.
Hover, focus or click an item for a detail layer (click pins it; Esc closes).

**This PC.** Claude Code hooks wired by `vortex init` / `vortex update` call
`vortex now-record` (asynchronously — a turn or tool call never waits for it).
It keeps one small file per session under `data/_indexes/now/sessions/`
(machine-local, not synced): whether the session is working or idle, a short
first line of the latest prompt, and its sub-agents, background commands,
running `codex exec` cross-checks and scheduled prompts. Control characters are
removed and obvious credentials masked in everything it keeps (long opaque
tokens, URL passwords, `NAME=value` where the name mentions a password, secret,
token or API key, credential options such as `--token` or `-u`, and
`Authorization` / `Bearer` / `Basic` values). A background command started
without a description is titled by its program name only (`git …`), or by the
fixed word `command` when the first word is not a plain program name (an
assignment, a quote, a substitution); the command line itself is never stored. The list comes from
the `background_tasks` snapshot Claude Code passes to its Stop and
SubagentStop hooks, from the Agent / Task / Bash / TaskStop tool events in between
(including failed or interrupted calls),
and — for a task that finishes in the middle of a long turn — from the
`<task-notification>` that Claude Code writes into the conversation
transcript (the dashboard reads it incrementally: at most the last 8 MB on first look,
then only what was appended). Finished items
stay visible for 15 minutes; an idle session with nothing running is hidden
after 30 minutes; a session that says "working" but shows no activity for an
hour is shown as unconfirmed; a session that ended, or has been silent for 12
hours, is dropped. A session that Claude Code continued under a new session id
(its transcript ends with a `continued-in` record, with no conversation after
it) counts as ended too: no SessionEnd comes for the old id, so its file would
otherwise keep showing it, and any sub-agent it started, as running.
The hook also records the Claude Code process behind each session (`hostPid`
and `hostStart`, looked up on the record's first event, on any SessionStart of
a known session, and on a prompt when the record has no process details or the
recorded process is gone). A session
whose recorded process has exited, or whose process ID now belongs to a newer
process, is dropped with its sub-agents even when the window closed mid-turn.
Until a record has these fields, the time rules apply. A resumed session is shown
idle.

For Codex, the board reads local JSONL files in `~/.codex/sessions` that
started in this instance directory. No hook is required. It checks for new
files every 15 seconds while polled and follows known files on each refresh.
On Windows, an open log can keep its original modification time as it grows.
The board also checks the file change time during discovery and uses recent
Codex record timestamps for activity. Polling alone does not refresh a session.
It groups spawned agents by parent thread, using the agent nickname or a
short thread suffix. Prompts, replies and command arguments stay off the board.
A completed or interrupted main turn returns to waiting. Its agents report
done or stopped individually. The list shows every level of nested agents.
A finished agent stays visible for 15 minutes on its own if the main session
has been idle for over 30 minutes and no descendants are active. Background
`codex exec` reviews remain on their launching Claude session.
On Windows, when a fresh process list shows no interactive Codex process,
waiting, running and unconfirmed Codex items older than that list are hidden.
Otherwise, or without a usable list, the existing time limits apply.
The reader needs session metadata in the first 64 KiB. If a turn spans more
than 8 MiB, it can take several refreshes to confirm its state. Each pass
resumes at a line boundary when possible, so a complete record that crosses
the read limit can be checked on the next refresh. A single
record larger than that window may be skipped until a smaller event arrives.

Turn Claude recording and Codex board discovery off with
`.agent/vortex.json` → `dashboard.nowBoard: false` (the hooks stay wired and do
nothing).

The knowledge-graph extraction batch started from the dashboard's extraction
page runs in its own process, not in a session, so no hook records it. The
dashboard reads its run marker (`data/_indexes/ontos-extract-run.json`, the same
read the extraction page uses; requires the ontos add-on) and shows it under
This PC as one item of kind `extract` ("Knowledge graph extraction (worklog)"
or "(conversations)", in the page's language) with its progress (items done of
the batch), engine and model. When the batch ends it stays for 15 minutes as
finished: "done" when the runner removed its marker, "stopped" (with the last
progress seen) when the marker was left behind but is no longer live (the runner
died, or its heartbeat is older than 10 minutes). The end time shown is the last
time the dashboard saw the batch running, so a batch that ended while nobody
had the board open is not shown later as just finished. A
dashboard restarted during a batch shows it again on its next look.

**Other sources.** Any service that publishes the same JSON shape can be added
to the slot — for example a status service for a home server:

```json
{ "dashboard": { "now": { "sources": [
  { "id": "lab", "label": "Home server", "url": "http://homeserver.local:8090/now.json" }
] } } }
```

`id` is 1–32 letters, digits, `-` or `_`; `url` must be `http(s)`; redirects are
refused. A source like this sends no credential and needs no approval.

**Authenticated sources.** A source that needs a credential goes under
`dashboard.now.feeds`:

```json
{ "dashboard": { "now": { "feeds": [
  { "id": "lab", "label": "Home server", "url": "https://now.example.com/now",
    "tokenEnv": "LAB_NOW_TOKEN",
    "headers": { "CF-Access-Client-Id": "LAB_CF_ID", "CF-Access-Client-Secret": "LAB_CF_SEC" },
    "ca": ".agent/certs/lab-ca.pem" }
] } } }
```

- The token (from the environment variable named by `tokenEnv`) is sent as
  `Authorization: Bearer …`. More request headers are listed in `headers`, each
  mapped to the NAME of an environment variable that holds the value, so the
  config file (which may be synced through git) never holds a credential. Up to
  8 headers; a name that is not plain letters, digits and `-`, or one the
  dashboard sets itself (`Host`, `Authorization`, `Accept`, `Cookie`, hop-by-hop
  headers such as `Connection` or `Keep-Alive`), is ignored. If a named variable
  is not set (or only blank), the source is not fetched and shows `missing env <NAME>`.
- On Windows, a program keeps the environment of the window it was started from, so a
  dashboard started from a window opened before a variable was set for the user
  (`setx`, or the Environment Variables dialog) would not see it. For a variable named
  by a source (`tokenEnv`, a `headers` value, the same in `lan`) that the dashboard
  process does not have, the dashboard reads the user's saved value with
  `reg.exe query HKCU\Environment /v <NAME>` (by full path, no shell, a 3-second
  limit). An answer, found or not, is reused for a minute, so a variable set later is
  picked up within a minute without a restart. `REG_EXPAND_SZ` references (`%NAME%`)
  are expanded from the dashboard's own environment. A value with anything but plain
  ASCII text is not taken from there (`reg.exe` prints in the console code page).
  System-wide variables (`HKLM`) are not read. The value is never logged and the
  approval rules below apply unchanged (the value read this way is part of the
  approved request). Other systems are unchanged.
- `ca` (optional) is a PEM file, relative to the instance folder or absolute: the
  server certificate must chain to it and match the URL's host name or IP
  address. Without `ca`, Node's built-in root certificates are used, together with the
  operating system's trust store when the running Node can read it
  (`tls.getCACertificates("system")`). The file must be a local regular file of at most
  256 KB (a network share, a pipe or a device is refused), and it is opened only for a
  source that is approved (or while approving it). A header value must be plain
  Latin-1 text (what Node can send); anything else shows `invalid header value`.
- The URL must be `https`, with no user name or password, no query (`?`) and no
  fragment (`#`), and no header value may appear inside it (see below). A literal `token` in
  the config is never sent (the source shows `token in config is never sent`).
- Nothing is sent until the source is **approved on this machine**:

  ```bash
  vortex dashboard feeds approve lab                  # shows destination, header and variable names,
                                                       # the CA file's SHA-256 and the server certificate
                                                       # (TLS connection only, no credential sent)
  vortex dashboard feeds approve lab --confirm <code>  # records exactly what the first step showed
  vortex dashboard feeds revoke lab                    # stop; returns once the dashboard applied it
  ```

  An approval covers one exact request: the normalized URL, the header names, the
  variable names and their values, and the bytes of the CA file. Before every
  fetch the dashboard builds that request once and sends it only when it matches
  the approval; a change to any part (an edited URL, a renamed header or variable,
  a new value, a replaced CA file) stops the source with `changed since approval`
  until it is approved again. The confirmation code is random, belongs to that
  one source and that one preview, works once and expires after 10 minutes
  (approving or revoking the source uses it up). If what is there at confirmation
  does not match the preview (something changed after it), nothing is recorded
  (`changed since preview`).
- No credential value may appear in the URL, however short and in any spelling
  (as written, normalized, percent-decoded, each `%XX` on its own); such a source shows
  `credential in url`, and a URL that still changes after 8 rounds of decoding is refused.
  For a feed with a LAN address, the credentials of BOTH addresses are checked against
  both URLs, so a key of one address can never leave in the other address's URL.
  Answers are requested uncompressed; a compressed answer shows `compressed answer`.
- A `sources` entry that carries `tokenEnv`, `token`, `headers` or `ca` is treated
  the same way (https only, approval needed). `sources` and `feeds` share one id
  namespace: an id used more than once across both lists rejects every entry with
  that id (`duplicate id`), and it cannot be approved.
- While the configuration file cannot be read, authenticated sources send
  nothing and show `config unreadable` with no data; credential-free sources keep
  the last applied list. When it reads again, each source's approval is checked
  again before the next fetch.
- While TLS verification is switched off for the whole process
  (`NODE_TLS_REJECT_UNAUTHORIZED=0`), authenticated sources send nothing and
  nothing can be approved.
- **A LAN address and an outside address.** A `feeds` entry may add `lan`, the
  address of the same service on the local network, with its own credentials and
  a CA file (required):

  ```json
  { "id": "lab", "url": "https://now.example.com/now", "tokenEnv": "LAB_OUT_TOKEN",
    "lan": { "url": "https://lab.home.arpa:8443/now.json", "tokenEnv": "LAB_LAN_TOKEN", "ca": ".agent/certs/lab-ca.pem" } }
  ```

  Every fetch tries the LAN address first: a TLS connection without any request
  or credential must show, within about 1 second, a server certificate that
  chains to that CA and matches the address. Only then is the LAN request (with
  the LAN credentials) sent. Otherwise (away from home, another certificate, no
  answer) the outside `url` is used with its own credentials. The address is
  chosen by the server's proven identity, never by the network the PC is on.
  Each address is approved on its own (`vortex dashboard feeds approve lab --lan`
  for the LAN address); `revoke lab` revokes both. `/api/now` names the address
  the data came from as the source's `route` (`lan` or `outside`), together with
  that address's `approval`, the current marks of both addresses as `approvals`
  (the page compares these, so moving between the two is not an approval change),
  and, when the LAN address was not used, why (`lanError`, a fixed phrase such as
  `certificate not trusted` or `timeout`). A change of either url starts the source over.

The dashboard server reads the variables from its own environment, so after
setting them restart it from a shell that has them (`vortex dashboard stop`,
then `vortex dashboard`), and approve while it runs: the approval binds the
values the server itself will send. (Approving while no dashboard runs uses the
command's own environment; if the server later starts with different values,
the source shows `changed since approval`.)

Approval records live in `~/.vortex/dashboard/now-approvals-<instance key>.json`
(outside the instance, never synced; owner-only: POSIX `0600` in a `0700`
folder, on Windows the folder's inherited access is removed and only the current
user is granted access). They hold, per source, a keyed fingerprint (HMAC with a
random per-file key) of the approved request, never a value or the URL. Each
approval gets a mark, a random id of the file's lifetime plus a counter, shown in
`/api/now` as the source's `approval`; a revoked source shows `revoked: true`.
Requests, cached results and `/api/now` answers carry the mark they were made
under and count only while it is equal to the current one: checked right before
a request is sent, before a result is stored, and before an `/api/now` answer is
sent. Revoking cuts a request in flight and drops the source's cache and meter
history before the command returns; an answer that arrives later is discarded,
also after a re-approval. A record file that cannot be read is replaced by a new
one with a new id, so every earlier approval (and any data under it) is void. The
running dashboard is the only writer: it holds the records' lock file
(`….lock`, owner-only, naming its pid and port) while it runs; with no dashboard
running, the command takes the lock for the one change. A lock is taken over only
when its owner process is gone, never because the owner is slow, and only by the one
process that wins an exclusive claim for that exact stale lock (a live owner's lock
file never leaves its place), and the server
re-checks that the lock is still its own before every send, result and answer (a
lost lock stops authenticated sources and drops their data until it holds the
records again). If a crashed dashboard's process id was reused by another
program, the command reports the lock as held; delete the `.lock` file named in
the message. The approval routes answer only a caller that presents the random
key kept in that owner-only lock file (`vortex dashboard feeds` reads it and sends
it only to the server named in that lock, at the port written there), so
another account on the same PC cannot approve or revoke through the loopback server.
At most 8 sources and 8 feeds; each is fetched by the dashboard server in the background,
with a 10-second pause after each fetch ends, with a 5-second timeout and a 512 KB limit. Each source has its
own refresher (one fetch at a time), started when the server starts, so a slow or
hung source delays neither `/api/now` nor the other sources: a request only reads
the cache. Until a source has reported once it shows `no report yet`. A source
that fails keeps its last good picture, but every value in it still disappears at
its own deadline (see "Origins, deadlines and publishing" below), and every source
shows when it was last updated, so a dead feed never looks healthy. If the configuration file cannot be read
(half-written, or briefly missing after it was once applied), the last applied list of
credential-free sources, its order, caches and histories are kept as they are (authenticated
sources stop, see above). A change to the source list or a
source's `url` takes effect on the next request (the changed source shows `no
report yet` until its first fetch).

The shape (`vortex-now/1`):

```json
{
  "schema": "vortex-now/1",
  "generatedAt": "2026-12-06T08:00:00Z",
  "resources": [
    { "id": "gpu", "label": "GPU box", "kind": "gpu", "slots": 2, "state": "busy",
      "note": "optional short line",
      "meters": [{ "label": "Memory", "value": 61, "max": 128, "unit": "GB" },
                 { "label": "GPU temp", "value": 71, "max": 100, "unit": "℃", "warn": 85, "crit": 90 }],
      "lanes": [{ "id": "1", "label": "Urgent" }, { "id": "2", "label": "Normal" }],
      "reserved": [{ "slot": 2, "label": "Urgent" }],
      "counts": [{ "label": "checked 1h", "value": 12 }, { "label": "warnings", "value": 1, "level": "warn" }] }
  ],
  "items": [
    { "id": "j1", "resource": "gpu", "state": "running", "kind": "review",
      "title": "Review of change 138", "startedAt": "2026-12-06T07:57:00Z",
      "progress": { "done": 2, "total": 7, "label": "rounds" }, "detail": "", "owner": "" },
    { "id": "j2", "resource": "gpu", "state": "queued", "lane": "2", "rank": 1, "title": "Scan", "queuedAt": "…" }
  ],
  "notices": [{ "level": "warn", "text": "Maintenance from 04:00" }]
}
```

Item `state` is one of `running`, `queued`, `held`, `waiting`, `done`,
`failed`, `stopped`, `unknown`; resource `state` is `ok`, `busy`, `maint`,
`down` or `unknown`; `parent` nests an item under another. `kind` is free text
(`session`, `subagent`, `shell`, `review`, `schedule`, `extract` and `request` get translated
labels; background commands, cross-checks, scheduled prompts and requests are drawn as a
screen, a magnifier, a bell and an envelope). Optional item fields `model` and `effort` (short strings, at most 60 characters of letters, digits and `. _ : / - space`) name the model and reasoning effort a worker runs with; the item's tooltip shows them as one "model, effort" row (effort alone is labelled "Effort", never "Model"), and nothing is shown when they are absent. Optional resource fields: `lanes` (up to 6
priority lines in front of the resource, first served first — a queued item
names its line with `lane`; an item naming no known line joins the last one),
`reserved` (slots kept free for something, by 1-based slot number) and `counts`
(up to 8 summary numbers, `level` `info` / `ok` / `warn` / `bad`). Meters are drawn as small tiles (one number each; a percentage or a temperature shows no "/100"); a meter's optional `warn` / `crit` thresholds turn its tile orange or red with the word "warn" or "high" - without thresholds a full meter is not treated as a warning. Finished items
that differ only in a number (round 1, round 2) are folded into one entry
`×n`. Strings are shortened and control characters removed; everything is
drawn as text, never as HTML. Titles are shown to anyone who can open the
dashboard, so a source should publish short, non-sensitive names.

Resource `kind` is free text too. Four kinds are status-only: `node` (a
machine of a cluster), `cluster`, `gitops` (a GitOps controller such as Flux)
and `checks` (a set of health checks). They report a state, meters and counts
but take no work, so the board draws no work scene (desks, idle robots, a
queue) for them: in the machines, conveyor and pixel-shop views they are
shown as status cards (name, state, meters, counts) together in one "Status"
area under the scene rows. The list view and the device column beside it are
unchanged there. A resource of one of these kinds that does have items keeps
its scene, so work is never hidden. Every other kind (`gpu`, `bot`, `pc`, …)
keeps its scene. The list is `STATUS_KINDS` in `now.js`.

### Origins, deadlines and publishing (optional fields)

A source that gathers values from several places says where each value comes from
(`dashboard/now-normalize.mjs` applies these rules; the browser applies the same
deadlines with its own clock):

```json
{ "schema": "vortex-now/1", "generatedAt": "…", "publishEpoch": "<32 hex digits>:<counter>",
  "origins": [{ "id": "gpu", "label": "GPU", "state": "ok", "observedAt": "2026-12-06T07:59:58Z" },
              { "id": "gate", "state": "ok", "observedAt": "…" }],
  "resources": [{ "id": "box", "label": "GPU box", "kind": "gpu", "origin": "gpu",
                  "stateOrigin": "gate", "noteOrigin": "gate",
                  "meters": [{ "label": "GPU", "value": 40, "unit": "%" }],
                  "counts": [{ "label": "queue 1", "value": 2, "origin": "gate" }],
                  "memory": { "total": 128, "used": 60, "origin": "gpu" } }],
  "items": [{ "id": "j1", "origin": "gate", "resource": "box", "title": "…" }],
  "notices": [{ "origin": "gate", "text": "…" }] }
```

- `origins[].state` is `ok`, `stale`, `down` or `unpublished`. Every resource, item
  and notice names its `origin`; inside a resource, `stateOrigin`, `noteOrigin` and each
  meter's, count's and the memory bar's `origin` may name another one (default: the
  resource's own). Slots, lanes and reserved slots belong to the resource's own origin.
- An element whose origin is missing, not listed, or listed twice is dropped, notices
  included (nothing is attributed to the source as a guess); a field with such an origin
  is dropped on its own. An id used twice drops every element with that id. An item stays
  on a resource only when it comes from one of the origins that resource's fields come
  from, and under a parent only when the parent exists and has the same origin.
- **Deadline.** Each origin's effective observation time is the earlier of its
  `observedAt` and the moment this dashboard first received that `observedAt` value, so
  receiving the same value again, or a time in the future, never makes values last longer.
  The first receipt of each (origin, `observedAt`) is remembered from the moment it arrives,
  also when it is too far ahead to show, when the origin is missing from a later document,
  or after a revocation, and is forgotten only once that sample is past its deadline anyway.
  Values are shown until that time + 120 seconds. After it, and while the origin's own
  `state` is not `ok`, a resource keeps only its name and kind, with "stale, last observed
  HH:MM" (or "unreachable", "not deployed"); its state, note, meters, counts, memory bar,
  work items and that origin's notices are gone. An `observedAt` that is missing or
  unreadable counts as `down`; one more than 5 minutes ahead shows nothing ("clock skew").
- A document without `origins` is one origin observed at its `generatedAt`, under the
  same rules (a missing `generatedAt` shows no values). A document whose `origins` is
  present but not a list is refused (`invalid document`).
- Freshness is judged per value: a card is dimmed (and its warnings held back) only when
  its own state's origin lapsed or the page cannot reach the dashboard server; another
  origin of the same source running out is shown on the sources line, not on this card.
- **Publishing.** `publishEpoch` is a random id the publisher draws at every start plus a
  counter it raises whenever publishing opens or closes. When the id changes, everything
  kept from the previous id is dropped; an answer with the same id and a smaller counter
  than one already taken is ignored. `withdrawn: true` means publishing stopped: the
  source's data and meter history are dropped at once and it shows "publishing stopped".
- `/api/now` passes each remote source's `origins` (with `expiresAt` per live origin),
  the source's earliest `expiresAt`, `publishEpoch` and `withdrawn`.
- **The page** keeps ONE `/api/now` request in flight per tab: the 5-second tick, coming
  back to the tab and opening a detail all wait for it; a request still unanswered after
  10 seconds is cut and its answer, if it comes, is never shown. When an answer brings a
  new approval mark, a new publishing id, `withdrawn` or `revoked` for a source, the tab
  drops what it kept of that source (open cards, an open detail) and asks again at once.
  A separate 1-second timer removes values at their deadline even when no answer comes.

### Work-item activity (`activity`, optional)

A running or recently ended item may say what the job has been doing, as fixed codes and
whole numbers only. The block carries no names, paths, commands, arguments or other text,
and the dashboard writes every line itself from the codes:

```json
{ "id": "j0123456789ab", "state": "running", "kind": "review", "title": "…",
  "startedAt": "2026-12-12T01:00:00.000Z", "progress": { "done": 2, "total": 7 },
  "activity": { "v": 1, "seq": 17, "elapsed": 80, "last": 75,
    "tools": { "read": { "ok": 12, "err": 0 }, "run": { "ok": 7, "err": 1 } },
    "events": [{ "k": "run_start", "t": 0 }, { "k": "reviewer_start:codex", "t": 30 },
               { "k": "reviewer_answer_ok", "t": 70 }, { "k": "post_ok", "t": 75 }] } }
```

- `t`, `elapsed` (time since the start) and `last` (the last change) are whole seconds
  since the item's `startedAt`. `seq` counts changes; it is kept but not shown.
- `events[].k` is one of `run_start`, `reviewer_start:codex`, `reviewer_start:gb10`,
  `reviewer_start:claude`, `reviewer_answer_ok`, `reviewer_answer_missing`, `post_ok`,
  `post_retry`, `run_end:ok`, `run_end:error`, `run_end:timeout`, `run_end:cancel`.
- `tools` counts tool calls by category (`read`, `search`, `run`, `edit`, `web`, `other`):
  `ok` finished normally, `err` came back as a tool error.
- `dashboard/now-normalize.mjs` rebuilds the block from these fields only. A field that is
  not a whole number in range is dropped on its own (counts up to 999,999, `seq` up to 10⁹,
  seconds up to 7 days; a tool category with a bad `ok` or `err` is dropped as a whole, like
  the collector does); an event with an unknown code or a bad time is dropped; an unknown
  `v` drops the whole block. Events are kept in time order, with at most one `run_start` and
  one `run_end:*` (the earliest), `run_end:*` only on an ended item, and the newest 40; a
  list of more than 200 events is not read at all. Seconds may not run past the item's own
  time frame: from `startedAt` to its origin's `observedAt` (running) or to `endedAt` (done,
  failed, stopped), plus one second. Without a usable `startedAt`, or on an item in any other
  state, the block is dropped. A document without `activity` is normalized exactly as before.
- The block belongs to its item, so it disappears with the item at the origin's deadline.
- **Shown** only in a pinned detail (click an item; a hover stays as before), under
  "Recent activity": for an ended item its final state and when it ended; the progress as
  numbers ("round 2/7" for a `review`, "progress 2/7" otherwise; a progress with its own
  `label` stays in the Progress row); the tool counts with errors ("Tools: read 12, run 8
  (1 failed)"); "last activity 15s ago" while running; then the events, newest first, one
  line each with how long ago it was ("Codex review started 50s ago"), up to 20 lines and
  "+n more". Missing answers, errors and timeouts are marked. The pinned detail is up to
  420 px wide then (320 px otherwise). Nothing is added when the item has no `activity`.

### Memory budget (`memory`, optional)

A resource may carry one memory budget bar for a single pool (one GPU's VRAM, or one unified
memory), always in GiB:

```json
"memory": { "total": 128, "used": 61.5, "unit": "GiB",
            "parts": [{ "label": "Qwen 32B", "size": 40, "kind": "model" }, { "label": "Embeddings", "size": 12 }],
            "safety": 8, "note": "model info unavailable" }
```

The server checks it and drops the whole `memory` (the resource itself stays) when it is unusable:

- `total` must be a finite number above 0, `used` a finite number with `0 <= used <= total`. Any
  `total`, `used`, part `size` or `safety` above 1,000,000 GiB (or not finite) is invalid: it drops `memory`
  (`total`, `used`), skips the part (`size`) or omits the field (`safety`). `unit`, if sent, must be `"GiB"`
  (another unit drops `memory`; a missing one is accepted).
- A positive `total` that rounds to 0.0 GiB (below 0.05 GiB) also drops `memory`.
- `parts`: what the used memory consists of. Each part needs a short `label` (control characters removed,
  at most 40 characters) and a size that is valid and `>= 0`; a part failing this is skipped. `kind` is
  optional and one of `model`, `system`, `other` (anything else is omitted). A part whose label is `free`
  (any case) or whose kind is `free` is ignored: free memory is never sent, the client draws `total - used`.
  Only the first 64 entries of `parts` are scanned, and of those only the first 8 valid parts are kept; the
  rest is not kept and is covered by the remainder rule.
- Arithmetic is done in whole tenths of a GiB. `total` and `used` are rounded to the nearest tenth; each part
  size is FLOORED to a tenth (1.05 becomes 1.0), so the parts never add up to more than `used`.
- Parts are never rescaled. If the raw sizes add up to more than `used` (by more than 0.05 GiB plus 1e-9 of
  `used`), the whole `memory` is dropped. Otherwise, if the (floored) parts add up to less than `used` by at
  least 0.1 GiB, the server appends the rest as `{ "label": "other", "size": used - sum, "kind": "other" }`. The
  result never has more than 8 parts: when 8 are already there and a remainder is needed, the last part is
  merged into the remainder.
- `safety` (optional, a reserved headroom line in GiB) is kept only when `0 < safety <= total` (rounded to a
  tenth), otherwise just that field is omitted.
- `note` (optional) is a short plain string (control characters removed, at most 60 characters), for
  example `model info unavailable`.
- Unknown keys, here and inside parts, are dropped. Strings stay plain text; the page escapes them when
  drawing.
- The output is stable: feeding the server's own output through the same rules returns it unchanged. It is
  always finite, with `sum(parts) <= used <= total` and at most 8 parts.

Sources that do not send `memory` are unaffected. This PC gets a `memory` only while a local AI tool
uses its GPU (see "Local AI tool detection" below) or an enabled local runtime reports models in GPU memory
(see "Per-model GPU memory from a local runtime" below).

### Local AI tool detection

The server looks for running local AI tools (Ollama, LM Studio, llama.cpp, ComfyUI, Stable Diffusion UIs, vLLM, ...;
the list is `dashboard/ai-tools.json`, every entry with its sources). While at least one of them uses
this PC's GPU, the local resource gets a `memory` bar: the GPU's used and total VRAM (from `nvidia-smi`),
one part named after the tools (for example `Ollama, ComfyUI`) and a short note such as
`AI in use: ComfyUI (image)`. Without a usable single GPU value there is no bar. `/api/status` is unchanged.

- What is scanned: the process list only, no network request. Windows: the GPU process list of
  `nvidia-smi` (a tool counts when its process uses the GPU), plus one PowerShell query for the python
  processes on the GPU. The matching rules are passed into that script and compared there, and it prints only
  pid, name, path and matched rule ids, so no command line text is ever written to PowerShell output or transcripts. Linux: `/proc` (at most 5000 processes). macOS: `ps`.
  Without NVIDIA at all, any running registry tool counts as in use; with NVIDIA present but a failed query
  the previous state is kept for that tick. A scan that does not finish in 6 seconds is dropped and the next
  tick starts a new one.
- How often: every 15 seconds, asynchronously, never twice at once, each probe killed after 3 seconds.
  A tool stays detected for 30 seconds after it disappears, so the bar does not flicker.
- Privacy: command lines are matched in memory only. They are never logged, stored or returned by any
  API; only the matched tool's id, name and category leave the scanner.
- Matching: executable names (case-insensitive) and distinctive command line rules. A generic script name
  such as `main.py` or `launch.py` matches only together with the tool's folder name, so a plain
  `python main.py` is never reported. A `llama-server` under an Ollama folder is reported as Ollama, and one under
  `.lmstudio` (LM Studio's engine folder) as LM Studio. LM Studio counts only while a model is loaded: its own
  window also uses the GPU, but only for drawing, so the app alone is not reported. LM Studio can unload an idle
  model on its own; the bar then goes away with it.
- Your own tools, in `.agent/vortex.json` (up to 50; an entry with a built-in `id` replaces that entry):

  ```json
  { "dashboard": { "aiTools": [
    { "id": "mytool", "name": "My Tool", "category": "llm",
      "match": { "exe": ["mytool"], "cmdline": [{ "all": ["serve.py", "mytool"] }] } }
  ] } }
  ```

  `category` is `llm`, `image` or `audio`; tokens are at least 3 characters and match whole words.
- Turn it off: `{ "dashboard": { "aiDetect": false } }`. A config file that cannot be read (partial write, BOM is
  fine) keeps the last good setting; if there was none, detection stays off until the file reads again.

### Per-model GPU memory from a local runtime (opt-in, off by default)

With the user's yes, the dashboard asks a model runtime running on this PC which models are loaded in GPU
memory, and splits the GPU memory bar into one part per model (model name and VRAM size), largest first:

```json
{ "dashboard": { "localRuntimes": [{ "kind": "ollama", "enabled": true }] } }
```

- Supported: **Ollama** only (`GET /api/ps`, default port 11434; fields `models[].name` and `size_vram`, see the
  [API docs](https://github.com/ollama/ollama/blob/main/docs/api.md) and `ProcessModelResponse` in
  [api/types.go](https://github.com/ollama/ollama/blob/main/api/types.go)). LM Studio, the llama.cpp server and vLLM
  are not supported: their model lists do not say how much GPU memory each model holds.
- Entries: `kind` (required), `port` (optional, an integer 1-65535; default the runtime's own port),
  `enabled` (optional; an entry is on unless `enabled` is `false`). Every entry is read; at most 4 targets are
  queried. An entry with `enabled: false` records "no": that runtime is never queried and never offered again; it
  wins over any other entry for the same runtime and port, wherever it sits in the list. No entry (the default)
  means no request at all. The consent counts only from a config file that was just read successfully: if
  `.agent/vortex.json` disappears, cannot be read or holds broken JSON while the dashboard runs, the queries stop
  at once (the AI tool detection keeps its last good setting).
- From the command line: `vortex dashboard runtimes` (what is queried), `vortex dashboard runtimes enable ollama
  [--port N]` (or `--port=N`), `vortex dashboard runtimes disable ollama`. Any other argument is refused. A running
  dashboard picks the change up within seconds. The command keeps every other key and never loses the original:
  it reads the file once (a file that is not valid UTF-8 or JSON, or a link whose target is missing, is refused
  and left untouched; a live link is followed to its real file) and keeps the original bytes in memory (no
  backup file is written). On Windows it rewrites the file in place through one open handle (its own ACL stays);
  if the write fails, the original bytes are written back through the same handle. Elsewhere it renames a new
  file with the same permission bits over it, so a failure never touches the original. Temporary files are only
  ever created as new files with random names, and a missing config is only ever created as a new file; a
  leftover file that cannot be removed is named in the error. Errors never show file
  content. Numbers beyond JavaScript's range in unrelated keys are not preserved exactly by a rewrite.
- Asked once: `vortex init` and `vortex update` look at the fixed local port of each supported runtime the user
  has not decided on yet (same limits as below; skipped when `dashboard.autoLaunch` is `false`, when the config
  cannot be read, or with the environment variable `VORTEX_RUNTIME_PROBE=0`). If one answers, their output
  carries one line telling the agent to ask the user once and record the answer with the commands above. The
  CLI never prompts.
- Request limits: the address is always `127.0.0.1` (no name lookup), the path is fixed per runtime, one GET,
  redirects are never followed (anything but status 200 is a failure), at most 64 KB of body, and 1 second for
  the whole request including the body. Only the local config file chooses targets; a remote source or a
  browser request cannot. No proxy is used.
- Timing: every 5 seconds in the background, never twice at once; `/api/now` only reads the cached answer. A
  failed or late answer keeps the last good one for up to 15 seconds (like the collector's GPU value), then it
  is dropped. An answer that is late after a newer one was applied is ignored.
- The bar: a part only for a model the runtime reports as resident in GPU memory (`size_vram` above 0); a
  model running on the CPU only makes no part. The parts follow the memory rules above: at most 8 parts, the
  remainder of `used` becomes `other`, GiB in tenths. If the sizes of ALL resident models (also those beyond the 8 parts) add up to more than the GPU's used
  memory, nothing is rescaled: the bar falls back to the single part named after the tools. The runtime's name
  is added to the tool names in the note (for example `AI in use: Ollama (llm)`). Without a usable single GPU
  value there is no bar.
- Privacy: model names stay on this PC. They only appear in `/api/now`, and the dashboard is served on
  `127.0.0.1` only; nothing is logged.
- Turn it off: `vortex dashboard runtimes disable ollama`, or remove the entry from `dashboard.localRuntimes`.

### Local meters and the collector

The local resource ("This PC") carries meters measured on the machine running the dashboard, so they
also show in every view that draws meters (the device card in each scene row and in the list view's device column, the summary).
Labels are plain English words (`CPU`, `Memory`, `GPU`, `GPU temp`, `VRAM`), shown as written, like the
labels a remote source sends. Meters: CPU % (from the difference between two samples), system memory
in GiB (used of total), GPU % and temperature, VRAM in GiB (used of total). Only values actually
measured are listed - a meter is never filled with 0 as a placeholder, so a machine without a GPU
simply has no GPU meters, and CPU appears from the second sample.

A background collector samples every 5 seconds. `nvidia-smi` is run asynchronously, without a shell,
never twice at once, and killed after 3 seconds; machines without it fall back to the Windows
(WMI) counters. HTTP requests only read the cached result and never wait for a probe. At start the
server waits for the first sample for at most 3 seconds, then listens either way. When a GPU probe
fails, the last good value (with its original time) is kept for up to 15 seconds, then treated as
no GPU data. `/api/status` takes its `gpu` field from the same cache. The browser page does not
start a new `/api/now` request while the previous one is still running.

### Meter history (`hist`)

Meters of resources in `/api/now` may carry an optional `hist`, the recent course of the value, for a
graph. The server records it from its own observations (nothing is written to disk; a restart starts
empty):

```json
{ "label": "CPU", "value": 12, "max": 100, "unit": "%",
  "hist": { "step": 5, "end": 1796872094923, "v": [null, "...", 11, 12, null, 14] } }
```

(The example is abbreviated: a real `v` has exactly 60 entries.)

- `step` is the slot length in seconds (always 5). `end` is the server time (ms since 1970) of the
  newest observation. `v` always has 60 entries (5 minutes), oldest first; `null` means no value
  (not recorded yet, or a gap), so a graph should break the line there. Rounded to 1 decimal.
- This PC: one sample every 5 seconds from the collector. CPU and memory are sampled every tick even
  while a slow GPU probe is running; a value not refreshed within about 7.5 seconds is not recorded
  again, it leaves a `null`.
- Remote sources: a value is recorded only when a NEW report arrives (its `generatedAt` changed), at
  the server's own time of arrival. If the new report arrives within 30 seconds of the previous one,
  the 5-second slots in between repeat the previous value (normal 10-second reports make an unbroken
  line); after a longer silence, or while the source is stale or failing, the slots are `null`.
- A `hist` sent by a remote source is ignored.
- Key: source, resource and the meter's identity: its origin (remote), label and unit, never its
  position (a meter of another origin dropping out does not move a live meter onto a foreign line).
  If a meter's label or unit changes, its history starts over. Within one resource, a second meter
  with the same origin, label and unit gets none.
  Only finite numbers are recorded.
- Limits: 4 meters per resource, 32 resources in all, applied when the response is built in display
  order (this PC first, then sources in configuration order), whatever order reports arrived in. History of a source removed from the configuration, or of a resource missing from a source's
  next report, is dropped. If the serialized `hist` of a response would exceed 40 KB, the later
  resources (sources in configuration order) lose their `hist` first.

Older clients ignore the extra field; the dashboard page does not draw graphs from it yet.

## Run

```
vortex dashboard            # start (or confirm) this instance's dashboard
vortex dashboard status     # running? whose? which version?
vortex dashboard stop       # stop THIS instance's server (never another's)
vortex dashboard enable     # auto-launch at session start (.agent/vortex.json)
vortex dashboard disable    # never auto-launch, never re-offer
vortex dashboard runtimes   # opt-in per-model GPU memory from a local runtime (enable|disable <kind>)
vortex dashboard feeds approve|revoke <id>   # local approval of an authenticated source (approve <id> --lan: its LAN address)
```

Config (`.agent/vortex.json` → `dashboard`): `autoLaunch` (managed by
enable/disable), `port` (default 7777), `pagesDir` (optional instance folder of
extra docs/diagram pages — see `pages.mjs`; must live inside the instance),
`nowBoard`, `now.sources` and `now.feeds` (see "Active Workloads" slot above),
`aiDetect` and `aiTools` (local AI tool detection, see "Local AI tool detection"),
`localRuntimes` (opt-in per-model GPU memory, see "Per-model GPU memory"),
`usage` (`claudeLimitsFile`: path of the file that holds Claude's remaining weekly
allowance, relative to the instance; network and device paths are refused), and
`worklogWritingWindowMinutes` (default 60: a worklog changed within this window is
shown as "writing" and left out of select-all on the extraction page).

## Layout

- `server.mjs` — the HTTP server (Node built-ins only; reads pages fresh per request).
- `launch.mjs` — singleton launcher: probes `/api/server`, restarts only a
  same-instance server whose code/version is stale, spawns detached.
  `--auto-exit` (session-start path only) stops the server when the last AI
  session closes.
- `pages.mjs` — single manifest of the optional `/pages/*` docs pages (consumed
  by server routes, the hamburger menu via injected `window.__vxPages`, and the
  launcher's page-script self-check).
- `menu.js` — shared hamburger menu, injected into every served HTML page.
- `now.js` — the "Active Workloads" slot on the dashboard page (reads `/api/now`).
- `now-feeds.mjs` / `now-approvals.mjs` — authenticated remote sources: request
  snapshot, TLS-only check, HTTPS send (LAN address first, then the outside one),
  `vortex dashboard feeds`; approval records and their lock.
- `now-normalize.mjs` — remote `vortex-now/1` documents: clipping, origins, ids,
  observation deadlines, publishing marks (pure functions).
- `index.html` / `concepts.html` / `code-map.html` / `code-map-viz.html` — pages.
- Routes: `/` (dashboard) · `/graph` (knowledge-graph viewer) · `/ontology`
  (the same viewer in ontology mode, with the domain/range rule table) ·
  `/extraction` (per-item extraction status and run buttons) · `/concepts` ·
  `/code-map` · `/code-map/viz` · `/view?path=…` (read-only viewer for `.md` /
  `.jsonl` files inside `data/`) · `/pages/<slug>` (docs pages from `pages.mjs`) ·
  `/api/now` (the "Active Workloads" data, `vortex-now/1`) · `/api/now/feeds/approve` ·
  `/api/now/feeds/revoke` (POST, see "Authenticated sources").

## Notes

- Data reads are best-effort/fail-open: instances without ontos/code-map/etc.
  just show those cards empty.
- Idle cost: a hidden tab sends no requests (one refresh on return), a section is redrawn only when its content
  changed, a hidden tab pauses every animation, and
  `/api/status` reads only what the session transcript gained and reuses the archive and Codex session walks for 15-30 s.
- Process counts (Windows): the session, Codex, extraction-run and worker counts and the autopilot check all read one
  shared process list (`procs.mjs`: one PowerShell query filtered to claude, node, npm, codex, pwsh and powershell,
  at most every 15 s, never waited for; auto-exit waits for a list under 15 s old and treats a failed one as unknown).
  Command lines are matched in memory only, never logged or returned.
- Multi-instance machines: the server identity (`/api/server`) carries its
  `dataDir`; the launcher and `stop` only ever touch a server whose dataDir
  matches the current instance.
- Host-header allowlist (127.0.0.1/localhost/::1) + nosniff/no-store. No auth
  token — the server is loopback-bound and its mutating routes require POST + the
  dashboard header + a same-host origin; treat anything shown as visible to
  local processes.
- Accepted residuals (Codex-reviewed, documented by decision): a request with NO
  Host header is allowed (non-browser tools only — browsers always send one, and
  the rebinding attack needs a browser); `stop`/stale-restart kill the pid the
  server itself reports (loopback trust boundary — a local process that lies
  about identity could already kill processes directly); enable/disable's
  read-modify-rename has no CAS (rare concurrent config edits can race); a
  manual (persistent) server is not restarted into --auto-exit mode by session
  start, and vice versa — stop it once to switch modes.
- Future refactor: reuse the session-start report / doctor / ontos store
  functions instead of reading files/sqlite directly.
