// Codex loads the provider from user settings. Only the explicit CLI opt-in writes them.
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseTOML } from "confbox/toml";
import { renderCodexServerBlock, tomlString } from "./mcp-autowire.js";
import { LOCAL_BIN_RELPATH } from "./statusline.js";

const server = "vortex-codex-footer";
const provider = { server, tool: "statusline" };
type Config = Record<string, Record<string, unknown>>;

/** Validate both sides. Even a lookalike header inside a multiline string cannot redirect a write. */
export function planCodexStatusline(text: string, root: string): string | null {
  const entry = {
    command: process.execPath,
    args: [resolve(root, ...LOCAL_BIN_RELPATH), "statusline", "codex"],
    cwd: resolve(root),
  };
  const before = parseTOML<Config>(text);
  const enabled = before.features?.tui_extensions_statusline;
  const chosen = before.tui?.status_line_provider;
  const existing = before.mcp_servers?.[server];
  if (enabled === false || chosen !== undefined || existing !== undefined) {
    return enabled === true && isDeepStrictEqual(chosen, provider) && isDeepStrictEqual(existing, entry)
      ? text : null;
  }
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  let result = text;
  function add(section: "features" | "tui", line: string) {
    if (before[section] === undefined) {
      result += (result ? newline : "") + "[" + section + "]" + newline + line + newline;
    } else {
      const header = new RegExp("^[ \\t]*\\[[ \\t]*" + section + "[ \\t]*\\][ \\t]*(?:#[^\\r\\n]*)?$", "m");
      result = result.replace(header, (match) => match + newline + line);
    }
  }
  if (enabled === undefined) add("features", "tui_extensions_statusline = true");
  add("tui", 'status_line_provider = { server = "' + server + '", tool = "statusline" }');
  result += newline + renderCodexServerBlock(server, entry).replaceAll("\n", newline)
    + "cwd = " + tomlString(entry.cwd) + newline;
  const expected = {
    ...before,
    features: { ...before.features, tui_extensions_statusline: true },
    tui: { ...before.tui, status_line_provider: provider },
    mcp_servers: { ...before.mcp_servers, [server]: entry },
  };
  return isDeepStrictEqual(parseTOML(result), expected) ? result : null;
}

function readConfig(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { text: "", mode: 0o600, exists: false };
  if (!stat.isFile()) throw new Error();
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file));
  return { text, mode: stat.mode & 0o777, exists: true };
}

export function installCodexStatusline(root: string, out: (s: string) => void, err: (s: string) => void): number {
  const dir = process.env.CODEX_HOME || join(homedir(), ".codex");
  const file = join(dir, "config.toml");
  if (!existsSync(join(root, ...LOCAL_BIN_RELPATH))) {
    err("Run this in a project with a local @vortex-os/base installation.\n");
    return 1;
  }
  try {
    mkdirSync(dir, { recursive: true });
    if (!lstatSync(dir).isDirectory()) throw new Error();
    const before = readConfig(file);
    const next = planCodexStatusline(before.text, root);
    if (next === null) {
      err("Kept existing Codex settings. Check the footer provider, feature flag and server in your Codex config.toml.\n");
      return 1;
    }
    if (next !== before.text) {
      const tmp = file + ".tmp-" + randomUUID();
      try {
        writeFileSync(tmp, next, { flag: "wx", mode: before.mode });
        if (!isDeepStrictEqual(before, readConfig(file))) throw new Error();
        renameSync(tmp, file);
      } finally {
        rmSync(tmp, { force: true });
      }
    }
    out(JSON.stringify({ status: next === before.text ? "unchanged" : "installed", scope: "codex-user" }) + "\n");
    return 0;
  } catch {
    // TOML exceptions include source excerpts that may contain credentials.
    err("Could not safely update your Codex config.toml. Check that the file is valid and writable.\n");
    return 1;
  }
}
