import { MemorySqliteStore } from "../sqlite/store.js";
import type { MemoryQuery } from "../sqlite/types.js";

/**
 * Read-only MCP tools alongside `recall` (slice 3): structured listing and
 * full-entry reads over the memory sqlite index. Neither writes — keeping the
 * MCP surface read-only honors "auto the plumbing, propose the prose": memory
 * writes stay a proposal flow, not a directly-callable external tool.
 *
 * Unlike recall, these need no embedder — only the sqlite store — so they are
 * cheap and never trigger a model load.
 */

export const LIST_MEMORIES_TOOL_NAME = "list_memories";
export const GET_MEMORY_TOOL_NAME = "get_memory";

export const listMemoriesToolDefinition = {
  name: LIST_MEMORIES_TOOL_NAME,
  description:
    "List the user's stored memories, optionally filtered by type, tag, or privacy. " +
    "Returns lightweight summaries (id, name, description, type, tags, updated) WITHOUT " +
    "full bodies — call get_memory for a full entry. Use this to browse what the user has " +
    "stored before recalling or answering.",
  inputSchema: {
    type: "object" as const,
    properties: {
      type: { type: "string", description: "Filter to one memory type (e.g. feedback, project, reference)." },
      tag: { type: "string", description: "Filter to memories carrying this tag." },
      privacy: { type: "string", description: "Filter by privacy level (public, internal, personal)." },
      limit: { type: "number", description: "Max entries to return (default 50)." },
    },
    required: [],
  },
};

export const getMemoryToolDefinition = {
  name: GET_MEMORY_TOOL_NAME,
  description:
    "Read one memory in full by its id (the filename stem, e.g. 'feedback_response_concise'). " +
    "Returns name, description, type, tags, dates, and the full markdown body. Use after " +
    "list_memories or recall surfaces an id you want to read in full.",
  inputSchema: {
    type: "object" as const,
    properties: {
      id: { type: "string", description: "Memory id — the filename stem without the .md extension." },
    },
    required: ["id"],
  },
};

export interface RunListArgs {
  readonly type?: string;
  readonly tag?: string;
  readonly privacy?: string;
  readonly limit?: number;
}

export interface RunGetArgs {
  readonly id: string;
}

/** Both read tools need only the sqlite index path — no embedder. */
export interface RunMemoryToolDeps {
  /** Absolute path to <dataDir>/_indexes/memory.sqlite. */
  readonly dbPath: string;
  readonly defaultLimit?: number;
}

export interface MemorySummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly type: string;
  readonly tags: readonly string[];
  readonly updated: string | null;
}

export interface ListResult {
  readonly count: number;
  readonly memories: readonly MemorySummary[];
}

export interface GetResult {
  readonly found: boolean;
  readonly memory?: {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly type: string;
    readonly privacy: string;
    readonly created: string | null;
    readonly updated: string | null;
    readonly tags: readonly string[];
    readonly body: string;
  };
}

/**
 * List memories, optionally filtered. With no filter, lists all (capped by
 * limit). Opens + closes the sqlite store per call (releases the file lock —
 * matters on Windows).
 */
export async function runListMemories(args: RunListArgs, deps: RunMemoryToolDeps): Promise<ListResult> {
  const q: MemoryQuery = {};
  if (args.type?.trim()) (q as { type?: string[] }).type = [args.type.trim()];
  if (args.tag?.trim()) (q as { tags?: string[] }).tags = [args.tag.trim()];
  if (args.privacy?.trim()) (q as { privacy?: string[] }).privacy = [args.privacy.trim()];
  const limit = args.limit && args.limit > 0 ? args.limit : deps.defaultLimit ?? 50;

  const store = new MemorySqliteStore(deps.dbPath);
  try {
    const rows = Object.keys(q).length > 0 ? store.query(q) : store.listAll();
    const memories: MemorySummary[] = rows.slice(0, limit).map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      type: r.type,
      tags: r.tags,
      updated: r.updated,
    }));
    return { count: memories.length, memories };
  } finally {
    store.close();
  }
}

/** Read one memory in full by id. Returns `{ found: false }` for empty id or miss. */
export async function runGetMemory(args: RunGetArgs, deps: RunMemoryToolDeps): Promise<GetResult> {
  const id = (args.id ?? "").trim();
  if (id.length === 0) {
    return { found: false };
  }
  const store = new MemorySqliteStore(deps.dbPath);
  try {
    const row = store.getById(id);
    if (!row) {
      return { found: false };
    }
    return {
      found: true,
      memory: {
        id: row.id,
        name: row.name,
        description: row.description,
        type: row.type,
        privacy: row.privacy,
        created: row.created,
        updated: row.updated,
        tags: row.tags,
        body: row.body,
      },
    };
  } finally {
    store.close();
  }
}
