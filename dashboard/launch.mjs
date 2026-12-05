#!/usr/bin/env node
// VortEX status dashboard — singleton launcher (ships in @vortex-os/base, dashboard/).
//
// Invoked by `vortex dashboard` (interactive) and by the session-start ritual (background,
// when `.agent/vortex.json` → dashboard.autoLaunch is on). Idempotent + singleton: if a
// dashboard for THIS instance already answers on the port, this exits without starting a
// second one — so opening several agent terminals still yields exactly ONE dashboard.
//
// Flags (all optional):
//   --data-dir <path>   instance data dir (default: walk up from this file, like server.mjs)
//   --pages-dir <path>  extra docs pages dir, forwarded to server.mjs
//   --port <n>          port (default VORTEX_DASHBOARD_PORT or 7777)
//   --auto-exit         server self-terminates when the last AI session closes — the
//                       SESSION-START path passes this; a manual `vortex dashboard` does NOT
//                       (a terminal user without a running AI session would otherwise watch
//                       the server kill itself moments after starting — Codex review 2026-08-11)
//   --wait              readiness handshake: poll until OUR server answers, exit 1 on failure
//                       (interactive CLI passes this so "started" is never reported blind)
//   --open              forward to server.mjs (open the browser once listening)
//
// Multi-instance safety (Codex review 2026-08-11): the running server reports
// { pid, codeStampMs, scriptDir, dataDir, version } on /api/server. We only ever RESTART
// (kill) a server whose dataDir matches OUR instance (legacy fallback: scriptDir matches —
// pre-dataDir servers). A server for ANOTHER instance on the same port is left alone and
// reported, never killed. Restart triggers: newer code on disk (mtime > boot stamp) or a
// different shipped package version (npm upgrades can preserve mtimes). Fail-open everywhere:
// no identity, kill failure, port never frees → leave the running server alone; a dashboard
// outage is worse than one-session-stale code.

import http from "node:http";
import net from "node:net";
import vm from "node:vm";
import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXTRA_PAGES } from "./pages.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, "server.mjs");

function argVal(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
function validPort(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}
// An EXPLICIT flag that fails validation must abort, not silently fall back — a fallback
// here can point the whole run (incl. a later kill) at the wrong server (Codex round 2).
function explicitOrDie(flag, validate, what) {
  const i = process.argv.indexOf(flag);
  if (i < 0) return null;
  const v = validate(process.argv[i + 1]);
  if (v === null) {
    console.log(`[dashboard-launch] invalid ${flag} value: ${process.argv[i + 1] ?? "(missing)"} — ${what}`);
    process.exit(1);
  }
  return v;
}
const PORT = explicitOrDie("--port", validPort, "expected an integer 1–65535")
  ?? validPort(process.env.VORTEX_DASHBOARD_PORT) ?? 7777;
const AUTO_EXIT = process.argv.includes("--auto-exit");
const WAIT = process.argv.includes("--wait");
const OPEN = process.argv.includes("--open");

// Same walk-up rule as server.mjs resolveDataDir() — packaged, HERE sits under the
// instance's node_modules, so walking up finds THAT instance's data dir.
function resolveDataDir() {
  const explicit = argVal("--data-dir", process.env.VORTEX_DATA_DIR || "");
  if (explicit) {
    const abs = isAbsolute(explicit) ? explicit : resolve(process.cwd(), explicit);
    if (!existsSync(abs)) {
      // An explicitly requested data dir that doesn't exist must ABORT — falling through
      // to auto-discovery could serve a different instance's data (Codex round 2).
      console.log(`[dashboard-launch] --data-dir does not exist: ${abs}`);
      process.exit(1);
    }
    return abs;
  }
  let dir = HERE;
  for (let i = 0; i < 12; i++) {
    const cand = join(dir, "data");
    if (existsSync(join(cand, "_indexes")) || existsSync(join(cand, "_memory"))) return cand;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}
const DATA_DIR = resolveDataDir();
const PAGES_DIR = argVal("--pages-dir", "");

function packageVersion() {
  try {
    const pj = JSON.parse(readFileSync(join(HERE, "..", "package.json"), "utf8"));
    return typeof pj.version === "string" ? pj.version : null;
  } catch {
    return null;
  }
}
const PKG_VERSION = packageVersion();

// ── page-script self-check (2026-07-17, 재발 3회 사다리 방어책 — 운영자 승인) ─────────────
// The server reads every page fresh per request, so a broken inline script (bad merge, stray
// edit, git pull, npm upgrade) ships instantly and renders as a silently-blank page with only
// a browser console error. Compile-check the SERVED pages' inline classic scripts + menu.js
// here with vm.Script — compile only, nothing executes — and warn in the launcher output,
// which lands in the session-start context, so breakage is visible the moment a session
// starts. Core pages come from HERE; extra docs pages from --pages-dir when given (their
// list is the shared pages.mjs manifest — no more drift between server/menu/checker).
// Fail-open: a checker crash never blocks the launch.
const CLASSIC_TYPE = /^(?:text|application)\/(?:java|ecma)script$/i;
function checkPageScripts() {
  const problems = [];
  const compile = (code, label) => {
    try {
      new vm.Script(code, { filename: label });
    } catch (e) {
      // vm compile errors put "<filename>:<line>" on the stack's first line — more useful than
      // the bare message; fall back to the message alone if the shape ever changes.
      const head = String(e && e.stack ? e.stack.split("\n", 1)[0] : "");
      const loc = /:(\d+)$/.exec(head);
      problems.push(`${label}${loc ? ` (line ${loc[1]})` : ""}: ${e && e.message ? e.message : e}`);
    }
  };
  const pages = [
    join(HERE, "index.html"),
    join(HERE, "concepts.html"),
    join(HERE, "code-map.html"),
    join(HERE, "code-map-viz.html"),
    // Absolute paths only: callers (the CLI and session-start) always resolve the pages
    // dir against the instance root before passing it — a relative value here would
    // resolve against the launcher's cwd, which can be anywhere (Codex round 2).
    ...(PAGES_DIR && isAbsolute(PAGES_DIR) ? EXTRA_PAGES.map((p) => join(PAGES_DIR, p.file)) : []),
    // Packaged snapshots (dashboard/pages/) ship with base and are served as the
    // fallback — check them too (2026-08-13).
    ...EXTRA_PAGES.map((p) => join(HERE, "pages", p.file)),
  ];
  for (const file of pages) {
    if (!existsSync(file)) continue; // absent page = a 404 the server reports itself
    const src = readFileSync(file, "utf8");
    const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let m;
    let n = 0;
    while ((m = re.exec(src))) {
      n++;
      const attrs = m[1] || "";
      // attribute matches must anchor to an attribute BOUNDARY (start/whitespace), or `data-src=`/
      // `data-type=` would false-match `\bsrc=`/`\btype=` and silently skip a real inline script
      // (Codex review 2026-07-17). The `[^>]*` attrs capture is a known, accepted simplification —
      // a literal `>` inside a quoted attribute value would mis-split, none of our pages do that.
      if (/(?:^|\s)src\s*=/i.test(attrs)) continue;
      const type = (/(?:^|\s)type\s*=\s*["']?([^"'\s>]+)/i.exec(attrs) || [])[1];
      if (type && !CLASSIC_TYPE.test(type)) continue;
      compile(m[2], `${basename(file)}#script${n}`);
    }
  }
  const menu = join(HERE, "menu.js");
  if (existsSync(menu)) compile(readFileSync(menu, "utf8"), "menu.js");
  return problems;
}
try {
  for (const p of checkPageScripts()) {
    console.log(`[dashboard-launch] ⚠️ page-script syntax error — ${p} (page will render broken until fixed)`);
  }
} catch (e) {
  // fail-open (never block the launch), but NOT silent — a guard that dies quietly is a guard
  // you wrongly believe you still have (Codex review 2026-07-17).
  console.log(`[dashboard-launch] ⚠️ page-script self-check crashed (${e && e.message ? e.message : e}) — pages were NOT checked this pass`);
}

// GET a path and parse the JSON body. Resolves to the parsed object, "up-unparsed" when something
// answers but not with JSON we can use (it still OWNS the port — never stack a second server), or
// null when nothing answers. /api/server is instant; /api/status (the fallback for pre-/api/server
// servers) can take >1.2s cold (measured 2026-07-08), hence the generous timeout.
function getJson(path, timeoutMs) {
  return new Promise((resolvePromise) => {
    const req = http.get({ host: "127.0.0.1", port: PORT, path, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return resolvePromise("up-unparsed"); }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        body += c;
        if (body.length > 8_000_000) { req.destroy(); resolvePromise("up-unparsed"); }
      });
      res.on("end", () => {
        try { resolvePromise(JSON.parse(body)); } catch { resolvePromise("up-unparsed"); }
      });
    });
    req.on("error", () => resolvePromise(null));
    req.on("timeout", () => { req.destroy(); resolvePromise("up-unparsed"); }); // slow ≠ gone
  });
}

// TCP-level "does anything own the port" check — used only for the port-free wait after killing the
// stale server. connect/timeout = someone owns it; refused/error = free. Hard bound per attempt.
function portOwned() {
  return new Promise((resolvePromise) => {
    const sock = net.createConnection({ host: "127.0.0.1", port: PORT, timeout: 300 });
    const done = (owned) => { sock.destroy(); resolvePromise(owned); };
    sock.on("connect", () => done(true));
    sock.on("timeout", () => done(true));
    sock.on("error", () => done(false));
  });
}

// Newest mtime across the dashboard's code files — MUST match server.mjs's codeFileStampMs()
// (same directory, same extension rule), because staleness is "disk stamp > server's boot stamp".
function newestCodeMtimeMs() {
  let newest = 0;
  try {
    for (const f of readdirSync(HERE)) {
      if (!/\.(mjs|js|html|css)$/i.test(f)) continue;
      try { newest = Math.max(newest, statSync(join(HERE, f)).mtimeMs); } catch { /* raced */ }
    }
  } catch { /* unreadable dir — 0 never reads as stale */ }
  return newest;
}

// Canonical dir equality — realpath (junctions/symlinks/8.3 spellings) then case-insensitive
// on Windows. Falls back to plain resolve() when realpath fails (dir gone).
function sameDir(a, b) {
  if (typeof a !== "string" || !a || typeof b !== "string" || !b) return false;
  const canon = (p) => {
    let c;
    try { c = realpathSync(p); } catch { c = resolve(p); }
    return process.platform === "win32" ? c.toLowerCase() : c;
  };
  return canon(a) === canon(b);
}

const fail = (msg) => {
  console.log(`[dashboard-launch] ${msg}`);
  process.exit(WAIT ? 1 : 0); // interactive callers get a real exit code; hooks stay quiet
};

// ── main ────────────────────────────────────────────────────────────────────
let probe = await getJson("/api/server", 1500);
if (probe === "up-unparsed") probe = await getJson("/api/status", 5000); // older server, or a slow moment
if (probe !== null) {
  const ident = probe !== "up-unparsed" && probe.server ? probe.server : null;
  if (!ident) {
    // Something owns the port but reports no usable identity: a pre-feature dashboard (needs one
    // manual restart to migrate onto this scheme) or a foreign process. Either way: hands off.
    fail(`port ${PORT} is answering but reports no server identity — left it alone (foreign process? pre-update dashboard? pick another --port or restart it manually)`);
  }
  const pid = Number(ident.pid);
  const stampMs = Number(ident.codeStampMs);
  const hasStamp = Number.isFinite(stampMs) && stampMs > 0;
  // Ownership: dataDir match (same instance) is authoritative; legacy servers without a
  // dataDir field fall back to scriptDir match. No match → NOT ours → never touch it.
  const ours = ident.dataDir && DATA_DIR
    ? sameDir(ident.dataDir, DATA_DIR)
    : !ident.dataDir && sameDir(ident.scriptDir, HERE); // legacy identity: scriptDir is all we have
  if (!ours) {
    fail(`port ${PORT} already serves a DIFFERENT instance (${ident.dataDir || ident.scriptDir || "unknown"}) — left it alone; pass --port to run this instance's dashboard on another port`);
  }
  const codeNewer = hasStamp && sameDir(ident.scriptDir, HERE) && newestCodeMtimeMs() > stampMs;
  // A running server that reports NO version while we have one is older than this scheme →
  // stale (`!= null` on OUR side only; Codex round 2 — `a && b &&` treated versionless as current).
  const versionChanged = PKG_VERSION != null && ident.version !== PKG_VERSION;
  // Config drift: a same-instance server serving a DIFFERENT pages dir than requested
  // would silently ignore the new config forever — restart it (null == null is a match).
  const pagesDrift =
    (PAGES_DIR || ident.pagesDir) && !(PAGES_DIR && ident.pagesDir && sameDir(ident.pagesDir, PAGES_DIR));
  if (!codeNewer && !versionChanged && !pagesDrift) {
    if (OPEN) {
      // --open should open the EXISTING dashboard too, not only a fresh one (Codex round 2).
      try {
        const cmd = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
        const args = process.platform === "win32" ? ["/c", "start", "", `http://127.0.0.1:${PORT}/`] : [`http://127.0.0.1:${PORT}/`];
        spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true }).unref();
      } catch { /* best-effort */ }
    }
    console.log(`[dashboard-launch] already running on http://127.0.0.1:${PORT}/ — nothing to do`);
    process.exit(0);
  }
  if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid) {
    fail(`stale server on port ${PORT} reports an unusable pid — left it alone`);
  }
  try {
    process.kill(pid);
  } catch (e) {
    if (e && e.code !== "ESRCH") {
      fail(`stale server (pid ${pid}) could not be killed (${e.code || e.message}) — left it alone`);
    }
    // ESRCH: it exited on its own between probe and kill — fine, fall through to the port wait.
  }
  // Wait for the port to actually free so the fresh spawn doesn't lose the singleton race to a
  // corpse. Hard bound: 20 × (250ms sleep + ≤300ms check) ≈ 11s worst case.
  let freed = false;
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (!(await portOwned())) { freed = true; break; }
  }
  if (!freed) {
    fail(`port ${PORT} still owned after killing the stale server — not starting a duplicate`);
  }
  const why = versionChanged
    ? `package ${ident.version ?? "(pre-version)"} → ${PKG_VERSION}`
    : codeNewer
      ? "code on disk is newer than the running server"
      : "pages dir changed";
  console.log(`[dashboard-launch] restarting stale dashboard (${why})`);
}

// Spawn detached so it outlives THIS process; --singleton guards the start/start race (if two
// sessions launch at once, the loser hits EADDRINUSE and exits quietly). --auto-exit is forwarded
// only when OUR caller asked for it (session-start does; a manual `vortex dashboard` must not,
// or a terminal user with no AI session running would watch the server exit immediately).
const serverArgs = [SERVER, "--port", String(PORT), "--singleton"];
if (AUTO_EXIT) serverArgs.push("--auto-exit");
if (OPEN) serverArgs.push("--open");
if (DATA_DIR) serverArgs.push("--data-dir", DATA_DIR);
if (PAGES_DIR) serverArgs.push("--pages-dir", PAGES_DIR);
// A working directory outside the package that surely exists: home, else the temp folder
// (a service account or container may have no usable home), else the filesystem root.
function safeCwd() {
  // homedir() itself can THROW (no HOME and no passwd entry), so each candidate is
  // computed inside the try (PR #3 round 2).
  for (const get of [homedir, tmpdir]) {
    try { const d = get(); if (d && statSync(d).isDirectory()) return d; } catch { /* try the next */ }
  }
  return resolve("/");
}
const child = spawn(process.execPath, serverArgs, {
  // NOT the package folder: on Windows a running process's working directory
  // cannot be renamed, so a server parked in node_modules/@vortex-os/base/dashboard
  // made every `npm i @vortex-os/base@latest` fail with EBUSY until the dashboard
  // was stopped by hand (reproduced 2026-12-05: cwd inside → rename EBUSY, cwd
  // outside → rename succeeds). The server resolves everything from its own
  // script path and explicit args, never from cwd, so any existing folder outside
  // the package works (safeCwd).
  cwd: safeCwd(),
  detached: true,
  stdio: "ignore",
  windowsHide: true,
});
child.on("error", () => { /* reported via the readiness probe below (or next session's probe) */ });
child.unref();

if (WAIT) {
  // Readiness handshake with an ABSOLUTE deadline (a per-iteration count alone could
  // stack sleeps + probe timeouts well past the caller's own timeout — Codex round 2).
  const deadline = Date.now() + 10_000;
  let ok = false;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    const p = await getJson("/api/server", Math.max(250, Math.min(1000, deadline - Date.now())));
    const id = p && p !== "up-unparsed" ? p.server : null;
    if (id && (sameDir(id.dataDir, DATA_DIR) || (!id.dataDir && sameDir(id.scriptDir, HERE)))) { ok = true; break; }
  }
  if (!ok) fail(`server did not come up on port ${PORT} within 10s — check \`node ${SERVER} --port ${PORT}\` by hand`);
  console.log(`[dashboard-launch] started dashboard on http://127.0.0.1:${PORT}/`);
  process.exit(0);
}
// No readiness probe on the fire-and-forget path (session-start must stay fast), so say
// "launching", not "started" — the singleton probe next session (or `vortex dashboard
// status`) is the truth source (Codex round 2: don't report unverified success as fact).
console.log(`[dashboard-launch] launching dashboard on http://127.0.0.1:${PORT}/ (verify: vortex dashboard status)`);
process.exit(0);
