#!/usr/bin/env node
// bin shim for @vortex-os/code-map. Resolves the instance root (cwd or the
// nearest ancestor holding .agent/vortex.json), preflights the Node floor with a
// clear message, then delegates to the compiled CLI.

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 5)) {
  console.error(`code-map needs Node >= 22.5 (built-in node:sqlite) — current: ${process.version}`);
  process.exit(1);
}

function findInstanceRoot(start) {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, ".agent", "vortex.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null; // filesystem root reached — not inside an instance
    dir = parent;
  }
}

// REFUSE outside an instance instead of falling back to cwd: the old fallback
// silently created a data/_indexes tree wherever the command happened to run —
// the same defect class base 0.18.30 fixed for its own CLI (measured live
// 2026-08-09: a `code-map callers` from a non-instance repo planted data/
// inside it). VORTEX_REPO_ROOT still overrides for explicit setups.
const envRoot = process.env.VORTEX_REPO_ROOT?.trim();
const instanceRoot = envRoot ? resolve(envRoot) : findInstanceRoot(process.cwd());
const wantsHelp = process.argv.length <= 2 || ["--help", "-h", "help"].includes(process.argv[2]);
if (!instanceRoot && !wantsHelp) {
  console.error(
    "code-map: not inside a VortEX instance (no .agent/vortex.json found in this directory or any ancestor).\n" +
      "Run from an instance directory, or set VORTEX_REPO_ROOT to the instance root.",
  );
  process.exit(1);
}

const here = dirname(fileURLToPath(import.meta.url));
const { runCodeMapCli } = await import(pathToFileURL(join(here, "..", "dist", "cli.js")).href);
// help never opens (or creates) a store, so a placeholder root is safe there
const code = await runCodeMapCli(process.argv.slice(2), instanceRoot ?? process.cwd(), (l) => console.log(l), (l) => console.error(l));
// No process.exit(): a hard exit races the WASM runtime's handle teardown on
// Windows (libuv assertion in async.c). Timers are unref'd, so natural exit is prompt.
process.exitCode = code;
