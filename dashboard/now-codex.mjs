import { closeSync, fstatSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { NOW_FUTURE_MAX_MS, nowIso, nowTag } from "./now-normalize.mjs";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const boardId = (id) => "local:codex:" + id;

function identity(fd, size, root) {
  const buf = Buffer.alloc(Math.min(size, 65536));
  const head = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0));
  const end = head.indexOf(10);
  if (end < 0) return;
  const meta = JSON.parse(head.toString("utf8", 0, end));
  const p = meta?.payload;
  if (meta?.type !== "session_meta" || !uuid.test(p?.id) || typeof p.cwd !== "string") return;
  const canonical = (s) => process.platform === "win32" ? resolve(s).toLowerCase() : resolve(s);
  if (canonical(p.cwd) !== canonical(root)) return;
  // A Claude-launched codex exec review already belongs to its Claude board.
  if (p.source === "exec" || /exec/i.test(p.originator)) return;
  const spawn = p.source?.subagent?.thread_spawn;
  if (spawn && uuid.test(spawn.parent_thread_id)) {
    return { id: p.id, parent: spawn.parent_thread_id, name: nowTag(spawn.agent_nickname || p.agent_nickname) };
  }
  if (typeof p.source === "string" && (["cli", "vscode"].includes(p.source) || /tui/i.test(p.originator))) return { id: p.id };
}

// Long turns can fill megabytes with tool results. Search backwards, stopping at the
// newest lifecycle record. Keep only state and timestamps between polls, never text.
function lastTurn(fd, size, prior, now) {
  // A cold read may land in the middle of a large turn. Continue backwards on
  // subsequent polls, checking any new events first. Resume at a record boundary.
  const delta = prior?.size === size ? {} : scan(fd, size, prior?.offset || 0, now);
  const result = delta.turn || delta.cursor ? delta
    : prior?.cursor ? scan(fd, prior.cursor, 0, now)
    : { turn: prior?.turn };
  result.activity = Math.max(delta.activity || 0, prior?.activity || 0, result.activity || 0);
  // Re-read the unfinished suffix on append, without restarting the entire
  // backwards scan whenever more bytes arrive on the same partial line.
  result.offset = delta.offset ?? prior?.offset ?? 0;
  return result;
}

function scan(fd, size, from, now) {
  const floor = Math.max(from, size - 8 * 1024 * 1024);
  let carry = "";
  let activity, cursor, offset;
  for (let pos = size; pos > floor;) {
    const buf = Buffer.alloc(Math.min(pos - floor, 256 * 1024));
    pos -= buf.length;
    if (readSync(fd, buf, 0, buf.length, pos) !== buf.length) throw new Error("short read");
    // The oldest line in this window can start before the read limit. End
    // the next window just after its newline so it can be parsed in full.
    const newline = buf.indexOf(10);
    if (newline >= 0) {
      cursor = pos + newline + 1;
      offset ??= pos + buf.lastIndexOf(10) + 1;
    }
    const lines = (buf.toString("utf8") + carry).split("\n");
    if (pos + buf.length === size) lines.pop(); // incomplete final record or empty suffix
    carry = pos > from ? lines.shift() ?? "" : "";
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"timestamp"')) continue;
      if (activity && !/task_started|task_complete|turn_aborted/.test(lines[i])) continue;
      let e;
      try { e = JSON.parse(lines[i]); } catch { continue; }
      const at = nowIso(e?.timestamp);
      if (!at) continue;
      const time = Date.parse(at);
      if (time > now + NOW_FUTURE_MAX_MS) continue;
      // A tool result or token update can be hours newer than task_started.
      // Keep only the newest activity timestamp, never the payload.
      if (!activity && ["event_msg", "response_item", "token_usage_record", "turn_context"].includes(e.type)) {
        // The poll's clock is sampled before the file read. Accept a record
        // written in that interval without extending activity into the future.
        activity = Math.min(time, now);
      }
      if (e.type !== "event_msg") continue;
      switch (e.payload?.type) {
        case "task_started": return { activity, offset, turn: { state: "running", at } };
        case "task_complete": return { activity, offset, turn: { state: "done", at } };
        case "turn_aborted": return { activity, offset, turn: { state: "stopped", at } };
      }
    }
  }
  // No earlier newline within the budget means a single oversized line.
  // Always advance, even when the only newline is the final byte.
  return { activity, offset, cursor: floor > from ? (cursor < size ? cursor : floor) : undefined };
}

export function createCodexBoard(openRegular) {
  const cache = new Map();
  function read(path, root, now) {
    const fd = openRegular(path);
    try {
      const { size, mtimeMs, ino } = fstatSync(fd);
      const old = cache.get(path);
      const unchanged = old?.ino === ino && old.size === size && old.mtimeMs === mtimeMs;
      if (unchanged && !old.cursor) return old;
      const prior = unchanged || (old?.ino === ino && size > old.size) ? old : undefined;
      const meta = prior?.meta || identity(fd, size, root);
      if (!meta) return;
      const result = lastTurn(fd, size, prior, now);
      const entry = { meta, ...result, size, mtimeMs, ino };
      cache.set(path, entry);
      return entry;
    } finally { closeSync(fd); }
  }

  return function append(out, files, root, now, limits, modelFor) {
    const rows = new Map();
    const seen = new Set();
    for (const { path } of files) {
      let rec;
      try { rec = read(path, root, now); } catch { continue; }
      if (!rec) continue;
      seen.add(path);
      const { meta, turn } = rec;
      const updated = rec.activity || rec.mtimeMs;
      const age = now - updated;
      if (age > limits.drop) continue;
      const ended = turn?.state === "done" || turn?.state === "stopped";
      const state = ended && !meta.parent ? "waiting" : age > limits.lost && !ended ? "unknown" : turn?.state || "unknown";
      const label = "Codex " + (meta.name || meta.id.slice(-8));
      const id = boardId(meta.id);
      if (rows.has(id) && rows.get(id).updated >= updated) continue;
      rows.set(id, { age, updated, path, item: {
        id, kind: meta.parent ? "subagent" : "session", resource: "local", state,
        parent: meta.parent ? boardId(meta.parent) : undefined, owner: label, title: label,
        startedAt: ended && meta.parent ? undefined : turn?.at,
        endedAt: ended && meta.parent ? turn.at : undefined, updatedAt: new Date(updated).toISOString(),
      } });
    }
    for (const path of cache.keys()) if (!seen.has(path)) cache.delete(path);
    // Keep the whole path to live work, even through a completed intermediate agent.
    const parents = new Set();
    for (const { item } of rows.values()) {
      if (item.state !== "running" && item.state !== "unknown") continue;
      let id = item.parent;
      while (id && !parents.has(id)) {
        parents.add(id);
        id = rows.get(id)?.item.parent;
      }
    }
    for (const [id, { item, age }] of rows) {
      if (item.endedAt && now - Date.parse(item.endedAt) > limits.keep) {
        rows.delete(id);
      } else if (item.state === "waiting" && age > limits.quiet && !parents.has(id)) {
        rows.delete(id);
        out.quiet++;
      }
    }
    for (const { item, path } of rows.values()) {
      if (!rows.has(item.parent)) delete item.parent;
      out.items.push({ ...item, ...modelFor(path, "codex") });
    }
  };
}
