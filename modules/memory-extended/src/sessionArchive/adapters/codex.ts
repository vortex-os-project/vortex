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

const HOST = "codex" as const;

function sessionsRoot(env: AdapterEnv): string {
  return join(env.home, ".codex", "sessions");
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
    } catch {}
  }
  return out;
}

export const codexAdapter: TranscriptAdapter = {
  host: HOST,

  async detect(env) {
    return dirExists(sessionsRoot(env));
  },

  async list(query, env) {
    const root = sessionsRoot(env);
    if (!(await dirExists(root))) return [];

    const sinceMs = query.since ? Date.parse(query.since) : Number.NaN;
    const cwdFilter = query.cwd && !query.cwdAnywhere ? normalizeCwd(query.cwd, env) : null;
    const out: SessionDescriptor[] = [];

    // YYYY/MM/DD/*.jsonl walk
    for (const yr of await readSubdirs(root)) {
      const yrDir = join(root, yr);
      for (const mo of await readSubdirs(yrDir)) {
        const moDir = join(yrDir, mo);
        for (const dy of await readSubdirs(moDir)) {
          const dyDir = join(moDir, dy);

          // day-level since skip
          if (Number.isFinite(sinceMs)) {
            const dayUpperMs = Date.parse(`${yr}-${mo}-${dy}T23:59:59Z`);
            if (Number.isFinite(dayUpperMs) && dayUpperMs < sinceMs) continue;
          }

          for (const f of await fs.readdir(dyDir, { withFileTypes: true })) {
            if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
            const path = join(dyDir, f.name);
            const stat = await fs.stat(path);
            if (Number.isFinite(sinceMs) && stat.mtimeMs < sinceMs) continue;

            let descCwd = "";
            if (cwdFilter) {
              const firstLineCwd = await peekFirstLineCwd(path);
              if (firstLineCwd) descCwd = firstLineCwd;
              if (descCwd && normalizeCwd(descCwd, env) !== cwdFilter) continue;
              if (!descCwd) continue; // cwd filter required but unknown — skip
            }

            out.push({
              host: HOST,
              sessionId: extractSessionId(f.name),
              cwd: descCwd,
              path,
              mtimeMs: stat.mtimeMs,
              bytes: stat.size,
            });
          }
        }
      }
    }
    return out;
  },

  async read(descriptor) {
    const rows = await readJsonl(descriptor.path);
    return parseSession(descriptor, rows);
  },
};

async function readSubdirs(dir: string): Promise<readonly string[]> {
  try {
    const ents = await fs.readdir(dir, { withFileTypes: true });
    return ents.filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

function extractSessionId(filename: string): string {
  // rollout-<ts>-<uuid>.jsonl → trailing uuid; fallback to stem
  const stem = filename.replace(/\.jsonl$/, "");
  const m = stem.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return m ? m[1] : stem;
}

async function peekFirstLineCwd(path: string): Promise<string | null> {
  try {
    const text = await fs.readFile(path, "utf8");
    const idx = text.indexOf("\n");
    const first = idx >= 0 ? text.slice(0, idx) : text;
    const obj = JSON.parse(first);
    return pickString(obj, "payload", "cwd") ?? pickString(obj, "cwd") ?? null;
  } catch {
    return null;
  }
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

  for (const raw of rows) {
    if (!isObject(raw)) continue;
    const type = raw["type"];
    const payload = isObject(raw["payload"]) ? (raw["payload"] as Record<string, unknown>) : null;
    const ts = pickString(raw, "timestamp") ?? pickString(raw, "ts") ?? "";
    if (!startedAt && ts) startedAt = ts;
    if (ts) endedAt = ts;

    if (type === "session_meta" && payload) {
      cwd ||= pickString(payload, "cwd") ?? cwd;
      model ||= pickString(payload, "model") ?? model;
      cliVersion ||= pickString(payload, "cliVersion") ?? pickString(payload, "version") ?? cliVersion;
      events.push({ kind: "meta", at: ts, payload: raw });
      continue;
    }

    if (type === "turn_context") {
      events.push({ kind: "meta", at: ts, payload: raw });
      continue;
    }

    if (type === "event_msg" && payload) {
      const pType = payload["type"];
      if (pType === "task_started") {
        const tid = pickString(payload, "turn_id");
        if (tid) currentTurnId = tid;
        events.push({ kind: "meta", at: ts, payload: raw });
        continue;
      }
      if (pType === "task_complete") {
        events.push({ kind: "meta", at: ts, payload: raw });
        continue;
      }
      if (pType === "token_count") {
        const tokensObj = pickObject(payload, ["tokens"]);
        events.push({
          kind: "usage",
          turnId: currentTurnId,
          at: ts,
          inputTokens: numOrUndef(payload["input_tokens"] ?? tokensObj?.["input"]),
          outputTokens: numOrUndef(payload["output_tokens"] ?? tokensObj?.["output"]),
          hostRaw: raw,
        });
        continue;
      }
      // event_msg user_message / agent_message — emit as meta; the richer copy lives in response_item
      events.push({ kind: "meta", at: ts, payload: raw });
      continue;
    }

    if (type === "response_item" && payload) {
      const pType = payload["type"];
      if (pType === "message") {
        const role = payload["role"];
        const text = extractMessageText(payload["content"]);
        if (role === "user") {
          events.push({
            kind: "user_message",
            turnId: currentTurnId,
            at: ts,
            text: stripAnsi(text),
            hostRaw: raw,
          });
        } else if (role === "assistant") {
          events.push({
            kind: "assistant_message",
            turnId: currentTurnId,
            at: ts,
            text: stripAnsi(text),
            hostRaw: raw,
          });
        }
        continue;
      }
      if (pType === "function_call") {
        const name = pickString(payload, "name") ?? "function";
        const callId = pickString(payload, "call_id") ?? pickString(payload, "id") ?? "";
        const argsRaw = payload["arguments"];
        const input = typeof argsRaw === "string" ? safeJsonParse(argsRaw) : argsRaw;
        events.push({
          kind: "tool_call",
          turnId: currentTurnId,
          at: ts,
          name,
          input,
          toolUseId: callId,
          hostRaw: raw,
        });
        continue;
      }
      if (pType === "function_call_output") {
        const callId = pickString(payload, "call_id") ?? "";
        const output = payload["output"];
        const text = typeof output === "string" ? output : JSON.stringify(output ?? "");
        events.push({
          kind: "tool_result",
          turnId: currentTurnId,
          at: ts,
          toolUseId: callId,
          content: stripAnsi(text),
          hostRaw: raw,
        });
        continue;
      }
      events.push({ kind: "meta", at: ts, payload: raw });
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

function extractMessageText(content: unknown): string {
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

function safeJsonParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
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
