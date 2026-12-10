/**
 * `vortex dashboard` — run/inspect the status dashboard that ships inside
 * @vortex-os/base (`dashboard/` in the package, next to `dist/`).
 *
 * The dashboard is a loopback-only, READ-ONLY local web page over the
 * instance's `data/` (counts, handoffs, ontos graph, code-map, health). The
 * heavy lifting lives in `dashboard/launch.mjs` (singleton probe, stale-code
 * restart, detached spawn) — this module only locates the packaged copy,
 * resolves the instance, and forwards flags. Subcommands:
 *
 *   vortex dashboard            start (or confirm) this instance's dashboard
 *   vortex dashboard status     is it running? whose is it? which version?
 *   vortex dashboard stop       stop THIS instance's server (never another's)
 *   vortex dashboard enable     dashboard.autoLaunch=true in .agent/vortex.json
 *                               (session start then launches it automatically)
 *   vortex dashboard disable    dashboard.autoLaunch=false (and never re-offer)
 *   vortex dashboard runtimes [enable|disable <kind> [--port N]]
 *                               opt-in local AI runtime queries (dashboard.localRuntimes,
 *                               see dashboard/runtime-api.mjs); `disable` records "no"
 *
 * Multi-instance safety mirrors launch.mjs: a server is only ever stopped when
 * the identity it reports (`dataDir`) belongs to THIS instance.
 */

import http from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Where the packaged dashboard lives, across the layouts this module runs in. */
export function resolveDashboardDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "..", "dashboard"), // base aggregate: <base>/dist/index.js → <base>/dashboard
    join(here, "..", "..", "dashboard"), // session-rituals build: <sr>/dist/<f>.js → <sr>/../dashboard (unused today, harmless)
    join(here, "..", "..", "..", "dashboard"), // monorepo dev: plugins/session-rituals/dist → <repo>/dashboard
  ];
  for (const c of candidates) {
    if (existsSync(join(c, "launch.mjs")) && existsSync(join(c, "server.mjs"))) return c;
  }
  return null;
}

interface DashboardConfig {
  autoLaunch?: boolean;
  port?: number;
  pagesDir?: string;
}

/** `.agent/vortex.json` → `dashboard` (fail-open: absent/broken config reads as {}). */
export function readDashboardConfig(instanceRoot: string): DashboardConfig {
  try {
    const raw = JSON.parse(stripBom(readFileSync(join(instanceRoot, ".agent", "vortex.json"), "utf8"))) as {
      dashboard?: DashboardConfig;
    };
    return raw.dashboard && typeof raw.dashboard === "object" ? raw.dashboard : {};
  } catch {
    return {};
  }
}

/**
 * Persist `dashboard.autoLaunch` (atomic: temp file + rename; other keys preserved).
 * A MISSING file is created fresh; an existing-but-unparseable file is REFUSED — writing
 * `{dashboard:…}` over it would destroy whatever the user had there (Codex round 2).
 * (Known residual, accepted: two concurrent writers can still lose the other's unrelated
 * edit — read-modify-rename has no CAS; the config is edited rarely enough that a lock
 * isn't worth the machinery.)
 */
function writeAutoLaunch(instanceRoot: string, on: boolean): void {
  updateDashboardSection(instanceRoot, (dash) => {
    dash.autoLaunch = on;
  });
}

/** JSON text without a leading BOM (Windows PowerShell 5.1 writes one). */
function stripBom(s: string): string {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/** Read-modify-rename of `.agent/vortex.json → dashboard` (same refusal rules as writeAutoLaunch above). */
function updateDashboardSection(instanceRoot: string, mutate: (dash: Record<string, unknown>) => void): void {
  const path = join(instanceRoot, ".agent", "vortex.json");
  let cfg: Record<string, unknown> = {};
  if (existsSync(path)) {
    const parsed: unknown = JSON.parse(stripBom(readFileSync(path, "utf8"))); // throws → caller reports
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`${path} does not hold a JSON object — fix it by hand first`);
    }
    cfg = parsed as Record<string, unknown>;
  }
  const dash = (cfg.dashboard && typeof cfg.dashboard === "object" && !Array.isArray(cfg.dashboard) ? cfg.dashboard : {}) as Record<string, unknown>;
  mutate(dash);
  cfg.dashboard = dash;
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}

/** The packaged dashboard/runtime-api.mjs (opt-in local AI runtime queries), or null when not shipped. */
interface RuntimeApi {
  RUNTIME_KINDS: Record<string, { kind: string; name: string; defaultPort: number }>;
  enabledRuntimes(raw: unknown): Array<{ kind: string; port: number }>;
  probeUndecidedRuntimes(dashboardCfg: unknown): Promise<Array<{ kind: string; name: string; port: number }>>;
  runtimeOfferNotes(found: unknown): string[];
  setRuntimeDecision(current: unknown, kind: string, enabled: boolean, port?: number): unknown[];
}
async function loadRuntimeApi(): Promise<RuntimeApi | null> {
  const dir = resolveDashboardDir();
  if (!dir || !existsSync(join(dir, "runtime-api.mjs"))) return null;
  return (await import(pathToFileURL(join(dir, "runtime-api.mjs")).href)) as RuntimeApi;
}

/**
 * "Ask once" for the opt-in local runtime queries, run by `vortex init` and `vortex update`: probes the fixed
 * local ports of supported runtimes the user has not decided on (127.0.0.1 only, 1 s, 64 KB, no redirects)
 * and returns one line per runtime that answered, telling the agent to ask the user once and record the
 * answer with `vortex dashboard runtimes enable|disable <kind>`. Nothing when the dashboard was declined
 * (`dashboard.autoLaunch: false`), when the config cannot be read, or on any error. Never prompts.
 */
export async function localRuntimeOfferNotes(instanceRoot: string): Promise<string[]> {
  // `VORTEX_RUNTIME_PROBE=0` skips the probe (test suites; machines where no local port may be touched)
  if (["0", "false", "off", "no"].includes(String(process.env.VORTEX_RUNTIME_PROBE ?? "").trim().toLowerCase())) return [];
  try {
    const path = join(instanceRoot, ".agent", "vortex.json");
    let dash: unknown = {};
    if (existsSync(path)) {
      const parsed = JSON.parse(stripBom(readFileSync(path, "utf8"))) as { dashboard?: unknown } | null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
      dash = parsed.dashboard ?? {};
    }
    const api = await loadRuntimeApi();
    if (!api) return [];
    return api.runtimeOfferNotes(await api.probeUndecidedRuntimes(dash));
  } catch {
    return []; // advisory: never block init or update
  }
}

/** `vortex dashboard runtimes [enable|disable <kind> [--port N]]`. */
async function runRuntimesCli(
  argv: readonly string[],
  instanceRoot: string,
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const api = await loadRuntimeApi();
  if (!api) {
    err("dashboard files with local runtime support not found in this @vortex-os/base install\n");
    return 1;
  }
  const action = argv[0];
  const kinds = Object.keys(api.RUNTIME_KINDS).join(", ");
  if (action === undefined) {
    const raw = (readDashboardConfig(instanceRoot) as { localRuntimes?: unknown }).localRuntimes;
    const on = api.enabledRuntimes(raw);
    out(
      on.length
        ? `queried local runtimes: ${on.map((r) => `${r.kind} (127.0.0.1:${r.port})`).join(", ")}\n`
        : "no local runtime is queried (default)\n",
    );
    out(`supported: ${kinds}. Turn one on: vortex dashboard runtimes enable <kind> [--port N]; off: vortex dashboard runtimes disable <kind>\n`);
    return 0;
  }
  if (action !== "enable" && action !== "disable") {
    err(`unknown runtimes action: ${action} (use: enable <kind> [--port N] | disable <kind>)\n`);
    return 1;
  }
  const kind = argv[1];
  if (!kind || kind.startsWith("--")) {
    err(`missing runtime kind (supported: ${kinds})\n`);
    return 1;
  }
  let port: number | undefined;
  if (argv.includes("--port")) {
    const p = validPort(argVal(argv, "--port"));
    if (p === null) {
      err(`invalid --port value: ${argVal(argv, "--port") ?? "(missing)"} — expected an integer 1–65535\n`);
      return 1;
    }
    port = p;
  }
  const on = action === "enable";
  try {
    updateDashboardSection(instanceRoot, (dash) => {
      dash.localRuntimes = api.setRuntimeDecision(dash.localRuntimes, kind, on, port);
    });
  } catch (e) {
    err(`dashboard: could not update .agent/vortex.json (${e instanceof Error ? e.message : String(e)})\n`);
    return 1;
  }
  const spec = api.RUNTIME_KINDS[kind];
  out(
    on
      ? `dashboard.localRuntimes: ${spec?.name ?? kind} on (127.0.0.1:${port ?? spec?.defaultPort}) — a running dashboard picks it up within seconds; the GPU memory bar shows one part per model loaded in GPU memory.\n`
      : `dashboard.localRuntimes: ${spec?.name ?? kind} off — never queried and never offered again (turn on later with: vortex dashboard runtimes enable ${kind}).\n`,
  );
  return 0;
}

interface ServerIdentity {
  pid?: number;
  codeStampMs?: number;
  scriptDir?: string;
  dataDir?: string;
  pagesDir?: string;
  version?: string;
}

/** GET /api/server — identity object, "up-unparsed" (something owns the port), or null (free). */
function probeIdentity(port: number): Promise<ServerIdentity | "up-unparsed" | null> {
  return new Promise((resolvePromise) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/api/server", timeout: 2500 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return resolvePromise("up-unparsed");
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => {
        body += c;
        if (body.length > 1_000_000) {
          req.destroy();
          resolvePromise("up-unparsed");
        }
      });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(body) as { server?: ServerIdentity };
          resolvePromise(parsed.server ?? "up-unparsed");
        } catch {
          resolvePromise("up-unparsed");
        }
      });
    });
    req.on("error", () => resolvePromise(null));
    req.on("timeout", () => {
      req.destroy();
      resolvePromise("up-unparsed");
    });
  });
}

/** Canonical dir equality (realpath, case-insensitive on Windows) — same rule as launch.mjs. */
function sameDir(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const canon = (p: string): string => {
    let c: string;
    try {
      c = realpathSync(p);
    } catch {
      c = resolve(p);
    }
    return process.platform === "win32" ? c.toLowerCase() : c;
  };
  return canon(a) === canon(b);
}

function validPort(v: unknown): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function argVal(argv: readonly string[], name: string): string | null {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
}

/**
 * Entry point for `vortex dashboard …`. `instanceRoot` is the resolved instance
 * (nearest enclosing instance of cwd, same policy as `vortex failure`).
 */
export async function runDashboardCli(
  argv: readonly string[],
  instanceRoot: string,
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const sub = argv[0] && !argv[0].startsWith("--") ? argv[0] : "start";
  // its own --port is the RUNTIME's port, not the dashboard's
  if (sub === "runtimes") return runRuntimesCli(argv.slice(1), instanceRoot, out, err);
  const cfg = readDashboardConfig(instanceRoot);
  // An EXPLICIT --port that fails validation must abort — falling back could aim the
  // command (including `stop`) at a different server than the user named (Codex round 2).
  if (argv.includes("--port") && validPort(argVal(argv, "--port")) === null) {
    err(`invalid --port value: ${argVal(argv, "--port") ?? "(missing)"} — expected an integer 1–65535\n`);
    return 1;
  }
  const port =
    validPort(argVal(argv, "--port")) ??
    validPort(cfg.port) ??
    validPort(process.env.VORTEX_DASHBOARD_PORT) ??
    7777;
  const dataDir = join(instanceRoot, "data");

  if (sub === "enable" || sub === "disable") {
    const on = sub === "enable";
    try {
      writeAutoLaunch(instanceRoot, on);
    } catch (e) {
      err(`dashboard: could not update .agent/vortex.json (${e instanceof Error ? e.message : String(e)})\n`);
      return 1;
    }
    out(
      on
        ? `dashboard.autoLaunch = true — 세션 시작 시 자동 실행됩니다. 지금 켜려면: vortex dashboard\n`
        : `dashboard.autoLaunch = false — 자동 실행하지 않습니다(다시 제안하지 않음). 실행 중인 서버를 끄려면: vortex dashboard stop\n`,
    );
    return 0;
  }

  if (sub === "status") {
    const ident = await probeIdentity(port);
    if (ident === null) {
      out(`not running (port ${port} is free)\n`);
      return 0;
    }
    if (ident === "up-unparsed") {
      out(`port ${port} is in use, but not by a dashboard reporting identity (foreign process or pre-update server)\n`);
      return 0;
    }
    const ours = ident.dataDir ? sameDir(ident.dataDir, dataDir) : false;
    out(
      `running on http://127.0.0.1:${port}/ — pid ${ident.pid ?? "?"}` +
        `${ident.version ? ` · base ${ident.version}` : ""}` +
        ` · data: ${ident.dataDir ?? "(unknown)"}` +
        `${ours ? " (this instance)" : " (⚠️ ANOTHER instance/server)"}\n`,
    );
    return 0;
  }

  if (sub === "stop") {
    const ident = await probeIdentity(port);
    if (ident === null) {
      out(`not running (port ${port} is free)\n`);
      return 0;
    }
    if (ident === "up-unparsed" || !ident.dataDir || !sameDir(ident.dataDir, dataDir)) {
      err(`refusing to stop: the server on port ${port} does not identify as THIS instance's dashboard\n`);
      return 1;
    }
    const pid = Number(ident.pid);
    if (!Number.isInteger(pid) || pid <= 0) {
      err(`refusing to stop: server did not report a usable pid\n`);
      return 1;
    }
    try {
      process.kill(pid);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ESRCH") {
        err(`could not stop pid ${pid} (${code ?? String(e)})\n`);
        return 1;
      }
    }
    // Confirm the port actually freed before reporting success (bounded ~4s) — a kill
    // signal is not a completed shutdown (Codex round 2).
    for (let i = 0; i < 16; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if ((await probeIdentity(port)) === null) {
        out(`stopped (pid ${pid})\n`);
        return 0;
      }
    }
    err(`sent the stop signal to pid ${pid}, but port ${port} is still answering after 4s — check by hand\n`);
    return 1;
  }

  if (sub !== "start") {
    err(`unknown dashboard subcommand: ${sub} (use: start | status | stop | enable | disable)\n`);
    return 1;
  }

  const dashDir = resolveDashboardDir();
  if (!dashDir) {
    err(`dashboard files not found in this @vortex-os/base install — reinstall base (>= the version that ships dashboard/)\n`);
    return 1;
  }
  const launchArgs = [join(dashDir, "launch.mjs"), "--wait", "--data-dir", dataDir, "--port", String(port)];
  const pagesDir = argVal(argv, "--pages-dir") ?? cfg.pagesDir;
  if (pagesDir) {
    launchArgs.push("--pages-dir", isAbsolute(pagesDir) ? pagesDir : resolve(instanceRoot, pagesDir));
  }
  if (argv.includes("--open")) launchArgs.push("--open");
  // launch.mjs itself is quick (probe + detached spawn + ≤8s readiness wait); the timeout is
  // a safety net so a wedged probe can never hang the CLI.
  const res = spawnSync(process.execPath, launchArgs, { encoding: "utf8", timeout: 30_000, windowsHide: true });
  if (res.stdout) out(res.stdout);
  if (res.stderr) err(res.stderr);
  if (res.error) {
    err(`dashboard launch failed: ${res.error.message}\n`);
    return 1;
  }
  return res.status ?? 1;
}
