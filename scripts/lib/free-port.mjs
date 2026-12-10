// Test helpers: pick free ephemeral ports at runtime and verify that a dashboard server answering on
// a port is the child we spawned (several worktrees may run the test suite on one machine at once).
import net from "node:net";

// Reserve n distinct free loopback ports (all held open together so they cannot repeat), then release them.
export async function freePorts(n = 1) {
  const servers = [];
  try {
    for (let i = 0; i < n; i++) {
      const s = net.createServer();
      await new Promise((resolve, reject) => { s.once("error", reject); s.listen(0, "127.0.0.1", resolve); });
      servers.push(s);
    }
    return servers.map((s) => s.address().port);
  } finally {
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  }
}

export async function freePort() { return (await freePorts(1))[0]; }

// True only when /api/server on `port` reports the pid of `child` (not some other run's server).
export async function isOwnServer(port, child) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/server`, { signal: AbortSignal.timeout(1500) });
    const j = await r.json();
    return !!child?.pid && j?.server?.pid === child.pid;
  } catch { return false; }
}
