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

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  makeContext,
  loadVortexConfig,
  resolveEnvironment,
  type ModuleContext,
} from "@vortex-os/core";
import {
  runSlash,
  CommandNotFoundError,
  type CommandRegistry,
} from "@vortex-os/slash-commands";
import { createRitualRegistry } from "./registry.js";
import { resolveTemplatesDir } from "./commands/vortex.js";
import { runTemplatesUpdate } from "./update.js";
import { checkBaseUpdate } from "./update-check.js";
import {
  collectSessionStartReport,
  renderSessionStartReport,
  detectWorklogGaps,
} from "./session-start-report.js";
import { ensureWorklogEntry } from "./worklog-write.js";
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
const VORTEX_SUBCOMMANDS = ["init", "status", "import", "doctor", "update", "sync"] as const;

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

/** Resolve the repo root the same way every entry point should: env override, else cwd. */
export function resolveRepoRoot(): string {
  return process.env.VORTEX_REPO_ROOT?.trim() || process.cwd();
}

/**
 * Re-quote a single shell-supplied argv token so the quote-aware slash
 * tokenizer treats it as one token again. The shell consumed the original
 * quotes, so a value with spaces (`try vortex`) would otherwise be re-split.
 * Wraps in double quotes when the token holds whitespace; uses single quotes
 * when it also contains a double quote.
 */
function requote(token: string): string {
  if (!/\s/.test(token)) return token;
  if (token.includes('"') && !token.includes("'")) return `'${token}'`;
  return `"${token.replace(/"/g, '')}"`;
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
  const repoRoot = resolveRepoRoot();

  try {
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
          `  session-end    —  worklog safety net (create today's worklog if work happened and none exists)\n` +
          `  check-updates  —  check the npm registry for a newer @vortex-os/base (read-only; prints the exact update command)\n\n` +
          `Instance shortcuts (also available as \`/vortex <sub>\`):\n` +
          `  init   —  first-time setup: routers + data/ + hooks + slash-commands\n` +
          `  status —  instance state report\n` +
          `  import —  bring an existing notes folder into data/\n` +
          `  doctor —  health diagnosis\n` +
          `  update —  refresh framework templates from the installed package (hash-guarded; --dry-run to preview)\n\n` +
          `Usage: vortex <command> [args...]\n`,
      );
      return 0;
    }

    // `vortex init|status|import|doctor|sync` are shortcuts for the `/vortex`
    // root command's subcommands — so `npx vortex init` works as documented,
    // not just `npx vortex vortex init`. Anything else is dispatched as the
    // slash command of the same name (e.g. `vortex agenda` → `/agenda`).
    //
    // The shell already split argv into tokens; the slash runner re-tokenizes
    // the string (quote-aware), so any argv element containing whitespace must
    // be re-quoted or it would be re-split (e.g. `--task "try vortex"` → two
    // tokens). `requote` restores the boundary the shell consumed.
    const name = argv[0]!;
    const isVortexSub = (VORTEX_SUBCOMMANDS as readonly string[]).includes(name);
    const body = (isVortexSub ? argv : argv.slice(1)).map(requote).join(" ");
    const slash = isVortexSub ? `/vortex ${body}` : `/${name} ${body}`;
    const context = makeContext(repoRoot);
    const result = await runSlash(slash.trim(), { registry, context });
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

  const report = await collectSessionStartReport(ctx, { environment });

  // Backfill detection: days with commits but no worklog (git-based; no LLM).
  let missingWorklogDays: string[] = [];
  try {
    const log = gitOut(repoRoot, ["log", "--since=7 days ago", "--pretty=%cd", "--date=short"]);
    const commitDays = log.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    missingWorklogDays = detectWorklogGaps(commitDays, report.recentWorklogDates);
  } catch {
    // no git / no history — skip gap detection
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

  // Auto-vectorize the newly-caught-up text so semantic recall (and the ambient
  // "did we discuss this?" path) stays current. Gated on the recall index
  // already existing — until the user sets recall up once via `/recall` (which
  // downloads the embedding model), this is a silent no-op, so session start
  // never triggers a download on its own. Incremental + best-effort.
  let vectorized: { memories: number; sessionChunks: number } | null = null;
  if (config.autoRecord.vectorize && existsSync(join(ctx.dataDir, "_indexes", "memory.sqlite"))) {
    try {
      const { vectorizeIndex } = await import("./vectorize.js");
      vectorized = await vectorizeIndex(ctx);
    } catch {
      // model/add-on/index unavailable — skip; an explicit /recall will rebuild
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

  out(
    renderSessionStartReport(report, {
      git,
      missingWorklogDays,
      catchUp: catchUp ?? undefined,
      vectorized: vectorized ?? undefined,
      templateUpdate: templateUpdate ?? undefined,
      updateCheck: updateCheck ?? undefined,
    }),
  );
}

/**
 * `vortex session-end` — the worklog safety net. Mirrors the `SessionEnd` hook
 * (`scripts/session-end-hook.mjs`): if `autoRecord.worklog` is on and the
 * session did persistent work (uncommitted changes or a commit dated today),
 * ensure today's worklog exists (idempotent — at most one entry per day).
 */
async function runSessionEnd(repoRoot: string, out: (s: string) => void): Promise<void> {
  const ctx = makeContext(repoRoot);
  const config = loadVortexConfig(ctx);
  if (config.autoRecord.worklog && hadActivityToday(repoRoot)) {
    const res = await ensureWorklogEntry(ctx, {
      body:
        "_Auto-created at session end (work detected but no worklog written). " +
        "Enrich with the session's work, or remove if there is nothing to log._",
    });
    if (res.created) out(`VortEX: created worklog ${res.path}\n`);
  }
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

function hadActivityToday(repoRoot: string): boolean {
  try {
    const dirty = gitOut(repoRoot, ["status", "--porcelain"]).trim();
    if (dirty) return true;
    const since = new Date();
    since.setHours(0, 0, 0, 0);
    const commits = gitOut(repoRoot, ["log", "--oneline", `--since=${since.toISOString()}`]).trim();
    return commits.length > 0;
  } catch {
    return false; // not a git repo (or git unavailable) — skip the net
  }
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
