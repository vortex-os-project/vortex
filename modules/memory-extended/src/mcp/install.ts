import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Install helpers for registering the `vortex-mcp-recall` stdio server in an MCP
 * host's config (slice 2). Everything here is PURE — path resolution, entry
 * construction, and config merging are deterministic and unit-testable. The bin
 * (scripts/mcp-stdio.mjs) does the actual file read/backup/write around them.
 *
 * Design rule: NEVER overwrite the user's whole config. We read the existing
 * config, merge in (or update) only our one server entry under a stable key,
 * and preserve every other server and top-level field untouched.
 */

export const DEFAULT_SERVER_KEY = "vortex-recall";

export interface InstallEnv {
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly appData?: string;
}

/**
 * Resolve the Claude Desktop config file path per documented OS locations:
 *   - macOS:   ~/Library/Application Support/Claude/claude_desktop_config.json
 *   - Windows: %APPDATA%/Claude/claude_desktop_config.json
 *   - Linux:   ~/.config/Claude/claude_desktop_config.json  (unofficial)
 */
export function claudeDesktopConfigPath(env: InstallEnv = {}): string {
  const platform = env.platform ?? process.platform;
  const home = env.home ?? homedir();
  const file = "claude_desktop_config.json";
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "Claude", file);
  }
  if (platform === "win32") {
    const appData = env.appData ?? process.env.APPDATA ?? join(home, "AppData", "Roaming");
    return join(appData, "Claude", file);
  }
  return join(home, ".config", "Claude", file);
}

/** A single MCP server entry as Claude Desktop expects it. */
export interface McpServerEntry {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface BuildEntryOptions {
  /** Absolute path to the instance data dir (passed to the server via --data-dir). */
  readonly dataDir: string;
  /**
   * Launcher command. Default "npx" runs the published bin without a global
   * install; pass "node" + an explicit script path for a local checkout.
   */
  readonly command?: string;
  /** Override the args entirely (advanced; e.g. node + absolute bin path). */
  readonly args?: readonly string[];
}

/**
 * Build the server entry that launches `vortex-mcp-recall` with the given data
 * dir. Default form: `npx vortex-mcp-recall --data-dir <dataDir>`.
 */
export function buildRecallServerEntry(options: BuildEntryOptions): McpServerEntry {
  const dataDir = options.dataDir?.trim();
  if (!dataDir) {
    throw new Error("buildRecallServerEntry: dataDir is required");
  }
  const command = options.command ?? "npx";
  const args = options.args ?? ["vortex-mcp-recall", "--data-dir", dataDir];
  return { command, args };
}

export type McpConfig = {
  mcpServers?: Record<string, McpServerEntry>;
  [key: string]: unknown;
};

export interface MergeResult {
  readonly config: McpConfig;
  /** "added" if the key was new, "updated" if it replaced an existing entry. */
  readonly action: "added" | "updated";
  /** Server keys preserved untouched alongside ours (excludes our key). */
  readonly preservedKeys: readonly string[];
}

/**
 * Merge our server entry into an existing config object WITHOUT mutating the
 * input. Every other `mcpServers` entry and every other top-level field is
 * carried over verbatim. If our key already exists, it is replaced (idempotent
 * re-install) and `action` is "updated".
 */
export function mergeServerEntry(
  existing: McpConfig | null | undefined,
  entry: McpServerEntry,
  key: string = DEFAULT_SERVER_KEY,
): MergeResult {
  const base: McpConfig = existing && typeof existing === "object" ? existing : {};
  const existingServers = base.mcpServers && typeof base.mcpServers === "object" ? base.mcpServers : {};
  const action: "added" | "updated" = key in existingServers ? "updated" : "added";
  const preservedKeys = Object.keys(existingServers).filter((k) => k !== key);

  const config: McpConfig = {
    ...base,
    mcpServers: {
      ...existingServers,
      [key]: entry,
    },
  };
  return { config, action, preservedKeys };
}

/**
 * Parse an existing config file's text. Returns `{}` for empty/whitespace
 * content (a fresh install). Throws on malformed JSON so the caller can abort
 * rather than clobber a file the user hand-edited into an invalid state.
 */
export function parseExistingConfig(text: string | null | undefined): McpConfig {
  const trimmed = (text ?? "").trim();
  if (trimmed.length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    throw new Error(
      `existing config is not valid JSON — refusing to overwrite. Fix or remove it first. (${(e as Error).message})`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("existing config is not a JSON object — refusing to overwrite.");
  }
  return parsed as McpConfig;
}

/** Serialize a config object the way Claude Desktop writes it (2-space, trailing newline). */
export function serializeConfig(config: McpConfig): string {
  return JSON.stringify(config, null, 2) + "\n";
}
