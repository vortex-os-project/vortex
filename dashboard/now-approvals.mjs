// Local approval records for authenticated remote "now" sources (see now-feeds.mjs and README
// "Authenticated sources"). One record file per instance, under the user's home directory (never in
// the instance, so it is never synced through git):
//
//   ~/.vortex/dashboard/now-approvals-<instance key>.json
//   { schema, epoch, counter, salt, entries: { <id>: { state: "approved", fp, counter } | { state: "revoked", counter } } }
//
// - `epoch` is a random 128-bit id drawn when the file is created and whenever it has to be re-created
//   (unreadable or invalid). `counter` goes up by one on every approval and revocation within the epoch.
// - The approval MARK of a source is "<epoch>:<counter of its approval>". Requests, cache entries and
//   /api/now source entries carry the mark they were made under and are valid only while it is EQUAL to the
//   current mark (no ordering, no clock): a revocation removes the mark, a re-approval makes a new one, and a
//   re-created file has a new epoch, so an old mark can never become valid again.
// - `fp` is an HMAC (key = `salt`, random per file) of the exact request snapshot that was approved: URL,
//   header names, environment variable names and VALUES, and the CA file bytes. Values never appear in the file.
//
// One writer at a time: the dashboard server takes the lock file when it first needs the records and keeps it
// for its lifetime; while no server holds it, the CLI takes it for the length of one change. The lock is a file
// created exclusively (O_EXCL) holding the owner's pid and a random nonce; a lock whose owner process is gone,
// or whose owner stopped refreshing it for LOCK_STALE_MS, is taken over under a second exclusive file, so two
// processes can never both take over the same stale lock.
//
// Permissions: the directory is created owner-only (POSIX 0700, files 0600; Windows: inheritance removed and a
// single full-control entry for the current user's SID, applied with icacls). If that cannot be applied the
// store is unavailable (fail closed): authenticated sources are not fetched.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, utimesSync, writeSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const APPROVALS_SCHEMA = "vortex-now-approvals/1";
export const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
export const LOCK_STALE_MS = 120_000; // an owner that stopped refreshing its lock this long ago lost it
const LOCK_HEARTBEAT_MS = 30_000;
const LOCK_UNWRITTEN_MS = 10_000; // a lock file still empty (owner between create and write) this long is stale
const TAKEOVER_STALE_MS = 10_000;

/** Where the records and the lock of one instance live. `home` is for tests only. */
export function approvalsPaths(instanceRoot, home = homedir()) {
  let canon;
  try { canon = realpathSync(instanceRoot); } catch { canon = resolve(instanceRoot); }
  if (process.platform === "win32") canon = canon.toLowerCase();
  const key = createHash("sha256").update(canon).digest("hex").slice(0, 16);
  const dir = join(home, ".vortex", "dashboard");
  const base = join(dir, `now-approvals-${key}`);
  return { dir, file: base + ".json", lock: base + ".lock", takeover: base + ".lock-takeover" };
}

// ── owner-only directory ────────────────────────────────────────────────────
let cachedSid = null;
function currentUserSid() {
  if (cachedSid) return cachedSid;
  const out = execFileSync("whoami", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
  const m = out.match(/"(S-1-[0-9-]+)"/);
  if (!m) throw new Error("current user SID not found");
  cachedSid = m[1];
  return cachedSid;
}
/** Create the records directory (if needed) and restrict it to the current user. Throws when that fails. */
export function secureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    // inheritance removed (inherited entries dropped), then one explicit full-control entry for this user that
    // files created inside inherit; no shell is involved (argument array)
    execFileSync("icacls", [dir, "/inheritance:r", "/grant:r", `*${currentUserSid()}:(OI)(CI)F`], { stdio: "ignore", timeout: 10_000, windowsHide: true });
  } else {
    chmodSync(dir, 0o700);
  }
}

// ── lock ────────────────────────────────────────────────────────────────────
function createExclusive(path, text) {
  let fd;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (e) {
    if (e && e.code === "EEXIST") return false;
    throw e;
  }
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  return true;
}
function readSmall(path) {
  try {
    return { text: readFileSync(path, "utf8"), mtimeMs: statSync(path).mtimeMs };
  } catch (e) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
}
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === "EPERM"); }
}
function parseLock(text) {
  try {
    const j = JSON.parse(text);
    return j && Number.isInteger(j.pid) && typeof j.nonce === "string" ? j : null;
  } catch { return null; }
}
function lockIsStale(lk, nowMs = Date.now()) {
  const j = parseLock(lk.text);
  if (!j) return nowMs - lk.mtimeMs > LOCK_UNWRITTEN_MS;
  return !pidAlive(j.pid) || nowMs - lk.mtimeMs > LOCK_STALE_MS;
}
/** Who holds the lock now: { pid, kind, port } of a live owner, or null. Never throws. */
export function lockHolder(paths) {
  try {
    const lk = readSmall(paths.lock);
    if (!lk || lockIsStale(lk)) return null;
    const j = parseLock(lk.text);
    return j ? { pid: j.pid, kind: j.kind, port: Number.isInteger(j.port) ? j.port : undefined } : null;
  } catch { return null; }
}
/** Try once to take the lock. → { nonce } or { busy: holder|null }. Throws on file-system errors. */
function tryLock(paths, meta) {
  const nonce = randomBytes(16).toString("hex");
  const body = () => JSON.stringify({ pid: process.pid, nonce, ...meta, at: new Date().toISOString() });
  if (createExclusive(paths.lock, body())) return { nonce };
  const seen = readSmall(paths.lock);
  if (!seen) return createExclusive(paths.lock, body()) ? { nonce } : { busy: null };
  if (!lockIsStale(seen)) return { busy: parseLock(seen.text) };
  // stale: take it over under the takeover file, re-checking that it is still the SAME stale lock
  if (!createExclusive(paths.takeover, JSON.stringify({ pid: process.pid, nonce: "" }))) {
    const tk = readSmall(paths.takeover);
    const tj = tk ? parseLock(tk.text) : null;
    if (tk && (Date.now() - tk.mtimeMs > TAKEOVER_STALE_MS || (tj && !pidAlive(tj.pid)))) {
      try { unlinkSync(paths.takeover); } catch { /* someone else cleaned it */ }
    }
    return { busy: null };
  }
  try {
    const again = readSmall(paths.lock);
    if (again && again.text === seen.text && lockIsStale(again)) unlinkSync(paths.lock);
    else if (again) return { busy: parseLock(again.text) };
    return createExclusive(paths.lock, body()) ? { nonce } : { busy: null };
  } finally {
    try { unlinkSync(paths.takeover); } catch { /* already gone */ }
  }
}
function ownsLock(paths, nonce) {
  try {
    const lk = readSmall(paths.lock);
    return !!lk && parseLock(lk.text)?.nonce === nonce;
  } catch { return false; }
}
function releaseLock(paths, nonce) {
  if (ownsLock(paths, nonce)) { try { unlinkSync(paths.lock); } catch { /* gone */ } }
}

// ── record file ─────────────────────────────────────────────────────────────
function freshState() {
  return { epoch: randomBytes(16).toString("hex"), counter: 0, salt: randomBytes(32).toString("hex"), entries: new Map() };
}
/** Parse and validate the file text → state, or null when it is not a valid record file. */
export function parseState(text) {
  let j;
  try { j = JSON.parse(text); } catch { return null; }
  if (!j || typeof j !== "object" || j.schema !== APPROVALS_SCHEMA) return null;
  if (typeof j.epoch !== "string" || !HEX32.test(j.epoch) || typeof j.salt !== "string" || !HEX64.test(j.salt)) return null;
  if (!Number.isSafeInteger(j.counter) || j.counter < 0) return null;
  if (!j.entries || typeof j.entries !== "object" || Array.isArray(j.entries)) return null;
  const entries = new Map();
  for (const [id, e] of Object.entries(j.entries)) {
    if (!ID_RE.test(id) || !e || typeof e !== "object") return null;
    if (!Number.isSafeInteger(e.counter) || e.counter < 1 || e.counter > j.counter) return null;
    if (e.state === "approved" && typeof e.fp === "string" && HEX64.test(e.fp)) entries.set(id, { state: "approved", fp: e.fp, counter: e.counter });
    else if (e.state === "revoked") entries.set(id, { state: "revoked", counter: e.counter });
    else return null;
  }
  return { epoch: j.epoch, counter: j.counter, salt: j.salt, entries };
}
function serialize(st) {
  const entries = {};
  // defineProperty: an id such as "__proto__" stays an own key
  for (const [id, e] of st.entries) Object.defineProperty(entries, id, { value: e, enumerable: true, configurable: true, writable: true });
  return JSON.stringify({ schema: APPROVALS_SCHEMA, epoch: st.epoch, counter: st.counter, salt: st.salt, entries }, null, 2) + "\n";
}
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
/** Atomic replace: write a temp file next to it, flush, rename over (retried briefly: Windows scanners hold files). */
function writeState(paths, st) {
  const tmp = `${paths.file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, "wx", 0o600);
  try { writeSync(fd, serialize(st)); fsyncSync(fd); } finally { closeSync(fd); }
  try {
    if (process.platform !== "win32") chmodSync(tmp, 0o600);
    for (let i = 0; ; i++) {
      try { renameSync(tmp, paths.file); return; } catch (e) {
        if (i >= 9 || !(e && (e.code === "EPERM" || e.code === "EBUSY" || e.code === "EACCES"))) throw e;
        sleepSync(50);
      }
    }
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* not created */ }
    throw e;
  }
}
/** Read the records; a missing or invalid file is replaced by a new one (new epoch: every old mark is void). */
function loadOrCreate(paths) {
  let text = null;
  try { text = readFileSync(paths.file, "utf8"); } catch (e) { if (!(e && e.code === "ENOENT")) throw e; }
  const st = text === null ? null : parseState(text);
  if (st) return { state: st, recreated: false };
  const fresh = freshState();
  writeState(paths, fresh);
  return { state: fresh, recreated: text !== null };
}

/**
 * Open the records of an instance, taking the lock. → { store } | { busy: holder|null } | { error }.
 * `holder`: "server" (keeps the lock and refreshes it until close()) or "cli" (one change, then close()).
 * `waitMs`: keep retrying a busy lock this long (CLI). `home`: tests only.
 */
export function openApprovals(instanceRoot, { holder = "cli", port, waitMs = 0, home } = {}) {
  const paths = approvalsPaths(instanceRoot, home);
  try { secureDir(paths.dir); } catch { return { error: "approval store unavailable" }; }
  const deadline = Date.now() + waitMs;
  let got;
  for (;;) {
    try { got = tryLock(paths, { kind: holder, ...(port ? { port } : {}) }); } catch { return { error: "approval store unavailable" }; }
    if (got.nonce || Date.now() >= deadline) break;
    sleepSync(100);
  }
  if (!got.nonce) return { busy: got.busy ? { pid: got.busy.pid, kind: got.busy.kind, port: got.busy.port } : null };
  let loaded;
  try { loaded = loadOrCreate(paths); } catch { releaseLock(paths, got.nonce); return { error: "approval store unavailable" }; }
  return { store: makeStore(paths, got.nonce, loaded.state, loaded.recreated, holder) };
}

function makeStore(paths, nonce, state, recreated, holder) {
  let st = state;
  let closed = false;
  let lost = false;
  let beat = null;
  const store = {
    paths,
    recreated,
    get epoch() { return st.epoch; },
    get counter() { return st.counter; },
    /** Current mark of a source, or null when it is not approved. */
    mark(id) {
      const e = st.entries.get(id);
      return e && e.state === "approved" ? `${st.epoch}:${e.counter}` : null;
    },
    record(id) { return st.entries.get(id) || null; },
    /** Keyed fingerprint of a request snapshot's canonical text (the HMAC key never leaves this process). */
    fingerprint(canonical) { return createHmac("sha256", Buffer.from(st.salt, "hex")).update(canonical).digest("hex"); },
    /**
     * Record an approval. The FILE is written first; memory changes only after it was saved.
     * → mark. Throws when it could not be saved (nothing changed).
     */
    approve(id, fp) {
      const next = bump(st);
      next.entries.set(id, { state: "approved", fp, counter: next.counter });
      if (closed || !ownsLock(paths, nonce)) { lost = true; throw new Error("lock lost"); }
      writeState(paths, next);
      st = next;
      return store.mark(id);
    },
    /**
     * Revoke. → { changed, persisted }. Memory is revoked even when saving fails (fail closed: nothing is sent
     * for it in this process); `persisted: false` tells the caller the file still holds the approval.
     */
    revoke(id) {
      const e = st.entries.get(id);
      if (!e || e.state !== "approved") return { changed: false, persisted: true };
      const next = bump(st);
      next.entries.set(id, { state: "revoked", counter: next.counter });
      let persisted = true;
      try {
        if (closed || !ownsLock(paths, nonce)) { lost = true; throw new Error("lock lost"); }
        writeState(paths, next);
      } catch { persisted = false; }
      st = next;
      return { changed: true, persisted };
    },
    /** Server: refresh the lock's time. A lock that is no longer ours marks the store `lost` (reopen it). */
    heartbeat() {
      if (closed) return false;
      if (!ownsLock(paths, nonce)) { lost = true; return false; }
      try { const t = new Date(); utimesSync(paths.lock, t, t); return true; } catch { return false; }
    },
    get lost() { return lost; },
    /** Rewrite the lock with extra owner info (the server's port once it listens). */
    announce(meta) {
      if (!ownsLock(paths, nonce)) return false;
      try {
        const tmp = `${paths.lock}.tmp-${process.pid}`;
        const fd = openSync(tmp, "w", 0o600);
        try { writeSync(fd, JSON.stringify({ pid: process.pid, nonce, kind: holder, ...meta, at: new Date().toISOString() })); fsyncSync(fd); } finally { closeSync(fd); }
        renameSync(tmp, paths.lock);
        return true;
      } catch { return false; }
    },
    close() {
      if (closed) return;
      closed = true;
      if (beat) clearInterval(beat);
      releaseLock(paths, nonce);
    },
    get closed() { return closed; },
  };
  if (holder === "server") {
    beat = setInterval(() => store.heartbeat(), LOCK_HEARTBEAT_MS);
    if (beat.unref) beat.unref();
  }
  return store;
}

// The next state: counter + 1, or a NEW epoch when the counter would leave the safe-integer range (every old
// mark becomes void, which is the safe direction).
function bump(st) {
  if (st.counter >= Number.MAX_SAFE_INTEGER - 1) {
    const f = freshState();
    return { ...f, salt: st.salt, counter: 1, entries: new Map() };
  }
  return { epoch: st.epoch, counter: st.counter + 1, salt: st.salt, entries: new Map(st.entries) };
}
