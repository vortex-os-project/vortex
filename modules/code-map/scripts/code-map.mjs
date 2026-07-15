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
  for (let i = 0; i < 12; i++) {
    if (existsSync(join(dir, ".agent", "vortex.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(start);
}

const here = dirname(fileURLToPath(import.meta.url));
const { runCodeMapCli } = await import(pathToFileURL(join(here, "..", "dist", "cli.js")).href);
const code = await runCodeMapCli(process.argv.slice(2), findInstanceRoot(process.cwd()), (l) => console.log(l), (l) => console.error(l));
// No process.exit(): a hard exit races the WASM runtime's handle teardown on
// Windows (libuv assertion in async.c). Timers are unref'd, so natural exit is prompt.
process.exitCode = code;
