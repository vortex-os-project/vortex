import { spawn } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrontmatter, serializeFrontmatter } from "@vortex-os/core";
import {
  lintDirectory,
  privacyValid,
  requireFrontmatter,
  wikiLinkResolves,
} from "@vortex-os/data-lint";
import { checkDirectory } from "@vortex-os/link-rewriter";
import { WorklogStore } from "@vortex-os/worklog";
import type { Command, CommandInput } from "@vortex-os/slash-commands";
import {
  detectStatusLine,
  ensureVortexHooks,
  parseSettings,
  serializeSettings,
  setVortexStatusLine,
  STATUSLINE_SCRIPT_REL,
} from "../ensure-hooks.js";
import {
  inspectOwnership,
  refreshManifestEntry,
  repairOwnershipManifest,
  runTemplatesUpdate,
  writeOwnershipManifest,
  type VortexUpdateResult,
} from "../update.js";

/**
 * `/vortex <sub>` — Root command for VortEX instance operations.
 *
 * Subcommands:
 *   init    — first-time setup wizard (user profile + first worklog; detects
 *             external folders in $HOME and surfaces an import hint)
 *   status  — instance state report (counts, profile, latestWorklog, missing)
 *   import  — copy a folder into the instance, auto-classify into 5 categories
 *             or preserve user folder structure, inject frontmatter, scan
 *             wiki-link health via @vortex-os/link-rewriter
 *   doctor  — 8-check health diagnosis (system dirs, profile, indexes,
 *             wiki links, data-lint rules, runbook aging, node version,
 *             git remote)
 *   sync    — framework-developer workflow: git pull → npm install → npm run
 *             build → npm run verify. Stops on first failure with stdout/stderr
 *             tail. End users who consume vortex from npm registry do not need
 *             this — they get pre-built dist via `npm install @vortex-os/*`.
 *   help    — list available subcommands
 */

// Reserved subcommand slot. Adding a future stub-then-promoted subcommand
// (e.g. /vortex export, /vortex link-rewrite) only needs an entry here + the
// `not-implemented` advertisement branch below. The unknown-subcommand branch
// handles user typos either way.
const PLANNED_SUBS = [] as const;
type PlannedSub = (typeof PLANNED_SUBS)[number];

export interface VortexInitResult {
  readonly subcommand: "init";
  readonly status: "completed" | "needs-input" | "already-initialized";
  readonly created: readonly string[];
  readonly nextActions: readonly string[];
  readonly missingInputs?: readonly { name: string; prompt: string }[];
  readonly externalFolders?: readonly {
    readonly path: string;
    readonly basename: string;
    readonly mdCount: number;
  }[];
}

export interface VortexPlannedResult {
  readonly subcommand: PlannedSub | "unknown";
  readonly status: "not-implemented";
  readonly message: string;
}

export interface VortexHelpResult {
  readonly subcommand: "help";
  readonly status: "ok";
  /** `/vortex <sub>` subcommands routed inside this command. */
  readonly subcommands: readonly {
    readonly name: string;
    readonly description: string;
    readonly state: "active" | "planned";
  }[];
  /**
   * Other top-level slash commands shipped by the same plugin
   * (`session-rituals`). Independent commands, not `/vortex` subcommands —
   * surfaced here so users discover the full plugin surface from a single
   * `/vortex help` call instead of needing to know they exist separately.
   */
  readonly siblingCommands: readonly {
    readonly name: string;
    readonly description: string;
  }[];
}

export interface VortexStatusResult {
  readonly subcommand: "status";
  readonly status: "ok" | "uninitialized";
  readonly instance: {
    readonly dataDir: string;
    readonly initialized: boolean;
    readonly profile?: { readonly name?: string; readonly role?: string };
  };
  readonly counts: {
    readonly memory: number;
    readonly worklog: number;
    readonly decisionLog: number;
    readonly runbooks: number;
    readonly hubs: number;
  };
  readonly latestWorklog?: {
    readonly date: string;
    readonly keyword: string;
    readonly path: string;
  };
  readonly missing: readonly string[];
  readonly nextActions: readonly string[];
}

export interface VortexImportResult {
  readonly subcommand: "import";
  readonly status: "completed" | "dry-run" | "needs-input" | "source-missing";
  readonly source?: string;
  readonly totalFiles: number;
  readonly copied: number;
  readonly classified: {
    readonly worklog: number;
    readonly decisionLog: number;
    readonly runbooks: number;
    readonly hubs: number;
    readonly memory: number;
    readonly preserved: number;
  };
  readonly frontmatterInjected: number;
  readonly frontmatterPreserved: number;
  // Non-markdown attachments copied byte-for-byte (preserved layout).
  readonly attachmentsCopied: number;
  // Possible credential files skipped (keys, .env, secrets/credentials dirs)
  // and oversized attachments skipped — surfaced so the user can act. Both are
  // relative-to-source paths; `skippedLarge` entries carry the size.
  readonly skippedSecrets: readonly string[];
  readonly skippedLarge: readonly string[];
  readonly systemDirsCreated: readonly string[];
  readonly skipped: number;
  // Files that were NOT imported because their target path already existed
  // (a basename collision after auto-classification, or a clash with a file
  // already in the instance). Never overwritten — surfaced here so the user
  // can resolve them by hand. `collidedFiles` are relative-to-source paths.
  readonly collisions: number;
  readonly collidedFiles: readonly string[];
  readonly links?: {
    readonly filesScanned: number;
    readonly total: number;
    readonly resolved: number;
    readonly broken: number;
    readonly ambiguous: number;
  };
  readonly missingInputs?: readonly { name: string; prompt: string }[];
  readonly nextActions: readonly string[];
}

export type DoctorCheckStatus = "pass" | "warn" | "fail" | "info";

export interface DoctorCheck {
  readonly id: string;
  readonly label: string;
  readonly status: DoctorCheckStatus;
  readonly detail?: string;
}

export interface VortexDoctorResult {
  readonly subcommand: "doctor";
  readonly status: "ok" | "warnings" | "errors";
  readonly checks: readonly DoctorCheck[];
  readonly summary: {
    readonly pass: number;
    readonly warn: number;
    readonly fail: number;
    readonly info: number;
  };
  readonly nextActions: readonly string[];
}

export type VortexSyncStepId = "pull" | "install" | "build" | "verify";
export type VortexSyncStepStatus = "ok" | "failed" | "skipped";

export interface VortexSyncStep {
  readonly id: VortexSyncStepId;
  readonly label: string;
  readonly status: VortexSyncStepStatus;
  readonly exitCode?: number;
  readonly durationMs?: number;
  readonly stdoutTail?: string;
  readonly stderrTail?: string;
}

export interface VortexSyncResult {
  readonly subcommand: "sync";
  readonly status: "completed" | "failed" | "dry-run";
  readonly steps: readonly VortexSyncStep[];
  readonly failedAt?: VortexSyncStepId;
  readonly nextActions: readonly string[];
}

export interface VortexStatuslineResult {
  readonly subcommand: "statusline";
  readonly status:
    | "installed" // no status bar existed → VortEX one installed
    | "replaced" // user chose to replace an existing status bar
    | "skipped" // user chose to keep their existing status bar
    | "already-vortex" // the VortEX status bar was already configured
    | "needs-choice" // a status bar already exists → ask the user (compose/replace/skip)
    | "not-applicable" // not a Claude Code instance (Codex/etc. have no statusLine)
    | "error";
  /** Plain-language description of what happened or what was found. */
  readonly detail: string;
  /** Where the script was written (relative to the instance), when installed. */
  readonly scriptPath?: string;
  /** An existing status bar that was found (drives the consent question). */
  readonly existing?: {
    readonly scope: "project" | "global";
    readonly command: string | null;
  };
  readonly nextActions: readonly string[];
}

export type VortexResult =
  | VortexInitResult
  | VortexStatusResult
  | VortexImportResult
  | VortexDoctorResult
  | VortexSyncResult
  | VortexUpdateResult
  | VortexStatuslineResult
  | VortexPlannedResult
  | VortexHelpResult;

export const vortexCommand: Command<VortexResult> = {
  name: "vortex",
  description:
    "VortEX root command. Subcommands: init | status | import | doctor | update | sync | help.",
  args: [
    {
      name: "sub",
      description: "Subcommand (init|status|import|doctor|update|sync|help).",
      required: false,
    },
  ],
  handler: async (input: CommandInput): Promise<VortexResult> => {
    const tokens = tokenize(input.rest);
    const sub = (tokens[0] ?? "help") as string;
    const restAfterSub = tokens.slice(1);

    if (sub === "init") return runInit(input, restAfterSub);
    if (sub === "status") return runStatus(input);
    if (sub === "import") return runImport(input, restAfterSub);
    if (sub === "doctor") return runDoctor(input, restAfterSub);
    if (sub === "update") return runUpdate(input, restAfterSub);
    if (sub === "statusline") return runStatusline(input, restAfterSub);
    if (sub === "sync") return runSync(input, restAfterSub);
    if (sub === "help" || sub === "") return runHelp();
    if ((PLANNED_SUBS as readonly string[]).includes(sub)) {
      return {
        subcommand: sub as PlannedSub,
        status: "not-implemented",
        message:
          `\`/vortex ${sub}\` is reserved but not yet implemented. ` +
          `Planned in a future phase. Run \`/vortex help\` for available subcommands.`,
      };
    }
    return {
      subcommand: "unknown",
      status: "not-implemented",
      message: `Unknown subcommand "${sub}". Run \`/vortex help\` for the list.`,
    };
  },
};

function runHelp(): VortexHelpResult {
  return {
    subcommand: "help",
    status: "ok",
    subcommands: [
      {
        name: "init",
        description:
          "First-time setup wizard. Creates user profile memory and first worklog (hubs grow organically — not seeded here).",
        state: "active",
      },
      {
        name: "status",
        description:
          "Show instance state (memory count, latest worklog, missing skeletons).",
        state: "active",
      },
      {
        name: "import",
        description:
          "Bring an existing folder into data/ — preserves your folder structure, auto-classifies worklog/decision-log/runbooks/hubs/_memory files, injects missing frontmatter.",
        state: "active",
      },
      {
        name: "doctor",
        description:
          "Diagnose instance health (system dirs, profile, indexes, wiki links, frontmatter, runbook freshness, node version, git remote, update ownership manifest, stray control bytes in text files). Pass --repair-manifest to adopt an instance created before the update lifecycle (writes the ownership manifest so /vortex update works).",
        state: "active",
      },
      {
        name: "update",
        description:
          "Refresh framework-owned templates (routers, slash-command prompts, config) from the installed package — hash-guarded so files you edited are never overwritten (a `<file>.new` is written instead). Pass --dry-run to preview. Local; no network.",
        state: "active",
      },
      {
        name: "statusline",
        description:
          "Claude Code only: install the VortEX status bar (model/tokens/cost + a 🌀 VortEX line). Non-destructive — if you already have a status bar it asks first (run with --mode replace to switch, --mode skip to keep yours).",
        state: "active",
      },
      {
        name: "sync",
        description:
          "Framework-developer workflow: git pull → npm install → npm run build → npm run verify. Stops on first failure. End users on npm registry do not need this.",
        state: "active",
      },
      { name: "help", description: "Show this list.", state: "active" },
    ],
    siblingCommands: [
      {
        name: "session-start",
        description:
          "Emit a start-of-session report (time + data directory counts + missing dirs).",
      },
      {
        name: "log",
        description:
          "Append a `## <section-title>` section to today's worklog entry. Throws if today's worklog does not exist (run `/vortex init` once to bootstrap).",
      },
      {
        name: "decision",
        description:
          "Create a new Decision Log entry from the canonical template at `data/decision-log/<today>-<slug>.md`. Refuses to overwrite an existing file.",
      },
      {
        name: "reindex",
        description:
          "Regenerate _INDEX.md for any configured target directory (or all targets when called with no argument). Idempotent — unchanged indexes are not rewritten.",
      },
    ],
  };
}

interface InitArgs {
  name?: string;
  role?: string;
  task?: string;
  force?: boolean;
}

/**
 * Resolve the directory that ships the `init` assets (`templates/`). This file
 * is bundled two different ways:
 *   - in the `@vortex-os/session-rituals` package, the emitted file is
 *     `<pkg>/dist/commands/vortex.js`, so `templates/` is at `../../templates`;
 *   - in the `@vortex-os/base` aggregate, every workspace is inlined into a
 *     single `<base>/dist/index.js`, so `templates/` is at `../templates`
 *     (base ships `_publish/templates/`).
 * Probe both so a single code path works from either bundle.
 */
export function resolveTemplatesDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "..", "..", "templates"), // session-rituals: dist/commands -> templates
    join(here, "..", "templates"), // base aggregate: dist -> templates
    join(here, "templates"), // defensive: alongside the bundle
  ];
  for (const c of candidates) {
    if (existsSync(join(c, "commands")) || existsSync(join(c, "routers"))) return c;
  }
  return null;
}

/**
 * Copy the agent-mediated slash-command prompts (templates/commands/*.md) into
 * the instance's `.claude/commands/` so the host (Claude Code) exposes /recall,
 * /agenda, … — each is a prompt that runs the `vortex` CLI and lets the agent
 * present/judge the result. Non-destructive: a command file the user already
 * customized is left untouched. Returns the paths written.
 */
async function installCommandTemplates(repoRoot: string, templatesDir: string | null): Promise<string[]> {
  if (!templatesDir) return [];
  const commandsDir = join(templatesDir, "commands");
  if (!existsSync(commandsDir)) return [];
  const destDir = join(repoRoot, ".claude", "commands");
  await mkdir(destDir, { recursive: true });
  const written: string[] = [];
  for (const name of await readdir(commandsDir)) {
    if (!name.endsWith(".md")) continue;
    const dest = join(destDir, name);
    if (existsSync(dest)) continue;
    await copyFile(join(commandsDir, name), dest);
    written.push(dest);
  }
  return written;
}

/** The per-agent router files seeded into the instance root. */
const ROUTER_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  ".cursorrules",
] as const;

/**
 * Seed the per-agent router files into the instance root so any agent host
 * finds VortEX's behavior contract. `AGENTS.md` is the single source of truth
 * (the full host-agnostic contract) — Codex CLI and other `AGENTS.md`-aware
 * tools auto-load it directly; `CLAUDE.md`, `GEMINI.md`, and `.cursorrules` are
 * thin routers that point to it. (The legacy `CODEX.md` and the old singular
 * `AGENT.md` aggregator are no longer shipped — `AGENTS.md` is the ecosystem
 * standard, so it carries the content directly.) These are generic templates —
 * the user personalizes them over time. Non-destructive: a router the user
 * already has is left untouched.
 */
async function installRouterTemplates(repoRoot: string, templatesDir: string | null): Promise<string[]> {
  if (!templatesDir) return [];
  const routersDir = join(templatesDir, "routers");
  if (!existsSync(routersDir)) return [];
  const written: string[] = [];
  for (const name of ROUTER_FILES) {
    const src = join(routersDir, name);
    if (!existsSync(src)) continue;
    const dest = join(repoRoot, name);
    if (existsSync(dest)) continue;
    await copyFile(src, dest);
    written.push(dest);
  }
  return written;
}

/**
 * Seed `.agent/vortex.json` (instance auto-record config) from the shipped
 * template, and drop a minimal instance `package.json` with `"type":"module"`
 * if none exists (the bundle is ESM, so the instance must be a module package
 * for `npx vortex` and the hooks to import it). Both non-destructive.
 */
async function seedInstanceConfig(repoRoot: string, templatesDir: string | null): Promise<string[]> {
  const written: string[] = [];

  // .agent/vortex.json
  const agentDir = join(repoRoot, ".agent");
  const vortexJson = join(agentDir, "vortex.json");
  if (!existsSync(vortexJson)) {
    await mkdir(agentDir, { recursive: true });
    const tmpl = templatesDir ? join(templatesDir, "config", "vortex.json") : null;
    if (tmpl && existsSync(tmpl)) {
      await copyFile(tmpl, vortexJson);
    } else {
      await writeFile(
        vortexJson,
        JSON.stringify(
          {
            autoRecord: {
              sessionStart: true,
              worklog: true,
              decision: true,
              ambientRecall: true,
              archive: true,
              vectorize: true,
            },
            updates: { check: "session" },
            environments: [],
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
    }
    written.push(vortexJson);
  }

  // minimal instance package.json with type:module (only if none exists)
  const pkgPath = join(repoRoot, "package.json");
  if (!existsSync(pkgPath)) {
    await writeFile(
      pkgPath,
      JSON.stringify(
        {
          name: "vortex-instance",
          version: "0.0.0",
          private: true,
          type: "module",
          description: "A VortEX instance (created by `vortex init`).",
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    written.push(pkgPath);
  }

  return written;
}

async function runInit(
  input: CommandInput,
  tokens: readonly string[],
): Promise<VortexInitResult> {
  const args = parseInitArgs(tokens);
  const { dataDir, repoRoot } = input.context;
  const templatesDir = resolveTemplatesDir();

  const requiredDirs = ["_memory", "worklog", "decision-log", "hubs", "inbox", "runbooks"];
  for (const d of requiredDirs) {
    const p = join(dataDir, d);
    if (!existsSync(p)) await mkdir(p, { recursive: true });
  }

  // Scaffold the instance shell (independent of the profile): the five neutral
  // per-agent routers, `.agent/vortex.json`, and a minimal ESM `package.json`.
  // All non-destructive — skipped if already present — so they are seeded even
  // when re-running on a partially-set-up clone.
  const scaffolded: string[] = [];
  try {
    scaffolded.push(...(await installRouterTemplates(repoRoot, templatesDir)));
  } catch {
    // a router copy failing should never block init — fall through
  }
  try {
    scaffolded.push(...(await seedInstanceConfig(repoRoot, templatesDir)));
  } catch {
    // config/package scaffolding is best-effort
  }

  const profilePath = join(dataDir, "_memory", "user_profile.md");
  if (existsSync(profilePath) && !args.force) {
    // Reconcile the ownership manifest even on a re-run so an instance created
    // before the update lifecycle existed gains one (adoption): it records the
    // CURRENT on-disk state — a router the user already edited is marked
    // unmanaged (installedSha256 = null), never falsely claimed as pristine.
    const manifestNotes: string[] = [];
    try {
      const m = await writeOwnershipManifest(input.context, templatesDir);
      if (m) {
        scaffolded.push(m.path);
        manifestNotes.push(`Reconciled ownership manifest (${m.fileCount} framework file(s)) — \`/vortex update\` is now available.`);
      }
    } catch (e) {
      manifestNotes.push(`⚠️ Could not write ownership manifest: ${(e as Error).message}`);
    }
    return {
      subcommand: "init",
      status: "already-initialized",
      created: scaffolded,
      nextActions: [
        `VortEX instance is already initialized (${profilePath} exists).`,
        scaffolded.length > 0
          ? `Seeded ${scaffolded.length} missing scaffolding file(s): ${scaffolded.map((p) => p.replace(repoRoot, ".")).join(", ")}.`
          : "All scaffolding (routers, .agent/vortex.json, package.json) already present.",
        ...manifestNotes,
        "To re-run, pass `--force` (existing user_profile / first worklog will be overwritten).",
        "To check current state, try `/session-start`.",
      ],
    };
  }

  const missing: { name: string; prompt: string }[] = [];
  if (!args.name) {
    missing.push({
      name: "name",
      prompt:
        'What name or handle should VortEX use for you? (e.g. "Alex" or "team-lead")',
    });
  }
  if (!args.role) {
    missing.push({
      name: "role",
      prompt:
        'What is your main role in one word? (e.g. "engineer", "researcher", "writer")',
    });
  }
  if (!args.task) {
    missing.push({
      name: "task",
      prompt:
        "What is one thing you're working on right now? (one sentence — this becomes your first worklog seed)",
    });
  }

  if (missing.length > 0) {
    return {
      subcommand: "init",
      status: "needs-input",
      created: [],
      missingInputs: missing,
      nextActions: [
        "Ask the user the prompts in `missingInputs`, then re-run with the answers:",
        '  /vortex init --name "<name>" --role "<role>" --task "<task>"',
        "Optional: append `--force` to overwrite an already-initialized instance.",
      ],
    };
  }

  const today = todayIso();
  // Start from the scaffolding seeded above (routers, .agent/vortex.json,
  // package.json) so the result reflects the full set of files init created.
  const created: string[] = [...scaffolded];
  const scaffoldNotes: string[] = [];
  if (scaffolded.length > 0) {
    const names = scaffolded.map((p) => p.replace(repoRoot, ".").replace(/\\/g, "/"));
    scaffoldNotes.push(`Seeded instance scaffolding: ${names.join(", ")}.`);
  }

  await writeFile(
    profilePath,
    renderUserProfile(args.name!, args.role!, args.task!, today),
    "utf8",
  );
  created.push(profilePath);

  const [year, month] = today.split("-");
  const worklogDir = join(dataDir, "worklog", year!, month!);
  await mkdir(worklogDir, { recursive: true });
  const worklogPath = join(worklogDir, `${today}-vortex-init.md`);
  await writeFile(
    worklogPath,
    renderFirstWorklog(args.name!, args.role!, args.task!, today),
    "utf8",
  );
  created.push(worklogPath);

  // Wire the SessionStart / SessionEnd hooks into .claude/settings.json so the
  // boot report + worklog net fire automatically — without the user knowing any
  // command. Non-destructive: only adds our entries if absent; a malformed
  // settings file is reported (never overwritten) and init still completes.
  const hookNotes: string[] = [];
  try {
    const settingsPath = join(input.context.repoRoot, ".claude", "settings.json");
    const existingText = existsSync(settingsPath) ? await readFile(settingsPath, "utf8") : null;
    const { settings, added, alreadyWired } = ensureVortexHooks(parseSettings(existingText));
    if (!alreadyWired) {
      await mkdir(join(input.context.repoRoot, ".claude"), { recursive: true });
      await writeFile(settingsPath, serializeSettings(settings), "utf8");
      created.push(settingsPath);
      hookNotes.push(
        `Wired ${added.join(" + ")} hook(s) into .claude/settings.json — the VortEX boot report runs automatically at session start.`,
      );
    } else {
      hookNotes.push("Session hooks already wired in .claude/settings.json.");
    }
  } catch (e) {
    hookNotes.push(
      `⚠️ Could not wire session hooks automatically: ${(e as Error).message} ` +
        "Copy .claude/settings.example.json to .claude/settings.json by hand to enable the boot report.",
    );
  }

  // Install the agent-mediated slash commands so the host exposes /recall,
  // /agenda, … — prompts that run the `vortex` CLI and let the agent present
  // the result. Non-destructive (keeps any command the user has customized).
  try {
    const cmds = await installCommandTemplates(input.context.repoRoot, templatesDir);
    created.push(...cmds);
    if (cmds.length > 0) {
      hookNotes.push(
        `Installed ${cmds.length} slash command(s) into .claude/commands/ (${cmds.map((c) => "/" + basename(c, ".md")).join(", ")}).`,
      );
    }
  } catch (e) {
    hookNotes.push(`⚠️ Could not install slash commands: ${(e as Error).message}`);
  }

  // Claude Code status bar: auto-install the VortEX one when nothing exists; if
  // the user already has a status bar, leave it untouched and tell the agent to
  // ask. Runs BEFORE the ownership manifest so the script (when installed) is on
  // disk and recorded as pristine. Best-effort — never blocks init.
  try {
    const sl = await applyVortexStatusline(input.context, templatesDir, "auto");
    if (sl.status === "installed") {
      hookNotes.push(
        "Installed the VortEX status bar into `.claude/` (🌀 mem · log · dec · last) — it shows from your next message.",
      );
    } else if (sl.status === "needs-choice") {
      hookNotes.push(
        "You already have a Claude Code status bar — left it untouched. Run `/vortex statusline --mode replace` to switch to the VortEX one, or keep yours.",
      );
    }
    // already-vortex / not-applicable / skipped / error → stay quiet at init.
  } catch (e) {
    hookNotes.push(`⚠️ Could not set up the status bar: ${(e as Error).message}`);
  }

  // Write the update-lifecycle ownership manifest (data/.vortex/ownership.json)
  // from day one: it records, per framework-owned file, the shipped template
  // hash and the hash of the copy we just wrote, so a later `vortex update` can
  // tell a pristine copy (safe to refresh) from one the user edited (never
  // clobber). Best-effort — a failure here never blocks init.
  try {
    const m = await writeOwnershipManifest(input.context, templatesDir);
    if (m) {
      created.push(m.path);
      hookNotes.push(`Wrote ownership manifest tracking ${m.fileCount} framework file(s) (data/.vortex/ownership.json) — enables \`/vortex update\`.`);
    }
  } catch (e) {
    hookNotes.push(`⚠️ Could not write ownership manifest: ${(e as Error).message}`);
  }

  const externalFolders = await detectExternalFolders(input.context.repoRoot);

  const baseNext = [
    `Done. Created ${created.length} files.`,
    ...scaffoldNotes,
    ...hookNotes,
    "Next 3 things you can try right now:",
    "  /log <one-line update>       — append a section to today's worklog",
    "  /decision <slug> <title>     — record a decision",
    "  /session-start               — daily start-of-session report",
    `Open ${worklogPath} to see your first worklog — it already names "${args.task!}".`,
    "Hubs grow organically: once 3+ categories accumulate on the same topic, create `hubs/_HUB-<topic>.md` to cross-link them.",
  ];

  const importPrompt: string[] = [];
  if (externalFolders && externalFolders.length > 0) {
    importPrompt.push("");
    importPrompt.push(
      "📁 Detected existing folders that look like notes/vaults you may want to import:",
    );
    for (const f of externalFolders) {
      importPrompt.push(`  - ${f.path} (${f.mdCount} .md files)`);
    }
    importPrompt.push("  Import any of them now with:");
    for (const f of externalFolders) {
      importPrompt.push(`    /vortex import --from "${f.path}"`);
    }
    importPrompt.push(
      "  (Append --dry-run first to preview without copying. You can also do this later — these folders are not modified.)",
    );
  }

  return {
    subcommand: "init",
    status: "completed",
    created,
    externalFolders,
    nextActions: [...baseNext, ...importPrompt],
  };
}

/**
 * `/vortex update [--templates-only] [--dry-run]` — refresh framework-owned
 * templates from the currently-installed package, hash-guarded so user edits
 * are never overwritten. `--templates-only` is the only mode implemented today
 * (package upgrade + re-exec + version awareness are later build-order items);
 * it is the default, so a bare `/vortex update` runs it. `--dry-run` previews
 * the plan without writing anything.
 */
async function runUpdate(
  input: CommandInput,
  tokens: readonly string[],
): Promise<VortexUpdateResult> {
  const dryRun = tokens.includes("--dry-run");
  const templatesDir = resolveTemplatesDir();
  return runTemplatesUpdate(input.context, templatesDir, { dryRun });
}

type StatuslineMode = "auto" | "replace" | "skip";

interface StatuslineApplyResult {
  status: VortexStatuslineResult["status"];
  detail: string;
  scriptPath?: string;
  existing?: { scope: "project" | "global"; command: string | null };
}

/**
 * Core of `vortex statusline` (and `init`'s auto-install). Claude Code only.
 * Non-destructive: an existing, non-VortEX status bar is NEVER overwritten
 * without an explicit `replace` — Claude Code allows only one `statusLine`, and
 * a project one overrides the global one, so we detect both and ask first.
 */
export async function applyVortexStatusline(
  ctx: CommandInput["context"],
  templatesDir: string | null,
  mode: StatuslineMode,
  opts?: { readonly homeDir?: string },
): Promise<StatuslineApplyResult> {
  const repoRoot = ctx.repoRoot;
  const claudeDir = join(repoRoot, ".claude");

  // statusLine is a Claude Code feature. No `.claude/` ⇒ not a Claude Code
  // instance (Codex/Gemini have no statusLine) ⇒ nothing to do.
  if (!existsSync(claudeDir)) {
    return {
      status: "not-applicable",
      detail:
        "No `.claude/` folder — the status bar is Claude Code-only. Run this inside a Claude Code instance (or run `vortex init` first).",
    };
  }

  const scriptTemplate = templatesDir
    ? join(templatesDir, "statusline", "vortex-statusline.sh")
    : null;
  if (!scriptTemplate || !existsSync(scriptTemplate)) {
    return {
      status: "error",
      detail:
        "The VortEX statusLine template was not found in the installed package — reinstall `@vortex-os/base`.",
    };
  }

  const projPath = join(claudeDir, "settings.json");
  let projSettings;
  try {
    projSettings = parseSettings(
      existsSync(projPath) ? await readFile(projPath, "utf8") : null,
    );
  } catch (e) {
    return { status: "error", detail: (e as Error).message };
  }
  const projState = detectStatusLine(projSettings);

  // A project statusLine overrides the global one for this instance, so either
  // means "you already have a status bar here". A malformed global file is the
  // user's to fix — ignore it for detection.
  let globalState: { present: boolean; command: string | null; isVortex: boolean } = {
    present: false,
    command: null,
    isVortex: false,
  };
  const globalPath = join(opts?.homeDir ?? homedir(), ".claude", "settings.json");
  if (existsSync(globalPath)) {
    try {
      globalState = detectStatusLine(parseSettings(await readFile(globalPath, "utf8")));
    } catch {
      /* ignore malformed global settings */
    }
  }

  const scriptDestAbs = join(claudeDir, "vortex-statusline.sh");
  const writeScript = async (overwrite: boolean): Promise<void> => {
    await mkdir(claudeDir, { recursive: true });
    // Don't clobber a script the user may have edited unless explicitly asked.
    if (!overwrite && existsSync(scriptDestAbs)) return;
    await copyFile(scriptTemplate, scriptDestAbs);
  };
  const setSettings = async (): Promise<void> => {
    await writeFile(projPath, serializeSettings(setVortexStatusLine(projSettings)), "utf8");
  };

  // Already on the VortEX bar (project) → idempotent: ensure the script exists
  // (don't clobber it), reconcile the manifest, report.
  if (projState.isVortex) {
    await writeScript(false);
    await refreshManifestEntry(ctx, templatesDir, STATUSLINE_SCRIPT_REL);
    return {
      status: "already-vortex",
      detail: "The VortEX status bar is already configured for this instance.",
      scriptPath: STATUSLINE_SCRIPT_REL,
    };
  }

  const existing = projState.present
    ? { scope: "project" as const, command: projState.command }
    : globalState.present
      ? { scope: "global" as const, command: globalState.command }
      : null;

  if (mode === "skip") {
    return {
      status: "skipped",
      detail: "Left your existing status bar untouched.",
      existing: existing ?? undefined,
    };
  }

  // A user-owned script already sitting at our destination is ALSO a reason to
  // ask before overwriting — even if no statusLine points at it yet. (`replace`
  // is the explicit opt-in to overwrite.)
  const scriptIsForeign =
    existsSync(scriptDestAbs) &&
    !(await readFile(scriptDestAbs)).equals(await readFile(scriptTemplate));

  if (mode === "auto" && (existing || scriptIsForeign)) {
    // A status bar (or a custom script at our path) already exists — surface the
    // choice instead of clobbering.
    const detail = existing
      ? existing.scope === "project"
        ? "This instance already has a Claude Code status bar (in `.claude/settings.json`)."
        : "You have a global Claude Code status bar (`~/.claude/settings.json`); installing the VortEX one here would override it for this instance only."
      : "A custom `.claude/vortex-statusline.sh` already exists here — replacing it would overwrite your script.";
    return { status: "needs-choice", detail, existing: existing ?? undefined };
  }

  // install (nothing existed) or replace (explicit) → write script + point the
  // project statusLine at it, then reconcile the manifest entry to pristine.
  await writeScript(true);
  await setSettings();
  await refreshManifestEntry(ctx, templatesDir, STATUSLINE_SCRIPT_REL);
  return {
    status: existing ? "replaced" : "installed",
    detail: existing
      ? "Replaced your status bar with the VortEX one (model · tokens · cost + a 🌀 VortEX line)."
      : "Installed the VortEX status bar (model · tokens · cost + a 🌀 VortEX line).",
    scriptPath: STATUSLINE_SCRIPT_REL,
    existing: existing ?? undefined,
  };
}

function parseStatuslineMode(tokens: readonly string[]): StatuslineMode {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    let v: string | undefined;
    if (t === "--mode") v = tokens[i + 1];
    else if (t.startsWith("--mode=")) v = t.slice("--mode=".length);
    if (v === "replace" || v === "skip") return v;
    if (v === "install") return "replace"; // explicit install intent
  }
  return "auto";
}

function buildStatuslineNextActions(r: StatuslineApplyResult): string[] {
  switch (r.status) {
    case "installed":
    case "replaced":
      return [
        "The status bar shows from your next message (Claude Code reloads it each turn). It has a 1-line `lite` mode too.",
        "The 🌀 VortEX line (mem · log · dec · last) appears only inside a VortEX instance.",
      ];
    case "skipped":
      return ["Kept your status bar. Switch anytime with `/vortex statusline --mode replace`."];
    case "needs-choice": {
      const prev = r.existing?.command ? ` (currently: \`${r.existing.command}\`)` : "";
      return [
        `Ask the user before changing their status bar${prev}. Two options:`,
        "  • Switch to the VortEX bar → `/vortex statusline --mode replace`",
        "  • Keep theirs → `/vortex statusline --mode skip`",
      ];
    }
    case "already-vortex":
      return ["Already set up — nothing to do."];
    case "not-applicable":
    case "error":
      return [r.detail];
    default:
      return [];
  }
}

/**
 * `/vortex statusline [--mode replace|skip]` — install the VortEX Claude Code
 * status bar. With no `--mode`: installs when no status bar exists, or reports
 * `needs-choice` (the agent asks) when one already does. Never clobbers an
 * existing bar without `--mode replace`.
 */
async function runStatusline(
  input: CommandInput,
  tokens: readonly string[],
): Promise<VortexStatuslineResult> {
  const mode = parseStatuslineMode(tokens);
  const templatesDir = resolveTemplatesDir();
  const r = await applyVortexStatusline(input.context, templatesDir, mode);
  return {
    subcommand: "statusline",
    status: r.status,
    detail: r.detail,
    scriptPath: r.scriptPath,
    existing: r.existing,
    nextActions: buildStatuslineNextActions(r),
  };
}

function parseInitArgs(tokens: readonly string[]): InitArgs {
  const args: InitArgs = {};
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === "--force") {
      args.force = true;
      continue;
    }
    if (t === "--name" && i + 1 < tokens.length) {
      args.name = tokens[++i];
      continue;
    }
    if (t === "--role" && i + 1 < tokens.length) {
      args.role = tokens[++i];
      continue;
    }
    if (t === "--task" && i + 1 < tokens.length) {
      args.task = tokens[++i];
      continue;
    }
  }
  return args;
}

/** Quote-aware tokenizer: supports "double" and 'single' quotes. */
function tokenize(s: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i]!)) i++;
    if (i >= s.length) break;
    const ch = s[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let buf = "";
      while (i < s.length && s[i] !== quote) {
        buf += s[i++];
      }
      if (i < s.length) i++;
      out.push(buf);
    } else {
      let buf = "";
      while (i < s.length && !/\s/.test(s[i]!)) {
        buf += s[i++];
      }
      out.push(buf);
    }
  }
  return out;
}

function renderUserProfile(
  name: string,
  role: string,
  task: string,
  date: string,
): string {
  return `---
name: user-profile
description: Operator profile captured by /vortex init.
type: user
created: ${date}
updated: ${date}
---

# User Profile

- **Name/handle**: ${name}
- **Role**: ${role}
- **Initial focus**: ${task}

This memory was created by \`/vortex init\` on ${date}. Edit freely as your role evolves.
`;
}

function renderFirstWorklog(
  name: string,
  role: string,
  task: string,
  date: string,
): string {
  return `---
type: worklog
status: active
created: ${date}
updated: ${date}
tags: [worklog, onboarding]
---

# ${date} — VortEX 시작

> First worklog, created by \`/vortex init\`. ${name} (${role}). Today's focus: ${task}

## What I'm working on

${task}

## Notes

(append more with \`/log <section-title>\`)

## Next

- [ ] Try \`/decision <slug> <title>\` for your first decision record
- [ ] Add a memory by editing \`data/_memory/user_profile.md\` or creating new ones
- [ ] Run \`/session-start\` tomorrow to see your accumulated state
`;
}

function todayIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

const COUNT_KEY_TO_DIR: Record<keyof VortexStatusResult["counts"], string> = {
  memory: "_memory",
  worklog: "worklog",
  decisionLog: "decision-log",
  runbooks: "runbooks",
  hubs: "hubs",
};

async function runStatus(input: CommandInput): Promise<VortexStatusResult> {
  const { dataDir } = input.context;
  const profilePath = join(dataDir, "_memory", "user_profile.md");
  const initialized = existsSync(profilePath);

  const counts = {
    memory: await safeCount(join(dataDir, "_memory"), false),
    worklog: await safeCount(join(dataDir, "worklog"), true),
    decisionLog: await safeCount(join(dataDir, "decision-log"), false),
    runbooks: await safeCount(join(dataDir, "runbooks"), false),
    hubs: await safeCount(join(dataDir, "hubs"), false),
  };

  let latestWorklog: VortexStatusResult["latestWorklog"];
  try {
    const store = new WorklogStore(join(dataDir, "worklog"));
    const latest = await store.getLatest();
    if (latest) {
      latestWorklog = {
        date: latest.date,
        keyword: latest.keyword,
        path: latest.path,
      };
    }
  } catch {
    // worklog dir missing or unreadable — leave undefined
  }

  let profile: VortexStatusResult["instance"]["profile"];
  if (initialized) {
    try {
      const raw = await readFile(profilePath, "utf8");
      const { body } = parseFrontmatter<Record<string, unknown>>(raw);
      profile = extractProfile(body);
    } catch {
      // unreadable — leave undefined
    }
  }

  const missing: string[] = [];
  if (!initialized) {
    missing.push("_memory/user_profile.md — run `/vortex init`");
  }
  for (const [key, count] of Object.entries(counts) as [
    keyof typeof counts,
    number,
  ][]) {
    if (count === 0) {
      const dirName = COUNT_KEY_TO_DIR[key];
      const dirPath = join(dataDir, dirName);
      missing.push(
        existsSync(dirPath)
          ? `${dirName}/ is empty`
          : `${dirName}/ does not exist`,
      );
    }
  }

  const nextActions: string[] = [];
  if (!initialized) {
    nextActions.push("Run `/vortex init --name <name> --role <role> --task <task>` to set up this instance.");
  } else {
    nextActions.push(
      "Run `/session-start` for a fuller session-opening report.",
      "Run `/log <section-title>` to append a section to today's worklog.",
    );
    if (counts.decisionLog === 0) {
      nextActions.push("Try `/decision <slug> <title>` to record your first decision.");
    }
  }

  return {
    subcommand: "status",
    status: initialized ? "ok" : "uninitialized",
    instance: { dataDir, initialized, profile },
    counts,
    latestWorklog,
    missing,
    nextActions,
  };
}

function extractProfile(
  body: string,
): { name?: string; role?: string } | undefined {
  const nameMatch = body.match(/^- \*\*Name\/handle\*\*:\s*(.+)$/m);
  const roleMatch = body.match(/^- \*\*Role\*\*:\s*(.+)$/m);
  if (!nameMatch && !roleMatch) return undefined;
  const out: { name?: string; role?: string } = {};
  if (nameMatch) out.name = nameMatch[1]!.trim();
  if (roleMatch) out.role = roleMatch[1]!.trim();
  return out;
}

async function safeCount(dir: string, recursive: boolean): Promise<number> {
  if (!existsSync(dir)) return 0;
  try {
    return await countMarkdown(dir, recursive);
  } catch {
    return 0;
  }
}

async function countMarkdown(dir: string, recursive: boolean): Promise<number> {
  let total = 0;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    if (e.isFile()) {
      if (!e.name.endsWith(".md")) continue;
      if (e.name === "README.md" || e.name === "_INDEX.md" || e.name === "MEMORY.md") {
        continue;
      }
      if (e.name.startsWith("_TEMPLATE")) continue;
      total++;
    } else if (e.isDirectory() && recursive) {
      if (e.name.startsWith(".") || e.name.startsWith("_")) continue;
      total += await countMarkdown(join(dir, e.name), recursive);
    }
  }
  return total;
}

type ImportCategory =
  | "worklog"
  | "decisionLog"
  | "runbooks"
  | "hubs"
  | "memory"
  | "preserved";

interface ImportArgs {
  from?: string;
  dryRun?: boolean;
}

interface ImportStats {
  totalFiles: number;
  copied: number;
  // Non-markdown files (attachments: images, PDFs, docx, …) copied
  // byte-for-byte into the preserved folder layout. Counted separately from
  // `copied` (markdown) because they take a different path: no frontmatter, no
  // auto-classification, a raw `copyFile`.
  attachmentsCopied: number;
  classified: Record<ImportCategory, number>;
  frontmatterInjected: number;
  frontmatterPreserved: number;
  skipped: number;
  // Source files whose target path already existed (basename collision after
  // auto-classification, or a clash with a pre-existing instance file). These
  // are skipped, never overwritten — recorded here so the import can report
  // them. Relative-to-source paths.
  collisions: string[];
  // Files that looked like credential material (keys, .env, secrets/
  // credentials folders) and were NOT copied. A CLI can't prompt, so we skip
  // and surface them. Relative-to-source paths.
  skippedSecrets: string[];
  // Attachments over the size cap, skipped and surfaced. `"<relPath> (N MB)"`.
  skippedLarge: string[];
  // Distinct on-disk extensions (with leading dot, original case) of the
  // attachments actually copied, so the post-import link check can treat them
  // as valid wiki-link targets.
  importedExtensions: Set<string>;
}

const IMPORT_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".vscode",
  ".idea",
  "dist",
  "build",
  ".obsidian",
  ".trash",
]);
const IMPORT_SKIP_FILES = new Set([".DS_Store", "Thumbs.db", ".gitkeep"]);

// Credential material we never copy during import. A CLI can't pause to ask,
// so the safe default is to skip and report (the user can still copy any of
// these in by hand). Best-effort denylist matched case-insensitively against
// the file extension, the exact filename, and any ancestor directory name.
const SECRET_FILE_EXTS = new Set([
  ".key",
  ".pem",
  ".pfx",
  ".p12",
  ".keystore",
  ".jks",
  ".ppk",
  ".asc",
  ".gpg",
  // `.env` as an extension catches `prod.env`, `secrets.env`, etc. (bare
  // `.env` has no extname, so it's matched by name below).
  ".env",
]);
const SECRET_FILE_NAMES = new Set([
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  ".npmrc",
  ".netrc",
  ".pgpass",
  ".git-credentials",
  ".htpasswd",
  ".envrc",
  "credentials",
]);
const SECRET_DIR_NAMES = new Set([
  "secrets",
  "credentials",
  ".ssh",
  ".gnupg",
  ".aws",
  ".gpg",
]);
// Attachments larger than this are skipped — a notes tree shouldn't silently
// swallow huge media — and surfaced so the user can move them in deliberately.
const IMPORT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MiB

const WORKLOG_FOLDER_NAMES = new Set([
  "worklog",
  "til",
  "daily",
  "journal",
  "diary",
  "daily-notes",
  "logs",
  "log",
  "일지",
  "날짜별",
]);
const DECISION_FOLDER_NAMES = new Set([
  "decision-log",
  "decisions",
  "decision",
]);
const RUNBOOK_FOLDER_NAMES = new Set(["runbooks", "runbook", "sop"]);
const HUB_FOLDER_NAMES = new Set(["hubs", "hub", "_hub"]);
const MEMORY_FOLDER_NAMES = new Set(["_memory", "memory", "memories"]);

const LEGACY_WORKLOG_TYPES = new Set([
  "til",
  "daily",
  "journal",
  "diary",
  "log",
]);

const FILENAME_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}-/;

function parseImportArgs(tokens: readonly string[]): ImportArgs {
  const args: ImportArgs = {};
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === "--dry-run") {
      args.dryRun = true;
      continue;
    }
    if (t === "--from" && i + 1 < tokens.length) {
      args.from = tokens[++i];
      continue;
    }
  }
  return args;
}

async function runImport(
  input: CommandInput,
  tokens: readonly string[],
): Promise<VortexImportResult> {
  const args = parseImportArgs(tokens);
  const { dataDir } = input.context;

  const emptyClassified: Record<ImportCategory, number> = {
    worklog: 0,
    decisionLog: 0,
    runbooks: 0,
    hubs: 0,
    memory: 0,
    preserved: 0,
  };

  if (!args.from) {
    return {
      subcommand: "import",
      status: "needs-input",
      totalFiles: 0,
      copied: 0,
      attachmentsCopied: 0,
      skippedSecrets: [],
      skippedLarge: [],
      classified: emptyClassified,
      frontmatterInjected: 0,
      frontmatterPreserved: 0,
      systemDirsCreated: [],
      skipped: 0,
      collisions: 0,
      collidedFiles: [],
      missingInputs: [
        {
          name: "from",
          prompt:
            "Where is the folder you want to import? (absolute path, e.g. C:/Users/me/notes)",
        },
      ],
      nextActions: [
        "Re-run with the path:",
        '  /vortex import --from "<absolute path>"',
        "Optional: append --dry-run to preview without copying.",
      ],
    };
  }

  if (!existsSync(args.from)) {
    return {
      subcommand: "import",
      status: "source-missing",
      source: args.from,
      totalFiles: 0,
      copied: 0,
      attachmentsCopied: 0,
      skippedSecrets: [],
      skippedLarge: [],
      classified: emptyClassified,
      frontmatterInjected: 0,
      frontmatterPreserved: 0,
      systemDirsCreated: [],
      skipped: 0,
      collisions: 0,
      collidedFiles: [],
      nextActions: [
        `Source folder does not exist: ${args.from}`,
        "Check the path and re-run.",
      ],
    };
  }

  const systemDirs = [
    "_memory",
    "worklog",
    "decision-log",
    "runbooks",
    "hubs",
    "inbox",
  ];
  const systemDirsCreated: string[] = [];
  if (!args.dryRun) {
    for (const d of systemDirs) {
      const p = join(dataDir, d);
      if (!existsSync(p)) {
        await mkdir(p, { recursive: true });
        systemDirsCreated.push(d);
      }
    }
  }

  const stats: ImportStats = {
    totalFiles: 0,
    copied: 0,
    attachmentsCopied: 0,
    classified: { ...emptyClassified },
    frontmatterInjected: 0,
    frontmatterPreserved: 0,
    skipped: 0,
    collisions: [],
    skippedSecrets: [],
    skippedLarge: [],
    importedExtensions: new Set<string>(),
  };

  await walkAndImport(args.from, args.from, dataDir, args.dryRun ?? false, stats);

  // After copying, scan the whole dataDir for wiki-link health. Read-only —
  // does not rewrite any links. Case-insensitive because imported content may
  // come from vaults with different filename casing conventions.
  let links: VortexImportResult["links"];
  if (!args.dryRun && (stats.copied > 0 || stats.attachmentsCopied > 0)) {
    try {
      // Imported attachments are valid link targets too — pass their
      // extensions so `[[contract.pdf]]`/`![[diagram.png]]` resolve instead of
      // being reported broken. `.md` is always indexed by the checker.
      const check = await checkDirectory(dataDir, {
        caseInsensitive: true,
        additionalExtensions: [...stats.importedExtensions],
      });
      links = {
        filesScanned: check.filesScanned,
        total: check.totalLinks,
        resolved: check.resolved,
        broken: check.broken.length,
        ambiguous: check.ambiguous.length,
      };
    } catch {
      // Link check is informational only — never let it fail the import.
    }
  }

  const nextActions: string[] = [];
  if (args.dryRun) {
    nextActions.push(
      "This was a dry-run — no files were copied. Re-run without --dry-run to apply.",
    );
  } else {
    nextActions.push("Run `/vortex status` to see the new counts.");
    if (stats.classified.preserved > 0) {
      nextActions.push(
        `${stats.classified.preserved} files preserved your original folder structure (under <dataDir>/<same-paths>).`,
      );
    }
    const autoClassified =
      stats.classified.worklog +
      stats.classified.decisionLog +
      stats.classified.runbooks +
      stats.classified.hubs +
      stats.classified.memory;
    if (autoClassified > 0) {
      nextActions.push(
        `${autoClassified} files auto-classified into vortex categories (worklog/decision-log/runbooks/hubs/_memory).`,
      );
    }
    if (stats.collisions.length > 0) {
      const preview = stats.collisions.slice(0, 10);
      const more = stats.collisions.length - preview.length;
      nextActions.push(
        `${stats.collisions.length} file(s) were NOT imported — their target already existed and was left untouched (no overwrite). ` +
          `This happens when two sources share a filename after auto-classification, or a source matches a file already in your instance. ` +
          `Skipped: ${preview.join(", ")}${more > 0 ? `, …(+${more} more)` : ""}. ` +
          `Rename or move these in the source folder, then re-run the import.`,
      );
    }
    if (stats.attachmentsCopied > 0) {
      nextActions.push(
        `${stats.attachmentsCopied} attachment(s) (non-markdown — images, PDFs, docx, etc.) copied byte-for-byte into the same folder layout, so wiki links pointing at them keep working.`,
      );
    }
    if (links && (links.broken > 0 || links.ambiguous > 0)) {
      nextActions.push(
        `Wiki-link health: ${links.resolved}/${links.total} resolved across ${links.filesScanned} files; ${links.broken} broken, ${links.ambiguous} ambiguous. Review and curate links over time.`,
      );
    } else if (links && links.total > 0) {
      nextActions.push(
        `Wiki-link health: ${links.resolved}/${links.total} resolved across ${links.filesScanned} files — all clean.`,
      );
    }
  }

  // Security/size skips are surfaced in BOTH dry-run and real mode — the user
  // should see what was left behind before relying on the import.
  if (stats.skippedSecrets.length > 0) {
    const preview = stats.skippedSecrets.slice(0, 10);
    const more = stats.skippedSecrets.length - preview.length;
    nextActions.push(
      `${stats.skippedSecrets.length} possible secret file(s) were NOT imported (private keys, .env, secrets/credentials folders, etc.): ` +
        `${preview.join(", ")}${more > 0 ? `, …(+${more} more)` : ""}. ` +
        `If you really want any of these in your notes, copy them in by hand.`,
    );
  }
  if (stats.skippedLarge.length > 0) {
    const preview = stats.skippedLarge.slice(0, 10);
    const more = stats.skippedLarge.length - preview.length;
    nextActions.push(
      `${stats.skippedLarge.length} large file(s) over ${Math.round(IMPORT_MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB were NOT imported: ` +
        `${preview.join(", ")}${more > 0 ? `, …(+${more} more)` : ""}. ` +
        `Move them in manually if you need them tracked here.`,
    );
  }

  return {
    subcommand: "import",
    status: args.dryRun ? "dry-run" : "completed",
    source: args.from,
    totalFiles: stats.totalFiles,
    copied: stats.copied,
    attachmentsCopied: stats.attachmentsCopied,
    skippedSecrets: stats.skippedSecrets,
    skippedLarge: stats.skippedLarge,
    classified: stats.classified,
    frontmatterInjected: stats.frontmatterInjected,
    frontmatterPreserved: stats.frontmatterPreserved,
    systemDirsCreated,
    skipped: stats.skipped,
    collisions: stats.collisions.length,
    collidedFiles: stats.collisions,
    links,
    nextActions,
  };
}

async function walkAndImport(
  rootSource: string,
  currentDir: string,
  dataDir: string,
  dryRun: boolean,
  stats: ImportStats,
): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const e of entries) {
    const sourcePath = join(currentDir, e.name);
    if (e.isDirectory()) {
      if (IMPORT_SKIP_DIRS.has(e.name.toLowerCase())) continue;
      await walkAndImport(rootSource, sourcePath, dataDir, dryRun, stats);
    } else if (e.isFile()) {
      if (IMPORT_SKIP_FILES.has(e.name)) {
        stats.skipped++;
        continue;
      }
      // Never import credential material — applies to markdown and attachments
      // alike (a note inside a `secrets/` folder is just as sensitive). A CLI
      // can't pause to ask, so we skip and surface it.
      const relPath = sourcePath
        .substring(rootSource.length)
        .replace(/^[/\\]/, "");
      if (isSecretPath(relPath, e.name)) {
        stats.skippedSecrets.push(relPath);
        stats.skipped++;
        continue;
      }
      if (!e.name.toLowerCase().endsWith(".md")) {
        // Non-markdown file = attachment (image, PDF, docx, script, …). Copy
        // it byte-for-byte into the preserved layout so wiki links and embeds
        // that point at it keep resolving. No frontmatter, no classification.
        // `.md` is matched case-insensitively so `README.MD` is still imported
        // AS markdown (not raw-copied as a binary attachment).
        await importAttachment(sourcePath, relPath, e.name, dataDir, dryRun, stats);
        continue;
      }
      stats.totalFiles++;

      const raw = await readFile(sourcePath, "utf8");
      const parsed = parseFrontmatter<Record<string, unknown>>(raw);
      const hasFrontmatter = Object.keys(parsed.frontmatter).length > 0;

      const category = classifyFile(
        sourcePath,
        rootSource,
        e.name,
        parsed.frontmatter,
      );
      stats.classified[category]++;

      if (hasFrontmatter) {
        stats.frontmatterPreserved++;
      } else {
        stats.frontmatterInjected++;
      }

      if (!dryRun) {
        const fileStat = await stat(sourcePath);
        const enhanced = enhanceFrontmatter(
          parsed.frontmatter,
          category,
          fileStat.birthtime,
          fileStat.mtime,
          sourcePath,
          rootSource,
        );
        const targetPath = computeTargetPath(
          category,
          sourcePath,
          rootSource,
          dataDir,
          e.name,
        );
        await mkdir(dirname(targetPath), { recursive: true });
        const out = serializeFrontmatter({
          frontmatter: enhanced,
          body: parsed.body,
        });
        // Auto-classification flattens many source files to
        // data/<category>/<basename>, so two sources sharing a basename — or a
        // source colliding with a file already in the instance — would map to
        // the same target. Write with exclusive-create ("wx") so we never
        // overwrite: on collision we skip the file and record it instead of
        // silently clobbering (data loss the user could not see).
        try {
          await writeFile(targetPath, out, { encoding: "utf8", flag: "wx" });
          stats.copied++;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "EEXIST") {
            stats.collisions.push(
              sourcePath.substring(rootSource.length).replace(/^[/\\]/, ""),
            );
          } else {
            throw e;
          }
        }
      }
    }
  }
}

/**
 * Import a single non-markdown file (an attachment). Unlike markdown, it is
 * copied **byte-for-byte** (a utf8 read + re-serialize would corrupt binaries)
 * into the **preserved** layout (no date/type classification, no frontmatter),
 * with `COPYFILE_EXCL` so an existing target is never overwritten. Oversized
 * files are skipped and recorded. (Credential material is filtered out by the
 * caller before we get here, so it applies to markdown too.)
 */
async function importAttachment(
  sourcePath: string,
  relPath: string,
  filename: string,
  dataDir: string,
  dryRun: boolean,
  stats: ImportStats,
): Promise<void> {
  let info;
  try {
    info = await stat(sourcePath);
  } catch {
    // Vanished/unreadable between readdir and stat — count as skipped, not a
    // hard failure (best-effort import).
    stats.skipped++;
    return;
  }
  if (info.size > IMPORT_MAX_ATTACHMENT_BYTES) {
    const mb = Math.round(info.size / (1024 * 1024));
    stats.skippedLarge.push(`${relPath} (${mb} MB)`);
    stats.skipped++;
    return;
  }

  // Eligible attachment: counts toward totalFiles even in a dry-run (mirrors
  // how markdown is counted), and records its extension so the post-import
  // link check treats it as a valid target. `copied`/`attachmentsCopied`
  // stays at the write below, so a dry-run reports 0 copied.
  stats.totalFiles++;
  const ext = extname(filename);
  if (ext) stats.importedExtensions.add(ext);

  if (dryRun) return;

  const targetPath = join(dataDir, relPath);
  await mkdir(dirname(targetPath), { recursive: true });
  try {
    await copyFile(sourcePath, targetPath, constants.COPYFILE_EXCL);
    stats.attachmentsCopied++;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      stats.collisions.push(relPath);
    } else {
      throw e;
    }
  }
}

/**
 * True when a path looks like credential material we should not copy during
 * import. Best-effort denylist (case-insensitive) over the file extension, the
 * exact filename, and any ancestor directory in the source-relative path.
 */
function isSecretPath(relPath: string, filename: string): boolean {
  const lowerName = filename.toLowerCase();
  if (lowerName === ".env" || lowerName.startsWith(".env.")) return true;
  if (SECRET_FILE_NAMES.has(lowerName)) return true;
  if (SECRET_FILE_EXTS.has(extname(lowerName))) return true;
  const parts = relPath.split(/[/\\]/);
  // Check ancestor directories only (exclude the final filename segment).
  for (let i = 0; i < parts.length - 1; i++) {
    if (SECRET_DIR_NAMES.has(parts[i]!.toLowerCase())) return true;
  }
  return false;
}

function classifyFile(
  sourcePath: string,
  rootSource: string,
  filename: string,
  frontmatter: Record<string, unknown>,
): ImportCategory {
  const type = String(frontmatter.type ?? "").toLowerCase();
  if (type === "worklog" || LEGACY_WORKLOG_TYPES.has(type)) return "worklog";
  if (type === "decision-log" || type === "decision") return "decisionLog";
  if (type === "runbook") return "runbooks";
  if (type === "hub") return "hubs";
  if (type === "memory" || type === "user") return "memory";

  if (filename.startsWith("_HUB-")) return "hubs";
  if (FILENAME_DATE_PATTERN.test(filename)) return "worklog";

  const relPath = sourcePath
    .substring(rootSource.length)
    .replace(/^[/\\]/, "");
  const parts = relPath.split(/[/\\]/).map((p) => p.toLowerCase());
  for (const part of parts) {
    if (WORKLOG_FOLDER_NAMES.has(part)) return "worklog";
    if (DECISION_FOLDER_NAMES.has(part)) return "decisionLog";
    if (RUNBOOK_FOLDER_NAMES.has(part)) return "runbooks";
    if (HUB_FOLDER_NAMES.has(part)) return "hubs";
    if (MEMORY_FOLDER_NAMES.has(part)) return "memory";
  }

  return "preserved";
}

function computeTargetPath(
  category: ImportCategory,
  sourcePath: string,
  rootSource: string,
  dataDir: string,
  filename: string,
): string {
  // computeTargetPath is markdown-only (non-md attachments keep their exact
  // name via importAttachment). Normalize the markdown extension to lowercase
  // `.md` so the link/lint checkers — which match `.md` case-sensitively —
  // actually scan it. Source `README.MD` → `data/README.md`.
  const mdName = withMdExtension(filename);
  if (category === "preserved") {
    const relPath = withMdExtension(
      sourcePath.substring(rootSource.length).replace(/^[/\\]/, ""),
    );
    return join(dataDir, relPath);
  }
  if (category === "worklog") {
    const match = mdName.match(/^(\d{4})-(\d{2})-/);
    if (match) {
      return join(dataDir, "worklog", match[1]!, match[2]!, mdName);
    }
    const d = new Date();
    const y = String(d.getFullYear());
    const m = String(d.getMonth() + 1).padStart(2, "0");
    return join(dataDir, "worklog", y, m, mdName);
  }
  if (category === "decisionLog") return join(dataDir, "decision-log", mdName);
  if (category === "runbooks") return join(dataDir, "runbooks", mdName);
  if (category === "hubs") return join(dataDir, "hubs", mdName);
  if (category === "memory") return join(dataDir, "_memory", mdName);
  return join(dataDir, mdName);
}

/**
 * Normalize a markdown filename/path so its extension is lowercase `.md`
 * (`README.MD` → `README.md`), leaving the rest untouched. Only changes a
 * `.md`-case extension; non-markdown names pass through unchanged.
 */
function withMdExtension(name: string): string {
  const ext = extname(name);
  if (ext.toLowerCase() === ".md") {
    return name.slice(0, name.length - ext.length) + ".md";
  }
  return name;
}

function enhanceFrontmatter(
  frontmatter: Record<string, unknown>,
  category: ImportCategory,
  birthtime: Date,
  mtime: Date,
  sourcePath: string,
  rootSource: string,
): Record<string, unknown> {
  const enhanced: Record<string, unknown> = { ...frontmatter };

  const existingType = String(enhanced.type ?? "").toLowerCase();
  if (!existingType) {
    const typeMap: Record<ImportCategory, string> = {
      worklog: "worklog",
      decisionLog: "decision-log",
      runbooks: "runbook",
      hubs: "hub",
      memory: "memory",
      preserved: "note",
    };
    enhanced.type = typeMap[category];
  } else if (LEGACY_WORKLOG_TYPES.has(existingType)) {
    enhanced.type = "worklog";
  }

  if (Array.isArray(enhanced.tags)) {
    enhanced.tags = enhanced.tags.map((t) => {
      const s = String(t).toLowerCase();
      if (LEGACY_WORKLOG_TYPES.has(s)) return "worklog";
      return t;
    });
  }

  if (!enhanced.created) {
    enhanced.created = formatYmd(birthtime);
  }
  if (!enhanced.updated) {
    enhanced.updated = formatYmd(mtime);
  }

  if (!enhanced.privacy) {
    const relLower = sourcePath
      .substring(rootSource.length)
      .toLowerCase();
    if (
      relLower.includes("personal-records") ||
      relLower.includes("personal_records")
    ) {
      enhanced.privacy = "personal";
    } else {
      enhanced.privacy = "internal";
    }
  }

  return enhanced;
}

function formatYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

const DOCTOR_SYSTEM_DIRS = [
  "_memory",
  "worklog",
  "decision-log",
  "runbooks",
  "hubs",
] as const;

const RUNBOOK_AGING_DAYS = 90;
const NODE_MIN_MAJOR = 18;

async function runDoctor(
  input: CommandInput,
  tokens: readonly string[] = [],
): Promise<VortexDoctorResult> {
  const { dataDir, repoRoot } = input.context;
  const checks: DoctorCheck[] = [];

  // `--repair-manifest`: bootstrap the ownership manifest for an instance that
  // lacks one (adoption). Runs before the checks so the manifest check below
  // reflects the repaired state. No-op (and reported) when one already exists.
  let repairNote: string | undefined;
  if (tokens.includes("--repair-manifest")) {
    const r = await repairOwnershipManifest(input.context, resolveTemplatesDir());
    repairNote =
      r.status === "created"
        ? `Adopted this instance: wrote ownership manifest tracking ${r.fileCount} framework file(s). \`vortex update\` is now available.`
        : r.status === "already-present"
          ? `Ownership manifest already present (${r.fileCount} file(s) tracked) — left untouched. Use \`vortex update\` to refresh templates.`
          : r.status === "unreadable"
            ? "Ownership manifest exists but is unreadable/corrupt — NOT overwritten. Restore it from data/.vortex/backups/, or delete it and re-run `--repair-manifest`."
            : "Could not write the ownership manifest — no shipped template index found (reinstall @vortex-os/base).";
  }

  checks.push(checkSystemDirs(dataDir));
  checks.push(checkUserProfile(dataDir));
  checks.push(await checkIndexes(dataDir));
  // Attachments (non-md files imported into the tree) are valid wiki-link
  // targets. Collect their extensions once and hand them to both link checks
  // so `[[contract.pdf]]`/`![[diagram.png]]` aren't reported as broken.
  const attachmentExts = await collectAttachmentExtensions(dataDir);
  checks.push(await checkWikilinks(dataDir, attachmentExts));
  checks.push(await checkFrontmatterLint(dataDir, attachmentExts));
  checks.push(await checkRunbookAging(dataDir));
  checks.push(checkNodeVersion());
  checks.push(await checkGitRemote(repoRoot));
  checks.push(await checkOwnershipManifest(input.context));
  checks.push(await checkControlBytes(dataDir));

  const summary = { pass: 0, warn: 0, fail: 0, info: 0 };
  for (const c of checks) summary[c.status]++;

  const status: VortexDoctorResult["status"] =
    summary.fail > 0 ? "errors" : summary.warn > 0 ? "warnings" : "ok";

  const nextActions: string[] = [];
  if (repairNote) nextActions.push(repairNote);
  if (summary.fail > 0) {
    nextActions.push(
      `${summary.fail} check(s) failed. Address them before relying on the instance.`,
    );
  }
  if (summary.warn > 0) {
    nextActions.push(
      `${summary.warn} warning(s). Review the detail lines — most are recoverable in one command.`,
    );
  }
  if (status === "ok") {
    nextActions.push(
      "All checks pass. Run `/vortex status` for activity counts or `/log <section>` to keep working.",
    );
  }

  return { subcommand: "doctor", status, checks, summary, nextActions };
}

/**
 * Report the update ownership manifest's health: present? consistent with disk?
 * `warn` when there is no manifest (adopt with `vortex doctor --repair-manifest`)
 * or a tracked framework file has gone missing (an update would restore it);
 * otherwise `pass`, with a count of stock vs you-edited vs your-own files so the
 * user knows an update will refresh the stock ones and never overwrite edits.
 */
async function checkOwnershipManifest(ctx: CommandInput["context"]): Promise<DoctorCheck> {
  const d = await inspectOwnership(ctx);
  if (d.malformed) {
    return {
      id: "ownership-manifest",
      label: "update ownership manifest readable",
      status: "warn",
      detail:
        "data/.vortex/ownership.json exists but is unreadable/corrupt. Restore it from " +
        "data/.vortex/backups/, or delete it and run `/vortex doctor --repair-manifest` to re-adopt.",
    };
  }
  if (!d.present) {
    return {
      id: "ownership-manifest",
      label: "update ownership manifest present",
      status: "warn",
      detail:
        "No data/.vortex/ownership.json (this instance predates the update lifecycle). " +
        "Run `/vortex doctor --repair-manifest` to adopt it — required before `/vortex update`.",
    };
  }
  const counts =
    `${d.total} framework file(s) tracked: ${d.pristine} stock, ${d.modified} you-edited, ${d.unmanaged} your-own` +
    (d.missing > 0 ? `, ${d.missing} missing` : "");
  if (d.missing > 0) {
    return {
      id: "ownership-manifest",
      label: "update ownership manifest consistent",
      status: "warn",
      detail: `${counts}. \`/vortex update\` will restore the missing framework file(s).`,
    };
  }
  return {
    id: "ownership-manifest",
    label: "update ownership manifest consistent",
    status: "pass",
    detail: `${counts}. \`/vortex update\` refreshes the stock files and leaves your edits untouched.`,
  };
}

/** Text-file extensions worth scanning for stray control bytes (authored prose/config). */
const CONTROL_SCAN_EXT = new Set([".md", ".json"]);

/**
 * Flag stray control bytes in authored text files under `data/`. A literal
 * control char (e.g. a NUL pasted into worklog prose, or written instead of a
 * `\uXXXX` escape) makes the file "binary" to git/grep/editors and recurs
 * silently. Scans `.md`/`.json` only — binary attachments (.docx/.hwp/…)
 * legitimately contain NUL and are skipped, as are the derived
 * `_session-archive/` and framework `.vortex/` trees. `warn` (recoverable) when
 * any is found, naming the files; `pass` when clean.
 */
async function checkControlBytes(dataDir: string): Promise<DoctorCheck> {
  const offenders: string[] = [];
  const SKIP_DIRS = new Set(["_session-archive", ".vortex", "node_modules", ".git"]);
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        await walk(p);
      } else if (e.isFile() && CONTROL_SCAN_EXT.has(extname(e.name).toLowerCase())) {
        try {
          const buf = await readFile(p);
          for (let i = 0; i < buf.length; i++) {
            const x = buf[i]!;
            if (x < 32 && x !== 9 && x !== 10 && x !== 13) {
              offenders.push(`${relative(dataDir, p).replace(/\\/g, "/")} @ byte ${i}`);
              break;
            }
          }
        } catch {
          // unreadable — skip
        }
      }
    }
  }
  await walk(dataDir);
  if (offenders.length === 0) {
    return { id: "control-bytes", label: "no stray control bytes in text files", status: "pass" };
  }
  const shown = offenders.slice(0, 5).join("; ");
  const more = offenders.length > 5 ? ` (+${offenders.length - 5} more)` : "";
  return {
    id: "control-bytes",
    label: "no stray control bytes in text files",
    status: "warn",
    detail:
      `Stray control byte(s) in: ${shown}${more}. A literal control char (write it as a \\uXXXX escape, ` +
      "or describe it in words) makes the file binary to git/grep/editors.",
  };
}

function checkSystemDirs(dataDir: string): DoctorCheck {
  const missing = DOCTOR_SYSTEM_DIRS.filter(
    (d) => !existsSync(join(dataDir, d)),
  );
  if (missing.length === 0) {
    return {
      id: "system-dirs",
      label: "vortex system directories present",
      status: "pass",
    };
  }
  return {
    id: "system-dirs",
    label: "vortex system directories present",
    status: "fail",
    detail: `Missing: ${missing.join(", ")}. Run \`/vortex init\` or create them manually.`,
  };
}

function checkUserProfile(dataDir: string): DoctorCheck {
  const profilePath = join(dataDir, "_memory", "user_profile.md");
  if (existsSync(profilePath)) {
    return {
      id: "user-profile",
      label: "user_profile.md exists",
      status: "pass",
    };
  }
  return {
    id: "user-profile",
    label: "user_profile.md exists",
    status: "fail",
    detail:
      "Missing _memory/user_profile.md. Run `/vortex init` to bootstrap the instance.",
  };
}

async function checkIndexes(dataDir: string): Promise<DoctorCheck> {
  const missing: string[] = [];
  for (const d of DOCTOR_SYSTEM_DIRS) {
    const dirPath = join(dataDir, d);
    if (!existsSync(dirPath)) continue;
    const indexPath = join(dirPath, "_INDEX.md");
    if (!existsSync(indexPath)) missing.push(`${d}/_INDEX.md`);
  }
  if (missing.length === 0) {
    return {
      id: "indexes",
      label: "_INDEX.md present in each system directory",
      status: "pass",
    };
  }
  return {
    id: "indexes",
    label: "_INDEX.md present in each system directory",
    status: "warn",
    detail: `Missing: ${missing.join(", ")}. Run \`/reindex\` to generate them.`,
  };
}

/**
 * Collect the distinct non-markdown file extensions present anywhere under
 * `dataDir` (dot-directories like `.git`/`.vortex` excluded), preserving their
 * on-disk case so the case-sensitive link index matches them. These become
 * valid wiki-link targets for the doctor link checks — without them every
 * `[[attachment.pdf]]` would be reported broken. Best-effort: read errors on a
 * subtree are skipped, never thrown.
 */
async function collectAttachmentExtensions(dataDir: string): Promise<string[]> {
  const exts = new Set<string>();
  const stack: string[] = [dataDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        // Skip dot-dirs (`.git`/`.vortex`) and noisy system trees: the session
        // archive holds many `.jsonl` that aren't wiki-link targets, and
        // `node_modules` isn't user content. (The link checkers still walk
        // these for `.md`; we just don't want their extensions polluting the
        // valid-target set or slowing this scan.)
        if (
          e.name.startsWith(".") ||
          e.name === "_session-archive" ||
          e.name === "node_modules"
        ) {
          continue;
        }
        stack.push(join(current, e.name));
      } else if (e.isFile()) {
        const ext = extname(e.name);
        // Exclude markdown (any case) — it's the scan source, not an
        // attachment target. (Imported markdown is normalized to lowercase
        // `.md`; a stray uppercase `.MD` left by other tools isn't scanned by
        // the checkers, a pre-existing case-sensitivity limitation.)
        if (ext && ext.toLowerCase() !== ".md") exts.add(ext);
      }
    }
  }
  return [...exts];
}

async function checkWikilinks(
  dataDir: string,
  additionalExtensions: readonly string[] = [],
): Promise<DoctorCheck> {
  try {
    const result = await checkDirectory(dataDir, {
      caseInsensitive: true,
      additionalExtensions,
    });
    if (result.totalLinks === 0) {
      return {
        id: "wikilinks",
        label: "wiki links resolve",
        status: "pass",
        detail: "No wiki links found.",
      };
    }
    const broken = result.broken.length;
    const ambiguous = result.ambiguous.length;
    if (broken === 0 && ambiguous === 0) {
      return {
        id: "wikilinks",
        label: "wiki links resolve",
        status: "pass",
        detail: `${result.resolved}/${result.totalLinks} resolved across ${result.filesScanned} files.`,
      };
    }
    return {
      id: "wikilinks",
      label: "wiki links resolve",
      status: "warn",
      detail: `${broken} broken, ${ambiguous} ambiguous out of ${result.totalLinks} total. Curate or run a rewrite pass.`,
    };
  } catch (e) {
    return {
      id: "wikilinks",
      label: "wiki links resolve",
      status: "warn",
      detail: `Could not scan: ${(e as Error).message}`,
    };
  }
}

async function checkFrontmatterLint(
  dataDir: string,
  additionalExtensions: readonly string[] = [],
): Promise<DoctorCheck> {
  try {
    const report = await lintDirectory({
      dir: dataDir,
      rules: [
        requireFrontmatter({ required: ["type"] }),
        privacyValid(),
        wikiLinkResolves({
          searchRoot: dataDir,
          extensions: [".md", ...additionalExtensions],
        }),
      ],
    });
    const errors = report.findings.filter((f) => f.severity === "error").length;
    const warnings = report.findings.filter(
      (f) => f.severity === "warning",
    ).length;
    if (errors === 0 && warnings === 0) {
      return {
        id: "frontmatter-lint",
        label: "frontmatter / privacy / wiki-link rules",
        status: "pass",
        detail: `${report.filesScanned} files scanned, 0 findings.`,
      };
    }
    if (errors > 0) {
      return {
        id: "frontmatter-lint",
        label: "frontmatter / privacy / wiki-link rules",
        status: "fail",
        detail: `${errors} error(s), ${warnings} warning(s) across ${report.filesScanned} files.`,
      };
    }
    return {
      id: "frontmatter-lint",
      label: "frontmatter / privacy / wiki-link rules",
      status: "warn",
      detail: `${warnings} warning(s) across ${report.filesScanned} files.`,
    };
  } catch (e) {
    return {
      id: "frontmatter-lint",
      label: "frontmatter / privacy / wiki-link rules",
      status: "warn",
      detail: `Could not lint: ${(e as Error).message}`,
    };
  }
}

async function checkRunbookAging(dataDir: string): Promise<DoctorCheck> {
  const runbooksDir = join(dataDir, "runbooks");
  if (!existsSync(runbooksDir)) {
    return {
      id: "runbook-aging",
      label: `runbooks tested within ${RUNBOOK_AGING_DAYS} days`,
      status: "pass",
      detail: "No runbooks directory.",
    };
  }
  const stale: string[] = [];
  let total = 0;
  const cutoff = Date.now() - RUNBOOK_AGING_DAYS * 24 * 60 * 60 * 1000;
  try {
    const entries = await readdir(runbooksDir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith(".md")) continue;
      if (
        e.name === "README.md" ||
        e.name === "_INDEX.md" ||
        e.name.startsWith("_TEMPLATE")
      ) {
        continue;
      }
      total++;
      const filePath = join(runbooksDir, e.name);
      const raw = await readFile(filePath, "utf8");
      const { frontmatter } = parseFrontmatter<{ last_tested?: string }>(raw);
      if (!frontmatter.last_tested) {
        stale.push(`${e.name} (no last_tested)`);
        continue;
      }
      const testedAt = new Date(String(frontmatter.last_tested)).getTime();
      if (Number.isNaN(testedAt) || testedAt < cutoff) {
        stale.push(`${e.name} (${String(frontmatter.last_tested)})`);
      }
    }
  } catch (e) {
    return {
      id: "runbook-aging",
      label: `runbooks tested within ${RUNBOOK_AGING_DAYS} days`,
      status: "warn",
      detail: `Could not scan: ${(e as Error).message}`,
    };
  }
  if (total === 0 || stale.length === 0) {
    return {
      id: "runbook-aging",
      label: `runbooks tested within ${RUNBOOK_AGING_DAYS} days`,
      status: "pass",
      detail: total === 0 ? "No runbooks." : `${total} runbook(s), all fresh.`,
    };
  }
  return {
    id: "runbook-aging",
    label: `runbooks tested within ${RUNBOOK_AGING_DAYS} days`,
    status: "warn",
    detail:
      `${stale.length}/${total} runbook(s) stale or untested: ${stale.slice(0, 3).join("; ")}${stale.length > 3 ? "…" : ""}. ` +
      `Even rarely-used runbooks stay valuable — re-verify when the environment changes, do not delete.`,
  };
}

function checkNodeVersion(): DoctorCheck {
  const raw = process.version; // e.g. "v22.17.0"
  const match = raw.match(/^v?(\d+)\./);
  if (!match) {
    return {
      id: "node-version",
      label: `node >= ${NODE_MIN_MAJOR}`,
      status: "warn",
      detail: `Could not parse node version "${raw}".`,
    };
  }
  const major = Number.parseInt(match[1]!, 10);
  if (major >= NODE_MIN_MAJOR) {
    return {
      id: "node-version",
      label: `node >= ${NODE_MIN_MAJOR}`,
      status: "pass",
      detail: `Running ${raw}.`,
    };
  }
  return {
    id: "node-version",
    label: `node >= ${NODE_MIN_MAJOR}`,
    status: "fail",
    detail: `Found ${raw}. TypeScript modules require node ${NODE_MIN_MAJOR} or later. Upgrade node.`,
  };
}

async function checkGitRemote(repoRoot: string): Promise<DoctorCheck> {
  const gitConfig = join(repoRoot, ".git", "config");
  if (!existsSync(gitConfig)) {
    return {
      id: "git-remote",
      label: "git remote for sync",
      status: "info",
      detail:
        "Not a git repository. VortEX works fine without git, but git + a hosted remote (GitHub, Gitea, GitLab) is recommended if you want to sync across machines (work / home / USB).",
    };
  }
  try {
    const raw = await readFile(gitConfig, "utf8");
    const match = raw.match(/\[remote "origin"\][\s\S]*?url\s*=\s*(.+)/);
    if (!match) {
      return {
        id: "git-remote",
        label: "git remote for sync",
        status: "info",
        detail:
          "Git repo present but no `origin` remote configured. Add one (`git remote add origin <url>`) if you want cross-machine sync.",
      };
    }
    return {
      id: "git-remote",
      label: "git remote for sync",
      status: "pass",
      detail: `origin = ${match[1]!.trim()}`,
    };
  } catch (e) {
    return {
      id: "git-remote",
      label: "git remote for sync",
      status: "info",
      detail: `Could not read .git/config: ${(e as Error).message}`,
    };
  }
}

async function detectExternalFolders(
  excludePath: string,
): Promise<VortexInitResult["externalFolders"]> {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
  if (!home) return undefined;
  const candidates = [
    join(home, "Documents", "obsidian-vault"),
    join(home, "Documents", "notes"),
    join(home, "Documents", "Notebook"),
    join(home, "notes"),
    join(home, "Notes"),
  ];
  const excludeNorm = excludePath.replace(/[/\\]+$/, "");
  const found: { path: string; basename: string; mdCount: number }[] = [];
  for (const candidate of candidates) {
    const candNorm = candidate.replace(/[/\\]+$/, "");
    // Skip if the candidate is the same as, contains, or is contained by the
    // instance — avoid suggesting self-import.
    if (
      candNorm === excludeNorm ||
      candNorm.startsWith(excludeNorm + "/") ||
      candNorm.startsWith(excludeNorm + "\\") ||
      excludeNorm.startsWith(candNorm + "/") ||
      excludeNorm.startsWith(candNorm + "\\")
    ) {
      continue;
    }
    if (!existsSync(candidate)) continue;
    let mdCount = 0;
    try {
      mdCount = await countMarkdown(candidate, true);
    } catch {
      continue;
    }
    if (mdCount === 0) continue;
    found.push({ path: candidate, basename: basename(candidate), mdCount });
  }
  return found.length > 0 ? found : undefined;
}

interface SyncArgs {
  skipPull?: boolean;
  skipInstall?: boolean;
  skipBuild?: boolean;
  skipVerify?: boolean;
  dryRun?: boolean;
}

function parseSyncArgs(tokens: readonly string[]): SyncArgs {
  const args: SyncArgs = {};
  for (const t of tokens) {
    if (t === "--skip-pull") args.skipPull = true;
    else if (t === "--skip-install") args.skipInstall = true;
    else if (t === "--skip-build") args.skipBuild = true;
    else if (t === "--skip-verify") args.skipVerify = true;
    else if (t === "--dry-run") args.dryRun = true;
  }
  return args;
}

interface SyncStepPlan {
  readonly id: VortexSyncStepId;
  readonly label: string;
  readonly cmd: string;
  readonly cmdArgs: readonly string[];
  readonly skip: boolean;
}

async function runSync(
  input: CommandInput,
  tokens: readonly string[],
): Promise<VortexSyncResult> {
  const args = parseSyncArgs(tokens);
  const { repoRoot } = input.context;

  const plan: readonly SyncStepPlan[] = [
    {
      id: "pull",
      label: "git pull",
      cmd: "git",
      cmdArgs: ["pull"],
      skip: args.skipPull ?? false,
    },
    {
      id: "install",
      label: "npm install",
      cmd: "npm",
      cmdArgs: ["install"],
      skip: args.skipInstall ?? false,
    },
    {
      id: "build",
      label: "npm run build",
      cmd: "npm",
      cmdArgs: ["run", "build"],
      skip: args.skipBuild ?? false,
    },
    {
      id: "verify",
      label: "npm run verify",
      cmd: "npm",
      cmdArgs: ["run", "verify"],
      skip: args.skipVerify ?? false,
    },
  ];

  if (args.dryRun) {
    const steps: VortexSyncStep[] = plan.map((p) => ({
      id: p.id,
      label: p.label,
      status: p.skip ? "skipped" : "ok",
    }));
    return {
      subcommand: "sync",
      status: "dry-run",
      steps,
      nextActions: [
        "Dry-run only — no commands executed.",
        "Re-run without --dry-run to apply.",
      ],
    };
  }

  const steps: VortexSyncStep[] = [];
  for (const p of plan) {
    if (p.skip) {
      steps.push({ id: p.id, label: p.label, status: "skipped" });
      continue;
    }
    const result = await runShellCommand(p.cmd, p.cmdArgs, repoRoot);
    const step: VortexSyncStep = {
      id: p.id,
      label: p.label,
      status: result.exitCode === 0 ? "ok" : "failed",
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      stdoutTail: result.stdoutTail,
      stderrTail: result.stderrTail,
    };
    steps.push(step);
    if (step.status === "failed") {
      return {
        subcommand: "sync",
        status: "failed",
        steps,
        failedAt: p.id,
        nextActions: [
          `\`${p.label}\` failed with exit code ${result.exitCode}.`,
          "Review the stdoutTail / stderrTail and fix the underlying issue, then re-run.",
          "You can skip already-passed earlier steps with --skip-pull / --skip-install / --skip-build / --skip-verify.",
        ],
      };
    }
  }

  const ranCount = steps.filter((s) => s.status === "ok").length;
  return {
    subcommand: "sync",
    status: "completed",
    steps,
    nextActions: [
      `All ${ranCount} step(s) passed. Your framework checkout is up-to-date and verified.`,
      "Run `/vortex status` for an instance-side snapshot.",
    ],
  };
}

interface ShellCommandResult {
  exitCode: number;
  durationMs: number;
  stdoutTail: string;
  stderrTail: string;
}

const SYNC_TAIL_LENGTH = 1000;

async function runShellCommand(
  cmd: string,
  cmdArgs: readonly string[],
  cwd: string,
): Promise<ShellCommandResult> {
  const start = Date.now();
  return new Promise<ShellCommandResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    // shell: true is required so that platform-native launchers find
    // batch/cmd wrappers (e.g. npm.cmd on Windows). Inputs come from a
    // hardcoded plan above — no user-supplied strings reach the shell.
    const child = spawn(cmd, [...cmdArgs], { cwd, shell: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      resolve({
        exitCode: code ?? -1,
        durationMs: Date.now() - start,
        stdoutTail: tailString(stdout, SYNC_TAIL_LENGTH),
        stderrTail: tailString(stderr, SYNC_TAIL_LENGTH),
      });
    });
    child.on("error", (err) => {
      resolve({
        exitCode: -1,
        durationMs: Date.now() - start,
        stdoutTail: tailString(stdout, SYNC_TAIL_LENGTH),
        stderrTail: tailString(
          stderr + "\n[spawn error] " + err.message,
          SYNC_TAIL_LENGTH,
        ),
      });
    });
  });
}

function tailString(s: string, n: number): string {
  if (s.length <= n) return s;
  return "..." + s.slice(-n);
}
