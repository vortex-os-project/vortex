// Codex CLI's experimental status line is an MCP resource. Each read includes a fresh
// snapshot. Only the process's own launch directory can trigger local probes.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { createInterface } from "node:readline";
import {
  detectAddons, effortMeter, formatDuration, formatTokens, healthTone, makeBar,
  newestWorklogName, safeSegment, untilReset, usageTone,
} from "./statusline.js";

const uri = "ui://vortex-status/footer";
const tool = {
  name: "statusline", title: "VortEX", description: "Local terminal footer",
  inputSchema: { type: "object", properties: {} },
  _meta: { "openai/ui": { entrypoints: [{ type: "statusline", resourceUri: uri }] } },
};
const resource = { uri, mimeType: "application/json" };

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function clean(value: unknown, limit = 40) {
  return typeof value === "string" ? safeSegment(value.replace(/[\p{Cc}\p{Cf}]/gu, ""), limit).replace(/\p{Cs}/gu, "") : "";
}
function valid(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}
function text(s: string, color?: string, bold = false) {
  return { type: "text", props: { ...(color && { color }), ...(bold && { weight: "bold" }) }, children: [s] };
}
type Span = ReturnType<typeof text>;
function row(...fields: (Span | Span[] | null)[]) {
  const children: Span[] = [];
  for (const field of fields) {
    if (!field) continue;
    if (children.length) children.push(text(" │ "));
    children.push(...(Array.isArray(field) ? field : [field]));
  }
  return { type: "text", props: { preserveWhitespace: true, maxLines: 1 }, children };
}

function allowance(window: Record<string, unknown> | undefined, label: string, now: Date) {
  if (!window || !valid(window.used_percent)) return null;
  const left = Math.max(0, 100 - Math.round(window.used_percent));
  const percent = window.used_percent > 99 && window.used_percent < 100 ? "<1" : left;
  const reset = valid(window.resets_at) ? untilReset(window.resets_at, now) : "";
  return [text(label + " "), text(makeBar(left, 8) + " " + percent + "%", healthTone(left)),
    ...(reset ? [text(" (" + reset + ")")] : [])];
}

// A UUIDv7 gives thread age, including time away from a resumed conversation.
function threadAge(id: unknown, now: Date) {
  if (typeof id !== "string" || !/^[a-f\d]{8}-[a-f\d]{4}-7[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(id)) return null;
  const ms = now.getTime() - parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  return ms >= 0 ? text("⏱ " + formatDuration(ms), "magenta") : null;
}

interface Local {
  project: string;
  branch?: string;
  hash?: string;
  instance?: { version: string; addons: string; last: string | null };
}

export function renderCodexStatusline(state: Record<string, unknown>, local: Local, now = new Date()) {
  const thread = obj(state.thread);
  const model = obj(thread.model);
  const usage = obj(thread.usage);
  const context = obj(usage.context);
  const total = obj(usage.total);
  const cost = obj(usage.cost).total_cost_usd;
  const name = clean(model.display_name, 28) || clean(model.id, 28) || "Codex";
  const effort = clean(model.reasoning_level, 12).toLowerCase();
  const level = effortMeter(effort);
  const tokens = context.used_tokens;
  const size = context.context_window_size;
  const measured = valid(tokens) && valid(size) && size > 0;
  const raw = valid(context.used_percentage) ? context.used_percentage : measured ? tokens / size * 100 : null;
  const pct = valid(raw) ? Math.min(100, Math.round(raw)) : null;
  const rates = obj(state.account).rate_limits;
  const limits = Array.isArray(rates) ? rates.map(obj).find((r) => r.limit_id === "codex") : undefined;
  const windows = [obj(limits?.primary_limit), obj(limits?.secondary_limit)];
  const five = allowance(windows.find((w) => w.window_minutes === 300), "5h", now);
  const week = allowance(windows.find((w) => w.window_minutes === 10080), "7d", now);
  const input = total.total_input_tokens, cached = total.cache_read_input_tokens;
  const cache = valid(input) && input > 0 && valid(cached) && cached <= input
    ? text("📦 cache " + Math.round(cached / input * 100) + "%", "green") : null;
  // Codex shares the fourth row with keyboard hints, so the package versions sit
  // on row two. When the add-ons need room, the five-hour allowance moves up.
  const versions = local.instance
    ? [text("🌀 VortEX", "magenta", true), ...(local.instance.version ? [text(" v" + clean(local.instance.version, 20))] : [])]
    : null;
  const addons = local.instance?.addons ? text("🧩 " + clean(local.instance.addons, 48), "cyan") : null;
  const splitQuotas = !!(addons && five && week);
  const head = row(
    text("🧠 " + name, "cyan", true),
    effort ? text((level ? level.meter + " " : "") + effort) : null,
    pct !== null ? [
      text(makeBar(pct, 10) + " " + pct + "%", usageTone(pct)),
      ...(measured ? [text(" · " + formatTokens(tokens) + "/" + formatTokens(size).replace(/\.0M$/, "M"))] : []),
    ] : null,
    text("🕐 " + now.toTimeString().slice(0, 5)),
    valid(cost) ? text("💰 $" + cost.toFixed(2), "yellow", true) : null,
    splitQuotas ? five : addons ? cache : null,
  );
  const quota = row(splitQuotas ? null : five, week, !five && !week && !versions ? text("—") : null,
    addons ? null : cache, versions, addons, splitQuotas ? cache : null);
  const project = row(
    text("📁 " + (clean(local.project) || "Codex"), "blue"),
    local.branch ? [text("⎇ "), text(clean(local.branch, 24), "yellow"), ...(local.hash ? [text(" " + clean(local.hash, 16))] : [])] : null,
    threadAge(thread.id, now),
  );
  const children = [head, quota, project];
  if (local.instance?.last) children.push(row([text("last: "), text(clean(local.instance.last, 70))]));
  return { type: "col", props: { gap: 0 }, children };
}

function inspectProject(root: string): Local {
  const local: Local = { project: basename(root) };
  try {
    const git = (...args: string[]) => execFileSync("git", ["--no-optional-locks", "-C", root, ...args],
      { encoding: "utf8", timeout: 750, windowsHide: true, maxBuffer: 4096, stdio: ["ignore", "pipe", "ignore"] }).trim();
    local.branch = git("branch", "--show-current") || "HEAD";
    local.hash = git("rev-parse", "--short=8", "HEAD");
  } catch { /* No Git, no repo or no commit yet. */ }
  if (existsSync(join(root, ".agent", "vortex.json"))) {
    let version = "";
    try {
      version = clean(JSON.parse(readFileSync(join(root, "node_modules", "@vortex-os", "base", "package.json"), "utf8")).version);
    } catch { /* The instance still has a worklog. */ }
    const addons = (detectAddons(root) ?? []).map((a) => [a.label, a.version].filter(Boolean).join(" ")).join(" · ");
    local.instance = { version, addons, last: newestWorklogName(root) };
  }
  return local;
}

/** No conversation, account data or thread state in the cache. */
export function codexResponder(root: string) {
  let cached: Local | undefined;
  let expires = 0;
  return (method: unknown, params: Record<string, unknown>) => {
    switch (method) {
      case "initialize":
        return { protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "vortex-status", version: "1.0.0" } };
      case "ping": return {};
      case "tools/list": return { tools: [tool] };
      case "tools/call":
        if (params.name === tool.name) return { content: [{ type: "text", text: uri }] };
        break;
      case "resources/list": return { resources: [{ name: "footer", ...resource }] };
      case "resources/templates/list": return { resourceTemplates: [] };
      case "resources/read": {
        if (params.uri !== uri) break;
        const state = obj(obj(params._meta)["com.openai/codex-statusline-state"]);
        const cwd = obj(obj(state.thread).workspace).cwd;
        let local: Local = { project: "" };
        if (typeof cwd === "string" && isAbsolute(cwd) && !/^[/\\]{2}/.test(cwd)) {
          const rel = relative(root, cwd);
          if (!isAbsolute(rel) && !/^\.\.(?:[/\\]|$)/.test(rel)) {
            if (!cached || expires <= Date.now()) {
              cached = inspectProject(root);
              expires = Date.now() + 15_000;
            }
            local = cached;
          } else local = { project: basename(cwd) };
        }
        const tree = renderCodexStatusline(state, local);
        return { contents: [{ ...resource, text: JSON.stringify(tree) }] };
      }
      default: throw -32601;
    }
    throw -32602;
  };
}

export async function serveCodexStatusline(root: string, out: (s: string) => void) {
  if (process.stdin.isTTY) return 0;
  const respond = codexResponder(root);
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let id: string | number | null = null;
    try {
      const req = obj(JSON.parse(line));
      if (!Object.hasOwn(req, "id")) continue;
      if (typeof req.id !== "string" && !Number.isSafeInteger(req.id)) throw -32600;
      id = req.id as string | number;
      const result = respond(req.method, obj(req.params));
      out(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    } catch (error) {
      const code = error instanceof SyntaxError ? -32700 : typeof error === "number" ? error : -32603;
      out(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message: "Invalid footer request" } }) + "\n");
    }
  }
  return 0;
}
