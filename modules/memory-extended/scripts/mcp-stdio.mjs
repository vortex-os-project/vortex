#!/usr/bin/env node
/**
 * vortex-mcp-recall — MCP recall surface for memory-extended.
 *
 * Two modes:
 *
 *   1. Serve (default) — run the stdio server. Usually launched by an MCP host
 *      such as Claude Desktop, not by hand:
 *        npx vortex-mcp-recall [--data-dir <path>]
 *      Resolves the data dir (--data-dir flag, VORTEX_DATA_DIR, or cwd), builds
 *      the local embedder once, opens the recall stores under <dataDir>/_indexes/,
 *      and serves MCP over stdio. NEVER writes to stdout (the protocol channel);
 *      diagnostics go to stderr. Requires the optional `@modelcontextprotocol/sdk`.
 *
 *   2. Install — register this server in Claude Desktop's config (slice 2):
 *        npx vortex-mcp-recall install --data-dir <path> [options]
 *      Merges our one server entry into claude_desktop_config.json WITHOUT
 *      touching any other server. Options:
 *        --data-dir <path>   (required) instance data dir
 *        --config <path>     override the config file location
 *        --key <name>        server key (default "vortex-recall")
 *        --command <cmd>     launcher (default "npx")
 *        --dry-run           show what would change; write nothing
 *        --print             print the merged config to stdout; write nothing
 */
import { join } from "node:path";
import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync } from "node:fs";
import { vector, mcp } from "../dist/index.js";
import { resolveInstanceDataDir } from "./instance-root.mjs";

function getFlag(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : undefined;
}
function hasFlag(argv, name) {
  return argv.includes(name);
}

function resolveDataDir(argv, env) {
  // The enclosing instance sits between the explicit inputs and the bare-cwd
  // fallback (see instance-root.mjs): launched from a subdirectory of an
  // instance this used to hand back that subdirectory as the data dir. The
  // historical cwd fallback is preserved for the case where nothing encloses it.
  return (
    getFlag(argv, "--data-dir") ??
    env.VORTEX_DATA_DIR?.trim() ??
    resolveInstanceDataDir(process.cwd())
  );
}

function resolveDbPath(dataDir) {
  return join(dataDir, "_indexes", "memory.sqlite");
}

// ── serve mode ──────────────────────────────────────────────────────────────
async function serve(argv, env) {
  const dataDir = resolveDataDir(argv, env);
  const dbPath = resolveDbPath(dataDir);

  // Build the embedder once: the model load is the only heavy cost; reusing the
  // returned function keeps every subsequent recall fast.
  const embed = vector.createLocalEmbedder();
  const server = await mcp.createRecallServer({ embed, dbPath, dataDir });

  // The transport is also part of the optional SDK — resolved at runtime.
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  await server.connect(new StdioServerTransport());

  process.stderr.write(`[vortex-mcp-recall] recall server ready (db: ${dbPath})\n`);
}

// ── install mode ────────────────────────────────────────────────────────────
function install(argv, env) {
  const dataDir = getFlag(argv, "--data-dir") ?? env.VORTEX_DATA_DIR?.trim();
  if (!dataDir) {
    process.stderr.write(
      "[vortex-mcp-recall] install: --data-dir <path> is required " +
        "(the absolute path to your instance data directory).\n",
    );
    process.exit(1);
  }

  const configPath = getFlag(argv, "--config") ?? mcp.claudeDesktopConfigPath();
  const key = getFlag(argv, "--key") ?? mcp.DEFAULT_SERVER_KEY;
  const command = getFlag(argv, "--command");
  const dryRun = hasFlag(argv, "--dry-run");
  const printOnly = hasFlag(argv, "--print");

  const entry = mcp.buildRecallServerEntry(command ? { dataDir, command } : { dataDir });

  // Read + parse existing config (empty/missing → fresh {}; malformed → abort).
  let existingText = null;
  if (existsSync(configPath)) {
    existingText = readFileSync(configPath, "utf8");
  }
  let existingConfig;
  try {
    existingConfig = mcp.parseExistingConfig(existingText);
  } catch (e) {
    process.stderr.write(`[vortex-mcp-recall] install: ${e.message}\n  config: ${configPath}\n`);
    process.exit(1);
  }

  const { config, action, preservedKeys } = mcp.mergeServerEntry(existingConfig, entry, key);
  const serialized = mcp.serializeConfig(config);

  if (printOnly) {
    process.stdout.write(serialized);
    return;
  }

  if (dryRun) {
    process.stderr.write(
      `[vortex-mcp-recall] install --dry-run\n` +
        `  config:    ${configPath}\n` +
        `  action:    ${action} server "${key}"\n` +
        `  command:   ${entry.command} ${entry.args.join(" ")}\n` +
        `  preserved: ${preservedKeys.length ? preservedKeys.join(", ") : "(none)"}\n` +
        `  (no files written)\n`,
    );
    return;
  }

  // Write: ensure dir, back up an existing file, then write merged config.
  mkdirSync(join(configPath, ".."), { recursive: true });
  if (existsSync(configPath)) {
    copyFileSync(configPath, `${configPath}.vortex-backup`);
  }
  writeFileSync(configPath, serialized, "utf8");

  process.stderr.write(
    `[vortex-mcp-recall] installed: ${action} server "${key}"\n` +
      `  config:    ${configPath}\n` +
      `  command:   ${entry.command} ${entry.args.join(" ")}\n` +
      `  preserved: ${preservedKeys.length ? preservedKeys.join(", ") : "(none)"}\n` +
      `  Restart Claude Desktop to load the recall tool.\n`,
  );
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === "install") {
    install(argv.slice(1), process.env);
    return;
  }
  await serve(argv, process.env);
}

main().catch((err) => {
  process.stderr.write(`[vortex-mcp-recall] fatal: ${err?.message ?? err}\n`);
  process.exit(1);
});
