/**
 * `mcp` namespace — exposes recall to MCP-capable hosts (Claude Desktop,
 * chatbots, other agents).
 *   - Slice 1: the `recall` tool, stdio transport (server.ts / recall-tool.ts).
 *   - Slice 2: one-line install into the host's config (install.ts) — the bin's
 *     `install` subcommand merges our server entry without clobbering others.
 *   - Slice 3: read-only companion tools `list_memories` / `get_memory`
 *     (memory-tools.ts).
 *   - Slice 4: document tools `suggest_document` / `write_document` /
 *     `decline_document` (document-tools.ts) — a propose-then-write pair so the
 *     only write surface is gated behind an explicit second call. Operational
 *     records stay auto-kept; formal knowledge docs are proposed, then written
 *     only on acceptance ("auto the plumbing, propose the prose").
 *
 * Packaging: this lives INSIDE memory-extended (not a separate package) so that
 * installing the memory extension also installs its MCP surface — the recall
 * tool is a memory feature, so it ships with memory. The MCP SDK itself is an
 * OPTIONAL dependency, loaded at runtime only when {@link createRecallServer}
 * runs (mirrors the optional `@huggingface/transformers` embedder dependency).
 *
 * Run the stdio server via the `vortex-mcp-recall` bin (scripts/mcp-stdio.mjs);
 * register it with `vortex-mcp-recall install --data-dir <path>`.
 */
export { createRecallServer } from "./server.js";
export type { RecallServerOptions } from "./server.js";
export { RECALL_TOOL_NAME, recallToolDefinition, runRecall } from "./recall-tool.js";
export type { RunRecallArgs, RunRecallDeps } from "./recall-tool.js";
export {
  LIST_MEMORIES_TOOL_NAME,
  GET_MEMORY_TOOL_NAME,
  listMemoriesToolDefinition,
  getMemoryToolDefinition,
  runListMemories,
  runGetMemory,
} from "./memory-tools.js";
export type {
  RunListArgs,
  RunGetArgs,
  RunMemoryToolDeps,
  MemorySummary,
  ListResult,
  GetResult,
} from "./memory-tools.js";
export {
  SUGGEST_DOCUMENT_TOOL_NAME,
  WRITE_DOCUMENT_TOOL_NAME,
  DECLINE_DOCUMENT_TOOL_NAME,
  suggestDocumentToolDefinition,
  writeDocumentToolDefinition,
  declineDocumentToolDefinition,
  runSuggestDocument,
  runWriteDocument,
  runDeclineDocument,
  renderDocumentBody,
  documentFingerprint,
} from "./document-tools.js";
export type {
  DocumentArgs,
  DocumentToolDeps,
  SuggestResult,
  WriteResult,
  DeclineResult,
} from "./document-tools.js";
export {
  DEFAULT_SERVER_KEY,
  claudeDesktopConfigPath,
  buildRecallServerEntry,
  mergeServerEntry,
  parseExistingConfig,
  serializeConfig,
} from "./install.js";
export type {
  InstallEnv,
  McpServerEntry,
  BuildEntryOptions,
  McpConfig,
  MergeResult,
} from "./install.js";
