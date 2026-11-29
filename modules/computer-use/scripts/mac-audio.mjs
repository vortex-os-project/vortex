// computer-use — macOS audio coordination (shared by the MCP server and speak-supertonic.mjs, which runs as its own
// short-lived process). The macOS counterpart of the Windows speak-coord.ps1 / audio-duck.ps1 pair, minus ducking:
//   - a per-user cross-process SPEAK LOCK, so several AI hosts never talk over each other
//     ('agent' priority waits its turn, anything else is skipped while busy — the Windows policy);
//   - WAV playback through the in-box /usr/bin/afplay while holding that lock;
//   - a pooled VOICE CLAIM (M1, F1, M2, F2, …) so each server gets a distinct neural voice.
//
// Both are LOOPBACK PORT LOCKS: holding a lock = listening on a fixed 127.0.0.1 port. Binding is atomic, exactly
// one process can hold a port, and the kernel releases it the instant the holder exits — even on SIGKILL. So there
// is no owner file, no stale-lock reclaim and no TTL (the race-prone parts of a file lock, codex r1 BLOCKER), and
// release is closing our own server (it can never remove someone else's lock). Ports are derived from the uid so
// two users on one Mac don't collide (deliberately not configurable — every host must share one lock). Residual: an unrelated program
// (or another local user) sitting on one of these ports makes it look busy — speech then waits/skips, never
// overlaps.

import { createServer } from 'node:net';
import { spawn } from 'node:child_process';

const UID = typeof process.getuid === 'function' ? process.getuid() : 0;
// Deliberately NOT configurable per host: two hosts with different bases would hold different "shared" locks and
// talk over each other (codex r3). Tests pass explicit ports instead.
export function portBase() {
  return 41000 + (UID % 1000) * 16;   // 41000..56984, 16 ports per uid: [0] speak lock, [1..10] voices
}
export const VOICE_POOL = ['M1', 'F1', 'M2', 'F2', 'M3', 'F3', 'M4', 'F4', 'M5', 'F5'];

// Try to hold `port` once. Resolves a release function, null when the port is taken (EADDRINUSE), or UNAVAILABLE
// when listening itself is refused (EPERM/EACCES in a sandbox) — coordination is then impossible, and callers speak
// uncoordinated rather than silently dropping every line (codex r3).
export const UNAVAILABLE = Symbol('lock-unavailable');
export function holdPort(port) {
  return new Promise((resolve) => {
    const srv = createServer((sock) => sock.destroy());
    srv.unref();   // never keeps the process alive on its own
    // Only a PERMISSION refusal means "can't coordinate here"; any other error (EADDRINUSE, a transient EMFILE…) is
    // treated as busy and retried until the caller's deadline — never as licence to talk over another host (codex r7).
    srv.once('error', (e) => resolve(e && (e.code === 'EPERM' || e.code === 'EACCES') ? UNAVAILABLE : null));
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      let released = false;
      const rel = () => { if (released) return; released = true; try { srv.close(); } catch {} };
      // The listening socket's fd, so the process that actually makes SOUND (afplay / say) can inherit it: the port
      // then stays bound until the player exits, however its parent dies (even SIGKILL) — the lock lives exactly as
      // long as the audio (measured: parent SIGKILLed → port still EADDRINUSE until the child ended; codex r6 BLOCKER).
      rel.fd = (srv._handle && Number.isInteger(srv._handle.fd) && srv._handle.fd >= 0) ? srv._handle.fd : -1;
      resolve(rel);
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A DETACHED reaper: SIGKILLs `pid` after `ms` unless it is already gone. It is its own process, so it still fires
// when whoever started the player has died — a suspended player holding the inherited lock is always ended (codex
// r9). Only ever pointed at a pid we just spawned; kill errors (already gone) are ignored.
export function reapLater(pid, ms) {
  if (!Number.isInteger(pid) || pid <= 0) return () => {};
  const secs = Math.max(1, Math.ceil(ms / 1000));
  let r = null;
  // Absolute paths and `&&`: a missing/emptied PATH can't turn this into an immediate kill (codex r10).
  try { r = spawn('/bin/sh', ['-c', `/bin/sleep ${secs} && /bin/kill -9 ${pid} 2>/dev/null`], { detached: true, stdio: 'ignore' }); r.on('error', () => {}); r.unref(); } catch {}
  // Returns a canceller: once the player has exited normally the reaper isn't needed (avoids piling up sleepers).
  return () => { try { if (r && r.pid) process.kill(-r.pid, 'SIGKILL'); } catch { try { r && r.kill('SIGKILL'); } catch {} } };
}

// Acquire the shared speak lock. 'agent' waits up to waitMs (its OWN deadline, independent of any watchdog);
// anything else gives up at once if busy. `stillWanted` lets a waiter abandon (e.g. its parent server died).
export async function acquireSpeakLock(priority = 'agent', { waitMs = 60000, port = portBase(), stillWanted = () => true } = {}) {
  const deadline = Date.now() + (priority === 'agent' ? waitMs : 0);
  for (;;) {
    const rel = await holdPort(port);
    if (rel === UNAVAILABLE) return stillWanted() ? () => {} : null;   // can't coordinate here — don't go mute
    if (rel) {
      if (stillWanted()) return rel;
      rel(); return null;   // won the lock but the requester is gone (parent server died) — don't speak (codex r3)
    }
    if (Date.now() >= deadline || !stillWanted()) return null;
    await sleep(120);
  }
}

// Play a WAV through afplay while holding `release` (an already-acquired speak lock). Resolves true when played.
// `onSpawn(child)` hands the afplay process to the caller so a signal handler can stop the AUDIO before the lock is
// released — otherwise afplay keeps playing after its owner exits and another host talks over it (codex r3 BLOCKER).
export function playHeldMac(wavPath, release, { maxMs = 300000, onSpawn = () => {} } = {}) {
  return new Promise((resolve) => {
    const fd = typeof release.fd === 'number' ? release.fd : -1;
    let p;
    try { p = spawn('/usr/bin/afplay', [wavPath], { stdio: fd >= 0 ? ['ignore', 'ignore', 'ignore', fd] : 'ignore' }); }   // player inherits the lock
    catch { try { release(); } catch {} return resolve(false); }
    p.on('error', () => {});
    const cancelReaper = reapLater(p.pid, maxMs + 3000);   // hard upper bound that survives our own death
    p.once('exit', () => cancelReaper());
    // The player now holds the lock (inherited fd 3): drop OUR copy at once, so the lock lives exactly as long as the
    // sound — a suspended or orphaned renderer can no longer keep it (codex r10).
    if (fd >= 0 && p.pid) { try { release(); } catch {} }
    onSpawn(p);
    let done = false;
    const finish = (ok) => { if (done) return; done = true; clearTimeout(t); try { release(); } catch {} resolve(ok); };
    // SIGTERM, then SIGKILL 2 s later: a suspended player would otherwise keep the inherited lock forever (codex r8).
    const t = setTimeout(() => { try { p.kill(); } catch {} const k = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 2000); if (k.unref) k.unref(); }, maxMs);
    p.on('exit', (code) => finish(code === 0));
    p.on('error', () => finish(false));
  });
}

// Claim a distinct pooled neural voice for this server: hold the first free voice port for the server's lifetime
// (alternating male/female, as on Windows). The kernel frees it when the server exits. All ten taken → a voice
// chosen by pid, unreserved (it can't evict a live owner). `available(voice)` filters voices whose style file is
// missing (a partial model download). Returns { voice, release }.
export async function claimVoiceMac({ pid = process.pid, base = portBase(), available = () => true } = {}) {
  const usable = VOICE_POOL.filter((v) => available(v));
  const pool = usable.length ? usable : VOICE_POOL;
  for (const v of pool) {
    const rel = await holdPort(base + 1 + VOICE_POOL.indexOf(v));
    if (rel === UNAVAILABLE) break;   // can't reserve here — fall through to a pid-chosen voice
    if (rel) return { voice: v, release: rel };
  }
  return { voice: pool[Math.abs(pid) % pool.length], release: () => {} };
}
