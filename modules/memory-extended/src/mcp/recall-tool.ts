import { dirname } from "node:path";
import { recall as recallEngine } from "../recall/engine.js";
import type { RecallResult, RecallMode } from "../recall/types.js";
import type { EmbedFn, VectorSource } from "../vector/types.js";
import { MemorySqliteStore } from "../sqlite/store.js";
import { MemoryVectorStore } from "../vector/store.js";
import { SessionChunkStore } from "../vector/session.js";
import { SessionArchiveStore } from "../sessionArchive/index.js";

export const RECALL_TOOL_NAME = "recall";

/**
 * MCP tool descriptor for `recall`, as plain JSON (no MCP SDK types at build
 * time — the SDK is an optional, runtime-resolved dependency). The low-level
 * MCP Server validates the request envelope; arguments are read defensively in
 * {@link runRecall} and the server handler.
 */
export const recallToolDefinition = {
  name: RECALL_TOOL_NAME,
  description:
    "Hybrid keyword + semantic search over the user's VortEX memory (markdown frontmatter memories + session archive). " +
    "Returns structured hits: score, name, description, type, tags, and a short excerpt. " +
    "Use it to recall prior context, decisions, preferences, or facts the user has stored.",
  inputSchema: {
    type: "object" as const,
    properties: {
      query: { type: "string", description: "Natural-language search query." },
      k: { type: "number", description: "Maximum number of hits to return (default 5)." },
      mode: {
        type: "string",
        enum: ["keyword", "semantic", "hybrid"],
        description:
          "Search mode. 'keyword' for exact terms / error codes / file names / identifiers; 'semantic' for concepts / topics; 'hybrid' (default) runs both and fuses.",
      },
      source: {
        type: "string",
        enum: ["memory", "session-archive"],
        description: "Restrict the search to one corpus. Omit to search all.",
      },
    },
    required: ["query"],
  },
};

export interface RunRecallArgs {
  readonly query: string;
  readonly k?: number;
  readonly mode?: RecallMode;
  readonly source?: VectorSource;
  readonly noHardFilter?: boolean;
}

export interface RunRecallDeps {
  /** Embedding function — supply a warm embedder once and reuse it across calls. */
  readonly embed: EmbedFn;
  /** Absolute path to the memory SQLite index (e.g. <dataDir>/_indexes/memory.sqlite). */
  readonly dbPath: string;
  /**
   * Instance data dir, for locating the session archive (keyword session lane).
   * If omitted, it is inferred as the grandparent of `dbPath` (the
   * `<dataDir>/_indexes/memory.sqlite` convention); pass it when `dbPath` is custom.
   */
  readonly dataDir?: string;
  readonly defaultK?: number;
}

const EMPTY_RESULT: RecallResult = {
  query: "",
  intent: { filters: {}, semanticText: "", notes: ["empty query"] },
  stage: { appliedFilters: {}, hardFilterCandidates: 0, hardFilterDropped: false, corpusSize: 0 },
  hits: [],
};

/**
 * Open the recall stores, run a hybrid recall query, and always close the stores
 * (releasing the SQLite file lock — critical on Windows). The embedder is injected,
 * not opened here, so its one-time model load is amortised across the server's life.
 */
export async function runRecall(args: RunRecallArgs, deps: RunRecallDeps): Promise<RecallResult> {
  const query = (args.query ?? "").trim();
  if (query.length === 0) {
    return EMPTY_RESULT;
  }
  const k = args.k && args.k > 0 ? args.k : deps.defaultK ?? 5;

  // Construct stores INSIDE the try so a later constructor throwing still lets the
  // finally close whichever handles were already opened (Codex F5).
  let sqlStore: MemorySqliteStore | undefined;
  let vecStore: MemoryVectorStore | undefined;
  let chunkStore: SessionChunkStore | undefined;
  let archive: SessionArchiveStore | undefined;
  try {
    sqlStore = new MemorySqliteStore(deps.dbPath);
    vecStore = new MemoryVectorStore({ db: deps.dbPath });
    chunkStore = new SessionChunkStore(deps.dbPath);
    // The keyword session lane reads the archive's events_fts. dbPath is
    // <dataDir>/_indexes/memory.sqlite, so the dataDir is two levels up.
    // Best-effort: without it, the session keyword lane is silently skipped.
    try {
      archive = new SessionArchiveStore(deps.dataDir ?? dirname(dirname(deps.dbPath)));
    } catch {
      archive = undefined;
    }
    return await recallEngine(
      { query, k, mode: args.mode, source: args.source, noHardFilter: args.noHardFilter },
      {
        sqlite: sqlStore,
        vector: vecStore,
        embed: deps.embed,
        sessionChunks: chunkStore,
        sessionArchive: archive,
      },
    );
  } finally {
    archive?.close();
    chunkStore?.close();
    vecStore?.close();
    sqlStore?.close();
  }
}
