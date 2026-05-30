#!/usr/bin/env node
// Integration smoke: spawn the built stdio server (vortex-mcp-recall) as a real
// child process, speak MCP over stdio via the SDK client, and confirm the
// `recall` tool is advertised. Throwaway --data-dir; lists tools only, so the
// embedder model is never downloaded (it loads lazily on the first recall call).
// Not part of `npm run verify` (it requires the optional SDK + spawns a process);
// run on demand: `node scripts/mcp-smoke.mjs`.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const binPath = join(here, "mcp-stdio.mjs");
const dataDir = mkdtempSync(join(tmpdir(), "vortex-mcp-smoke-"));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [binPath, "--data-dir", dataDir],
});
const client = new Client({ name: "mcp-recall-smoke", version: "0.0.0" });

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  console.log("advertised tools:", names.join(", ") || "(none)");
  if (!names.includes("recall")) {
    console.error("FAIL: 'recall' tool not advertised over stdio");
    process.exitCode = 1;
  } else {
    console.log("PASS: stdio round-trip OK — server started and advertised 'recall'");
  }
} catch (err) {
  console.error("FAIL:", err.message);
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
  rmSync(dataDir, { recursive: true, force: true });
}
