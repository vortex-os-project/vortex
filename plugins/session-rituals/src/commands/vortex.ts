import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseFrontmatter } from "@vortex-os/core";
import { WorklogStore } from "@vortex-os/worklog";
import type { Command, CommandInput } from "@vortex-os/slash-commands";

/**
 * `/vortex <sub>` — Root command for VortEX instance operations.
 *
 * Subcommands:
 *   init    — first-time setup wizard (creates user profile memory, first worklog, first topic hub)
 *   status  — (planned) instance state report
 *   import  — (planned) bring an existing folder into data/imported/
 *   doctor  — (planned) diagnose common setup issues
 *   help    — list available subcommands
 *
 * Phase 8 ships `init` and `help` as active; the rest are stubs that
 * advertise their planned name so users can discover them.
 */

const PLANNED_SUBS = ["import", "doctor"] as const;
type PlannedSub = (typeof PLANNED_SUBS)[number];

export interface VortexInitResult {
  readonly subcommand: "init";
  readonly status: "completed" | "needs-input" | "already-initialized";
  readonly created: readonly string[];
  readonly nextActions: readonly string[];
  readonly missingInputs?: readonly { name: string; prompt: string }[];
}

export interface VortexPlannedResult {
  readonly subcommand: PlannedSub | "unknown";
  readonly status: "not-implemented";
  readonly message: string;
}

export interface VortexHelpResult {
  readonly subcommand: "help";
  readonly status: "ok";
  readonly subcommands: readonly {
    readonly name: string;
    readonly description: string;
    readonly state: "active" | "planned";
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

export type VortexResult =
  | VortexInitResult
  | VortexStatusResult
  | VortexPlannedResult
  | VortexHelpResult;

export const vortexCommand: Command<VortexResult> = {
  name: "vortex",
  description:
    "VortEX root command. Subcommands: init | status | import | doctor | help.",
  args: [
    {
      name: "sub",
      description: "Subcommand (init|status|import|doctor|help).",
      required: false,
    },
  ],
  handler: async (input: CommandInput): Promise<VortexResult> => {
    const tokens = tokenize(input.rest);
    const sub = (tokens[0] ?? "help") as string;
    const restAfterSub = tokens.slice(1);

    if (sub === "init") return runInit(input, restAfterSub);
    if (sub === "status") return runStatus(input);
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
          "First-time setup wizard. Creates user profile memory, first worklog, first topic hub.",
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
          "Bring an existing folder into data/imported/ for gradual sorting.",
        state: "planned",
      },
      {
        name: "doctor",
        description:
          "Diagnose common setup issues (missing modules, broken links).",
        state: "planned",
      },
      { name: "help", description: "Show this list.", state: "active" },
    ],
  };
}

interface InitArgs {
  name?: string;
  role?: string;
  task?: string;
  force?: boolean;
}

async function runInit(
  input: CommandInput,
  tokens: readonly string[],
): Promise<VortexInitResult> {
  const args = parseInitArgs(tokens);
  const { dataDir } = input.context;

  const requiredDirs = ["_memory", "worklog", "decision-log", "hubs", "inbox"];
  for (const d of requiredDirs) {
    const p = join(dataDir, d);
    if (!existsSync(p)) await mkdir(p, { recursive: true });
  }

  const profilePath = join(dataDir, "_memory", "user_profile.md");
  if (existsSync(profilePath) && !args.force) {
    return {
      subcommand: "init",
      status: "already-initialized",
      created: [],
      nextActions: [
        `VortEX instance is already initialized (${profilePath} exists).`,
        "To re-run, pass `--force` (existing user_profile / first worklog / first hub will be overwritten).",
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
  const created: string[] = [];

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

  const hubSlug = slugify(args.role!);
  const hubPath = join(dataDir, "hubs", `_HUB-${hubSlug}.md`);
  await writeFile(
    hubPath,
    renderFirstHub(args.role!, today),
    "utf8",
  );
  created.push(hubPath);

  return {
    subcommand: "init",
    status: "completed",
    created,
    nextActions: [
      `Done. Created ${created.length} files.`,
      "Next 3 things you can try right now:",
      "  /log <one-line update>       — append a section to today's worklog",
      "  /decision <slug> <title>     — record a decision",
      "  /session-start               — daily start-of-session report",
      `Open ${worklogPath} to see your first worklog — it already names "${args.task!}".`,
    ],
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

Linked: [[_HUB-${slugify(role)}]] — primary topic hub.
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

function renderFirstHub(role: string, date: string): string {
  return `---
type: hub
status: active
privacy: internal
created: ${date}
updated: ${date}
tags: [hub, ${slugify(role)}]
---

# ${role} Hub

> Topic hub for everything related to ${role}. Auto-created by \`/vortex init\`. Edit freely.

## Active worklogs

- (link your ${role}-related worklogs here as you accumulate them)

## Decisions

- (link Decision Log entries here)

## Memories

- (link \`_memory/*.md\` entries here)

## External references

- (links, dashboards, repos, etc.)
`;
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9가-힣]+/g, "-")
    .replace(/^-+|-+$/g, "");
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
