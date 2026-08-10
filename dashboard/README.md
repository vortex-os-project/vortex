# VortEX status dashboard (ships inside @vortex-os/base)

A LOCAL, read-only web dashboard over an instance's `data/` — counts, handoffs,
recurring failures, the ontos knowledge graph, code-map visualization, health
checks. Loopback only (127.0.0.1), never writes to instance data.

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

## Notes

- Data reads are best-effort/fail-open: instances without ontos/code-map/etc.
  just show those cards empty.
- Multi-instance machines: the server identity (`/api/server`) carries its
  `dataDir`; the launcher and `stop` only ever touch a server whose dataDir
  matches the current instance.
- Host-header allowlist (127.0.0.1/localhost/::1) + nosniff/no-store. No auth
  token — the page is read-only and loopback-bound; treat anything shown as
  visible to local processes.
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
