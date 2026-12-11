// Authenticated remote "now" sources: configuration rules, the request snapshot that is approved and sent,
// TLS-only server check, the HTTPS request itself, and the `vortex dashboard feeds approve|revoke <id>` command.
//
// A source is AUTHENTICATED when it is listed under `dashboard.now.feeds`, or when a `dashboard.now.sources`
// entry carries anything credential-like (`tokenEnv`, `token`, `headers`, `ca`). Every authenticated source:
//   - must be https, with no user info, query or fragment in the URL, and no credential value inside the URL;
//   - never sends a literal `token` written in the config (the source is refused instead);
//   - is fetched only while a local approval exists whose fingerprint equals the snapshot about to be sent
//     (URL, header names, environment variable names and values, CA file bytes), see now-approvals.mjs;
//   - verifies the server certificate against the configured CA file (or the system store) and its name;
//   - is not fetched at all while TLS verification is turned off process-wide (NODE_TLS_REJECT_UNAUTHORIZED=0).
// Sources without credentials keep working as before (http allowed, no approval).
//
// A `feeds` entry may also carry a LAN address: `lan: { url, tokenEnv?, headers?, ca }` (its own credentials, a CA
// file required). The dashboard tries it first and uses it only when a TLS-only connection proves the server's
// identity against that CA; otherwise it uses the entry's own (outside) `url` and credentials. The two addresses
// are separate requests with separate approvals: record "<id>" for the outside address, "<id>:lan" for the LAN
// one (`vortex dashboard feeds approve <id> --lan`). `revoke <id>` revokes both.
//
// Errors are FIXED phrases: no header value, token, or server-provided text is ever put into an error.
//
// Windows: a credential variable this process does not have (the dashboard was started from a window opened before
// the variable was set for the user) is read from the user's saved environment (HKCU\Environment, where "setx" and
// the Environment Variables dialog write), see userEnvValue. Only for the real process environment, only for the
// variable names the source's configuration names, and the value is never logged or put into an error.
import https from "node:https";
import http from "node:http";
import tls from "node:tls";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { ID_RE, approvalsPaths, lockHolder, openApprovals, sysEnv, system32 } from "./now-approvals.mjs";

const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEADER_RE = /^[a-z0-9-]{1,64}$/;
// headers the dashboard sets itself or that are hop-by-hop: never taken from the config
export const NOW_HEADER_DENY = new Set(["host", "authorization", "accept", "content-length", "connection", "transfer-encoding", "cookie", "te", "upgrade", "proxy-authorization", "keep-alive", "trailer", "proxy-connection", "accept-encoding"]);
const MAX_SOURCES_PER_LIST = 8;
const CA_MAX_BYTES = 256 * 1024;
const URL_DECODE_MAX = 8; // rounds of percent-decoding a URL may need before it is refused
export const FEED_TIMEOUT_MS = 5_000;
export const FEED_MAX_BYTES = 512 * 1024;
const SNAPSHOT_TAG = "vortex-now-approval/1";

export class FeedError extends Error {}

/** True when a `sources` entry carries anything credential-like (it is then handled as authenticated). */
export function isCredentialed(s) {
  if (!s || typeof s !== "object") return false;
  if (s.tokenEnv !== undefined || s.token !== undefined || s.ca !== undefined) return true;
  return !!(s.headers && typeof s.headers === "object" && Object.keys(s.headers).length > 0);
}

/**
 * `.agent/vortex.json` object → { sources, rejected }. `sources` and `feeds` share ONE id namespace: an id that
 * appears more than once across both lists rejects every entry with that id (`rejected`, error "duplicate id"),
 * so an id always names exactly one entry (CLI, cache, approval mark, /api/now). Each kept entry gets
 * `list` ("sources" | "feeds") and `authed`. At most 8 entries per list; "local" is reserved for this PC.
 */
// Only the documented fields of a config entry are taken; everything else the dashboard derives itself (a field
// the code uses internally can never be set from a config file, which may be synced from elsewhere).
const SOURCE_KEYS = ["id", "label", "url", "tokenEnv", "token", "headers", "ca"];
const FEED_KEYS = [...SOURCE_KEYS, "lan"];
function configFields(s, keys) {
  const o = {};
  for (const k of keys) if (Object.hasOwn(s, k)) o[k] = s[k];
  return o;
}
export function parseNowSources(cfg) {
  const now = cfg && typeof cfg === "object" ? cfg.dashboard?.now : undefined;
  const srcs = Array.isArray(now?.sources) ? now.sources : [];
  const feeds = Array.isArray(now?.feeds) ? now.feeds : [];
  const counts = new Map();
  for (const s of [...srcs, ...feeds]) if (s && typeof s === "object" && typeof s.id === "string") counts.set(s.id, (counts.get(s.id) || 0) + 1);
  const dup = new Set([...counts].filter(([, n]) => n > 1).map(([id]) => id));
  const okId = (s) => s && typeof s === "object" && typeof s.id === "string" && ID_RE.test(s.id) && s.id !== "local" && !dup.has(s.id);
  const sources = srcs
    // string ids only (an array like ["local"] must not slip past the reserved-id check)
    .filter((s) => okId(s) && typeof s.url === "string" && /^https?:\/\//i.test(s.url))
    .slice(0, MAX_SOURCES_PER_LIST)
    .map((s) => ({ ...configFields(s, SOURCE_KEYS), list: "sources", authed: isCredentialed(s) }));
  const fl = feeds
    .filter((s) => okId(s) && typeof s.url === "string")
    .slice(0, MAX_SOURCES_PER_LIST)
    .map((s) => ({ ...configFields(s, FEED_KEYS), list: "feeds", authed: true }));
  const rejected = [...dup].filter((id) => ID_RE.test(id) && id !== "local").map((id) => ({ id, error: "duplicate id" }));
  return { sources: [...sources, ...fl], rejected };
}

/** The approval record of one address of a source: "<id>" (outside, the entry's own url) or "<id>:lan". */
export function recordKey(id, route) { return route === "lan" ? id + ":lan" : id; }

// LAN entry made by routeEntry → the feed entry it belongs to. Kept outside the entry objects: what an entry is
// (an outside or a LAN address) is decided by how the code built it, never by a field that could come from config.
const LAN_PARENT = new WeakMap();
const isLanEntry = (entry) => LAN_PARENT.has(entry);

/**
 * The LAN address of a `feeds` entry as an entry of its own (record key "<id>:lan"), or null when it has none.
 * Only its own url, credentials and CA are taken (nothing of the outside address carries over).
 */
export function routeEntry(entry, route) {
  if (route !== "lan") return entry;
  const l = entry && entry.list === "feeds" && !isLanEntry(entry) ? entry.lan : undefined;
  if (!l || typeof l !== "object" || Array.isArray(l)) return null;
  const lanEntry = { ...configFields(l, ["url", "tokenEnv", "token", "headers", "ca"]), id: recordKey(entry.id, "lan"), label: entry.label, list: entry.list, authed: true };
  LAN_PARENT.set(lanEntry, entry);
  return lanEntry;
}

/** The entry an approval command may act on (`route` "lan": its LAN address). → { entry } | { status, error } */
export function lookupEntry(parsed, id, route = "outside") {
  if (parsed.rejected.some((r) => r.id === id)) return { status: 409, error: "duplicate id" };
  const entry = parsed.sources.find((s) => s.id === id);
  if (!entry) return { status: 404, error: "unknown source" };
  if (!entry.authed) return { status: 400, error: "source needs no approval" };
  if (route === "lan") {
    const lan = routeEntry(entry, "lan");
    return lan ? { entry: lan } : { status: 404, error: "no LAN address" };
  }
  return { entry };
}

export function tlsVerificationDisabled(env = process.env) {
  return Object.hasOwn(env, "NODE_TLS_REJECT_UNAUTHORIZED") && String(env.NODE_TLS_REJECT_UNAUTHORIZED).trim() === "0";
}

function envValue(env, name) {
  // own keys only: a name like "constructor" must not read an inherited property as a value
  const v = Object.hasOwn(env, name) ? env[name] : "";
  if (typeof v === "string" && v.trim()) return v;
  // blank or whitespace-only = unset; the user's saved environment only stands in for the real process environment
  return env === process.env ? userEnvValue(name) : "";
}

// ── Windows: the user's saved environment ─────────────────────────────────
// A window (and everything started from it) keeps the environment it was opened with, so a dashboard started from
// an older window does not see a variable set for the user later. For such a variable the dashboard asks Windows
// itself: `reg.exe query HKCU\Environment /v <NAME>` (by absolute path, no shell, minimal environment, a time limit).
// An answer, found or not, is kept for USER_ENV_TTL_MS, so a variable set later is picked up within that time and
// reg.exe runs at most once per variable per TTL. Other systems: nothing changes (no reader).
const USER_ENV_TTL_MS = 60_000;
const USER_ENV_TIMEOUT_MS = 3_000;
const USER_ENV_CACHE_MAX = 64;
let userEnvReader = process.platform === "win32" ? readWindowsUserEnv : null;
const userEnvCache = new Map(); // name (upper-case) -> { at, value }

/** Tests: replace the reader (name → value string, "" when unset; null = none). Clears the cache; returns the old one. */
export function setUserEnvReader(fn) {
  const prev = userEnvReader;
  userEnvReader = typeof fn === "function" ? fn : null;
  userEnvCache.clear();
  return prev;
}

function userEnvValue(name) {
  if (!userEnvReader || !ENV_RE.test(name)) return "";
  // test runs that start a real dashboard switch the lookup off, so they never read this machine's settings
  if (Object.hasOwn(process.env, "VORTEX_DASHBOARD_TEST_NO_USER_ENV")) return "";
  const key = name.toUpperCase(); // Windows variable names are case-insensitive
  const now = Date.now();
  const hit = userEnvCache.get(key);
  if (hit && now >= hit.at && now - hit.at < USER_ENV_TTL_MS) return hit.value;
  let v = "";
  try { v = userEnvReader(name); } catch { v = ""; }
  v = typeof v === "string" && v.trim() ? v : "";
  if (userEnvCache.size >= USER_ENV_CACHE_MAX) userEnvCache.clear();
  userEnvCache.set(key, { at: now, value: v });
  return v;
}

/**
 * The value of `name` in `reg.exe query HKCU\Environment /v <name>` output ("" when absent). REG_EXPAND_SZ references
 * (%OTHER%) are expanded from this process's environment, as Windows does; an unknown one stays as written. A value
 * with anything but printable ASCII or tab is refused (reg.exe prints in the console code page, so such text may
 * not be what was saved).
 */
export function parseRegQueryValue(out, name) {
  if (typeof out !== "string" || typeof name !== "string" || !ENV_RE.test(name)) return "";
  for (const line of out.split(/\r?\n/)) {
    const m = /^ +([A-Za-z_][A-Za-z0-9_]*) +(REG_SZ|REG_EXPAND_SZ)(?: {4}(.*))?$/.exec(line);
    if (!m || m[1].toUpperCase() !== name.toUpperCase()) continue;
    let v = m[3] ?? "";
    if (m[2] === "REG_EXPAND_SZ") {
      v = v.replace(/%([A-Za-z_][A-Za-z0-9_]{0,63})%/g, (all, n) => (Object.hasOwn(process.env, n) && typeof process.env[n] === "string" ? process.env[n] : all));
    }
    return /^[\t\x20-\x7e]*$/.test(v) ? v : "";
  }
  return "";
}

function readWindowsUserEnv(name) {
  if (!ENV_RE.test(name)) return "";
  let out;
  try {
    out = execFileSync(system32("reg.exe"), ["query", "HKCU\\Environment", "/v", name], {
      encoding: "latin1", timeout: USER_ENV_TIMEOUT_MS, windowsHide: true, maxBuffer: 256 * 1024,
      stdio: ["ignore", "pipe", "ignore"], env: sysEnv(),
    });
  } catch { return ""; } // not set (reg.exe exits 1), no reg.exe, or too slow: unset
  return parseRegQueryValue(out, name);
}

function caCertificates(bytes) {
  const blocks = bytes.toString("latin1").match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
  const certs = [];
  for (const b of blocks) certs.push(new X509Certificate(b)); // throws on a broken block
  return certs;
}

// The credential values of the source's other address (blank or unset ones are skipped), from the feed's own
// structure: for a LAN entry (routeEntry) the outside entry's credentials, for a feed entry its `lan` block.
function peerSecrets(entry, env) {
  const peer = isLanEntry(entry) ? LAN_PARENT.get(entry) : entry.list === "feeds" ? entry.lan : null;
  if (!peer || typeof peer !== "object" || Array.isArray(peer)) return [];
  const names = [];
  if (typeof peer.tokenEnv === "string" && ENV_RE.test(peer.tokenEnv)) names.push(peer.tokenEnv);
  const h = peer.headers && typeof peer.headers === "object" && !Array.isArray(peer.headers) ? peer.headers : null;
  if (h) for (const v of Object.values(h).slice(0, 8)) if (typeof v === "string" && ENV_RE.test(v)) names.push(v);
  return names.map((n) => envValue(env, n)).filter(Boolean);
}

// "%XX" → its byte, each escape on its own (anything else, a malformed escape included, stays as written).
function decodeEscapes(s) {
  if (!s.includes("%")) return s;
  const bytes = [];
  for (let i = 0; i < s.length;) {
    if (s[i] === "%" && /^[0-9a-f]{2}$/i.test(s.slice(i + 1, i + 3))) { bytes.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 3; continue; }
    const cp = s.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
    i += ch.length;
  }
  return Buffer.from(bytes).toString("utf8").toLowerCase();
}

// The CA file: opened without blocking (a FIFO or a device must not hang or flood the dashboard), and read only
// when it is a regular file of at most CA_MAX_BYTES (never more than that is read). → { bytes } | { error }
function readCaFile(path) {
  let fd;
  try { fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0)); } catch { return { error: "CA file unreadable" }; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { error: "CA file is not a regular file" };
    if (st.size > CA_MAX_BYTES) return { error: "CA file too large" };
    const buf = Buffer.alloc(CA_MAX_BYTES + 1);
    let n = 0;
    for (;;) {
      const r = readSync(fd, buf, n, buf.length - n, null);
      if (r <= 0) break;
      n += r;
      if (n > CA_MAX_BYTES) return { error: "CA file too large" };
    }
    return { bytes: buf.subarray(0, n) };
  } catch { return { error: "CA file unreadable" }; } finally { try { closeSync(fd); } catch { /* closed */ } }
}

// Without a CA file: Node's bundled roots plus the operating system's trust store when this Node can read it
// (tls.getCACertificates("system")); otherwise the bundled roots alone. Read once per process.
let trustRoots;
export function defaultTrustRoots() {
  if (trustRoots !== undefined) return trustRoots;
  trustRoots = null; // null = Node's default (bundled roots)
  try {
    if (typeof tls.getCACertificates === "function") {
      const sys = tls.getCACertificates("system");
      if (Array.isArray(sys) && sys.length) trustRoots = [...new Set([...tls.getCACertificates("default"), ...sys])];
    }
  } catch { /* this Node cannot read the system store */ }
  return trustRoots;
}

/**
 * The exact request an authenticated source would send, built ONCE per send (and per approval step) from the
 * config entry, the environment and the CA file. → snapshot, or { error } (fixed phrase, nothing sent).
 * `skipCa`: check the CA path but do not open the file (no fingerprint; used before an approval is known).
 */
export function buildSnapshot(entry, { instanceRoot, env = process.env, skipCa = false } = {}) {
  if (entry.token !== undefined) return { error: "token in config is never sent" };
  if (typeof entry.url !== "string") return { error: "invalid url" };
  let u;
  try { u = new URL(entry.url); } catch { return { error: "invalid url" }; }
  if (u.protocol !== "https:") return { error: "https required" };
  const authority = entry.url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#]/)[0];
  if (u.username || u.password || authority.includes("@")) return { error: "user info in url" };
  if (u.search || entry.url.includes("?")) return { error: "query in url" };
  if (u.hash || entry.url.includes("#")) return { error: "fragment in url" };
  const headers = []; // [lower-case name, name as configured, env var name, value]
  if (entry.tokenEnv !== undefined) {
    if (typeof entry.tokenEnv !== "string" || !ENV_RE.test(entry.tokenEnv)) return { error: "invalid tokenEnv" };
    const v = envValue(env, entry.tokenEnv);
    if (!v) return { error: "missing env " + entry.tokenEnv };
    headers.push(["authorization", "Authorization", entry.tokenEnv, "Bearer " + v, v]);
  }
  const h = entry.headers && typeof entry.headers === "object" && !Array.isArray(entry.headers) ? entry.headers : null;
  if (h) {
    // A header that is not a plain name, or one the dashboard sets itself, is ignored (not sent, not approved).
    for (const [name, envName] of Object.entries(h).slice(0, 8)) {
      const key = String(name).toLowerCase();
      if (!HEADER_RE.test(key) || NOW_HEADER_DENY.has(key) || headers.some((x) => x[0] === key)) continue;
      if (typeof envName !== "string" || !ENV_RE.test(envName)) continue;
      const v = envValue(env, envName);
      if (!v) return { error: "missing env " + envName };
      headers.push([key, String(name), envName, v, v]);
    }
  }
  // only what Node can send as a header value (Latin-1, no control character but tab): refused here, not at send
  if (headers.some((x) => /[^\t\x20-\x7e\x80-\xff]/.test(x[3]))) return { error: "invalid header value" };
  // No credential value may appear in the URL in any spelling: the raw config text, the normalized URL that is
  // actually requested, and their percent-decoded forms. Each "%XX" is decoded on its own (a malformed escape
  // elsewhere stays as written and stops nothing); a URL still changing after URL_DECODE_MAX rounds is refused.
  // Every value counts, however short (a short value that happens to occur in the address refuses the source).
  const forms = new Set();
  for (const s of [entry.url, u.href]) {
    let cur = s.toLowerCase();
    for (let i = 0; ; i++) {
      forms.add(cur);
      const next = decodeEscapes(cur);
      if (next === cur) break;
      if (i >= URL_DECODE_MAX) return { error: "url encoded too deeply" };
      cur = next;
    }
  }
  // ... and that includes the credentials of the source's OTHER address (outside ↔ LAN): a key of one address
  // must never leave in the other address's URL (nor show in its approval preview)
  for (const secret of [...headers.map((x) => x[4]), ...peerSecrets(entry, env)]) {
    const s = secret.trim().toLowerCase();
    if (s && [...forms].some((f) => f.includes(s))) return { error: "credential in url" };
  }
  let caBytes = null, caSha256 = "", caPath = null;
  // a LAN address is trusted only through its own CA (a private address proves nothing by itself)
  if (isLanEntry(entry) && entry.ca === undefined) return { error: "LAN address needs a CA file" };
  if (entry.ca !== undefined) {
    if (typeof entry.ca !== "string" || !entry.ca.trim()) return { error: "invalid ca" };
    // a network share or device path would make the OS reach out (or block) just to open it: local files only
    if (/^[\\/]{2}/.test(entry.ca)) return { error: "invalid ca" };
    caPath = isAbsolute(entry.ca) ? entry.ca : resolve(instanceRoot || ".", entry.ca);
    if (/^[\\/]{2}/.test(caPath)) return { error: "invalid ca" };
    // `skipCa`: the path is checked, the file is not opened (a source without an approval reads no file)
    if (!skipCa) {
      const got = readCaFile(caPath);
      if (got.error) return { error: got.error };
      caBytes = got.bytes;
      try { if (caCertificates(caBytes).length === 0) return { error: "invalid CA file" }; } catch { return { error: "invalid CA file" }; }
      caSha256 = createHash("sha256").update(caBytes).digest("hex");
    }
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  return {
    id: entry.id,
    url: u.href,
    host,
    port: u.port ? Number(u.port) : 443,
    path: u.pathname || "/",
    servername: isIP(host) ? undefined : host,
    headers: headers.map((x) => x.slice(0, 4)),
    caBytes,
    caSha256,
    caPath: caPath ? String(entry.ca) : null,
  };
}

/** The text that is fingerprinted: everything that decides where credentials go and which server is trusted. */
export function canonicalSnapshot(snap) {
  const hs = snap.headers.map(([k, , envName, v]) => [k, envName, v]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return JSON.stringify([SNAPSHOT_TAG, snap.url, hs, snap.caSha256 || ""]);
}

/** What the approval screen shows: no values, only names and fingerprints. */
export function describeSnapshot(snap) {
  let ca = null;
  if (snap.caBytes) {
    let subjects = [];
    try { subjects = caCertificates(snap.caBytes).map((c) => clean(c.subject.replace(/\n/g, ", "))); } catch { /* checked when built */ }
    ca = { path: clean(snap.caPath), sha256: snap.caSha256, subjects }; // a path may hold control characters
  }
  return { destination: snap.url, headers: snap.headers.map(([, name, envName]) => ({ name, env: envName })), ca };
}

function clean(s) { return String(s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 200); }

/** A TLS error → fixed phrase. */
export function feedErrorText(e) {
  if (e instanceof FeedError) return e.message;
  const code = e && typeof e.code === "string" ? e.code : "";
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") return "certificate name mismatch";
  if (["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_GET_ISSUER_CERT", "CERT_UNTRUSTED", "CERT_SIGNATURE_FAILURE", "CERT_CHAIN_TOO_LONG"].includes(code)) return "certificate not trusted";
  if (code === "CERT_HAS_EXPIRED" || code === "CERT_NOT_YET_VALID") return "certificate not valid now";
  if (code === "ECONNREFUSED") return "connection refused";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "host not found";
  if (code === "ERR_INVALID_CHAR" || (e instanceof TypeError && /header/i.test(String(e.message)))) return "invalid header value";
  if (code === "EPROTO" || code.startsWith("ERR_SSL") || code.startsWith("ERR_TLS")) return "TLS handshake failed";
  return "unreachable";
}

/**
 * Connect with TLS only (no HTTP request, no credential) and report the server certificate.
 * → { ok: true, cert: { subject, issuer, san, sha256, validTo } } | { ok: false, error }
 */
export function probeTls(snap, timeoutMs = FEED_TIMEOUT_MS) {
  return new Promise((resolveP) => {
    let done = false;
    let sock;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        // a clean close after a good handshake (close_notify); anything else is cut at once
        if (r.ok && sock) { sock.end(); const t = setTimeout(() => sock.destroy(), 1000); if (t.unref) t.unref(); } else sock?.destroy();
      } catch { /* closed */ }
      resolveP(r);
    };
    const timer = setTimeout(() => finish({ ok: false, error: "timeout" }), timeoutMs);
    try {
      sock = tls.connect({ host: snap.host, port: snap.port, servername: snap.servername, ca: snap.caBytes || defaultTrustRoots() || undefined, rejectUnauthorized: true, ALPNProtocols: ["http/1.1"] }, () => {
        const c = sock.getPeerCertificate();
        finish({ ok: true, cert: {
          subject: clean(c?.subject?.CN || ""), issuer: clean(c?.issuer?.CN || ""), san: clean(c?.subjectaltname || ""),
          sha256: clean(c?.fingerprint256 || ""), validTo: clean(c?.valid_to || ""),
        } });
      });
      sock.on("error", (e) => finish({ ok: false, error: feedErrorText(e) }));
    } catch (e) { finish({ ok: false, error: feedErrorText(e) }); }
  });
}

/**
 * Send ONE request built from `snap` (the same object whose fingerprint was just compared — never re-read).
 * Fresh connection (no keep-alive pool shared with other settings), certificate and name verified, no
 * redirects followed, a total time limit that covers the body, and a body size limit.
 * → { promise (resolves the body text), abort() }
 */
export function sendSnapshot(snap, { timeoutMs = FEED_TIMEOUT_MS, maxBytes = FEED_MAX_BYTES } = {}) {
  let abort = () => {};
  const promise = new Promise((resolveP, rejectP) => {
    let settled = false;
    let req = null;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req?.destroy(); } catch { /* closed */ }
      rejectP(err);
    };
    const timer = setTimeout(() => fail(new FeedError("timeout")), timeoutMs);
    abort = () => fail(new FeedError("aborted"));
    // the body is read as plain bytes: ask for no compression, and refuse any other encoding (fixed phrase)
    const headers = { accept: "application/json", "accept-encoding": "identity" };
    for (const [k, , , v] of snap.headers) headers[k] = v;
    try {
      req = https.request({
        host: snap.host, port: snap.port, path: snap.path, method: "GET", headers,
        ca: snap.caBytes || defaultTrustRoots() || undefined, servername: snap.servername, rejectUnauthorized: true, agent: false,
      }, (res) => {
        if (!(res.statusCode >= 200 && res.statusCode < 300)) { res.resume(); return fail(new FeedError("HTTP " + res.statusCode)); }
        const enc = String(res.headers["content-encoding"] || "identity").trim().toLowerCase();
        if (enc !== "identity") { res.resume(); return fail(new FeedError("compressed answer")); }
        if (Number(res.headers["content-length"] || 0) > maxBytes) return fail(new FeedError("too large"));
        const chunks = [];
        let got = 0;
        res.on("data", (c) => {
          got += c.length;
          if (got > maxBytes) return fail(new FeedError("too large"));
          chunks.push(c);
        });
        res.on("end", () => {
          if (settled) return;
          if (!res.complete) return fail(new FeedError("unreachable"));
          settled = true;
          clearTimeout(timer);
          resolveP(Buffer.concat(chunks).toString("utf8"));
        });
        res.on("error", fail);
        res.on("aborted", () => fail(new FeedError("unreachable")));
      });
      req.on("error", fail);
      req.end();
    } catch (e) { fail(e); }
  });
  return { promise, abort: () => abort() };
}

// ── approval steps (shared by the dashboard server and the CLI when no server runs) ──
/**
 * Preview (no `confirm`): build snapshot S, check the server with TLS only, then record a preview for THIS source
 * and S and return what S contains plus a random single-use confirmation code (now-approvals.mjs `pending`).
 * Confirm: the code must be the unused, unexpired one issued for this source; then S' is built now and only
 * when its fingerprint equals the previewed S is the approval recorded (file first). → { status, body }
 */
export async function approveStep({ store, entry, confirm, instanceRoot, env = process.env }) {
  if (tlsVerificationDisabled(env)) return { status: 409, body: { error: "TLS verification disabled" } };
  if (confirm === undefined || confirm === null || confirm === "") {
    const snap = buildSnapshot(entry, { instanceRoot, env });
    if (snap.error) return { status: 400, body: { error: snap.error } };
    const fp = store.fingerprint(canonicalSnapshot(snap));
    const preview = describeSnapshot(snap);
    const probe = await probeTls(snap);
    if (!probe.ok) return { status: 502, body: { error: "TLS check failed: " + probe.error, id: entry.id, preview } };
    let code;
    try { code = store.preview(entry.id, fp); } catch { return { status: 500, body: { error: "could not save the preview" } }; }
    return { status: 200, body: { id: entry.id, list: entry.list, preview, tls: probe.cert, confirm: code } };
  }
  // the code first: a used, expired or foreign code is refused whatever the configuration looks like now
  const previewed = store.pendingFp(entry.id, confirm);
  if (!previewed) return { status: 409, body: { error: "unknown, expired or used confirmation code (run approve again)" } };
  const snap = buildSnapshot(entry, { instanceRoot, env });
  if (snap.error) return { status: 409, body: { error: "changed since preview (" + snap.error + ")" } };
  const fp = store.fingerprint(canonicalSnapshot(snap));
  if (fp !== previewed) return { status: 409, body: { error: "changed since preview" } };
  let mark;
  try { mark = store.approve(entry.id, fp); } catch { return { status: 500, body: { error: "could not save the approval" } }; }
  return { status: 200, body: { approved: true, id: entry.id, approval: mark } };
}

// Revokes both addresses of the source (outside "<id>" and LAN "<id>:lan") together.
export function revokeStep({ store, id }) {
  // one file write for both: a crash can never leave one address approved after the other was revoked
  const r = store.revokeMany([id, recordKey(id, "lan")]);
  if (!r.changed && !r.persisted) return { status: 500, body: { revoked: false, id, error: "could not save" } };
  if (!r.changed) return { status: 200, body: { revoked: false, id, note: "not approved" } };
  if (!r.persisted) return { status: 500, body: { revoked: true, id, persisted: false, error: "revoked until the dashboard stops, but could not save" } };
  return { status: 200, body: { revoked: true, id } };
}

// ── CLI: vortex dashboard feeds approve|revoke <id> ─────────────────────────
function readConfigObject(instanceRoot) {
  const raw = readFileSync(join(instanceRoot, ".agent", "vortex.json"), "utf8");
  return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
}
function canonDir(p) {
  let c;
  try { c = realpathSync(p); } catch { c = resolve(p); }
  return process.platform === "win32" ? c.toLowerCase() : c;
}
// One loopback JSON request with a TOTAL time limit (body included). → { status, body } or null (no answer).
// `agent: false`: a direct loopback connection, never an environment-configured proxy (the approval key rides here).
function httpJson(port, method, path, body, timeoutMs, extraHeaders = {}) {
  return new Promise((resolveP) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); resolveP(v); };
    const data = body === undefined ? undefined : JSON.stringify(body);
    const headers = data ? { "content-type": "application/json", "x-vortex-dashboard": "1", "content-length": Buffer.byteLength(data), ...extraHeaders } : {};
    const req = http.request({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { text += c; if (text.length > 1_000_000) { req.destroy(); finish(null); } });
      res.on("end", () => { try { finish({ status: res.statusCode, body: JSON.parse(text) }); } catch { finish({ status: res.statusCode, body: null }); } });
      res.on("error", () => finish(null));
    });
    const timer = setTimeout(() => { req.destroy(); finish(null); }, timeoutMs);
    req.on("error", () => finish(null));
    if (data) req.write(data);
    req.end();
  });
}
/**
 * The running dashboard of THIS instance, found ONLY through the records' lock: the live server that holds it, at
 * the port it wrote there, answering with this instance's data folder and the same pid. Nothing else is asked
 * (no configured-port guess: another local service must never receive the approval key or be believed). → null
 * when no server holds the records (the command then takes the lock itself).
 */
async function findOwnServer(instanceRoot) {
  const want = canonDir(join(instanceRoot, "data"));
  const holder = lockHolder(approvalsPaths(instanceRoot));
  if (!holder || holder.kind !== "server" || !Number.isInteger(holder.port)) return null;
  const r = await httpJson(holder.port, "GET", "/api/server", undefined, 2500);
  const s = r?.body?.server;
  if (s && typeof s.dataDir === "string" && canonDir(s.dataDir) === want && s.pid === holder.pid) return { port: holder.port, pid: holder.pid };
  return { port: holder.port, pid: holder.pid, silent: true };
}
// The approval routes answer only a caller that can read the owner-only lock file: its nonce is the key. It is
// handed only to the server that holds that lock, at the port written in it.
function serverKey(instanceRoot, server) {
  const h = lockHolder(approvalsPaths(instanceRoot));
  return h && h.kind === "server" && h.pid === server.pid && h.port === server.port ? h.key : undefined;
}

function printResult(sub, id, res, out, err, lan = false) {
  const b = res.body || {};
  const lanArg = lan ? " --lan" : "";
  if (sub === "approve" && res.status === 200 && b.confirm) {
    const p = b.preview || {};
    out(`Approve authenticated source "${id}"${lan ? ", its LAN address" : ""}${b.list ? ` (dashboard.now.${b.list})` : ""}?\n`);
    out(`  destination  ${p.destination}\n`);
    out(`  sends        ${p.headers?.length ? p.headers.map((h) => `${h.name} (value from $${h.env})`).join(", ") : "no credential headers"}\n`);
    out(p.ca ? `  CA file      ${p.ca.path} (sha256 ${p.ca.sha256}${p.ca.subjects?.length ? `; ${p.ca.subjects.join(" | ")}` : ""})\n` : "  CA           system trust store\n");
    const t = b.tls || {};
    out(`  server       certificate for ${t.subject || "(no CN)"}${t.san ? ` [${t.san}]` : ""}, issued by ${t.issuer || "(unknown)"}, valid until ${t.validTo || "?"}\n`);
    out(`               SHA-256 ${t.sha256 || "?"}\n`);
    out("Nothing was sent with credentials (TLS connection only). To approve exactly this, run:\n");
    out(`  vortex dashboard feeds approve ${id}${lanArg} --confirm ${b.confirm}\n`);
    return 0;
  }
  if (sub === "approve" && res.status === 200 && b.approved) {
    out(`approved "${id}"${lan ? " (LAN address)" : ""} (approval ${b.approval}) — the dashboard sends to it from its next refresh\n`);
    return 0;
  }
  if (sub === "revoke" && res.status === 200) {
    out(b.revoked ? `revoked "${id}" (every address) — nothing more is sent to it, and its data is gone from the dashboard\n` : `"${id}" was not approved (nothing to revoke)\n`);
    return 0;
  }
  err(`dashboard feeds ${sub} ${id}${lanArg}: ${typeof b.error === "string" ? b.error : `failed (HTTP ${res.status})`}\n`);
  if (b.preview?.destination) err(`  destination ${b.preview.destination}\n`);
  return 1;
}

/**
 * `vortex dashboard feeds approve <id> [--lan] [--confirm <code>]` and `vortex dashboard feeds revoke <id>`
 * (`--lan`: the entry's LAN address, approved on its own; revoke covers every address of the source).
 * With this instance's dashboard running, the server does the change (it owns the records); otherwise the
 * command takes the records' lock and changes the file itself. `port` = the dashboard port to look for.
 */
export async function runFeedsCli(argv, { instanceRoot, port, out, err, env = process.env }) {
  const sub = argv[0];
  const id = argv[1];
  if (sub !== "approve" && sub !== "revoke") {
    err("usage: vortex dashboard feeds approve <id> [--lan] [--confirm <code>] | vortex dashboard feeds revoke <id>\n");
    return 1;
  }
  if (!id || !ID_RE.test(id)) {
    err("missing or invalid source id (1-32 letters, digits, - or _)\n");
    return 1;
  }
  const ci = argv.indexOf("--confirm", 2); // after the id: an id may itself look like an option
  const confirm = ci >= 0 ? argv[ci + 1] : undefined;
  const lan = argv.indexOf("--lan", 2) >= 0;
  if (lan && sub !== "approve") {
    err("--lan belongs to approve (revoke covers every address of the source)\n");
    return 1;
  }
  const route = lan ? "lan" : "outside";
  if (ci >= 0 && (sub !== "approve" || !confirm)) {
    err("--confirm <code> belongs to approve and needs the code the preview printed\n");
    return 1;
  }
  const server = await findOwnServer(instanceRoot);
  if (server && server.silent) {
    err(`dashboard feeds ${sub} ${id}: the dashboard (pid ${server.pid}) holds the approval records but did not answer on port ${server.port} (if no dashboard runs, that process is not one: delete ${approvalsPaths(instanceRoot).lock}) — try again
`);
    return 1;
  }
  if (server) {
    const body = { id, ...(lan ? { route: "lan" } : {}), ...(confirm ? { confirm } : {}) };
    // approve's preview waits for the TLS check (5 s) — leave room for it
    const call = (key) => httpJson(server.port, "POST", `/api/now/feeds/${sub}`, body, 15_000, key ? { "x-vortex-approval-key": key } : {});
    const key = serverKey(instanceRoot, server);
    if (!key) {
      err(`dashboard feeds ${sub} ${id}: the dashboard changed while asking — nothing was sent; run it again
`);
      return 1;
    }
    const res = await call(key);
    if (!res) {
      err(`dashboard feeds ${sub} ${id}: the dashboard on port ${server.port} did not answer — nothing changed was confirmed; run it again\n`);
      return 1;
    }
    return printResult(sub, id, res, out, err, lan);
  }
  // no dashboard of this instance runs: change the file under the lock (the config is read only once it is held)
  const opened = openApprovals(instanceRoot, { holder: "cli", waitMs: 5_000 });
  if (!opened.store) {
    const why = opened.error
      || (opened.busy?.kind === "server"
        ? `the dashboard (pid ${opened.busy.pid}) holds the approval records but did not answer (if no dashboard runs, that process is not one: delete ${approvalsPaths(instanceRoot).lock})`
        : "the approval records are busy");
    err(`dashboard feeds ${sub} ${id}: ${why} — try again\n`);
    return 1;
  }
  try {
    let res;
    if (sub === "approve") {
      let parsed;
      try { parsed = parseNowSources(readConfigObject(instanceRoot)); } catch { parsed = null; }
      const lk = parsed ? lookupEntry(parsed, id, route) : { error: "config unreadable" };
      res = lk.entry ? await approveStep({ store: opened.store, entry: lk.entry, confirm, instanceRoot, env }) : { status: 409, body: { error: lk.error } };
    } else {
      res = revokeStep({ store: opened.store, id });
    }
    return printResult(sub, id, res, out, err, lan);
  } finally {
    opened.store.close();
  }
}
