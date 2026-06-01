import { promises as fs } from "node:fs";
import { join } from "node:path";
import { stripAnsi } from "../normalize.js";
import type {
  AdapterEnv,
  ListQuery,
  SessionDescriptor,
  TranscriptAdapter,
  VortexTranscriptEvent,
  VortexTranscriptSession,
} from "../types.js";

const HOST = "claude-code" as const;

function projectsRoot(env: AdapterEnv): string {
  return join(env.home, ".claude", "projects");
}

/**
 * Reproduce Claude Code's `~/.claude/projects/<slug>` directory naming: drop a
 * trailing separator, then map every non-alphanumeric character to `-`. e.g.
 * `C:\Users\foo\proj` → `C--Users-foo-proj` (the drive colon AND the separator
 * each become `-`, giving the leading `--`); `/home/foo/bar` → `-home-foo-bar`.
 * The result is matched against the real on-disk directory name, so it must
 * follow Claude Code's own scheme.
 *
 * Verified against real ASCII project dirs (the common case). The
 * non-alphanumeric → `-` rule is the best-known replication but is **unverified
 * for non-ASCII paths** (e.g. a Korean directory name): if Claude Code preserves
 * such characters instead of replacing them, this would need revisiting. See the
 * note in docs/transcript-adapter-design.md.
 */
function encodeCwd(cwd: string): string {
  // Trim a trailing separator (mirrors the codex/gemini adapters' normalizeCwd)
  // so a caller passing `C:\a\b\` slugs the same as `C:\a\b`. But never strip a
  // root path whose only content is the separator (`/`, `C:\`): those would
  // empty out / lose the drive, diverging from Claude Code, which slugs the raw
  // path (`/` → `-`, `C:\` → `C--`).
  const trimmed = cwd.replace(/[\\/]+$/, "");
  const base = trimmed.length > 0 && !/^[a-zA-Z]:$/.test(trimmed) ? trimmed : cwd;
  return base.replace(/[^a-zA-Z0-9]/g, "-");
}

async function dirExists(path: string): Promise<boolean> {
  try {
    const s = await fs.stat(path);
    return s.isDirectory();
  } catch {
    return false;
  }
}

async function readJsonl(path: string): Promise<readonly unknown[]> {
  const text = await fs.readFile(path, "utf8");
  const out: unknown[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // skip malformed lines — partial host writes occasionally produce these
    }
  }
  return out;
}

export const claudeCodeAdapter: TranscriptAdapter = {
  host: HOST,

  async detect(env) {
    return dirExists(projectsRoot(env));
  },

  async list(query, env) {
    const root = projectsRoot(env);
    if (!(await dirExists(root))) return [];

    const cwdMatch = buildCwdMatcher(query, env);
    const sinceMs = query.since ? Date.parse(query.since) : Number.NaN;

    const out: SessionDescriptor[] = [];
    const subdirs = await fs.readdir(root, { withFileTypes: true });
    for (const dirent of subdirs) {
      if (!dirent.isDirectory()) continue;
      if (cwdMatch && !cwdMatch(dirent.name)) continue;

      const projectDir = join(root, dirent.name);
      // One unreadable/vanished project dir must not sink the whole host: catch
      // and skip it, mirroring how the orchestrator isolates a failing host.
      let files;
      try {
        files = await fs.readdir(projectDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
        const path = join(projectDir, f.name);
        let stat;
        try {
          stat = await fs.stat(path);
        } catch {
          continue; // file removed between readdir and stat
        }
        if (Number.isFinite(sinceMs) && stat.mtimeMs < sinceMs) continue;
        out.push({
          host: HOST,
          sessionId: f.name.replace(/\.jsonl$/, ""),
          cwd: query.cwd ?? "",
          path,
          mtimeMs: stat.mtimeMs,
          bytes: stat.size, // feeds the ingest-time MAX_TRANSCRIPT_BYTES size cap
        });
      }
    }
    return out;
  },

  async read(descriptor) {
    const rows = await readJsonl(descriptor.path);
    return parseSession(descriptor, rows);
  },
};

function buildCwdMatcher(query: ListQuery, env: AdapterEnv): ((dir: string) => boolean) | null {
  if (!query.cwd || query.cwdAnywhere) return null;
  const expected = encodeCwd(query.cwd);
  const isWindows = env.platform === "win32";
  return isWindows
    ? (dir) => dir.toLowerCase() === expected.toLowerCase()
    : (dir) => dir === expected;
}

function parseSession(descriptor: SessionDescriptor, rows: readonly unknown[]): VortexTranscriptSession {
  let cwd = descriptor.cwd;
  let startedAt: string | undefined;
  let endedAt: string | undefined;
  let model: string | undefined;
  let cliVersion: string | undefined;
  const events: VortexTranscriptEvent[] = [];

  let currentTurnId = "turn-0";
  let turnCounter = 0;
  let pendingThinking: string | null = null;

  for (const raw of rows) {
    if (!isObject(raw)) continue;
    const type = raw["type"];
    const ts = pickString(raw, "timestamp") ?? pickString(raw, "ts") ?? "";
    if (!startedAt && ts) startedAt = ts;
    if (ts) endedAt = ts;

    if (
      type === "mode" ||
      type === "permission-mode" ||
      type === "file-history-snapshot" ||
      type === "last-prompt"
    ) {
      cwd ||= pickString(raw, "cwd") ?? cwd;
      model ||= pickString(raw, "model") ?? model;
      cliVersion ||= pickString(raw, "cliVersion") ?? pickString(raw, "version") ?? cliVersion;
      events.push({ kind: "meta", at: ts, payload: raw });
      continue;
    }

    if (type === "user") {
      currentTurnId = `turn-${turnCounter++}`;
      pendingThinking = null;
      for (const block of extractContent(raw)) {
        if (block.kind === "text") {
          events.push({
            kind: "user_message",
            turnId: currentTurnId,
            at: ts,
            text: stripAnsi(block.text),
            hostRaw: raw,
          });
        } else if (block.kind === "tool_result") {
          events.push({
            kind: "tool_result",
            turnId: currentTurnId,
            at: ts,
            toolUseId: block.toolUseId,
            content: stripAnsi(block.content),
            isError: block.isError,
            hostRaw: raw,
          });
        }
      }
      continue;
    }

    if (type === "assistant") {
      for (const block of extractContent(raw)) {
        if (block.kind === "thinking") {
          pendingThinking = (pendingThinking ?? "") + block.text;
        } else if (block.kind === "text") {
          events.push({
            kind: "assistant_message",
            turnId: currentTurnId,
            at: ts,
            text: stripAnsi(block.text),
            thinking: pendingThinking ?? undefined,
            hostRaw: raw,
          });
          pendingThinking = null;
        } else if (block.kind === "tool_use") {
          events.push({
            kind: "tool_call",
            turnId: currentTurnId,
            at: ts,
            name: block.name,
            input: block.input,
            toolUseId: block.id,
            hostRaw: raw,
          });
        }
      }
      const usage = pickObject(raw, ["message", "usage"]);
      if (usage) {
        events.push({
          kind: "usage",
          turnId: currentTurnId,
          at: ts,
          inputTokens: numOrUndef(usage["input_tokens"] ?? usage["inputTokens"]),
          outputTokens: numOrUndef(usage["output_tokens"] ?? usage["outputTokens"]),
          cachedTokens: numOrUndef(usage["cache_read_input_tokens"] ?? usage["cachedTokens"]),
          hostRaw: usage,
        });
      }
      continue;
    }

    if (type === "attachment") {
      events.push({
        kind: "attachment",
        turnId: currentTurnId,
        at: ts,
        path: pickString(raw, "path"),
        mime: pickString(raw, "mime"),
        hostRaw: raw,
      });
      continue;
    }

    events.push({ kind: "meta", at: ts, payload: raw });
  }

  return {
    host: HOST,
    sessionId: descriptor.sessionId,
    cwd: cwd ?? "",
    startedAt: startedAt ?? new Date(descriptor.mtimeMs).toISOString(),
    endedAt,
    model,
    cliVersion,
    events,
  };
}

// --- helpers ---

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function pickString(x: unknown, ...keys: string[]): string | undefined {
  let cur: unknown = x;
  for (const k of keys) {
    if (!isObject(cur)) return undefined;
    cur = cur[k];
  }
  return typeof cur === "string" ? cur : undefined;
}

function pickObject(x: unknown, path: readonly string[]): Record<string, unknown> | undefined {
  let cur: unknown = x;
  for (const k of path) {
    if (!isObject(cur)) return undefined;
    cur = cur[k];
  }
  return isObject(cur) ? cur : undefined;
}

function numOrUndef(x: unknown): number | undefined {
  return typeof x === "number" ? x : undefined;
}

type ContentBlock =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool_use"; id: string; name: string; input: unknown }
  | { kind: "tool_result"; toolUseId: string; content: string; isError?: boolean };

function extractContent(row: unknown): readonly ContentBlock[] {
  const message = pickObject(row, ["message"]);
  const content = message ? message["content"] : (isObject(row) ? row["content"] : undefined);
  if (typeof content === "string") return [{ kind: "text", text: content }];
  if (!Array.isArray(content)) return [];

  const out: ContentBlock[] = [];
  for (const block of content) {
    if (!isObject(block)) continue;
    const blockType = block["type"];
    if (blockType === "text" && typeof block["text"] === "string") {
      out.push({ kind: "text", text: block["text"] });
    } else if (blockType === "thinking" && typeof block["thinking"] === "string") {
      out.push({ kind: "thinking", text: block["thinking"] });
    } else if (
      blockType === "tool_use" &&
      typeof block["id"] === "string" &&
      typeof block["name"] === "string"
    ) {
      out.push({ kind: "tool_use", id: block["id"], name: block["name"], input: block["input"] });
    } else if (blockType === "tool_result" && typeof block["tool_use_id"] === "string") {
      const c = block["content"];
      const text =
        typeof c === "string"
          ? c
          : Array.isArray(c)
            ? c.map((b) => (isObject(b) && typeof b["text"] === "string" ? b["text"] : "")).join("")
            : "";
      out.push({
        kind: "tool_result",
        toolUseId: block["tool_use_id"],
        content: text,
        isError: typeof block["is_error"] === "boolean" ? block["is_error"] : undefined,
      });
    }
  }
  return out;
}
