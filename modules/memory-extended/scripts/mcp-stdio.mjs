#!/usr/bin/env node
/**
 * vortex-mcp-recall — MCP stdio server exposing the `recall` tool.
 *
 * Usage (typically launched by an MCP host such as Claude Desktop, not by hand):
 *   npx vortex-mcp-recall [--data-dir <path>]
 *
 * Resolves the data dir (--data-dir flag, VORTEX_DATA_DIR, or cwd), builds the
 * local embedder once, opens the recall stores under <dataDir>/_indexes/, and
 * serves MCP over stdio. NEVER writes to stdout (that is the protocol channel);
 * diagnostics go to stderr.
 *
 * Requires the optional dependency `@modelcontextprotocol/sdk`.
 */
import { join } from "node:path";
import { vector, mcp } from "../dist/index.js";

function resolveDataDir(argv, env) {
  const flagIdx = argv.indexOf("--data-dir");
  if (flagIdx >= 0 && argv[flagIdx + 1]) return argv[flagIdx + 1];
  const fromEnv = env.VORTEX_DATA_DIR?.trim();
  if (fromEnv) return fromEnv;
  return process.cwd();
}

function resolveDbPath(dataDir) {
  return join(dataDir, "_indexes", "memory.sqlite");
}

async function main() {
  const dataDir = resolveDataDir(process.argv.slice(2), process.env);
  const dbPath = resolveDbPath(dataDir);

  // Build the embedder once: the model load is the only heavy cost; reusing the
  // returned function keeps every subsequent recall fast.
  const embed = vector.createLocalEmbedder();
  const server = await mcp.createRecallServer({ embed, dbPath });

  // The transport is also part of the optional SDK — resolved at runtime.
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  await server.connect(new StdioServerTransport());

  process.stderr.write(`[vortex-mcp-recall] recall server ready (db: ${dbPath})\n`);
}

main().catch((err) => {
  process.stderr.write(`[vortex-mcp-recall] fatal: ${err?.message ?? err}\n`);
  process.exit(1);
});
