#!/usr/bin/env node
// vortex — headless runner for the deterministic ritual commands.
//
// Thin wrapper over the canonical dispatch (`runVortexCli`), the single source
// of truth shared with `@vortex-os/base`'s own `bin/vortex.mjs`. All the logic
// — building the registry (lazily lighting up `/recall` only when the optional
// `@vortex-os/memory-extended` add-on is installed), running a slash command,
// the `session-start` / `session-end` ritual subcommands, `--list` — lives in
// `@vortex-os/session-rituals` so there is exactly one place to maintain.
//
// Usage:
//   vortex <command> [args...]     run a ritual command, print its result as JSON
//   vortex --list                  list available commands
//   vortex session-start           emit the start-of-session boot report
//   vortex session-end             worklog safety net
//
// Examples:
//   vortex recall "vector design" --k 5   (only when memory-extended is installed)
//   vortex agenda
//
// Repo root resolves from VORTEX_REPO_ROOT, else the current directory.
// Result JSON / reports go to stdout; diagnostics and errors go to stderr.

import { runVortexCli } from "@vortex-os/session-rituals";

const code = await runVortexCli(process.argv.slice(2));
process.exitCode = code;
