#!/usr/bin/env node
// vortex — headless runner for the deterministic ritual commands.
//
// The agent-mediated integration layer for Claude Code (and any agent host):
// a `.claude/commands/*.md` prompt tells the agent to run a subcommand here,
// then the agent presents/judges the JSON result. This keeps the *judgment*
// with the agent (no API key, no programmatic LLM invoker) while the
// deterministic work — search, read, synthesize from existing records — runs
// here over the @vortex-os libraries.
//
// Usage:
//   vortex <command> [args...]     run a ritual command, print its result as JSON
//   vortex --list                  list available commands
//
// Examples:
//   vortex recall "vector design" --k 5
//   vortex agenda
//
// Repo root resolves from VORTEX_REPO_ROOT, else the current directory.
// Result JSON goes to stdout; diagnostics and errors go to stderr.
// Commands that need an embedder (recall) use the bundled local model
// (multilingual-e5-small, downloads on first use); no network at construction.

import { makeContext } from "@vortex-os/core";
import { runSlash, CommandNotFoundError } from "@vortex-os/slash-commands";
import { createRitualRegistry } from "@vortex-os/session-rituals";
import { vector } from "@vortex-os/memory-extended";

function buildRegistry() {
  // recall is wired with the local embedder (no key). curate is intentionally
  // NOT wired here — it is agent-mediated: the agent does the judgment, calling
  // the deterministic curate subcommands (a later slice) for scan/accept/decline.
  return createRitualRegistry({ recall: { embed: vector.createLocalEmbedder() } });
}

async function main() {
  const argv = process.argv.slice(2);
  const repoRoot = process.env.VORTEX_REPO_ROOT?.trim() || process.cwd();
  const registry = buildRegistry();

  if (argv.length === 0 || argv[0] === "--list" || argv[0] === "--help") {
    const names = registry.list().map((c) => `  ${c.name}  —  ${c.description}`).join("\n");
    process.stderr.write(`vortex — headless ritual runner\n\nCommands:\n${names}\n\nUsage: vortex <command> [args...]\n`);
    return;
  }

  const name = argv[0];
  const rest = argv.slice(1).join(" ");
  const context = makeContext(repoRoot);

  const result = await runSlash(`/${name} ${rest}`.trim(), { registry, context });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

main().catch((err) => {
  if (err instanceof CommandNotFoundError) {
    process.stderr.write(`[vortex] unknown command: ${err.message}\nRun \`vortex --list\` to see available commands.\n`);
  } else {
    process.stderr.write(`[vortex] error: ${err?.message ?? err}\n`);
  }
  process.exitCode = 1;
});
