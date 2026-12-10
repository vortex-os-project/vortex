// Test helpers: pick free ephemeral ports at runtime and verify that a dashboard server answering on
// a port is the child we spawned (several worktrees may run the test suite on one machine at once).
import net from "node:net";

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

// True only when /api/server on `port` reports the pid of `child` (not some other run's server).
export async function isOwnServer(port, child) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/server`, { signal: AbortSignal.timeout(1500) });
    const j = await r.json();
    return !!child?.pid && child.exitCode === null && j?.server?.pid === child.pid;
  } catch { return false; }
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
