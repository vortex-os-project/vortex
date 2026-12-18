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
 *
 * Authenticated remote sources (dashboard.now.feeds, see dashboard/now-feeds.mjs):
 *   vortex dashboard feeds approve <id>                  show exactly what would be sent
 *                                                        (TLS check only, no credential)
 *   vortex dashboard feeds approve <id> --confirm <code> record that approval
 *   vortex dashboard feeds approve <id> --lan [...]      the same for the entry's LAN address
 *   vortex dashboard feeds revoke <id>                   revoke (every address); returns once
 *                                                        the running dashboard has applied it
 */

import { assertNoEntryAt } from "@vortex-os/core";
import http from "node:http";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  fchmodSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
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
 * Persist `dashboard.autoLaunch` (other keys preserved; the file keeps its permissions, see
 * rewriteInstanceConfig).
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

type ConfigRead =
  | { readonly state: "missing" }
  | {
      readonly state: "ok";
      readonly cfg: Record<string, unknown>;
      readonly target: string;
      readonly mode: number;
      /** The original bytes, read once and kept in memory: a restore writes back exactly these. */
      readonly bytes: Buffer;
    };

const errCode = (e: unknown): string => String((e as NodeJS.ErrnoException)?.code ?? "error");

/**
 * Strict read of `.agent/vortex.json` for a rewrite. "missing" only when the path itself does not exist; a
 * link is followed to its real file and a broken link is refused (writing would replace the link). Bytes are
 * read once and decoded as strict UTF-8 (an invalid byte is refused, never turned into U+FFFD and written
 * back). Every error message names the path and a reason only — never any file content (a JSON parser
 * excerpt could carry a token).
 */
function readInstanceConfigStrict(path: string): ConfigRead {
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    if (errCode(e) === "ENOENT") return { state: "missing" };
    throw new Error(`${path} cannot be read (${errCode(e)})`);
  }
  let target = path;
  if (st.isSymbolicLink()) {
    try {
      target = realpathSync(path);
    } catch {
      throw new Error(`${path} is a link whose target cannot be read — fix it by hand first`);
    }
  }
  let bytes: Buffer;
  let mode: number;
  try {
    const tst = statSync(target);
    if (!tst.isFile()) throw new Error("not a file");
    mode = tst.mode & 0o7777;
    bytes = readFileSync(target);
  } catch (e) {
    throw new Error(`${path} cannot be read (${(e as Error).message === "not a file" ? "not a regular file" : errCode(e)})`);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${path} is not valid UTF-8 — fix it by hand first`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(text));
  } catch {
    throw new Error(`${path} is not valid JSON — fix it by hand first`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} does not hold a JSON object — fix it by hand first`);
  }
  return { state: "ok", cfg: parsed as Record<string, unknown>, target, mode, bytes };
}

/** Test seam: the platform branch, the write, close and unlink calls, and a hook just before a cleanup. */
export interface ConfigWriteDeps {
  readonly platform: string;
  readonly writeSync: (fd: number, buf: Buffer, off: number, len: number, pos: number) => number;
  readonly closeSync?: (fd: number) => void;
  readonly unlinkSync?: (p: string) => void;
  readonly beforeCleanup?: (p: string) => void;
  readonly fstatSync?: (fd: number) => { dev: bigint; ino: bigint };
}
const realWriteDeps: ConfigWriteDeps = {
  platform: process.platform,
  writeSync: (fd, buf, off, len, pos) => writeSync(fd, buf, off, len, pos),
};

/** Writes all of `buf` at file offset 0 through `fd` (explicit positions: never depends on the handle's cursor). */
function writeAllAt0(write: ConfigWriteDeps["writeSync"], fd: number, buf: Buffer): void {
  let off = 0;
  while (off < buf.length) off += write(fd, buf, off, buf.length - off, off);
}

/** Identity of a file we created (device and inode as bigints: Windows file ids do not fit a double). */
interface FileId {
  readonly dev: bigint;
  readonly ino: bigint;
}

/**
 * Removes the file WE created at `p`, and only that file: with its identity known, the path is checked first
 * (same device and inode), so a file someone saved there meanwhile (an editor) is left alone. Without an
 * identity (it could not be read right after the exclusive create) the file is removed by name at once: the
 * exclusive create made it ours a moment ago. Returns a note for the error message, or "" when removed.
 */
function removeOwnFile(p: string, id: FileId | null, deps: ConfigWriteDeps): string {
  deps.beforeCleanup?.(p);
  if (!id) return unlinkNote(p, deps);
  let now;
  try {
    now = lstatSync(p, { bigint: true });
  } catch (e) {
    return errCode(e) === "ENOENT" ? "" : `; the file ${p} was left in place (${errCode(e)})`;
  }
  if (now.dev !== id.dev || now.ino !== id.ino) return `; ${p} now holds another file, which was left as it is`;
  return unlinkNote(p, deps);
}
function unlinkNote(p: string, deps: ConfigWriteDeps): string {
  try {
    (deps.unlinkSync ?? unlinkSync)(p);
    return "";
  } catch (u) {
    return errCode(u) === "ENOENT" ? "" : `; the leftover file ${p} could not be removed (${errCode(u)})`;
  }
}

/** A failure with a cleanup note; `code` stays the original error's code. */
function failure(e: unknown, p: string, note: string): Error {
  const err = new Error(`${errCode(e)} at ${p}${note}`);
  (err as NodeJS.ErrnoException).code = errCode(e);
  return err;
}

/**
 * Creates a NEW file at `p` with `buf` (exclusive create: never follows or reuses an existing path or link) and
 * returns its identity, or null when it could not be read. Reading the identity is only for a later cleanup and
 * never stops the write. On any failure, closing included, the file is closed and our own file is removed (see
 * removeOwnFile); a cleanup that cannot be done is named in the error, never swallowed.
 */
function createExclusive(p: string, buf: Buffer, mode: number | undefined, deps: ConfigWriteDeps): FileId | null {
  assertNoEntryAt(p);
  const fd = mode === undefined ? openSync(p, "wx") : openSync(p, "wx", mode);
  let id: FileId | null = null;
  try {
    const st = deps.fstatSync ? deps.fstatSync(fd) : fstatSync(fd, { bigint: true });
    id = { dev: st.dev, ino: st.ino };
  } catch {
    id = null; // cleanup then removes the file by name (it is ours: we just created it exclusively)
  }
  let err: unknown = null;
  try {
    if (mode !== undefined) fchmodSync(fd, mode); // exactly these bits: the umask must not change them
    writeAllAt0(deps.writeSync, fd, buf);
    fsyncSync(fd);
  } catch (e) {
    err = e;
  }
  try {
    (deps.closeSync ?? closeSync)(fd);
  } catch (c) {
    err ??= c;
  }
  if (err !== null) throw failure(err, p, removeOwnFile(p, id, deps));
  return id;
}

/**
 * Read-modify-write of `.agent/vortex.json` that never loses the original. No backup file is written: the
 * original bytes stay in memory.
 *  1. the original bytes are read ONCE (strict UTF-8 + JSON, otherwise refused and the file is untouched);
 *  2. no file yet: the config itself is created exclusively (`wx`); if the write fails, it is removed again
 *     only while the path still holds that very file (an editor's save meanwhile is left alone);
 *  3. Windows: the file is opened ONCE and rewritten in place through that handle, so it keeps its own ACL
 *     (a renamed new file would get the folder's inherited ACL). On a failure the original bytes are written
 *     back through the SAME handle and the file is cut to its original length; the path is never reopened,
 *     so a file that replaced it meanwhile (an editor's save) is not touched;
 *  4. elsewhere: a temp file is created exclusively (random name, same directory, the original permission
 *     bits), flushed and renamed over the real file; on a failure the original was never touched and the temp
 *     file is removed.
 * A cleanup that fails is reported in the error, never swallowed. Errors carry the path and a reason, never
 * file content.
 */
export function rewriteInstanceConfig(
  path: string,
  mutate: (cfg: Record<string, unknown>) => void,
  deps: ConfigWriteDeps = realWriteDeps,
): void {
  const read = readInstanceConfigStrict(path);
  const cfg: Record<string, unknown> = read.state === "ok" ? read.cfg : {};
  mutate(cfg);
  const data = Buffer.from(JSON.stringify(cfg, null, 2) + "\n", "utf8");
  if (read.state === "missing") {
    try {
      createExclusive(path, data, undefined, deps); // a new file: the default mode and the umask, as before
    } catch (e) {
      throw new Error(`${path} could not be created (${(e as Error).message})`);
    }
    return;
  }
  if (deps.platform === "win32") {
    const fd = openSync(read.target, "r+");
    try {
      try {
        writeAllAt0(deps.writeSync, fd, data);
        ftruncateSync(fd, data.length);
        fsyncSync(fd);
      } catch (e) {
        try {
          writeAllAt0(realWriteDeps.writeSync, fd, read.bytes); // the same handle: never the path again
          ftruncateSync(fd, read.bytes.length);
          fsyncSync(fd);
        } catch (r) {
          throw new Error(`${path} could not be written (${errCode(e)}) and the original could not be written back (${errCode(r)}) — check the file by hand`);
        }
        throw new Error(`${path} could not be written (${errCode(e)}); left unchanged`);
      }
    } finally {
      closeSync(fd);
    }
    return;
  }
  const tmp = join(dirname(read.target), `.${basename(read.target)}.tmp-${randomBytes(6).toString("hex")}`);
  try {
    const id = createExclusive(tmp, data, read.mode, deps);
    try {
      renameSync(tmp, read.target);
    } catch (e) {
      throw failure(e, tmp, removeOwnFile(tmp, id, deps));
    }
  } catch (e) {
    throw new Error(`${path} could not be written (${(e as Error).message}); left unchanged`);
  }
}

/** Read-modify-write of `.agent/vortex.json → dashboard` (other keys preserved; see rewriteInstanceConfig). */
function updateDashboardSection(instanceRoot: string, mutate: (dash: Record<string, unknown>) => void): void {
  rewriteInstanceConfig(join(instanceRoot, ".agent", "vortex.json"), (cfg) => {
    const dash = (cfg.dashboard && typeof cfg.dashboard === "object" && !Array.isArray(cfg.dashboard) ? cfg.dashboard : {}) as Record<string, unknown>;
    mutate(dash);
    cfg.dashboard = dash;
  });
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
    // the same strict read as the writer: a broken link, invalid UTF-8 or JSON means "cannot be read" (throws)
    const read = readInstanceConfigStrict(join(instanceRoot, ".agent", "vortex.json"));
    const dash: unknown = read.state === "ok" ? (read.cfg.dashboard ?? {}) : {};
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
  if (action === undefined || action === "list") {
    if (argv.length > (action === undefined ? 0 : 1)) {
      err(`unexpected argument: ${argv[action === undefined ? 0 : 1]} (use: vortex dashboard runtimes)\n`);
      return 1;
    }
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
  // Only `--port N` or `--port=N` (enable only) may follow; anything else is refused, never ignored.
  let port: number | undefined;
  let portRaw: string | undefined;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    let v: string | undefined;
    if (a === "--port") v = argv[++i] ?? "";
    else if (a.startsWith("--port=")) v = a.slice("--port=".length);
    else {
      err(`unexpected argument: ${a} (use: enable <kind> [--port N] | disable <kind>)\n`);
      return 1;
    }
    if (portRaw !== undefined) {
      err("--port given more than once\n");
      return 1;
    }
    portRaw = v;
  }
  if (portRaw !== undefined) {
    if (action !== "enable") {
      err("--port only applies to enable\n");
      return 1;
    }
    const p = /^[0-9]{1,5}$/.test(portRaw) ? validPort(portRaw) : null;
    if (p === null) {
      err(`invalid --port value: ${portRaw === "" ? "(missing)" : portRaw.slice(0, 20)} — expected an integer 1–65535\n`);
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
  if (sub === "feeds") return runFeedsCommand(argv.slice(1), instanceRoot, port, out, err);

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
    err(`unknown dashboard subcommand: ${sub} (use: start | status | stop | enable | disable | feeds)\n`);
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

/**
 * `vortex dashboard feeds approve|revoke <id>`: the logic ships in the packaged dashboard/now-feeds.mjs, shared
 * with the server (one implementation of the snapshot, fingerprint and record rules). `port` is where this
 * instance's dashboard is looked for; the records' lock also names the port of the server that owns them.
 */
async function runFeedsCommand(
  argv: readonly string[],
  instanceRoot: string,
  port: number,
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const dir = resolveDashboardDir();
  if (!dir || !existsSync(join(dir, "now-feeds.mjs"))) {
    err("dashboard files with authenticated source support not found in this @vortex-os/base install\n");
    return 1;
  }
  const mod =(await import(pathToFileURL(join(dir, "now-feeds.mjs")).href)) as {
    runFeedsCli(
      argv: readonly string[],
      opts: { instanceRoot: string; port: number; out: (s: string) => void; err: (s: string) => void },
    ): Promise<number>;
  };
  return mod.runFeedsCli(argv, { instanceRoot, port, out, err });
}
