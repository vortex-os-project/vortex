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
// Errors are FIXED phrases: no header value, token, or server-provided text is ever put into an error.
import https from "node:https";
import http from "node:http";
import tls from "node:tls";
import { createHash, X509Certificate } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { ID_RE, approvalsPaths, lockHolder, openApprovals } from "./now-approvals.mjs";

const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEADER_RE = /^[a-z0-9-]{1,64}$/;
// headers the dashboard sets itself or that are hop-by-hop: never taken from the config
export const NOW_HEADER_DENY = new Set(["host", "authorization", "accept", "content-length", "connection", "transfer-encoding", "cookie", "te", "upgrade", "proxy-authorization", "keep-alive", "trailer", "proxy-connection"]);
const MAX_SOURCES_PER_LIST = 8;
const CA_MAX_BYTES = 256 * 1024;
const MIN_SECRET_IN_URL = 8; // header values at least this long must not appear inside the URL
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
    .map((s) => ({ ...s, list: "sources", authed: isCredentialed(s) }));
  const fl = feeds
    .filter((s) => okId(s) && typeof s.url === "string")
    .slice(0, MAX_SOURCES_PER_LIST)
    .map((s) => ({ ...s, list: "feeds", authed: true }));
  const rejected = [...dup].filter((id) => ID_RE.test(id) && id !== "local").map((id) => ({ id, error: "duplicate id" }));
  return { sources: [...sources, ...fl], rejected };
}

/** The entry an approval command may act on. → { entry } | { status, error } */
export function lookupEntry(parsed, id) {
  if (parsed.rejected.some((r) => r.id === id)) return { status: 409, error: "duplicate id" };
  const entry = parsed.sources.find((s) => s.id === id);
  if (!entry) return { status: 404, error: "unknown source" };
  if (!entry.authed) return { status: 400, error: "source needs no approval" };
  return { entry };
}

export function tlsVerificationDisabled(env = process.env) {
  return Object.hasOwn(env, "NODE_TLS_REJECT_UNAUTHORIZED") && String(env.NODE_TLS_REJECT_UNAUTHORIZED).trim() === "0";
}

function envValue(env, name) {
  // own keys only: a name like "constructor" must not read an inherited property as a value
  const v = Object.hasOwn(env, name) ? env[name] : "";
  return typeof v === "string" && v.trim() ? v : ""; // blank or whitespace-only = unset
}

function caCertificates(bytes) {
  const blocks = bytes.toString("latin1").match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
  const certs = [];
  for (const b of blocks) certs.push(new X509Certificate(b)); // throws on a broken block
  return certs;
}

/**
 * The exact request an authenticated source would send, built ONCE per send (and per approval step) from the
 * config entry, the environment and the CA file. → snapshot, or { error } (fixed phrase, nothing sent).
 */
export function buildSnapshot(entry, { instanceRoot, env = process.env } = {}) {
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
  // eslint-disable-next-line no-control-regex
  if (headers.some((x) => /[\u0000-\u0008\u000a-\u001f\u007f]/.test(x[3]))) return { error: "invalid header value" };
  const lowerUrl = entry.url.toLowerCase();
  let decodedUrl = lowerUrl;
  try { decodedUrl = decodeURIComponent(lowerUrl); } catch { /* keep the raw form */ }
  for (const x of headers) {
    const secret = x[4].trim().toLowerCase();
    if (secret.length >= MIN_SECRET_IN_URL && (lowerUrl.includes(secret) || decodedUrl.includes(secret))) return { error: "credential in url" };
  }
  let caBytes = null, caSha256 = "", caPath = null;
  if (entry.ca !== undefined) {
    if (typeof entry.ca !== "string" || !entry.ca.trim()) return { error: "invalid ca" };
    caPath = isAbsolute(entry.ca) ? entry.ca : resolve(instanceRoot || ".", entry.ca);
    try {
      if (statSync(caPath).size > CA_MAX_BYTES) return { error: "CA file too large" };
      caBytes = readFileSync(caPath);
    } catch { return { error: "CA file unreadable" }; }
    try { if (caCertificates(caBytes).length === 0) return { error: "invalid CA file" }; } catch { return { error: "invalid CA file" }; }
    caSha256 = createHash("sha256").update(caBytes).digest("hex");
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
    ca = { path: snap.caPath, sha256: snap.caSha256, subjects };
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
      sock = tls.connect({ host: snap.host, port: snap.port, servername: snap.servername, ca: snap.caBytes || undefined, rejectUnauthorized: true, ALPNProtocols: ["http/1.1"] }, () => {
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
    const headers = { accept: "application/json" };
    for (const [k, , , v] of snap.headers) headers[k] = v;
    try {
      req = https.request({
        host: snap.host, port: snap.port, path: snap.path, method: "GET", headers,
        ca: snap.caBytes || undefined, servername: snap.servername, rejectUnauthorized: true, agent: false,
      }, (res) => {
        if (!(res.statusCode >= 200 && res.statusCode < 300)) { res.resume(); return fail(new FeedError("HTTP " + res.statusCode)); }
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
 * Preview (no `confirm`): build snapshot S, check the server with TLS only, return what S contains and the
 * confirmation code (S's fingerprint). Confirm: build S' now; only when its fingerprint equals the code is the
 * approval recorded (file first). → { status, body }
 */
export async function approveStep({ store, entry, confirm, instanceRoot, env = process.env }) {
  if (tlsVerificationDisabled(env)) return { status: 409, body: { error: "TLS verification disabled" } };
  const snap = buildSnapshot(entry, { instanceRoot, env });
  if (snap.error) return { status: 400, body: { error: snap.error } };
  const fp = store.fingerprint(canonicalSnapshot(snap));
  if (confirm === undefined || confirm === null || confirm === "") {
    const preview = describeSnapshot(snap);
    const probe = await probeTls(snap);
    if (!probe.ok) return { status: 502, body: { error: "TLS check failed: " + probe.error, id: entry.id, preview } };
    return { status: 200, body: { id: entry.id, list: entry.list, preview, tls: probe.cert, confirm: fp } };
  }
  if (typeof confirm !== "string" || confirm !== fp) return { status: 409, body: { error: "changed since preview" } };
  let mark;
  try { mark = store.approve(entry.id, fp); } catch { return { status: 500, body: { error: "could not save the approval" } }; }
  return { status: 200, body: { approved: true, id: entry.id, approval: mark } };
}

export function revokeStep({ store, id }) {
  const r = store.revoke(id);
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
function httpJson(port, method, path, body, timeoutMs) {
  return new Promise((resolveP) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); resolveP(v); };
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: data ? { "content-type": "application/json", "x-vortex-dashboard": "1", "content-length": Buffer.byteLength(data) } : {} }, (res) => {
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
/** The running dashboard of THIS instance (the lock owner's port first, then the configured port), or null. */
async function findOwnServer(instanceRoot, port) {
  const want = canonDir(join(instanceRoot, "data"));
  const holder = lockHolder(approvalsPaths(instanceRoot));
  const ports = [...new Set([holder?.kind === "server" ? holder.port : undefined, port].filter((p) => Number.isInteger(p)))];
  for (const p of ports) {
    const r = await httpJson(p, "GET", "/api/server", undefined, 2500);
    const s = r?.body?.server;
    if (s && typeof s.dataDir === "string" && canonDir(s.dataDir) === want) return { port: p };
  }
  return null;
}

function printResult(sub, id, res, out, err) {
  const b = res.body || {};
  if (sub === "approve" && res.status === 200 && b.confirm) {
    const p = b.preview || {};
    out(`Approve authenticated source "${id}"${b.list ? ` (dashboard.now.${b.list})` : ""}?\n`);
    out(`  destination  ${p.destination}\n`);
    out(`  sends        ${p.headers?.length ? p.headers.map((h) => `${h.name} (value from $${h.env})`).join(", ") : "no credential headers"}\n`);
    out(p.ca ? `  CA file      ${p.ca.path} (sha256 ${p.ca.sha256}${p.ca.subjects?.length ? `; ${p.ca.subjects.join(" | ")}` : ""})\n` : "  CA           system trust store\n");
    const t = b.tls || {};
    out(`  server       certificate for ${t.subject || "(no CN)"}${t.san ? ` [${t.san}]` : ""}, issued by ${t.issuer || "(unknown)"}, valid until ${t.validTo || "?"}\n`);
    out(`               SHA-256 ${t.sha256 || "?"}\n`);
    out("Nothing was sent with credentials (TLS connection only). To approve exactly this, run:\n");
    out(`  vortex dashboard feeds approve ${id} --confirm ${b.confirm}\n`);
    return 0;
  }
  if (sub === "approve" && res.status === 200 && b.approved) {
    out(`approved "${id}" (approval ${b.approval}) — the dashboard sends to it from its next refresh\n`);
    return 0;
  }
  if (sub === "revoke" && res.status === 200) {
    out(b.revoked ? `revoked "${id}" — nothing more is sent to it, and its data is gone from the dashboard\n` : `"${id}" was not approved (nothing to revoke)\n`);
    return 0;
  }
  err(`dashboard feeds ${sub} ${id}: ${typeof b.error === "string" ? b.error : `failed (HTTP ${res.status})`}\n`);
  if (b.preview?.destination) err(`  destination ${b.preview.destination}\n`);
  return 1;
}

/**
 * `vortex dashboard feeds approve <id> [--confirm <code>]` and `vortex dashboard feeds revoke <id>`.
 * With this instance's dashboard running, the server does the change (it owns the records); otherwise the
 * command takes the records' lock and changes the file itself. `port` = the dashboard port to look for.
 */
export async function runFeedsCli(argv, { instanceRoot, port, out, err, env = process.env }) {
  const sub = argv[0];
  const id = argv[1];
  if (sub !== "approve" && sub !== "revoke") {
    err("usage: vortex dashboard feeds approve <id> [--confirm <code>] | vortex dashboard feeds revoke <id>\n");
    return 1;
  }
  if (!id || !ID_RE.test(id)) {
    err("missing or invalid source id (1-32 letters, digits, - or _)\n");
    return 1;
  }
  const ci = argv.indexOf("--confirm");
  const confirm = ci >= 0 ? argv[ci + 1] : undefined;
  if (ci >= 0 && (sub !== "approve" || !confirm)) {
    err("--confirm <code> belongs to approve and needs the code the preview printed\n");
    return 1;
  }
  const server = await findOwnServer(instanceRoot, port);
  if (server) {
    // approve's preview waits for the TLS check (5 s) — leave room for it
    const res = await httpJson(server.port, "POST", `/api/now/feeds/${sub}`, { id, ...(confirm ? { confirm } : {}) }, 15_000);
    if (!res) {
      err(`dashboard feeds ${sub} ${id}: the dashboard on port ${server.port} did not answer — nothing changed was confirmed; run it again\n`);
      return 1;
    }
    return printResult(sub, id, res, out, err);
  }
  // no dashboard of this instance runs: change the file under the lock
  let entry = null;
  if (sub === "approve") {
    let parsed;
    try { parsed = parseNowSources(readConfigObject(instanceRoot)); } catch {
      err(`dashboard feeds approve ${id}: config unreadable\n`);
      return 1;
    }
    const lk = lookupEntry(parsed, id);
    if (!lk.entry) { err(`dashboard feeds approve ${id}: ${lk.error}\n`); return 1; }
    entry = lk.entry;
  }
  const opened = openApprovals(instanceRoot, { holder: "cli", waitMs: 5_000 });
  if (!opened.store) {
    err(`dashboard feeds ${sub} ${id}: ${opened.error || (opened.busy?.kind === "server" ? `the dashboard (pid ${opened.busy.pid}) holds the approval records but did not answer` : "the approval records are busy")} — try again\n`);
    return 1;
  }
  try {
    const res = sub === "approve"
      ? await approveStep({ store: opened.store, entry, confirm, instanceRoot, env })
      : revokeStep({ store: opened.store, id });
    return printResult(sub, id, res, out, err);
  } finally {
    opened.store.close();
  }
}
