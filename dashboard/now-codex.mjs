import { closeSync, fstatSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { nowIso, nowTag } from "./now-normalize.mjs";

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
function lastTurn(fd, size, prior) {
  // A cold read may land in the middle of a large turn. Continue backwards on
  // subsequent polls, checking any new events first. Overlap one block across polls.
  const delta = scan(fd, size, prior?.offset || 0);
  if (delta.turn || delta.cursor) return delta;
  if (prior?.cursor) return scan(fd, prior.cursor, 0);
  return { turn: prior?.turn };
}

function scan(fd, size, from) {
  const floor = Math.max(from, size - 8 * 1024 * 1024);
  let carry = "";
  for (let pos = size; pos > floor;) {
    const buf = Buffer.alloc(Math.min(pos - floor, 256 * 1024));
    pos -= buf.length;
    if (readSync(fd, buf, 0, buf.length, pos) !== buf.length) throw new Error("short read");
    const lines = (buf.toString("utf8") + carry).split("\n");
    carry = pos > from ? lines.shift() : "";
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!/task_started|task_complete|turn_aborted/.test(lines[i])) continue;
      let e;
      try { e = JSON.parse(lines[i]); } catch { continue; }
      const at = nowIso(e?.timestamp);
      if (!at || e.type !== "event_msg") continue;
      switch (e.payload?.type) {
        case "task_started": return { turn: { state: "running", at } };
        case "task_complete": return { turn: { state: "done", at } };
        case "turn_aborted": return { turn: { state: "stopped", at } };
      }
    }
  }
  return floor > from ? { cursor: floor + 256 * 1024 } : {};
}

export function createCodexBoard(openRegular) {
  const cache = new Map();
  function read(path, root) {
    const fd = openRegular(path);
    try {
      const { size, mtimeMs, ino } = fstatSync(fd);
      const old = cache.get(path);
      const unchanged = old?.ino === ino && old.size === size && old.mtimeMs === mtimeMs;
      if (unchanged && !old.cursor) return old;
      const prior = unchanged || (old?.ino === ino && size > old.size) ? old : undefined;
      const meta = prior?.meta || identity(fd, size, root);
      if (!meta) return;
      const result = unchanged ? scan(fd, old.cursor, 0) : lastTurn(fd, size, prior);
      // A partially written line must be read again once the writer finishes it.
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      const offset = last[0] === 10 ? size : prior?.offset || 0;
      const entry = { meta, ...result, size, mtimeMs, ino, offset };
      cache.set(path, entry);
      return entry;
    } finally { closeSync(fd); }
  }

  return function append(out, files, root, now, limits, modelFor) {
    const rows = new Map();
    const seen = new Set();
    for (const { path } of files) {
      let rec;
      try { rec = read(path, root); } catch { continue; }
      if (!rec || now - rec.mtimeMs > limits.drop) continue;
      seen.add(path);
      const { meta, turn, mtimeMs } = rec;
      const age = now - mtimeMs;
      const ended = turn?.state === "done" || turn?.state === "stopped";
      const state = ended && !meta.parent ? "waiting" : age > limits.lost && !ended ? "unknown" : turn?.state || "unknown";
      const label = "Codex " + (meta.name || meta.id.slice(-8));
      const id = boardId(meta.id);
      if (rows.has(id) && rows.get(id).mtimeMs >= mtimeMs) continue;
      rows.set(id, { age, mtimeMs, path, item: {
        id, kind: meta.parent ? "subagent" : "session", resource: "local", state,
        parent: meta.parent ? boardId(meta.parent) : undefined, owner: label, title: label,
        startedAt: ended && meta.parent ? undefined : turn?.at,
        endedAt: ended && meta.parent ? turn.at : undefined, updatedAt: new Date(mtimeMs).toISOString(),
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
