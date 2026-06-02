import type { EmbedFn } from "../vector/types.js";
import { RECALL_TOOL_NAME, recallToolDefinition, runRecall } from "./recall-tool.js";
import {
  GET_MEMORY_TOOL_NAME,
  LIST_MEMORIES_TOOL_NAME,
  getMemoryToolDefinition,
  listMemoriesToolDefinition,
  runGetMemory,
  runListMemories,
} from "./memory-tools.js";
import {
  SUGGEST_DOCUMENT_TOOL_NAME,
  WRITE_DOCUMENT_TOOL_NAME,
  DECLINE_DOCUMENT_TOOL_NAME,
  suggestDocumentToolDefinition,
  writeDocumentToolDefinition,
  declineDocumentToolDefinition,
  runSuggestDocument,
  runWriteDocument,
  runDeclineDocument,
} from "./document-tools.js";

export interface RecallServerOptions {
  /** Warm embedder, created once by the host (see bin.ts / createLocalEmbedder). */
  readonly embed: EmbedFn;
  /** Absolute path to <dataDir>/_indexes/memory.sqlite. */
  readonly dbPath: string;
  /**
   * Absolute path to the instance data dir (parent of data/<topic>/). Required
   * for the document tools (suggest/write/decline). If omitted, those tools
   * return an error rather than guessing a path.
   */
  readonly dataDir?: string;
  readonly defaultK?: number;
  readonly name?: string;
  readonly version?: string;
}

/**
 * The MCP SDK (`@modelcontextprotocol/sdk`) is an OPTIONAL dependency of
 * memory-extended — only consumers who run the MCP server need it, exactly as
 * `@huggingface/transformers` is optional for those who run the local embedder.
 * So the SDK is loaded at runtime via dynamic import (a runtime-resolved
 * specifier keeps tsc from requiring its types at build time), and the server
 * is returned typed loosely. Hosts that never call this never pay for the SDK.
 *
 * Returns the connected-but-not-transported `Server` instance; the caller
 * attaches a transport (stdio for slice 1) with `await server.connect(t)`.
 */
export async function createRecallServer(options: RecallServerOptions): Promise<{
  connect: (transport: unknown) => Promise<void>;
  close: () => Promise<void>;
}> {
  const sdk = await loadMcpSdk();

  const server = new sdk.Server(
    { name: options.name ?? "vortex-mcp-recall", version: options.version ?? "0.1.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(sdk.ListToolsRequestSchema, async () => ({
    tools: [
      recallToolDefinition,
      listMemoriesToolDefinition,
      getMemoryToolDefinition,
      suggestDocumentToolDefinition,
      writeDocumentToolDefinition,
      declineDocumentToolDefinition,
    ],
  }));

  server.setRequestHandler(sdk.CallToolRequestSchema, async (request: McpCallToolRequest) => {
    const name = request.params.name;
    const raw = (request.params.arguments ?? {}) as Record<string, unknown>;
    const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
    const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);

    try {
      if (name === RECALL_TOOL_NAME) {
        const source =
          raw.source === "memory" || raw.source === "session-archive" ? raw.source : undefined;
        const mode =
          raw.mode === "keyword" || raw.mode === "semantic" || raw.mode === "hybrid"
            ? raw.mode
            : undefined;
        const result = await runRecall(
          { query: str(raw.query) ?? "", k: num(raw.k), mode, source },
          { embed: options.embed, dbPath: options.dbPath, dataDir: options.dataDir, defaultK: options.defaultK },
        );
        return jsonResult({ query: result.query, count: result.hits.length, hits: result.hits });
      }

      if (name === LIST_MEMORIES_TOOL_NAME) {
        const result = await runListMemories(
          { type: str(raw.type), tag: str(raw.tag), privacy: str(raw.privacy), limit: num(raw.limit) },
          { dbPath: options.dbPath },
        );
        return jsonResult(result);
      }

      if (name === GET_MEMORY_TOOL_NAME) {
        const result = await runGetMemory({ id: str(raw.id) ?? "" }, { dbPath: options.dbPath });
        return jsonResult(result);
      }

      // ── document tools (slice 4): require dataDir ─────────────────────
      if (
        name === SUGGEST_DOCUMENT_TOOL_NAME ||
        name === WRITE_DOCUMENT_TOOL_NAME ||
        name === DECLINE_DOCUMENT_TOOL_NAME
      ) {
        if (!options.dataDir) {
          return {
            content: [{ type: "text", text: `${name} unavailable: server started without a data dir` }],
            isError: true,
          };
        }
        const strArr = (v: unknown): string[] | undefined =>
          Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined;
        const docArgs = {
          topic: str(raw.topic) ?? "",
          name: str(raw.name) ?? "",
          title: str(raw.title),
          content: str(raw.content) ?? "",
          description: str(raw.description),
          tags: strArr(raw.tags),
        };
        const deps = { cwd: options.dataDir };
        if (name === SUGGEST_DOCUMENT_TOOL_NAME) return jsonResult(await runSuggestDocument(docArgs, deps));
        if (name === WRITE_DOCUMENT_TOOL_NAME) return jsonResult(await runWriteDocument(docArgs, deps));
        return jsonResult(await runDeclineDocument({ topic: docArgs.topic, name: docArgs.name }, deps));
      }

      return {
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
        isError: true,
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `${name} failed: ${(err as Error).message}` }],
        isError: true,
      };
    }
  });

  return server as unknown as {
    connect: (transport: unknown) => Promise<void>;
    close: () => Promise<void>;
  };
}

/** Wrap a structured payload as an MCP text-content result (pretty JSON). */
function jsonResult(payload: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

interface McpCallToolRequest {
  readonly params: { readonly name: string; readonly arguments?: Record<string, unknown> };
}

interface McpSdk {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Server: new (info: unknown, options: unknown) => {
    setRequestHandler: (schema: unknown, handler: (request: any) => Promise<unknown>) => void;
    connect: (transport: unknown) => Promise<void>;
    close: () => Promise<void>;
  };
  ListToolsRequestSchema: unknown;
  CallToolRequestSchema: unknown;
}

async function loadMcpSdk(): Promise<McpSdk> {
  const serverSpecifier = "@modelcontextprotocol/sdk/server/index.js";
  const typesSpecifier = "@modelcontextprotocol/sdk/types.js";
  try {
    const [serverMod, typesMod] = await Promise.all([
      import(serverSpecifier),
      import(typesSpecifier),
    ]);
    return {
      Server: (serverMod as { Server: McpSdk["Server"] }).Server,
      ListToolsRequestSchema: (typesMod as { ListToolsRequestSchema: unknown })
        .ListToolsRequestSchema,
      CallToolRequestSchema: (typesMod as { CallToolRequestSchema: unknown })
        .CallToolRequestSchema,
    };
  } catch (e) {
    throw new Error(
      `createRecallServer: failed to load "@modelcontextprotocol/sdk". ` +
        `It ships as an optional dependency of @vortex-os/memory-extended; if it is missing, ` +
        `run \`npm install @modelcontextprotocol/sdk\`. Original error: ${(e as Error).message}`,
    );
  }
}
