// Test helpers: pick free ephemeral ports at runtime and verify that a dashboard server answering on
// a port is the child we spawned (several worktrees may run the test suite on one machine at once).
import net from "node:net";
import http from "node:http";
import { rmSync } from "node:fs";

// Reserve n distinct free loopback ports (all held open together so they cannot repeat), then release them.
// Close never waits on a stranger: accepted sockets are destroyed and there is an overall timeout.
export async function freePorts(n = 1) {
  const servers = [];
  const socks = new Set();
  try {
    for (let i = 0; i < n; i++) {
      const s = net.createServer((c) => { socks.add(c); c.on("close", () => socks.delete(c)); c.destroy(); });
      await new Promise((resolve, reject) => { s.once("error", reject); s.listen(0, "127.0.0.1", resolve); });
      servers.push(s);
    }
    return servers.map((s) => s.address().port);
  } finally {
    for (const c of socks) c.destroy();
    await Promise.race([
      Promise.all(servers.map((s) => new Promise((r) => s.close(r)))),
      new Promise((r) => setTimeout(r, 2000)),
    ]);
  }
}

// What answers on `port`: "own" (our child), "exited" (our child is gone), "foreign" (another server's pid),
// or "unknown" (no usable answer: a transient timeout or refused connection).
export async function ownStatus(port, child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return "exited";
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/server`, { signal: AbortSignal.timeout(1500) });
    const j = await r.json();
    if (typeof j?.server?.pid !== "number") return "unknown";
    return j.server.pid === child.pid ? "own" : "foreign";
  } catch { return "unknown"; }
}

// True only when /api/server on `port` reports the pid of `child` (not some other run's server).
export async function isOwnServer(port, child) { return (await ownStatus(port, child)) === "own"; }

// A source server that listens on an OS-chosen port (no pre-chosen port that someone else could take first).
// Attach the request handler afterwards with server.on("request", handler).
export async function listenEphemeral() {
  const server = http.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return { server, port: server.address().port };
}

// Last-resort cleanup when the process ends without reaching a finally block (best effort, synchronous).
export function cleanupOnExit({ children = [], dirs = [] } = {}) {
  process.on("exit", () => {
    for (const c of children) { try { c.kill(); } catch { /* gone */ } }
    for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp dir */ } }
  });
}

// After a start-wait: if our own server was never confirmed, fail loudly (port and pid). Throws (never
// process.exit) so the caller's finally blocks still stop children and remove temp dirs.
export function failUnlessOwn(confirmed, port, child) {
  if (confirmed) return;
  const msg = `own dashboard server not confirmed on port ${port} (spawned child pid ${child?.pid}); refusing to continue`;
  console.log("FAIL " + msg);
  process.exitCode = 1;
  try { child?.kill(); } catch { /* already gone */ }
  throw new Error(msg);
}
