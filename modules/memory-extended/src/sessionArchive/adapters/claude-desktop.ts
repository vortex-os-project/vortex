import { promises as fs } from "node:fs";
import { join } from "node:path";
import { stripAnsi } from "../normalize.js";
import { ClaudeDesktopRunningError } from "../types.js";
import type {
  AdapterEnv,
  SessionDescriptor,
  TranscriptAdapter,
  VortexTranscriptEvent,
  VortexTranscriptSession,
} from "../types.js";

const HOST = "claude-desktop" as const;

/**
 * Resolve the LevelDB directory path per platform.
 *
 * Windows: %APPDATA%\Claude\IndexedDB\https_claude.ai_0.indexeddb.leveldb\
 * macOS:   ~/Library/Application Support/Claude/IndexedDB/https_claude.ai_0.indexeddb.leveldb/
 * Linux:   ~/.config/Claude/IndexedDB/https_claude.ai_0.indexeddb.leveldb/
 */
function leveldbPath(env: AdapterEnv): string {
  // Derive entirely from env.home so AdapterEnv overrides remain authoritative under tests.
  // (Earlier draft consulted process.env.APPDATA, which leaked the real system path during
  // tests and made detect() return true even with a fake home.)
  const dbName = "https_claude.ai_0.indexeddb.leveldb";
  if (env.platform === "win32") {
    return join(env.home, "AppData", "Roaming", "Claude", "IndexedDB", dbName);
  }
  if (env.platform === "darwin") {
    return join(env.home, "Library", "Application Support", "Claude", "IndexedDB", dbName);
  }
  return join(env.home, ".config", "Claude", "IndexedDB", dbName);
}

async function dirHasLevelData(path: string): Promise<boolean> {
  try {
    const ents = await fs.readdir(path);
    return ents.some((e) => e.endsWith(".ldb") || e.startsWith("MANIFEST-") || e === "CURRENT");
  } catch {
    return false;
  }
}

export const claudeDesktopAdapter: TranscriptAdapter = {
  host: HOST,

  async detect(env) {
    return dirHasLevelData(leveldbPath(env));
  },

  async list(query, env) {
    const path = leveldbPath(env);
    if (!(await dirHasLevelData(path))) return [];

    const db = await openLevelDb(path);
    try {
      const conversations = await collectConversations(db);
      const sinceMs = query.since ? Date.parse(query.since) : Number.NaN;
      const cwdFilter = query.cwd && !query.cwdAnywhere ? query.cwd : null;

      const out: SessionDescriptor[] = [];
      for (const conv of conversations) {
        if (Number.isFinite(sinceMs) && conv.mtimeMs < sinceMs) continue;
        // Claude Desktop conversations have no "cwd" concept — they happened in the chat UI.
        // If a cwd filter is set without `cwdAnywhere`, skip the entire host (filter is meaningless here).
        if (cwdFilter) continue;
        out.push({
          host: HOST,
          sessionId: conv.id,
          cwd: "",
          path,                                    // dir path — adapter reads from LevelDB, not a file
          mtimeMs: conv.mtimeMs,
          bytes: conv.eventCount,                  // re-purposed as a coarse size signal
        });
      }
      return out;
    } finally {
      await db.close();
    }
  },

  async read(descriptor, env) {
    const path = leveldbPath(env);
    const db = await openLevelDb(path);
    try {
      const session = await readConversation(db, descriptor.sessionId, descriptor.mtimeMs);
      return session;
    } finally {
      await db.close();
    }
  },
};

// --- LevelDB access ---

interface LevelLike {
  iterator(opts?: { keys?: boolean; values?: boolean; gte?: string; lte?: string }): AsyncIterable<[string, string]>;
  close(): Promise<void>;
}

async function openLevelDb(path: string): Promise<LevelLike> {
  let mod: typeof import("classic-level");
  try {
    mod = await import("classic-level");
  } catch (err) {
    throw new Error(
      "Claude Desktop adapter requires 'classic-level'. Install it as a peer dependency: npm install classic-level",
    );
  }
  const { ClassicLevel } = mod;
  const db = new ClassicLevel<string, string>(path, { valueEncoding: "utf8", keyEncoding: "utf8" });
  try {
    await db.open({ passive: false, createIfMissing: false } as never);
  } catch (err) {
    // Detect lock contention from a running Claude Desktop and surface a typed error.
    const message = err instanceof Error ? err.message : String(err);
    if (/LOCK|IO error|already.*open/i.test(message)) {
      throw new ClaudeDesktopRunningError();
    }
    throw err;
  }
  return {
    iterator: (opts) => db.iterator(opts as never) as unknown as AsyncIterable<[string, string]>,
    close: () => db.close(),
  };
}

// --- Conversation collection ---
//
// The Anthropic Claude Desktop IndexedDB schema is *undocumented*. The shape below is a best-effort
// sketch based on the Chromium IndexedDB-on-LevelDB encoding convention and what is reasonable for a
// chat client. Real implementation will refine the key patterns against a live dump (operator task).
//
// Key convention used here (placeholder until validated against a real LevelDB):
//   "conv:<conversation-uuid>:meta"     → JSON { id, title, createdAt, updatedAt, model }
//   "conv:<conversation-uuid>:msg:<n>"  → JSON { role, content, attachments?, ts }
//
// When the real schema differs, only this block + readConversation() need to change. The adapter
// interface contract above is stable.

interface ConversationSummary {
  readonly id: string;
  readonly mtimeMs: number;
  readonly eventCount: number;
}

async function collectConversations(db: LevelLike): Promise<readonly ConversationSummary[]> {
  const byId = new Map<string, { mtimeMs: number; count: number }>();
  for await (const [key, value] of db.iterator({ gte: "conv:", lte: "conv:\xff" })) {
    const parts = key.split(":");
    if (parts.length < 3) continue;
    const id = parts[1];
    const subtype = parts[2];
    const entry = byId.get(id) ?? { mtimeMs: 0, count: 0 };
    if (subtype === "meta") {
      try {
        const meta = JSON.parse(value) as { updatedAt?: string; createdAt?: string };
        const ts = meta.updatedAt ?? meta.createdAt;
        if (ts) entry.mtimeMs = Math.max(entry.mtimeMs, Date.parse(ts));
      } catch {}
    } else if (subtype === "msg") {
      entry.count += 1;
    }
    byId.set(id, entry);
  }
  return [...byId.entries()].map(([id, { mtimeMs, count }]) => ({
    id,
    mtimeMs: mtimeMs || Date.now(),
    eventCount: count,
  }));
}

async function readConversation(
  db: LevelLike,
  conversationId: string,
  fallbackMtimeMs: number,
): Promise<VortexTranscriptSession> {
  let model: string | undefined;
  let startedAt: string | undefined;
  let endedAt: string | undefined;
  const messages: Array<{ idx: number; raw: unknown; ts: string }> = [];

  for await (const [key, value] of db.iterator({
    gte: `conv:${conversationId}:`,
    lte: `conv:${conversationId}:\xff`,
  })) {
    const parts = key.split(":");
    if (parts.length < 3) continue;
    const subtype = parts[2];
    if (subtype === "meta") {
      try {
        const meta = JSON.parse(value) as { model?: string; createdAt?: string; updatedAt?: string };
        model = meta.model;
        startedAt = meta.createdAt;
        endedAt = meta.updatedAt;
      } catch {}
    } else if (subtype === "msg") {
      const idxStr = parts[3] ?? "0";
      const idx = Number.parseInt(idxStr, 10);
      try {
        const msg = JSON.parse(value) as { ts?: string };
        messages.push({ idx, raw: msg, ts: msg.ts ?? "" });
      } catch {}
    }
  }

  messages.sort((a, b) => a.idx - b.idx);

  const events: VortexTranscriptEvent[] = [];
  let currentTurnId = "turn-0";
  let turnCounter = 0;
  for (const m of messages) {
    if (!isObject(m.raw)) continue;
    const role = m.raw["role"];
    const content = m.raw["content"];
    const text = typeof content === "string" ? content : extractContentText(content);
    const ts = m.ts || startedAt || new Date(fallbackMtimeMs).toISOString();
    if (role === "user" || role === "human") {
      currentTurnId = `turn-${turnCounter++}`;
      events.push({
        kind: "user_message",
        turnId: currentTurnId,
        at: ts,
        text: stripAnsi(text),
        hostRaw: m.raw,
      });
    } else if (role === "assistant") {
      events.push({
        kind: "assistant_message",
        turnId: currentTurnId,
        at: ts,
        text: stripAnsi(text),
        hostRaw: m.raw,
      });
    } else {
      events.push({ kind: "meta", at: ts, payload: m.raw });
    }
  }

  return {
    host: HOST,
    sessionId: conversationId,
    cwd: "",
    startedAt: startedAt ?? new Date(fallbackMtimeMs).toISOString(),
    endedAt,
    model,
    cliVersion: undefined,
    events,
  };
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => {
      if (typeof b === "string") return b;
      if (isObject(b) && typeof b["text"] === "string") return b["text"];
      return "";
    })
    .join("");
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}
