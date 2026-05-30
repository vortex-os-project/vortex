/**
 * `mcp` namespace — exposes recall to MCP-capable hosts (Claude Desktop,
 * chatbots, other agents). Slice 1: one tool (`recall`), stdio transport.
 *
 * Packaging: this lives INSIDE memory-extended (not a separate package) so that
 * installing the memory extension also installs its MCP surface — the recall
 * tool is a memory feature, so it ships with memory. The MCP SDK itself is an
 * OPTIONAL dependency, loaded at runtime only when {@link createRecallServer}
 * runs (mirrors the optional `@huggingface/transformers` embedder dependency).
 *
 * Run the stdio server via the `vortex-mcp-recall` bin (scripts/mcp-stdio.mjs).
 */
export { createRecallServer } from "./server.js";
export type { RecallServerOptions } from "./server.js";
export { RECALL_TOOL_NAME, recallToolDefinition, runRecall } from "./recall-tool.js";
export type { RunRecallArgs, RunRecallDeps } from "./recall-tool.js";
