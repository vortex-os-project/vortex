import { promises as fs } from "node:fs";
import { join } from "node:path";
import { stripAnsi } from "../normalize.js";
import type {
  AdapterEnv,
  SessionDescriptor,
  TranscriptAdapter,
  VortexTranscriptEvent,
  VortexTranscriptSession,
} from "../types.js";

const HOST = "gemini" as const;

function geminiRoot(env: AdapterEnv): string {
  return join(env.home, ".gemini");
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const s = await fs.stat(path);
    return s.isFile();
  } catch {
    return false;
  }
}

async function readJson(path: string): Promise<unknown> {
  const text = await fs.readFile(path, "utf8");
  return JSON.parse(text);
}

async function readJsonl(path: string): Promise<readonly unknown[]> {
  const text = await fs.readFile(path, "utf8");
  const out: unknown[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line));
    } catch {}
  }
  return out;
}

interface ProjectMap {
  readonly [cwdLower: string]: string; // cwd lowercased → project name
}

async function loadProjectsMap(env: AdapterEnv): Promise<ProjectMap | null> {
  const path = join(geminiRoot(env), "projects.json");
  if (!(await fileExists(path))) return null;
  try {
    const parsed = await readJson(path);
    if (!isObject(parsed)) return null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") out[k.toLowerCase()] = v;
      else if (isObject(v) && typeof v["name"] === "string") out[k.toLowerCase()] = v["name"];
    }
    return out;
  } catch {
    return null;
  }
}

export const geminiAdapter: TranscriptAdapter = {
  host: HOST,

  async detect(env) {
    return fileExists(join(geminiRoot(env), "projects.json"));
  },

  async list(query, env) {
    const map = await loadProjectsMap(env);
    if (!map) return [];

    const sinceMs = query.since ? Date.parse(query.since) : Number.NaN;
    const cwdKey = query.cwd && !query.cwdAnywhere ? normalizeCwd(query.cwd, env) : null;

    let projects: ReadonlyArray<{ cwdLower: string; name: string }>;
    if (cwdKey) {
      const name = map[cwdKey];
      if (!name) return [];
      projects = [{ cwdLower: cwdKey, name }];
    } else {
      projects = Object.entries(map).map(([cwdLower, name]) => ({ cwdLower, name }));
    }

    const out: SessionDescriptor[] = [];
    for (const proj of projects) {
      const chatsDir = join(geminiRoot(env), "tmp", proj.name, "chats");
      let files: { name: string; isFile(): boolean }[] = [];
      try {
        files = await fs.readdir(chatsDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
        const path = join(chatsDir, f.name);
        const stat = await fs.stat(path);
        if (Number.isFinite(sinceMs) && stat.mtimeMs < sinceMs) continue;

        out.push({
          host: HOST,
          sessionId: extractSessionId(f.name),
          cwd: proj.cwdLower,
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

function extractSessionId(filename: string): string {
  // session-<ts>-<short-id>.jsonl → use whole stem; the file is the session identity
  return filename.replace(/\.jsonl$/, "");
}

function normalizeCwd(cwd: string, env: AdapterEnv): string {
  const trimmed = cwd.replace(/[\\/]+$/, "");
  return env.platform === "win32" ? trimmed.toLowerCase() : trimmed;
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

  let isFirstRow = true;
  for (const raw of rows) {
    if (!isObject(raw)) continue;
    const type = raw["type"];

    // First row is the session header {sessionId, projectHash, startTime, kind:"main"}
    if (isFirstRow) {
      isFirstRow = false;
      const startTime = pickString(raw, "startTime") ?? pickString(raw, "started_at");
      if (startTime) {
        startedAt = startTime;
      }
      if (type === undefined && (pickString(raw, "sessionId") || pickString(raw, "projectHash"))) {
        events.push({ kind: "meta", at: startedAt ?? "", payload: raw });
        continue;
      }
      // not a header — fall through and process normally
    }

    const ts = pickString(raw, "ts") ?? pickString(raw, "timestamp") ?? pickString(raw, "time") ?? "";
    if (!startedAt && ts) startedAt = ts;
    if (ts) endedAt = ts;

    // Drop pure-state mutation markers (Gemini emits these for in-memory state sync)
    if ("$set" in raw && Object.keys(raw).length === 1) continue;
    if (type === undefined && "$set" in raw) continue;

    if (type === "gemini.model") {
      model ||= pickString(raw, "model") ?? pickString(raw, "name") ?? model;
      events.push({ kind: "meta", at: ts, payload: raw });
      continue;
    }

    if (type === "gemini.tokens" || type === "tokens") {
      events.push({
        kind: "usage",
        turnId: currentTurnId,
        at: ts,
        inputTokens: numOrUndef(raw["input"] ?? raw["inputTokens"]),
        outputTokens: numOrUndef(raw["output"] ?? raw["outputTokens"]),
        cachedTokens: numOrUndef(raw["cached"] ?? raw["cachedTokens"]),
        hostRaw: raw,
      });
      continue;
    }

    if (type === "user") {
      currentTurnId = `turn-${turnCounter++}`;
      const text = extractContentText(raw["content"]);
      events.push({
        kind: "user_message",
        turnId: currentTurnId,
        at: ts,
        text: stripAnsi(text),
        hostRaw: raw,
      });
      continue;
    }

    if (type === "gemini") {
      const text = extractContentText(raw["content"]);
      const thoughts = raw["thoughts"];
      let thinking: string | undefined;
      if (typeof thoughts === "string") thinking = thoughts;
      else if (Array.isArray(thoughts)) {
        thinking = thoughts
          .map((t) => (typeof t === "string" ? t : isObject(t) && typeof t["text"] === "string" ? t["text"] : ""))
          .join("");
      }
      events.push({
        kind: "assistant_message",
        turnId: currentTurnId,
        at: ts,
        text: stripAnsi(text),
        thinking: thinking || undefined,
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
function pickString(x: unknown, ...keys: string[]): string | undefined {
  let cur: unknown = x;
  for (const k of keys) {
    if (!isObject(cur)) return undefined;
    cur = cur[k];
  }
  return typeof cur === "string" ? cur : undefined;
}
function numOrUndef(x: unknown): number | undefined {
  return typeof x === "number" ? x : undefined;
}
