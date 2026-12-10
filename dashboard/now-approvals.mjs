// Local approval records for authenticated remote "now" sources (see now-feeds.mjs and README
// "Authenticated sources"). One record file per instance, under the user's home directory (never in
// the instance, so it is never synced through git):
//
//   ~/.vortex/dashboard/now-approvals-<instance key>.json
//   { schema, epoch, counter, salt,
//     entries: { <id or id:lan>: { state: "approved", fp, counter } | { state: "revoked", counter } },
//     pending: { <id>: { fp, code: sha256(confirmation code), exp } } }
//
// - `epoch` is a random 128-bit id drawn when the file is created and whenever it has to be re-created
//   (unreadable or invalid). `counter` goes up by one on every approval and revocation within the epoch.
// - The approval MARK of a source is "<epoch>:<counter of its approval>". Requests, cache entries and
//   /api/now source entries carry the mark they were made under and are valid only while it is EQUAL to the
//   current mark (no ordering, no clock): a revocation removes the mark, a re-approval makes a new one, and a
//   re-created file has a new epoch, so an old mark can never become valid again.
// - `fp` is an HMAC (key = `salt`, random per file) of the exact request snapshot that was approved: URL,
//   header names, environment variable names and VALUES, and the CA file bytes. Values never appear in the file.
// - `pending`: one open approval preview per source. The preview hands out a random single-use confirmation
//   code (only its SHA-256 is kept), bound to that source and that snapshot, valid for PENDING_MS; approving
//   or revoking the source consumes it.
//
// One writer at a time: the dashboard server takes the lock file when it first needs the records and keeps it
// for its lifetime; while no server holds it, the CLI takes it for the length of one change. The lock is a file
// created exclusively (O_EXCL) holding the owner's pid and a random nonce (the nonce doubles as the key the CLI
// must present to the server's approval routes; the file is owner-only). A lock is taken over only when its
// owner PROCESS IS GONE — never because it is slow — so a paused owner cannot wake up and overwrite a newer
// owner's records. Takeover runs under a second exclusive file that follows the same rule, and a stale file is
// removed only if it still holds exactly what was judged stale. Every owner re-checks that the lock still holds
// its nonce right before it writes, and the server before every send and answer (a lost lock fails closed).
//
// Permissions: the directory is created owner-only (POSIX 0700, files 0600; Windows: inheritance removed and a
// single full-control entry for the current user's SID, applied with the System32 icacls). If that cannot be
// applied the store is unavailable (fail closed): authenticated sources are not fetched.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export const APPROVALS_SCHEMA = "vortex-now-approvals/1";
export const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
// a record names one address of a source: "<id>" (its url) or "<id>:lan" (its LAN address, now-feeds.mjs)
export const RECORD_KEY_RE = /^[A-Za-z0-9_-]{1,32}(?::lan)?$/;
const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const LOCK_UNWRITTEN_MS = 10_000; // a lock file still empty (owner between create and write) this long is stale
export const PENDING_MS = 10 * 60_000; // a confirmation code is valid this long after its preview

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
// Windows system tools by absolute path (never a same-named program from the working folder or PATH), with
// a minimal environment (the dashboard's credential variables are not handed to them).
function system32(exe) {
  const root = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  if (!isAbsolute(root)) throw new Error("SystemRoot is not absolute");
  return join(root, "System32", exe);
}
function sysEnv() {
  return { SystemRoot: process.env.SystemRoot || process.env.windir || "C:\\Windows" };
}
let cachedSid = null;
function currentUserSid() {
  if (cachedSid) return cachedSid;
  const out = execFileSync(system32("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", timeout: 10_000, windowsHide: true, env: sysEnv() });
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
    execFileSync(system32("icacls.exe"), [dir, "/inheritance:r", "/grant:r", `*${currentUserSid()}:(OI)(CI)F`], { stdio: "ignore", timeout: 10_000, windowsHide: true, env: sysEnv() });
  } else {
    chmodSync(dir, 0o700);
  }
}

// ── small file helpers ──────────────────────────────────────────────────────
function writeAll(fd, text) {
  const buf = Buffer.from(text, "utf8");
  for (let off = 0; off < buf.length;) {
    const n = writeSync(fd, buf, off, buf.length - off);
    if (!(n > 0)) throw new Error("short write");
    off += n;
  }
}
function createExclusive(path, text) {
  let fd;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (e) {
    if (e && e.code === "EEXIST") return false;
    throw e;
  }
  try { writeAll(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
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
// Remove `path` only if it still holds exactly `text`: move it aside first, then compare. Something else found
// there is put back without overwriting (link fails when the name was taken meanwhile; its owner then sees its
// lock gone and stops: fail closed). → true when removed.
function removeIfSame(path, text) {
  const aside = `${path}.gone-${process.pid}-${randomBytes(4).toString("hex")}`;
  try { renameSync(path, aside); } catch { return false; }
  let got = null;
  try { got = readFileSync(aside, "utf8"); } catch { /* vanished */ }
  if (got === text) { try { unlinkSync(aside); } catch { /* gone */ } return true; }
  try { linkSync(aside, path); } catch { /* the name was taken meanwhile */ }
  try { unlinkSync(aside); } catch { /* gone */ }
  return false;
}
function fsyncDir(dir) {
  if (process.platform === "win32") return; // directories cannot be opened for fsync there
  let fd;
  try { fd = openSync(dir, "r"); fsyncSync(fd); } catch { /* best effort */ } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
}

// ── lock ────────────────────────────────────────────────────────────────────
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
// Stale = the owner process is gone (or the file was never written and is old). A live but slow owner keeps it.
function isStale(lk, nowMs = Date.now()) {
  const j = parseLock(lk.text);
  if (!j) return nowMs - lk.mtimeMs > LOCK_UNWRITTEN_MS;
  return !pidAlive(j.pid);
}
/** Who holds the lock now: { pid, kind, port, key } of a live owner, or null. Never throws. */
export function lockHolder(paths) {
  try {
    const lk = readSmall(paths.lock);
    if (!lk || isStale(lk)) return null;
    const j = parseLock(lk.text);
    return j ? { pid: j.pid, kind: j.kind, port: Number.isInteger(j.port) ? j.port : undefined, key: j.nonce } : null;
  } catch { return null; }
}
/** Try once to take the lock. → { nonce } or { busy: holder|null }. Throws on file-system errors. */
function tryLock(paths, meta) {
  const nonce = randomBytes(16).toString("hex");
  const body = () => JSON.stringify({ pid: process.pid, nonce, ...meta, at: new Date().toISOString() });
  if (createExclusive(paths.lock, body())) return { nonce };
  const seen = readSmall(paths.lock);
  if (!seen) return createExclusive(paths.lock, body()) ? { nonce } : { busy: null };
  if (!isStale(seen)) return { busy: parseLock(seen.text) };
  // stale: take it over under the takeover file (same staleness rule: only a dead holder's file is cleared)
  const tkText = JSON.stringify({ pid: process.pid, nonce: randomBytes(16).toString("hex") });
  if (!createExclusive(paths.takeover, tkText)) {
    const tk = readSmall(paths.takeover);
    if (tk && isStale(tk)) removeIfSame(paths.takeover, tk.text);
    return { busy: null };
  }
  try {
    if (!removeIfSame(paths.lock, seen.text)) return { busy: null }; // it changed: someone else's now
    return createExclusive(paths.lock, body()) ? { nonce } : { busy: null };
  } finally {
    removeIfSame(paths.takeover, tkText);
  }
}
function ownsLock(paths, nonce) {
  try {
    const lk = readSmall(paths.lock);
    return !!lk && parseLock(lk.text)?.nonce === nonce;
  } catch { return false; }
}
function releaseLock(paths, nonce) {
  try {
    const lk = readSmall(paths.lock);
    if (lk && parseLock(lk.text)?.nonce === nonce) removeIfSame(paths.lock, lk.text);
  } catch { /* gone */ }
}

// ── record file ─────────────────────────────────────────────────────────────
function freshState() {
  return { epoch: randomBytes(16).toString("hex"), counter: 0, salt: randomBytes(32).toString("hex"), entries: new Map(), pending: new Map() };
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
    if (!RECORD_KEY_RE.test(id) || !e || typeof e !== "object") return null;
    if (!Number.isSafeInteger(e.counter) || e.counter < 1 || e.counter > j.counter) return null;
    if (e.state === "approved" && typeof e.fp === "string" && HEX64.test(e.fp)) entries.set(id, { state: "approved", fp: e.fp, counter: e.counter });
    else if (e.state === "revoked") entries.set(id, { state: "revoked", counter: e.counter });
    else return null;
  }
  const pending = new Map();
  if (j.pending !== undefined) {
    if (!j.pending || typeof j.pending !== "object" || Array.isArray(j.pending)) return null;
    for (const [id, p] of Object.entries(j.pending)) {
      if (!RECORD_KEY_RE.test(id) || !p || typeof p.fp !== "string" || !HEX64.test(p.fp) || typeof p.code !== "string" || !HEX64.test(p.code) || !Number.isSafeInteger(p.exp)) return null;
      pending.set(id, { fp: p.fp, code: p.code, exp: p.exp });
    }
  }
  return { epoch: j.epoch, counter: j.counter, salt: j.salt, entries, pending };
}
function ownObject(map) {
  const o = {};
  // defineProperty: an id such as "__proto__" stays an own key
  for (const [id, e] of map) Object.defineProperty(o, id, { value: e, enumerable: true, configurable: true, writable: true });
  return o;
}
function serialize(st) {
  return JSON.stringify({ schema: APPROVALS_SCHEMA, epoch: st.epoch, counter: st.counter, salt: st.salt, entries: ownObject(st.entries), pending: ownObject(st.pending) }, null, 2) + "\n";
}
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
/** Atomic replace: write a temp file next to it, flush, rename over (retried briefly: Windows scanners hold files). */
function writeState(paths, st) {
  const tmp = `${paths.file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, "wx", 0o600);
  try { writeAll(fd, serialize(st)); fsyncSync(fd); } finally { closeSync(fd); }
  try {
    if (process.platform !== "win32") chmodSync(tmp, 0o600);
    for (let i = 0; ; i++) {
      try { renameSync(tmp, paths.file); break; } catch (e) {
        if (i >= 9 || !(e && (e.code === "EPERM" || e.code === "EBUSY" || e.code === "EACCES"))) throw e;
        sleepSync(50);
      }
    }
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* not created */ }
    throw e;
  }
  fsyncDir(paths.dir);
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
 * `holder`: "server" (keeps the lock until close()) or "cli" (one change, then close()).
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

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
function sameHex(a, b) {
  return typeof a === "string" && typeof b === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function makeStore(paths, nonce, state, recreated, holder) {
  let st = state;
  let closed = false;
  let lost = false;
  const unsaved = new Set(); // ids revoked in memory whose revocation the file does not have yet
  const mine = () => {
    if (closed || lost) return false;
    if (!ownsLock(paths, nonce)) { lost = true; return false; }
    return true;
  };
  const save = (next) => {
    if (!mine()) throw new Error("lock lost");
    writeState(paths, next);
    unsaved.clear();
  };
  const store = {
    paths,
    recreated,
    /** The key the CLI presents to the server's approval routes (the lock's nonce; the lock file is owner-only). */
    keyMatches(k) { return sameHex(k, nonce); },
    get epoch() { return st.epoch; },
    get counter() { return st.counter; },
    /** True while the lock is still ours (re-read from disk); a lost lock marks the store lost for good. */
    verify() { return mine(); },
    get lost() { return lost; },
    get closed() { return closed; },
    /** Current mark of a source, or null when it is not approved. */
    mark(id) {
      const e = st.entries.get(id);
      return e && e.state === "approved" ? `${st.epoch}:${e.counter}` : null;
    },
    record(id) { return st.entries.get(id) || null; },
    /** Keyed fingerprint of a request snapshot's canonical text (the HMAC key never leaves this process). */
    fingerprint(canonical) { return createHmac("sha256", Buffer.from(st.salt, "hex")).update(canonical).digest("hex"); },
    /** Open a preview for `id` with snapshot fingerprint `fp`. → single-use confirmation code. Throws when not saved. */
    preview(id, fp) {
      const code = randomBytes(32).toString("hex");
      const next = { ...st, pending: new Map(st.pending) };
      for (const [pid, p] of next.pending) if (p.exp <= Date.now()) next.pending.delete(pid);
      next.pending.set(id, { fp, code: sha256(code), exp: Date.now() + PENDING_MS });
      save(next);
      st = next;
      return code;
    },
    /** The snapshot fingerprint a still-valid, unused confirmation code for `id` was issued for, or null. */
    pendingFp(id, code) {
      const p = st.pending.get(id);
      if (!p || p.exp <= Date.now() || typeof code !== "string" || !HEX64.test(code)) return null;
      return sameHex(sha256(code), p.code) ? p.fp : null;
    },
    /**
     * Record an approval (consumes the source's preview). The FILE is written first; memory changes only after
     * it was saved. → mark. Throws when it could not be saved (nothing changed).
     */
    approve(id, fp) {
      const next = bump(st);
      next.entries.set(id, { state: "approved", fp, counter: next.counter });
      next.pending.delete(id);
      save(next);
      st = next;
      return store.mark(id);
    },
    /**
     * Revoke. → { changed, persisted }. Memory is revoked even when saving fails (fail closed: nothing is sent
     * for it in this process); `persisted: false` tells the caller the file still holds the approval. A later
     * revoke of the same source retries the save, so it never reports success while the file disagrees.
     */
    revoke(id) { return store.revokeMany([id]); },
    /**
     * Revoke several records (the addresses of one source) in ONE file write: either all of them are revoked on
     * disk or none is, so a crash in between can never leave one address approved. Same contract as revoke.
     */
    revokeMany(ids) {
      const approved = ids.filter((id) => st.entries.get(id)?.state === "approved");
      // an earlier revocation that could not be saved (or an open preview) is saved now
      const retry = ids.some((id) => unsaved.has(id));
      if (!approved.length && !retry && !ids.some((id) => st.pending.has(id))) return { changed: false, persisted: true };
      const next = approved.length ? bump(st) : { ...st, entries: new Map(st.entries), pending: new Map(st.pending) };
      for (const id of approved) next.entries.set(id, { state: "revoked", counter: next.counter });
      for (const id of ids) next.pending.delete(id);
      const changed = approved.length > 0 || retry;
      let persisted = true;
      try { save(next); } catch { persisted = !changed; for (const id of approved) unsaved.add(id); }
      st = next;
      return { changed, persisted };
    },
    /** Rewrite the lock with extra owner info (the server's port once it listens). */
    announce(meta) {
      if (!mine()) return false;
      try {
        const tmp = `${paths.lock}.tmp-${process.pid}`;
        const fd = openSync(tmp, "w", 0o600);
        try { writeAll(fd, JSON.stringify({ pid: process.pid, nonce, kind: holder, ...meta, at: new Date().toISOString() })); fsyncSync(fd); } finally { closeSync(fd); }
        renameSync(tmp, paths.lock);
        return true;
      } catch { return false; }
    },
    close() {
      if (closed) return;
      closed = true;
      if (!lost) releaseLock(paths, nonce);
    },
  };
  return store;
}

// The next state: counter + 1, or a NEW epoch when the counter would leave the safe-integer range (every old
// mark becomes void, which is the safe direction).
function bump(st) {
  if (st.counter >= Number.MAX_SAFE_INTEGER - 1) {
    const f = freshState();
    return { ...f, salt: st.salt, counter: 1 };
  }
  return { epoch: st.epoch, counter: st.counter + 1, salt: st.salt, entries: new Map(st.entries), pending: new Map(st.pending) };
}
