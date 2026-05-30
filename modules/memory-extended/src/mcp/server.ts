import type { EmbedFn } from "../vector/types.js";
import { RECALL_TOOL_NAME, recallToolDefinition, runRecall } from "./recall-tool.js";

export interface RecallServerOptions {
  /** Warm embedder, created once by the host (see bin.ts / createLocalEmbedder). */
  readonly embed: EmbedFn;
  /** Absolute path to <dataDir>/_indexes/memory.sqlite. */
  readonly dbPath: string;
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
    tools: [recallToolDefinition],
  }));

  server.setRequestHandler(sdk.CallToolRequestSchema, async (request: McpCallToolRequest) => {
    if (request.params.name !== RECALL_TOOL_NAME) {
      return {
        content: [{ type: "text", text: `Unknown tool: ${request.params.name}` }],
        isError: true,
      };
    }

    const raw = (request.params.arguments ?? {}) as {
      query?: unknown;
      k?: unknown;
      source?: unknown;
    };
    const query = typeof raw.query === "string" ? raw.query : "";
    const k = typeof raw.k === "number" ? raw.k : undefined;
    const source =
      raw.source === "memory" || raw.source === "session-archive" ? raw.source : undefined;

    try {
      const result = await runRecall(
        { query, k, source },
        { embed: options.embed, dbPath: options.dbPath, defaultK: options.defaultK },
      );
      const payload = { query: result.query, count: result.hits.length, hits: result.hits };
      return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
    } catch (err) {
      return {
        content: [{ type: "text", text: `recall failed: ${(err as Error).message}` }],
        isError: true,
      };
    }
  });

  return server as unknown as {
    connect: (transport: unknown) => Promise<void>;
    close: () => Promise<void>;
  };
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
