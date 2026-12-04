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
- **Knowledge-graph extraction** (`/api/extraction/run`) — runs a mining batch
  that spends LLM tokens and records new candidates.
- **Code map** (`/api/code-map/add-target` · `/index` · `/remove-target`) —
  registers a repository (writes the per-machine
  `data/_indexes/code-map.targets.json`, not the synced `.agent/vortex.json`), analyzes it, or removes
  a project's analysis rows and unregisters it.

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
contacts the registry then as well.

## Run

```
vortex dashboard            # start (or confirm) this instance's dashboard
vortex dashboard status     # running? whose? which version?
vortex dashboard stop       # stop THIS instance's server (never another's)
vortex dashboard enable     # auto-launch at session start (.agent/vortex.json)
vortex dashboard disable    # never auto-launch, never re-offer
```

Config (`.agent/vortex.json` → `dashboard`): `autoLaunch` (managed by
enable/disable), `port` (default 7777), `pagesDir` (optional instance folder of
extra docs/diagram pages — see `pages.mjs`; must live inside the instance).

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
- `index.html` / `concepts.html` / `code-map.html` / `code-map-viz.html` — pages.
- Routes: `/` (dashboard) · `/graph` (knowledge-graph viewer) · `/ontology`
  (the same viewer in ontology mode, with the domain/range rule table) ·
  `/extraction` (per-item extraction status and run buttons) · `/concepts` ·
  `/code-map` · `/code-map/viz` · `/view?path=…` (read-only viewer for `.md` /
  `.jsonl` files inside `data/`) · `/pages/<slug>` (docs pages from `pages.mjs`).

## Notes

- Data reads are best-effort/fail-open: instances without ontos/code-map/etc.
  just show those cards empty.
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
