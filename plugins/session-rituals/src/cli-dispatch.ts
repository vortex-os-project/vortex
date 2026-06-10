// Canonical CLI dispatch for the `vortex` headless runner — the single source
// of truth shared by every `bin/vortex` entry point (the plugin's own
// `scripts/vortex-cli.mjs` and `@vortex-os/base`'s `bin/vortex.mjs`). Keeping
// the dispatch here, inside the bundled library, means base's bin is a thin
// wrapper and there is exactly one place that knows how to:
//   - build the ritual registry (lazily lighting up `/recall` only when the
//     optional `@vortex-os/memory-extended` add-on is installed),
//   - run a slash command and print its JSON result,
//   - run the `session-start` / `session-end` ritual subcommands,
//   - print `--list` / `--help`.
//
// The agent-mediated integration layer for Claude Code (and any agent host):
// a `.claude/commands/*.md` prompt tells the agent to run a subcommand here,
// then the agent presents/judges the JSON result. This keeps the *judgment*
// with the agent (no API key, no programmatic LLM invoker) while the
// deterministic work — search, read, synthesize from existing records — runs
// here over the @vortex-os libraries.
//
// Result JSON / reports go to stdout; diagnostics and errors go to stderr.

import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  readFileSync,
  mkdirSync,
  openSync,
  writeSync,
  closeSync,
  linkSync,
  rmSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  makeContext,
  loadVortexConfig,
  resolveEnvironment,
  type ModuleContext,
  type VortexConfig,
} from "@vortex-os/core";
import {
  runSlash,
  runSlashArgv,
  CommandNotFoundError,
  type CommandRegistry,
} from "@vortex-os/slash-commands";
import { createRitualRegistry } from "./registry.js";
import { pruneHandoffs } from "./handoff.js";
import { resolveTemplatesDir } from "./commands/vortex.js";
import { autoReindexMemory } from "./commands/reindex.js";
import { frameworkBookkeepingPrefix, runTemplatesUpdate } from "./update.js";
import { checkBaseUpdate, readInstalledBaseVersion } from "./update-check.js";
import {
  isInstanceRoot,
  readGlobalInstancePointer,
  inspectGlobalSetup,
} from "./global-setup.js";
import {
  collectSessionStartReport,
  renderSessionStartReport,
  detectWorklogGaps,
  countUncommitted,
  gapWindowSinceArg,
} from "./session-start-report.js";
import {
  runCurateAccept,
  runCurateCandidates,
  runCurateDecline,
  runCuratePreview,
  type CuratePayload,
} from "./curate-cli.js";

/**
 * Subcommands of the `/vortex` root command that are exposed as top-level CLI
 * shortcuts: `npx vortex init` dispatches `/vortex init`. Keeps the documented
 * `npx vortex init` / `status` / `doctor` working without the user typing the
 * `vortex vortex` double word.
 */
const VORTEX_SUBCOMMANDS = ["init", "status", "import", "doctor", "update", "sync", "global-setup"] as const;

export interface CliIo {
  /** Write a chunk to stdout. Default: `process.stdout.write`. */
  readonly stdout?: (s: string) => void;
  /** Write a chunk to stderr. Default: `process.stderr.write`. */
  readonly stderr?: (s: string) => void;
}

/**
 * Build the ritual registry, lighting up `/recall` ONLY when the optional
 * `@vortex-os/memory-extended` add-on is installed alongside base.
 *
 * Base ships without the add-on (it is `external` in the tsup bundle), so this
 * probe is a real `await import` that throws `ERR_MODULE_NOT_FOUND` on a lean
 * install — caught here so the CLI runs with base alone and never throws on
 * startup. When the add-on IS present, its local embedder wires up `/recall`.
 * `curate` is intentionally NOT wired here — it is agent-mediated.
 */
export async function buildRegistry(): Promise<CommandRegistry> {
  try {
    const { vector } = await import("@vortex-os/memory-extended");
    return createRitualRegistry({ recall: { embed: vector.createLocalEmbedder() } });
  } catch {
    // Add-on absent (lean base install) — recall stays off; everything else works.
    return createRitualRegistry();
  }
}

/**
 * Resolve the repo root every entry point should use. Precedence:
 *   1. `VORTEX_REPO_ROOT` env — explicit override always wins.
 *   2. cwd, if cwd is itself an initialized instance — running inside an instance
 *      uses that instance (so multiple instances on one machine still work).
 *   3. the global pointer (`~/.claude/vortex-global.json`), set by
 *      `vortex global-setup` — so commands run from any other folder record to
 *      the one central instance.
 *   4. cwd — the original fallback.
 * Until global-setup runs (no pointer), this is identical to the old behavior:
 * env override, else cwd.
 */
export function resolveRepoRoot(): string {
  const override = process.env.VORTEX_REPO_ROOT?.trim();
  if (override) return override;
  const cwd = process.cwd();
  if (isInstanceRoot(cwd)) return cwd;
  const pointer = readGlobalInstancePointer();
  if (pointer) return pointer;
  return cwd;
}

/**
 * Wrap a shell-supplied argv token that contains whitespace in quotes, so the
 * value stays visible as a single quoted span in the reassembled command string.
 * Used only by `argvToSlash` for the non-`/vortex` commands; `/vortex` threads
 * its tokens directly (see `runVortexCli`) and never round-trips through here.
 * Note: the non-`/vortex` runner splits on whitespace only (it is not
 * quote-aware), so this is best-effort preservation of the pre-existing
 * behavior, not a guarantee of perfect token reunification.
 */
function requote(token: string): string {
  if (!/\s/.test(token)) return token;
  if (token.includes('"') && !token.includes("'")) return `'${token}'`;
  return `"${token.replace(/"/g, '')}"`;
}

/**
 * Reassemble shell-split argv into the `/`-command string `runSlash` expects,
 * for every command EXCEPT `/vortex`. Whitespace-containing values are wrapped by
 * `requote` so they stay visible as a quoted span, and empty tokens are dropped.
 * `runSlash` then splits this on whitespace only (it is NOT quote-aware), so this
 * path preserves the long-standing behavior of those commands rather than
 * guaranteeing perfect token reunification.
 *
 * `/vortex` deliberately bypasses this: the CLI threads its tokens straight to
 * the handler (`runSlashArgv` in runVortexCli), which is what fixes the
 * quoted/empty-value boundary bug — no lossy join-then-resplit round-trip.
 */
export function argvToSlash(argv: readonly string[]): string {
  const name = argv[0] ?? "";
  const body = argv.slice(1).map(requote).join(" ");
  return `/${name} ${body}`.trim();
}

/**
 * Read a curate proposal payload from CLI args. Three sources, in order:
 *   --payload <json>        — inline JSON string (one shell token)
 *   --payload-file <path>   — JSON file (robust for large bodies)
 *   stdin                   — JSON piped in (fd 0), the heredoc-friendly path
 * Throws a clear Error if no source yields parseable JSON, so the caller's
 * try/catch reports `[vortex] error: ...` rather than a raw JSON.parse stack.
 */
function readCuratePayload(args: readonly string[]): CuratePayload {
  let raw: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === "--payload" && i + 1 < args.length) {
      raw = args[++i]!;
      break;
    }
    if (t === "--payload-file" && i + 1 < args.length) {
      raw = readFileSync(args[++i]!, "utf8");
      break;
    }
  }
  if (raw === null) {
    // No inline/file payload — read stdin. Synchronous read of fd 0 keeps the
    // dispatch flat; an empty stdin yields a clear error below.
    try {
      raw = readFileSync(0, "utf8");
    } catch {
      raw = "";
    }
  }
  if (!raw || raw.trim().length === 0) {
    throw new Error(
      "curate proposal payload required — pass --payload '<json>', --payload-file <path>, or pipe JSON on stdin.",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`curate payload is not valid JSON: ${(e as Error).message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("curate payload must be a JSON object.");
  }
  return parsed as CuratePayload;
}

/**
 * Run the `vortex` CLI for the given argv (already sliced past `node script`).
 * Returns the process exit code (0 success, 1 on error) instead of calling
 * `process.exit`, so callers/tests stay in control.
 */
export async function runVortexCli(argv: readonly string[], io?: CliIo): Promise<number> {
  const out = io?.stdout ?? ((s: string) => process.stdout.write(s));
  const err = io?.stderr ?? ((s: string) => process.stderr.write(s));

  try {
    // `vortex statusline [lite|install]` — the Claude Code statusLine renderer
    // (and its settings wiring). Hot path: Claude Code re-runs this on every
    // statusline refresh, so it dispatches FIRST — before the repo-root
    // resolver and the registry/embedder probe — and the module loads lazily.
    if (argv[0] === "statusline") {
      const { runStatuslineCli } = await import("./statusline.js");
      // `install` targets the CURRENT project (env override honored) — NOT the
      // global-pointer instance resolveRepoRoot() may select: a status bar
      // belongs to the folder you run the command in.
      const statuslineRoot = process.env.VORTEX_REPO_ROOT?.trim() || process.cwd();
      return runStatuslineCli(argv.slice(1), statuslineRoot, out, err);
    }

    // `vortex guard write` — the PreToolUse hook body (deny literal control
    // bytes in to-be-written text). Hot path like statusline: fires on every
    // file-writing tool call, so it dispatches before the repo-root resolver
    // and the registry probe; the module loads lazily and always exits 0.
    if (argv[0] === "guard") {
      const { runGuardCli } = await import("./guard.js");
      return runGuardCli(argv.slice(1), out, err);
    }

    const repoRoot = resolveRepoRoot();

    // `vortex failure record|list` — the failure ledger (`data/_failures/`),
    // the evidence store of the self-improvement loop (see failures.ts).
    // Deterministic, no LLM, no registry; results are JSON on stdout. The
    // ledger roots at the NEAREST instance above cwd (same upward marker walk
    // as the guard — an agent may run this from a subfolder), falling back to
    // the normal resolver (global pointer et al.) so it also works from any
    // folder `global-setup` covers.
    if (argv[0] === "failure") {
      const { runFailureCli } = await import("./failures.js");
      const { resolveInstanceRoot } = await import("./guard.js");
      const root = resolveInstanceRoot(process.cwd()) ?? repoRoot;
      const ctx = makeContext(root);
      return runFailureCli(argv.slice(1), ctx.dataDir, out, err);
    }

    // Ritual subcommands that run a hook-style report rather than a slash
    // command. These do NOT need the registry/embedder, so probe is skipped.
    if (argv[0] === "session-start") {
      await runSessionStart(repoRoot, out);
      return 0;
    }
    if (argv[0] === "session-end") {
      await runSessionEnd(repoRoot, out);
      return 0;
    }

    // `vortex check-updates` — on-demand network check for a newer
    // @vortex-os/base (the agent's re-check after "not now", and the post-
    // install confirmation). Read-only, no registry/embedder needed; forces the
    // check on regardless of `updates.check` since the user invoked it. Result
    // JSON to stdout; the apply path stays the consent-gated agent + `vortex
    // update`. Offline/failure → latest:null / newer:false (never throws).
    if (argv[0] === "check-updates") {
      const result = checkBaseUpdate(makeContext(repoRoot));
      out(JSON.stringify(result, null, 2) + "\n");
      return 0;
    }

    // `vortex vectorize` — build/refresh the semantic-recall index, downloading
    // the embedding model on first run. Doubles as the background worker that
    // session start spawns to set recall up the first time the add-on is present
    // (see `runSessionStart`). No registry/embedder probe needed.
    if (argv[0] === "vectorize") {
      await runVectorizeSetup(repoRoot, out, err);
      return 0;
    }

    // Curate value-loop subcommands — deterministic, no LLM, no registry.
    // The agent makes the judgment; these do the safe filesystem work. Result
    // JSON to stdout. curate-candidates lists existing docs to choose among;
    // the rest take a serializable proposal payload (--payload <json> or stdin)
    // and validate/preview/write/decline it.
    if (argv[0] === "curate-candidates") {
      const result = await runCurateCandidates(repoRoot);
      out(JSON.stringify(result, null, 2) + "\n");
      return 0;
    }
    if (
      argv[0] === "curate-preview" ||
      argv[0] === "curate-accept" ||
      argv[0] === "curate-decline"
    ) {
      const payload = readCuratePayload(argv.slice(1));
      const result =
        argv[0] === "curate-preview"
          ? await runCuratePreview(repoRoot, payload)
          : argv[0] === "curate-accept"
            ? await runCurateAccept(repoRoot, payload)
            : await runCurateDecline(repoRoot, payload);
      out(JSON.stringify(result, null, 2) + "\n");
      return 0;
    }

    const registry = await buildRegistry();

    if (argv.length === 0 || argv[0] === "--list" || argv[0] === "--help") {
      const names = registry
        .list()
        .map((c) => `  ${c.name}  —  ${c.description}`)
        .join("\n");
      err(
        `vortex — headless ritual runner\n\nCommands:\n${names}\n` +
          `  session-start  —  emit the start-of-session boot report (git pull + data counts + catch-up)\n` +
          `  session-end    —  no-op (kept for hook compatibility; worklog gap handling is at session-start)\n` +
          `  check-updates  —  check the npm registry for a newer @vortex-os/base (read-only; prints the exact update command)\n` +
          `  statusline     —  render the Claude Code status bar from stdin JSON (\`lite\` for 1-line; \`install [--lite]\` wires .claude/settings.json)\n` +
          `  failure        —  failure ledger (\`record\` an occurrence by recurrence key / \`list\` open groups with their escalation stage)\n` +
          `  guard          —  deterministic write-time guards (\`write\` = PreToolUse hook body; wired by \`vortex init\`)\n\n` +
          `Instance shortcuts (also available as \`/vortex <sub>\`):\n` +
          `  init   —  first-time setup: routers + data/ + hooks + slash-commands\n` +
          `  status —  instance state report\n` +
          `  import —  bring an existing notes folder into data/\n` +
          `  doctor —  health diagnosis\n` +
          `  update —  refresh framework templates from the installed package (hash-guarded; --dry-run to preview; --adopt <path> to re-adopt a file you edited)\n\n` +
          `Usage: vortex <command> [args...]\n`,
      );
      return 0;
    }

    // `vortex init|status|import|doctor|update|sync` are shortcuts for the
    // `/vortex` root command's subcommands — so `npx vortex init` works as
    // documented, not just `npx vortex vortex init`. Anything else dispatches as
    // the slash command of the same name (e.g. `vortex agenda` → `/agenda`).
    const name = argv[0]!;
    const isVortexSub = (VORTEX_SUBCOMMANDS as readonly string[]).includes(name);
    const context = makeContext(repoRoot);

    if (isVortexSub || name === "vortex") {
      // Both forms target `/vortex`. Thread the already-split tokens straight to
      // the handler rather than rebuilding a string the runner would re-split —
      // that round-trip is lossy (a quoted/empty value can shift later token
      // boundaries and swallow a following flag like `--force`). The shorthand
      // keeps the full argv (argv[0] is the subcommand); the explicit
      // `vortex vortex …` form drops the leading `vortex` word.
      const subArgv = isVortexSub ? argv : argv.slice(1);
      const result = await runSlashArgv("vortex", subArgv, { registry, context });
      out(JSON.stringify(result, null, 2) + "\n");
      return 0;
    }

    // Every other command goes through the whitespace-split runner; they don't
    // re-tokenize, so `argvToSlash` re-quotes spaced values and drops empties.
    const result = await runSlash(argvToSlash(argv), { registry, context });
    out(JSON.stringify(result, null, 2) + "\n");
    return 0;
  } catch (e) {
    if (e instanceof CommandNotFoundError) {
      err(
        `[vortex] unknown command: ${e.message}\nRun \`vortex --list\` to see available commands.\n`,
      );
    } else {
      err(`[vortex] error: ${(e as Error)?.message ?? e}\n`);
    }
    return 1;
  }
}

// ---------------------------------------------------------------------------
// Auto-vectorize (recall setup) — first-time, non-blocking, opt-out-able.
// ---------------------------------------------------------------------------

/** What session start should do about vectorization. See {@link decideVectorizeAction}. */
export type VectorizeAction = "inline" | "spawn-setup" | "none";

/**
 * Decide what session start does about vectorization. Pure (no fs / network /
 * child process) so the gate logic is unit-testable in isolation:
 *  - `vectorize` off                  → `"none"`.
 *  - the recall index already exists  → `"inline"` (incremental, cache-only,
 *    fast; folds new sessions/memories in without a download).
 *  - index missing, but the add-on is present, auto-download is allowed, and no
 *    setup is already running → `"spawn-setup"` (detached first-time build +
 *    model download — installing the add-on is the opt-in).
 *  - anything else (no add-on, auto-download off, setup in progress) → `"none"`.
 */
export function decideVectorizeAction(flags: {
  readonly vectorizeOn: boolean;
  readonly dbExists: boolean;
  readonly autoDownloadOn: boolean;
  readonly addonPresent: boolean;
  readonly setupInProgress: boolean;
}): VectorizeAction {
  if (!flags.vectorizeOn) return "none";
  if (flags.dbExists) return "inline";
  if (flags.autoDownloadOn && flags.addonPresent && !flags.setupInProgress) {
    return "spawn-setup";
  }
  return "none";
}

/** Off-values for the `VORTEX_VECTORIZE_AUTO_DOWNLOAD` env override. */
const VECTORIZE_AUTODOWNLOAD_OFF = new Set(["0", "false", "off", "no"]);

/**
 * Whether the first-time model auto-download is enabled, combining the config
 * flag with an env override. The env var lets CI / metered shells force it off
 * without editing `vortex.json` (`VORTEX_VECTORIZE_AUTO_DOWNLOAD=0`).
 */
function vectorizeAutoDownloadEnabled(config: VortexConfig): boolean {
  if (!config.autoRecord.vectorizeAutoDownload) return false;
  const env = process.env.VORTEX_VECTORIZE_AUTO_DOWNLOAD;
  if (env !== undefined && VECTORIZE_AUTODOWNLOAD_OFF.has(env.trim().toLowerCase())) {
    return false;
  }
  return true;
}

/** Resolve-only presence check for the optional add-on; never imports it (no heavy deps pulled). */
function memoryExtendedPresent(): boolean {
  try {
    createRequire(import.meta.url).resolve("@vortex-os/memory-extended");
    return true;
  } catch {
    return false;
  }
}

/**
 * A setup whose lock is older than this is treated as a crashed worker and the
 * lock reclaimed. Generous on purpose: a first-time build over a large backlog
 * can legitimately take a while, and reclaiming too eagerly would let two builds
 * run at once.
 */
const VECTORIZE_LOCK_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

function vectorizeLockPath(ctx: ModuleContext): string {
  return join(ctx.dataDir, "_indexes", ".vectorize.lock");
}

/**
 * Cheap "is a setup already running?" check for the session-start gate — only an
 * optimization to avoid spawning duplicate workers. NOT the correctness guard:
 * the worker itself acquires an atomic lock (see {@link runVectorizeSetup}).
 */
function vectorizeSetupInProgress(ctx: ModuleContext): boolean {
  const lock = vectorizeLockPath(ctx);
  try {
    if (!existsSync(lock)) return false;
    return Date.now() - statSync(lock).mtimeMs < VECTORIZE_LOCK_TTL_MS;
  } catch {
    return false;
  }
}

/**
 * Launch the first-time recall setup in the background and return immediately.
 * Re-runs the SAME node + bin entry with the `vectorize` subcommand (never
 * `npx`, which could drift PATH / package resolution). Detached + `unref()` so
 * it outlives this short-lived session-start process; `stdio: "ignore"` so it
 * holds no pipes open; `windowsHide` so no console window flashes on Windows.
 */
function spawnVectorizeSetup(repoRoot: string): void {
  const child = spawn(process.execPath, [process.argv[1] ?? "", "vectorize"], {
    cwd: repoRoot,
    env: { ...process.env, VORTEX_REPO_ROOT: repoRoot },
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  // Swallow a spawn failure (e.g. ENOENT) so it never throws an unhandled
  // 'error' event; the next session simply retries, or a manual `vortex
  // vectorize` works.
  child.on("error", () => {});
  child.unref();
}

/**
 * `vortex vectorize` — build the recall index, downloading the embedding model
 * if it is not cached. Safe to run concurrently with session starts:
 *   1. re-check the final index is absent (else exit — already set up);
 *   2. acquire an ATOMIC lock (`open … "wx"`; reclaim only a stale one) so two
 *      near-simultaneous runs can never both build;
 *   3. build into a temp db, then PUBLISH with an atomic, no-clobber hard link
 *      (`linkSync`) — so the inline path never observes a half-built index and a
 *      db a concurrent `/recall` published is never overwritten;
 *   4. on any failure, delete the temp db and leave the final index absent so
 *      the next session retries cleanly.
 */
async function runVectorizeSetup(
  repoRoot: string,
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<void> {
  const ctx = makeContext(repoRoot);
  const indexDir = join(ctx.dataDir, "_indexes");
  const finalDb = join(indexDir, "memory.sqlite");

  if (existsSync(finalDb)) {
    out("recall index already present — nothing to do\n");
    return;
  }
  mkdirSync(indexDir, { recursive: true });

  // Acquire an ATOMIC lock. The lock FILE's existence is the cross-process gate
  // (`open … "wx"` fails if it already exists); a unique token written into it
  // proves OWNERSHIP, so a worker whose stale lock was reclaimed never deletes a
  // newer worker's lock.
  const lockPath = vectorizeLockPath(ctx);
  const token = `${process.pid}-${process.hrtime.bigint()}`;
  let lockFd: number;
  try {
    lockFd = openSync(lockPath, "wx");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    let stale = true;
    try {
      stale = Date.now() - statSync(lockPath).mtimeMs >= VECTORIZE_LOCK_TTL_MS;
    } catch {
      stale = true; // unreadable lock → treat as stale
    }
    if (!stale) {
      out("another recall setup is already in progress — skipping\n");
      return;
    }
    rmSync(lockPath, { force: true });
    try {
      lockFd = openSync(lockPath, "wx");
    } catch {
      out("another recall setup just started — skipping\n"); // lost the reclaim race
      return;
    }
  }

  const tmpDb = join(indexDir, `memory.sqlite.building-${process.pid}`);
  const tmpSidecars = [tmpDb + "-wal", tmpDb + "-shm", tmpDb + "-journal"];
  const cleanTmp = (): void => {
    rmSync(tmpDb, { force: true });
    for (const s of tmpSidecars) rmSync(s, { force: true });
  };
  // Release OUR lock on every exit. We own it (we created the file). Delete it
  // when it still carries our token. An EMPTY lock is ours to clean ONLY if our
  // OWN token write failed (`!tokenWritten`): if we DID write our token, an empty
  // file means a newer worker just reclaimed a stale lock and hasn't written its
  // token yet — never ours to delete. A DIFFERENT token is likewise not ours.
  let tokenWritten = false;
  const releaseLock = (): void => {
    try {
      const cur = existsSync(lockPath) ? readFileSync(lockPath, "utf8").trim() : "";
      if (cur === token || (cur === "" && !tokenWritten)) rmSync(lockPath, { force: true });
    } catch {
      /* best effort — a stuck lock is reclaimed after the TTL */
    }
  };

  // From here we hold the lock; the try/finally guarantees it is always released.
  try {
    try {
      writeSync(lockFd, token + "\n");
      tokenWritten = true;
    } finally {
      closeSync(lockFd); // close so the lock file can be deleted later (Windows)
    }

    // Re-check under the lock: a concurrent `/recall` may have just built it.
    if (existsSync(finalDb)) {
      out("recall index already present — nothing to do\n");
      return;
    }
    cleanTmp(); // clear leftovers from a previous crashed attempt
    const { vectorizeIndex } = await import("./vectorize.js");
    const result = await vectorizeIndex(ctx, { dbPath: tmpDb, allowDownload: true });

    // Consolidate: checkpoint the WAL into the main file and switch the temp db
    // to a rollback journal, so there are NO -wal/-shm sidecars to carry across
    // the publish (memory-extended forces WAL; this undoes it for a clean,
    // single-file publish). better-sqlite3 is present whenever the add-on is; a
    // runtime-resolved specifier keeps it off the build's type graph.
    const sqliteSpecifier = "better-sqlite3";
    const mod = (await import(sqliteSpecifier)) as {
      default: new (p: string) => { pragma(s: string): unknown; close(): void };
    };
    const db = new mod.default(tmpDb);
    try {
      db.pragma("wal_checkpoint(TRUNCATE)");
      db.pragma("journal_mode = DELETE");
    } finally {
      db.close();
    }
    if (existsSync(tmpDb + "-wal")) {
      throw new Error("temp index retained a WAL sidecar after consolidation; refusing to publish");
    }

    // Atomic, no-clobber publish: `linkSync` fails with EEXIST if finalDb already
    // exists (e.g. a concurrent `/recall` just built it), so we NEVER overwrite a
    // db someone else published — there is no check-then-write window. On success
    // finalDb is a hard link to the finished temp data; drop the temp name. We
    // deliberately do NOT touch finalDb's sidecars: when finalDb is absent any
    // are harmless orphans, and deleting them after publish could race a
    // `/recall` that just opened finalDb. The published db is in rollback-journal
    // mode, so it needs no sidecars of its own.
    try {
      linkSync(tmpDb, finalDb);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") {
        cleanTmp();
        out("recall index already present — nothing to do\n");
        return;
      }
      throw e;
    }
    rmSync(tmpDb, { force: true }); // remove the temp name; finalDb (the link) stays
    out(
      `recall index built — semantic search ready ` +
        `(memories: ${result.memories}, conversation chunks: ${result.sessionChunks})\n`,
    );
  } catch (e) {
    cleanTmp(); // leave finalDb absent → next session retries
    err(`[vortex] recall setup failed (will retry next session): ${(e as Error)?.message ?? e}\n`);
  } finally {
    releaseLock();
  }
}

/**
 * `vortex session-start` — the read-only start-of-session boot report. Mirrors
 * the `SessionStart` hook (`scripts/session-start-hook.mjs`): honor
 * `autoRecord.sessionStart`, resolve an environment label, fast-forward pull
 * when a remote exists (conflicts reported, never resolved; push never run),
 * detect days with commits but no worklog, fold transcripts into the archive
 * (catch-up, when the add-on is present), and render the report to stdout.
 */
async function runSessionStart(repoRoot: string, out: (s: string) => void): Promise<void> {
  const ctx = makeContext(repoRoot);
  const config = loadVortexConfig(ctx);
  if (!config.autoRecord.sessionStart) return; // disabled via vortex.json

  const environment = resolveSessionEnvironment(ctx, config);

  // Fast-forward pull when a remote exists. Conflicts reported, never resolved.
  let git: { ran: boolean; summary: string; conflict: boolean } | null = null;
  try {
    const remotes = gitOut(repoRoot, ["remote"]).trim();
    if (remotes) {
      try {
        const pulled = gitOut(repoRoot, ["pull", "--ff-only"]);
        const lastLine = pulled.trim().split(/\r?\n/).pop() || "up to date";
        git = { ran: true, summary: lastLine, conflict: false };
      } catch {
        git = {
          ran: true,
          summary: "fast-forward pull failed (diverged or dirty tree)",
          conflict: true,
        };
      }
    }
  } catch {
    // not a git repo — skip silently
  }

  // Tier-1 carryover signals (cheap, git-only): work left over from a prior
  // session — surfaced in the report below. (Tier 2 is the `/resume` skill; see
  // decision-log 2026-06-04-session-recovery-two-tier.) Framework bookkeeping
  // (the ownership manifest under `data/.vortex/`) is auto-maintained plumbing,
  // not the user's WIP, so it is excluded from the carryover count.
  const bookkeepingPrefix = frameworkBookkeepingPrefix(ctx);
  const carryover = collectCarryover(repoRoot, (p) => p.startsWith(bookkeepingPrefix));

  // Auto-reindex the on-demand memory index when stale (mechanical, idempotent;
  // gated by autoRecord.reindex). Runs AFTER pull (a freshly-pulled memory gets
  // indexed) and BEFORE collecting the report (staleness is computed during
  // collection, so the report reflects the fresh index). Skipped when the pull
  // diverged — never write into a tree the user must reconcile first.
  if (config.autoRecord.reindex && !git?.conflict) {
    await autoReindexMemory(ctx);
  }

  const report = await collectSessionStartReport(ctx, { environment });

  // Backfill detection: days with commits but no worklog (git-based; no LLM) —
  // the agent reconstructs those worklogs (AI-RULES.md "Default behaviors").
  // Gated on worklog + backfill being on, and on a clean pull (don't surface a
  // backfill target while the tree is diverged; the same day may already be
  // logged on the unmerged side).
  let missingWorklogDays: string[] = [];
  if (config.autoRecord.worklog && config.autoRecord.backfill && !git?.conflict) {
    try {
      const log = gitOut(repoRoot, ["log", `--since=${gapWindowSinceArg()}`, "--pretty=%cd", "--date=short"]);
      const commitDays = log.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      missingWorklogDays = detectWorklogGaps(commitDays, report.recentWorklogDates);
    } catch {
      // no git / no history — skip gap detection
    }
  }

  // Catch-up: fold not-yet-archived transcripts into the local search archive.
  // Best-effort and lazily loaded — a lean base install (no memory-extended)
  // simply skips it.
  let catchUp: { ingestedLocal: number; indexedPulled: number; errors: number } | null = null;
  if (config.autoRecord.archive) {
    try {
      const { catchUpSessions } = await import("./catch-up.js");
      catchUp = await catchUpSessions(ctx);
    } catch {
      // archive backend unavailable (add-on absent or sqlite not built) — skip
    }
  }

  // Hand-off tidy: sweep hand-offs older than the retention window into
  // `_handoff/_archive/` (deterministic, age-based — git keeps the history, so
  // this is a working-tree tidy, not a destructive delete). Best-effort; a
  // failure here must never break session start.
  let handoffPrune: { archived: number } | null = null;
  if (config.autoRecord.handoff) {
    try {
      handoffPrune = await pruneHandoffs(ctx.dataDir, {
        now: new Date(),
        retentionDays: config.autoRecord.handoffRetentionDays,
      });
    } catch {
      // best-effort tidy — ignore
    }
  }

  // Auto-vectorize so semantic recall (and the ambient "did we discuss this?"
  // path) stays current:
  //  - index already built → fold the new sessions/memories in INLINE (cache
  //    only, fast, no download).
  //  - index not built yet but the add-on is installed and auto-download is on →
  //    installing the add-on is the opt-in, so kick off a DETACHED background
  //    worker that downloads the model (~470 MB, once) and builds the index. It
  //    never blocks session start; recall is ready from the next session.
  //  - otherwise (no add-on, or auto-download off) → nothing; a manual
  //    `vortex vectorize` / `/recall` still sets it up.
  let vectorized: { memories: number; sessionChunks: number } | null = null;
  let vectorizeSetupStarted = false;
  if (config.autoRecord.vectorize) {
    const dbExists = existsSync(join(ctx.dataDir, "_indexes", "memory.sqlite"));
    const action = decideVectorizeAction({
      vectorizeOn: true,
      dbExists,
      autoDownloadOn: vectorizeAutoDownloadEnabled(config),
      // Only pay the resolve check when we might spawn (db missing).
      addonPresent: dbExists ? true : memoryExtendedPresent(),
      setupInProgress: vectorizeSetupInProgress(ctx),
    });
    if (action === "inline") {
      try {
        const { vectorizeIndex } = await import("./vectorize.js");
        vectorized = await vectorizeIndex(ctx);
      } catch {
        // model/add-on/index unavailable — skip; an explicit /recall will rebuild
      }
    } else if (action === "spawn-setup") {
      try {
        spawnVectorizeSetup(repoRoot);
        vectorizeSetupStarted = true;
      } catch {
        // spawn failed — best effort; a manual `vortex vectorize` still works
      }
    }
  }

  // Failure-ledger recurrence warnings (gated by autoRecord.failures): read
  // `data/_failures/` and surface keys at 2+ open occurrences with their
  // escalation-ladder stage. Read-only and best-effort — a ledger problem must
  // never break session start.
  let failures: import("./failures.js").FailureReportSlice | null = null;
  if (config.autoRecord.failures) {
    try {
      const { scanFailures, failureReportSlice } = await import("./failures.js");
      const slice = failureReportSlice(await scanFailures(ctx.dataDir));
      if (slice.warnings.length > 0) failures = slice;
    } catch {
      // best-effort — skip the section
    }
  }

  // Update lifecycle — signal 1 (local, no network): are there framework
  // template updates the installed package has but this instance hasn't applied
  // yet? A dry-run of the templates update is a cheap local hash compare; shown
  // once per session so an available `vortex update` is never silently missed.
  let templateUpdate: { pending: number; conflicts: number; toVersion?: string } | null = null;
  try {
    const td = resolveTemplatesDir();
    if (td) {
      const dry = await runTemplatesUpdate(ctx, td, { dryRun: true });
      if (dry.status !== "no-manifest" && dry.status !== "no-templates") {
        const pending = dry.summary.replaced + dry.summary.restored + dry.summary.installed;
        if (pending > 0 || dry.summary.conflicts > 0) {
          templateUpdate = { pending, conflicts: dry.summary.conflicts, toVersion: dry.toVersion };
        }
      }
    }
  } catch {
    // best-effort — a check failure must never block the session report
  }

  // Update lifecycle — signal 2 (network): once per session (this hook fires
  // once per session), check the npm registry for a newer @vortex-os/base. On
  // by default; `updates.check: "off"` disables it with zero network contact.
  // Offline/failure → silent (checkBaseUpdate never throws and returns
  // newer:false, which the renderer skips).
  let updateCheck: ReturnType<typeof checkBaseUpdate> | null = null;
  if (config.updates.check !== "off") {
    try {
      updateCheck = checkBaseUpdate(ctx);
    } catch {
      // never block the session report on an update check
    }
  }

  // Global-usage offer (existing-user path): if this machine has not enabled
  // "VortEX from any folder" and the user has not declined, offer it once per
  // session. Reads the global ~/.claude state; never blocks the report.
  let globalSetupOffer = false;
  try {
    const gs = inspectGlobalSetup(undefined, repoRoot);
    globalSetupOffer = !gs.done && !gs.declined;
  } catch {
    // never block the session report on the global-setup probe
  }

  // Installed framework version — local, network-free; always shown in the report.
  const baseVersion = readInstalledBaseVersion();

  out(
    renderSessionStartReport(report, {
      git,
      baseVersion,
      missingWorklogDays,
      catchUp: catchUp ?? undefined,
      vectorized: vectorized ?? undefined,
      vectorizeSetup: vectorizeSetupStarted || undefined,
      templateUpdate: templateUpdate ?? undefined,
      updateCheck: updateCheck ?? undefined,
      globalSetupOffer: globalSetupOffer || undefined,
      carryover: carryover ?? undefined,
      handoffPrune: handoffPrune ?? undefined,
      failures: failures ?? undefined,
    }),
  );
}

/**
 * `vortex session-end` — intentionally a no-op. The worklog "net" used to drop
 * an empty placeholder worklog here, but an empty stub backfires: it is still a
 * worklog file *by date*, so SessionStart's git-based backfill detection
 * (`detectWorklogGaps`, which keys off worklog dates) treats the day as logged
 * and never surfaces it — the stub masks the very gap it was meant to flag, and
 * leaves empty files to clean up. The net now lives solely at SessionStart (see
 * `runSessionStart` / `detectWorklogGaps`); the in-session agent remains the
 * primary path for the rich worklog. Kept as a resolvable command (rather than
 * removed) so existing instances' `SessionEnd` wiring still succeeds.
 */
async function runSessionEnd(_repoRoot: string, _out: (s: string) => void): Promise<void> {
  // no-op — worklog gap handling moved entirely to SessionStart (no empty stubs).
}

/**
 * Run a git command, returning its stdout. git's own stderr is suppressed
 * (`stdio[2] = "ignore"`) so the common non-git instance — `npm i` in a plain
 * folder — does not leak `fatal: not a git repository` to the session report;
 * the surrounding `try/catch` already treats a non-zero exit as "no git".
 */
function gitOut(cwd: string, gitArgs: readonly string[]): string {
  return execFileSync("git", [...gitArgs], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

/**
 * Detect an interrupted git operation — a near-certain crashed-session signal:
 * a merge / rebase / cherry-pick / revert / bisect left mid-flight, or a stray
 * index lock. Uses `git rev-parse --git-path` so the marker resolves correctly
 * even when `.git` is a FILE (a linked worktree or submodule), not a directory.
 * Returns the FIRST matching marker name, or null when the tree is clean / not a
 * git repo. Exported for tests. (Tier-1 carryover; decision-log 2026-06-04.)
 */
export function detectInterruptedGitOp(repoRoot: string): string | null {
  const markers = [
    "MERGE_HEAD",
    "rebase-merge",
    "rebase-apply",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "index.lock",
  ];
  try {
    const args = ["rev-parse", ...markers.flatMap((m) => ["--git-path", m])];
    const resolved = gitOut(repoRoot, args).split(/\r?\n/).map((s) => s.trim());
    for (let i = 0; i < markers.length; i++) {
      const p = resolved[i];
      if (p && existsSync(isAbsolute(p) ? p : join(repoRoot, p))) return markers[i]!;
    }
  } catch {
    // not a git repo / git error — no signal
  }
  return null;
}

/**
 * Assemble the Tier-1 carryover signal for the session-start report. The
 * interrupted-op check and the uncommitted count are computed INDEPENDENTLY: a
 * held/stale `index.lock` can make `git status` fail, and that must NOT suppress
 * the interrupted-op signal — the very case we most want to surface. Returns
 * null when there is nothing to report (clean tree / not a git repo). Exported
 * for tests. (decision-log 2026-06-04-session-recovery-two-tier.)
 */
export function collectCarryover(
  repoRoot: string,
  ignore?: (repoRelPosixPath: string) => boolean,
): { uncommitted: number; interrupted: string | null } | null {
  const interrupted = detectInterruptedGitOp(repoRoot); // self-guarded; never throws
  let uncommitted = 0;
  try {
    uncommitted = countUncommitted(gitOut(repoRoot, ["status", "--porcelain"]), ignore);
  } catch {
    // git status failed (a held index.lock, or not a git repo) — still surface
    // the interrupted signal computed above; just report 0 uncommitted.
  }
  return uncommitted > 0 || interrupted ? { uncommitted, interrupted } : null;
}

/** Environment label: config signal rules → VORTEX_ENV → `.agent/environment` first line. */
function resolveSessionEnvironment(ctx: ModuleContext, config: ReturnType<typeof loadVortexConfig>): string | null {
  let environment = resolveEnvironment(config, {
    hostname: hostname(),
    env: process.env,
    pathExists: existsSync,
  });
  if (!environment) environment = process.env.VORTEX_ENV?.trim() || null;
  if (!environment) {
    const envFile = join(ctx.repoRoot, ".agent", "environment");
    if (existsSync(envFile)) {
      environment = readFileSync(envFile, "utf8").split(/\r?\n/)[0]?.trim() || null;
    }
  }
  return environment;
}
