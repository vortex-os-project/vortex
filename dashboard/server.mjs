#!/usr/bin/env node
// VortEX status dashboard — ships inside @vortex-os/base (dashboard/), run via `vortex dashboard`.
//
// A tiny LIVE local dashboard: a loopback-only (127.0.0.1) HTTP server, no framework, no
// extra installs (Node built-in `http` + the instance's better-sqlite3). Browsing never
// changes the user's records; only a few explicit POST buttons act (health fixes, extraction
// runs, code-map register/analyze/remove) — see README "What it can change".
// The page polls /api/status every few seconds and re-reads the data fresh each time, so
// counts update without a manual regenerate (two directory walks that rarely change are reused for
// 15-30 s: the session archive and the Codex session list). Heavy checks (vortex doctor / npm audit) are
// NOT on the cheap poll — they run on demand via /api/health and are cached.
//
// Run:  node server.mjs [--port 7777] [--data-dir <path>] [--pages-dir <path>] [--open]
// Data reads are best-effort/fail-open on purpose: an instance without ontos/code-map/etc.
// just shows those cards empty. Future refactor: reuse the session-start report / doctor /
// ontos store functions instead of reading files/sqlite directly — see README.

import http from "node:http";
import { readFileSync, readdirSync, existsSync, statSync, realpathSync, openSync, readSync, closeSync, writeFileSync, fstatSync, constants as fsConstants } from "node:fs";
import { join, dirname, basename, resolve, relative, isAbsolute, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFile, exec, spawn } from "node:child_process";
import { tmpdir, homedir } from "node:os";
import { EXTRA_PAGES } from "./pages.mjs";
import { createCollector, resolveCommands } from "./collector.mjs";
import { createAiDetector, createConfigReader } from "./ai-detect.mjs";
import { createRuntimeWatcher, localMemory } from "./runtime-api.mjs";
import { createNowHistory } from "./now-hist.mjs";
import { createExtractTracker } from "./now-extract.mjs";
import { normalizeNowDoc, expireNowBody, pruneSeen, earliestExpiry, parsePublishEpoch, nowStr, nowIso, nowTag, NOW_ITEM_STATES } from "./now-normalize.mjs";
import { openApprovals, ID_RE } from "./now-approvals.mjs";
import { parseNowSources, lookupEntry, buildSnapshot, canonicalSnapshot, sendSnapshot, probeTls, feedErrorText, tlsVerificationDisabled, approveStep, revokeStep, recordKey, routeEntry, FEED_TIMEOUT_MS, FEED_MAX_BYTES } from "./now-feeds.mjs";
import { createUsage } from "./usage.mjs";
import { auditFixOutcome } from "./audit-result.mjs";
import { readFile as readFileAsync } from "node:fs/promises";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

// Version of the package this dashboard shipped in (@vortex-os/base/package.json is the
// parent dir when packaged). Part of the server identity so the launcher can restart a
// server left over from an OLDER npm install even when file mtimes are inconclusive.
function packageVersion() {
  try {
    const pj = JSON.parse(readFileSync(join(SCRIPT_DIR, "..", "package.json"), "utf8"));
    return typeof pj.version === "string" ? pj.version : null;
  } catch {
    return null; // repo checkout / unexpected layout — identity just omits it
  }
}
const PKG_VERSION = packageVersion();

// Server self-description for launch.mjs's stale-code restart (see /api/server): pid to kill,
// scriptDir so the launcher only ever kills a server running THIS dashboard, and codeStampMs — the
// newest code-file mtime AS SEEN AT BOOT. The launcher compares the CURRENT newest mtime against
// this stamp (not against wall-clock boot time), so a future-dated or oddly-stamped file can never
// cause a restart loop: right after a restart the stamp equals what's on disk. Loopback-only
// server, so exposing pid/paths is local info. KEEP codeFileStampMs() IN SYNC with launch.mjs's
// newestCodeMtimeMs() — same directory, same extension rule.
const SERVER_BOOT_MS = Date.now();
function codeFileStampMs() {
  let newest = 0;
  try {
    for (const f of readdirSync(SCRIPT_DIR)) {
      if (!/\.(mjs|js|html|css)$/i.test(f)) continue;
      try { newest = Math.max(newest, statSync(join(SCRIPT_DIR, f)).mtimeMs); } catch { /* raced */ }
    }
  } catch { /* unreadable dir — stamp 0 means "unknown", launcher fails open */ }
  return newest;
}
const CODE_STAMP_MS = codeFileStampMs();
// dataDir/pagesDir/version joined 2026-08-11 (multi-instance safety): the launcher must
// only ever restart/kill a server that serves the SAME instance — scriptDir alone is not
// enough once the dashboard ships in a package (a global install would share one scriptDir
// across every instance on the machine). DATA_DIR/PAGES_DIR are module consts initialized
// before listen(), so reading them here (call time) is safe.
const serverIdentity = () => ({
  pid: process.pid,
  bootMs: SERVER_BOOT_MS,
  codeStampMs: CODE_STAMP_MS,
  scriptDir: SCRIPT_DIR,
  dataDir: DATA_DIR,
  pagesDir: PAGES_DIR,
  version: PKG_VERSION,
});

// ── args ──────────────────────────────────────────────────────────────────
function argVal(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
// Port precedence: --port flag > VORTEX_DASHBOARD_PORT env > 7777. Out-of-range or
// non-numeric values fall back to the default instead of letting Node pick something odd.
function validPort(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}
const WANT_PORT = validPort(argVal("--port", "")) ?? validPort(process.env.VORTEX_DASHBOARD_PORT) ?? 7777;
const OPEN = process.argv.includes("--open");
// --singleton: if the port is already taken, this is a duplicate launch → exit quietly (don't drift
//   to another port). --auto-exit: self-terminate when no Claude Code session is left running.
const SINGLETON = process.argv.includes("--singleton");
const AUTO_EXIT = process.argv.includes("--auto-exit");

// ── locate the instance data dir (walk up until we find data/_indexes or data/_memory) ──
function resolveDataDir() {
  const explicit = argVal("--data-dir", process.env.VORTEX_DATA_DIR || "");
  if (explicit && existsSync(explicit)) return explicit;
  let dir = SCRIPT_DIR;
  for (let i = 0; i < 12; i++) {
    const cand = join(dir, "data");
    if (existsSync(join(cand, "_indexes")) || existsSync(join(cand, "_memory"))) return cand;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}
const DATA_DIR = resolveDataDir();

// ── small fs helpers (all best-effort: a missing dir is just 0) ─────────────
function listMd(dir, { recursive = false } = {}) {
  const out = [];
  const walk = (d) => {
    let ents;
    try {
      ents = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (e.isDirectory()) {
        if (recursive && !e.name.startsWith("_archive")) walk(join(d, e.name));
      } else if (e.isFile() && e.name.endsWith(".md")) {
        out.push(join(d, e.name));
      }
    }
  };
  walk(dir);
  return out;
}
function countMd(sub, opts) {
  if (!DATA_DIR) return 0;
  return listMd(join(DATA_DIR, sub), opts).filter((p) => !basename(p).startsWith("_INDEX")).length;
}
// Text parsers (split out 2026-12-07 so a caller that already read the file parses it without a 2nd read)
function frontmatterOf(txt) {
  const m = txt.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (kv) fm[kv[1]] = kv[2].trim();
  }
  return fm;
}
function h1Of(txt, path) {
  const m = txt.match(/^#\s+(.+)$/m);
  return m ? m[1].trim() : basename(path).replace(/\.md$/, "");
}
function readFrontmatter(path) {
  try {
    return frontmatterOf(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}
function h1Title(path) {
  try {
    return h1Of(readFileSync(path, "utf8"), path);
  } catch {
    return basename(path);
  }
}

// ── ontos sqlite (read-only; better-sqlite3 ships with the instance) ────────
let Database = null;
async function getDatabase() {
  if (Database) return Database;
  try {
    ({ default: Database } = await import("better-sqlite3"));
  } catch {
    Database = null;
  }
  return Database;
}

// ── ontology graph (trusted layer only) ─────────────────────────────────────
// Feeds /ontology. Deliberately reads ONLY `objects` + `relations`: those are written by
// deterministic extraction or a human-confirmed promotion, so everything returned here has
// passed the domain/range rules. Proposals are counted but never drawn — a picture that
// mixed guesses into the ontology would be exactly the "raw graph" the view exists to
// contrast with. Capped so a large instance cannot hang the page.
const ONTOLOGY_EDGE_CAP = 2500;
// 스키마 화면의 파고들기: 유형 하나 또는 관계 하나의 실제 인스턴스를 돌려준다.
// 스키마(유형·규칙)와 지식 그래프(개별 사실) 사이를 잇는 유일한 통로이므로 신뢰 계층만 읽는다.
async function readOntologyInstances(kind, key, limit) {
  const out = { kind, key, total: 0, rows: [] };
  if (!DATA_DIR) return out;
  const dbPath = join(DATA_DIR, "_indexes", "ontos.sqlite");
  if (!existsSync(dbPath)) return out;
  const D = await getDatabase();
  if (!D) return out;
  const cap = Math.max(1, Math.min(200, Number(limit) || 50));
  let conn;
  try {
    conn = new D(dbPath, { readonly: true, fileMustExist: true });
    if (kind === "type") {
      out.total = conn.prepare("SELECT COUNT(*) AS n FROM objects WHERE type = ?").get(key)?.n ?? 0;
      // id 역순 — 실패 원장처럼 id 에 날짜가 박힌 것은 최근 것이 먼저 온다.
      // deg(관계 수)를 함께 준다 — 목록에서 "그래프에 그려지지 않는 대상"을 미리 알려주려면
      // 클릭 전에 알아야 한다(운영자 요청 2026-08-24). 60행 규모라 상관 서브쿼리로 충분하다.
      out.rows = conn
        .prepare(
          "SELECT o.id, o.type, COALESCE(o.subtype,'') AS subtype, o.label," +
            " (SELECT COUNT(*) FROM relations r WHERE r.source_id = o.id OR r.target_id = o.id) AS deg" +
            " FROM objects o WHERE o.type = ? ORDER BY o.id DESC LIMIT ?",
        )
        .all(key, cap);
    } else if (kind === "rel") {
      out.total = conn.prepare("SELECT COUNT(*) AS n FROM relations WHERE rel = ?").get(key)?.n ?? 0;
      out.rows = conn
        .prepare(
          "SELECT r.source_id AS sid, r.target_id AS tid, so.label AS slabel, so.type AS stype," +
            " ta.label AS tlabel, ta.type AS ttype FROM relations r" +
            " JOIN objects so ON so.id = r.source_id JOIN objects ta ON ta.id = r.target_id" +
            " WHERE r.rel = ? ORDER BY r.source_id DESC LIMIT ?",
        )
        .all(key, cap);
    }
  } catch {
    /* 색인이 잠겼거나 스키마가 다르면 빈 결과 */
  } finally {
    try { conn?.close(); } catch { /* ignore */ }
  }
  return out;
}

// Proposals still awaiting review — the same rule as ontos store.ts and the
// extraction view (confirmed and rejected rows stay in the table as records).
// An older index without rejected_at falls back to "not confirmed"; a missing
// table counts as 0.
function pendingProposalCount(conn, table) {
  for (const where of ["confirmed IS NULL AND rejected_at IS NULL", "confirmed IS NULL"]) {
    try {
      return conn.prepare(`SELECT COUNT(*) n FROM ${table} WHERE ${where}`).get()?.n ?? 0;
    } catch {
      /* column or table missing: try the next, looser rule */
    }
  }
  return 0;
}

async function readOntologyGraph() {
  const out = { nodes: [], edges: [], vocabulary: null, capped: false,
    counts: { objects: 0, relations: 0, isolated: 0, proposals: 0, byType: {}, byRel: {} } };
  if (!DATA_DIR) return out;
  const db = join(DATA_DIR, "_indexes", "ontos.sqlite");
  if (!existsSync(db)) return out;
  const D = await getDatabase();
  if (!D) return out;
  let conn;
  try {
    conn = new D(db, { readonly: true, fileMustExist: true });
    const all = (sql) => { try { return conn.prepare(sql).all(); } catch { return []; } };
    const one = (sql) => { try { return conn.prepare(sql).get()?.n ?? 0; } catch { return 0; } };
    out.nodes = all("SELECT id, type, subtype, label FROM objects ORDER BY id");
    const edges = all("SELECT source_id AS source, target_id AS target, rel FROM relations ORDER BY rel, source_id");
    out.capped = edges.length > ONTOLOGY_EDGE_CAP;
    out.edges = out.capped ? edges.slice(0, ONTOLOGY_EDGE_CAP) : edges;
    out.counts.objects = out.nodes.length;
    out.counts.relations = edges.length;
    out.counts.isolated = one(
      "SELECT COUNT(*) n FROM objects o WHERE NOT EXISTS (SELECT 1 FROM relations r WHERE r.source_id = o.id OR r.target_id = o.id)");
    out.counts.proposals = pendingProposalCount(conn, "relation_proposals");
    for (const r of all("SELECT type k, COUNT(*) n FROM objects GROUP BY type ORDER BY n DESC")) out.counts.byType[r.k ?? "?"] = r.n;
    for (const r of all("SELECT rel k, COUNT(*) n FROM relations GROUP BY rel ORDER BY n DESC")) out.counts.byRel[r.k ?? "?"] = r.n;
  } catch {
    /* fail-open: an empty graph renders as "nothing to show", never a 500 */
  } finally {
    try { conn?.close(); } catch { /* ignore */ }
  }
  // The RULE TABLE is the half that makes this an ontology view rather than a graph view,
  // so it is read from the installed addon (single source of truth, never re-typed here).
  try {
    const root = DATA_DIR ? resolve(DATA_DIR, "..") : null;
    const drPath = root ? join(root, "node_modules", "@vortex-os", "ontos", "dist", "enrich", "domain-range.js") : null;
    if (drPath && existsSync(drPath)) {
      const dr = await import(pathToFileURL(drPath).href);
      out.vocabulary = { objectTypes: dr.OBJECT_TYPES ?? [], relationTypes: dr.RELATION_TYPES ?? [], domainRange: dr.DOMAIN_RANGE ?? null };
    }
  } catch {
    /* older addon without the module — the page shows "규칙표를 읽을 수 없습니다" */
  }
  return out;
}

// ── @vortex-os/ontos module (tiered-extraction status helpers, 2026-07-06) ──
// Lazy dynamic import from the INSTANCE's node_modules; an older ontos without the
// helpers (or a missing add-on) resolves to null and every tiered feature degrades
// to "not shown" — the dashboard must keep working against any installed version.
let ontosModCache; // undefined = not tried · null = unavailable · object = loaded
async function getOntosModule() {
  if (ontosModCache !== undefined) return ontosModCache;
  try {
    const root = DATA_DIR ? resolve(DATA_DIR, "..") : null;
    const entry = root ? join(root, "node_modules", "@vortex-os", "ontos", "dist", "index.js") : null;
    const fm = root ? join(root, "node_modules", "@vortex-os", "ontos", "dist", "internal", "frontmatter.js") : null;
    if (!entry || !existsSync(entry)) {
      ontosModCache = null;
    } else {
      const mod = await import(pathToFileURL(entry).href);
      let frontmatter = null;
      try {
        if (fm && existsSync(fm)) frontmatter = await import(pathToFileURL(fm).href);
      } catch {
        /* per-file status degrades to id-level */
      }
      ontosModCache = { ...mod, __frontmatter: frontmatter };
    }
  } catch {
    ontosModCache = null;
  }
  return ontosModCache;
}

async function readOntos() {
  const out = { available: false, objects: 0, relations: 0, proposals: 0, objectsByType: {}, relationsByType: {} };
  if (!DATA_DIR) return out;
  const db = join(DATA_DIR, "_indexes", "ontos.sqlite");
  if (!existsSync(db)) return out;
  const D = await getDatabase();
  if (!D) return out;
  let conn;
  try {
    conn = new D(db, { readonly: true, fileMustExist: true });
    const count = (sql) => {
      try {
        return conn.prepare(sql).get()?.n ?? 0;
      } catch {
        return 0;
      }
    };
    const group = (sql) => {
      const o = {};
      try {
        for (const r of conn.prepare(sql).all()) o[r.k ?? "?"] = r.n;
      } catch {
        /* table may not exist */
      }
      return o;
    };
    out.objects = count("SELECT COUNT(*) n FROM objects");
    out.relations = count("SELECT COUNT(*) n FROM relations");
    out.proposals = pendingProposalCount(conn, "relation_proposals") + pendingProposalCount(conn, "object_proposals");
    out.objectsByType = group("SELECT type k, COUNT(*) n FROM objects GROUP BY type ORDER BY n DESC");
    out.relationsByType = group("SELECT rel k, COUNT(*) n FROM relations GROUP BY rel ORDER BY n DESC");
    out.available = true;
  } catch {
    out.available = false;
  } finally {
    try {
      conn?.close();
    } catch {
      /* ignore */
    }
  }
  return out;
}

// ── failures: open count + top recurring keys ───────────────────────────────
// Per-file parse cache keyed by (mtime, size) (2026-12-07): a ledger with hundreds of entries was
// re-read twice per file (front matter + H1) on every status build, ~0.4 s of blocking per call.
// An edited entry (status open → resolved) changes mtime/size and is re-read; removed files are pruned.
const failureParseCache = new Map(); // path -> { mtimeMs, size, fm, title }
// The file is read ONCE and only a SUCCESSFUL read is cached: a read that fails (file locked, access
// denied) answers like the old readFrontmatter/h1Title did ({} / file name) but is not remembered, so
// it is retried on the next build instead of freezing wrong counts until the file changes (PR #17 review 5).
function failureEntry(f) {
  const fallback = { fm: {}, title: basename(f) };
  let st;
  try { st = statSync(f); } catch { return fallback; }
  const hit = failureParseCache.get(f);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  let txt;
  try { txt = readFileSync(f, "utf8"); } catch { failureParseCache.delete(f); return fallback; }
  const e = { mtimeMs: st.mtimeMs, size: st.size, fm: frontmatterOf(txt), title: h1Of(txt, f) };
  failureParseCache.set(f, e);
  return e;
}
function readFailures() {
  const res = { open: 0, topKeys: [] };
  if (!DATA_DIR) return res;
  const files = listMd(join(DATA_DIR, "_failures"));
  const seen = new Set(files);
  for (const k of failureParseCache.keys()) if (!seen.has(k)) failureParseCache.delete(k);
  const byKey = new Map();
  for (const f of files) {
    if (basename(f).startsWith("_INDEX")) continue;
    const ent = failureEntry(f);
    const fm = ent.fm;
    if (fm.status && fm.status !== "open") continue;
    res.open++;
    const key = fm.recurrence_key || "(unkeyed)";
    const created = fm.created || "";
    const cur = byKey.get(key) || { key, count: 0, guardDenied: 0, last: "", what: "", path: "" };
    cur.count++;
    // guard_denied = a defense BLOCKED the attempt — visible, but must not escalate
    // the ladder ("the better the guard works, the louder it asks for a guard" paradox;
    // fixed in the ledger 2026-07-10, mirrored here).
    if (fm.signal === "guard_denied") cur.guardDenied++;
    // keep the most-recent occurrence's human (usually Korean) H1 + its path, as the readable "what"
    if (created >= cur.last) { cur.last = created; cur.what = ent.title; cur.path = relPath(f); }
    byKey.set(key, cur);
  }
  // Ladder stage mirrors the failure ledger: 1 recorded · 2 gate · 3+ promote (escalate),
  // computed on the ESCALATION count (open minus guard-blocked).
  res.topKeys = [...byKey.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 10)
    .map((k) => {
      const esc = k.count - k.guardDenied;
      return { ...k, stage: esc >= 3 ? "promote" : esc === 2 ? "gate" : "recorded" };
    });
  return res;
}

// ── conversation sessions (normalized archive) ──────────────────────────────
// The archive changes only when a session is archived (session start and end, the archive tick), but walking it
// opens and stats every transcript: about 50 ms, mostly in the kernel, on an instance with 1,200 sessions — and it
// was walked twice per status build (counts here, newest time in freshness()). One walk now gives both and is
// reused for ARCHIVE_SCAN_TTL_MS, so a newly archived session shows up to that much later. Read-only: callers
// must not change the returned objects.
const ARCHIVE_SCAN_TTL_MS = 30_000;
let archiveScan = { at: 0, value: null };
function scanArchive() {
  const now = Date.now();
  if (archiveScan.value && now - archiveScan.at < ARCHIVE_SCAN_TTL_MS) return archiveScan.value;
  archiveScan = { at: now, value: scanArchiveUncached() };
  return archiveScan.value;
}
function readSessions() {
  return scanArchive().sessions;
}
function scanArchiveUncached() {
  // byHost + idToHost let the workers panel attribute extraction per host (claude-code vs codex),
  // since each host extracts only its OWN transcripts. transcript_id == the .jsonl basename (a uuid).
  const res = { total: 0, byMonth: {}, byHost: {}, idToHost: {} };
  let newest = 0; // newest jsonl mtime, for freshness()
  if (!DATA_DIR) return { sessions: res, newest };
  const root = join(DATA_DIR, "_session-archive", "normalized");
  const walk = (d, month, host) => {
    let ents;
    try {
      ents = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (e.isDirectory()) {
        const h = e.name === "claude-code" || e.name === "codex" ? e.name : host;
        walk(join(d, e.name), month ? `${month}-${e.name}` : e.name, h);
        continue;
      }
      if (!e.name.endsWith(".jsonl")) continue;
      try {
        const m = statSync(join(d, e.name)).mtimeMs;
        if (m > newest) newest = m;
      } catch {
        /* ignore */
      }
      if (e.isFile()) {
        res.total++;
        const mk = month || "?";
        res.byMonth[mk] = (res.byMonth[mk] || 0) + 1;
        const hk = host || "?";
        res.byHost[hk] = (res.byHost[hk] || 0) + 1;
        res.idToHost[e.name.replace(/\.jsonl$/, "")] = hk;
      }
    }
  };
  walk(root, "", null);
  return { sessions: res, newest };
}

// ── worklog timing (started / finished / spans) ─────────────────────────────
// Worklogs carry `started: "HH:MM"`, `finished: ""|"HH:MM"|"YYYY-MM-DD HH:MM"` and an optional
// `spans:` list of {start, finish, what} blocks (one per work unit). Parsed conservatively with
// no YAML dependency: anything unexpected just yields "no timing" — a worklog without the fields
// (older entries, hand-written notes) shows nothing rather than a guessed number.
function unquoteYaml(v) {
  const s = String(v == null ? "" : v).trim();
  const m = s.match(/^"((?:[^"\\]|\\.)*)"$/) || s.match(/^'((?:[^']|'')*)'$/);
  return m ? m[1].replace(/\\"/g, '"').replace(/''/g, "'") : s;
}
// Walk a YAML scalar/flow string with quote state: calls visit(ch, i) only for characters OUTSIDE
// '…' / "…" (double quotes honor backslash escapes, single quotes '' doubling). visit returning
// true stops the walk. Quoted text can therefore never be mistaken for keys, commas or comments.
// A quote opens a quoted scalar only at a scalar boundary (start, or after `:` `,` `[` `{` plus
// optional spaces) — an apostrophe inside a plain scalar (`what: don't`) is just text.
function scanUnquoted(s, visit) {
  let q = null;
  let prev = null; // last non-space char seen outside quotes (null = start of string)
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q === '"') {
      if (c === "\\") i++;
      else if (c === '"') q = null;
    } else if (q === "'") {
      if (c === "'") {
        if (s[i + 1] === "'") i++;
        else q = null;
      }
    } else if ((c === '"' || c === "'") && (prev === null || prev === ":" || prev === "," || prev === "[" || prev === "{")) {
      q = c;
      prev = c;
    } else {
      if (visit(c, i)) return;
      if (!/\s/.test(c)) prev = c;
    }
  }
}
// Drop a trailing `# comment` (a `#` outside quotes at the start or after whitespace).
function stripYamlComment(v) {
  const s = String(v == null ? "" : v);
  let cut = -1;
  scanUnquoted(s, (c, i) => {
    if (c === "#" && (i === 0 || /\s/.test(s[i - 1]))) {
      cut = i;
      return true;
    }
    return false;
  });
  return (cut >= 0 ? s.slice(0, cut) : s).trim();
}
// Split on `sep` characters that are outside quotes (and, for flow maps, outside nested {}/[]).
function splitUnquoted(s, sep) {
  const parts = [];
  let depth = 0;
  let start = 0;
  scanUnquoted(s, (c, i) => {
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth--;
    else if (c === sep && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
    return false;
  });
  parts.push(s.slice(start));
  return parts;
}
// Inline flow list `[{start: "..", finish: ".."}, …]` → [{start, finish}] using only REAL map keys
// (a "start:" inside a quoted `what` value is text, not a key). Malformed → null (no timing).
function parseFlowSpans(head) {
  const s = head.trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return null;
  const out = [];
  for (const raw of splitUnquoted(s.slice(1, -1), ",")) {
    const item = raw.trim();
    if (!item) continue;
    if (!item.startsWith("{") || !item.endsWith("}")) return null;
    const map = {};
    for (const pair of splitUnquoted(item.slice(1, -1), ",")) {
      if (!pair.trim()) continue;
      let colon = -1;
      scanUnquoted(pair, (c, i) => {
        if (c === ":") {
          colon = i;
          return true;
        }
        return false;
      });
      if (colon < 0) return null;
      const key = unquoteYaml(pair.slice(0, colon));
      if (key === "start" || key === "finish") map[key] = pair.slice(colon + 1).trim();
    }
    out.push(map);
  }
  return out;
}
// A real calendar date (month 1–12, day within that month incl. leap years) — Date.UTC would
// silently roll "2026-06-31" over to July 1, turning one bad endpoint into a huge total.
function validIsoDate(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d || ""));
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const day = Number(m[3]);
  if (mo < 1 || mo > 12 || day < 1) return false;
  const dim = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  return day <= dim;
}
// "HH:MM" or "YYYY-MM-DD HH:MM" → { date: "YYYY-MM-DD"|null, hh, mm, text } or null.
function parseClock(v) {
  const s = unquoteYaml(stripYamlComment(v));
  const m = s.match(/^(?:(\d{4}-\d{2}-\d{2})[ T])?(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  if (m[1] && !validIsoDate(m[1])) return null; // impossible date → unmeasured, never normalized
  const hh = Number(m[2]);
  const mm = Number(m[3]);
  if (hh > 23 || mm > 59) return null;
  return { date: m[1] || null, hh, mm, text: s };
}
// Absolute interval [startMs, endMs] for a → b (b may be date-qualified across midnight);
// null when unreadable or negative. Bare clocks are anchored to the entry date.
function clockInterval(a, b, entryDate) {
  const base = entryDate || "2000-01-01";
  const toMs = (c) => {
    const [y, mo, d] = (c.date || base).split("-").map(Number);
    return Date.UTC(y, mo - 1, d, c.hh, c.mm);
  };
  if ((a.date || b.date) && !entryDate && !(a.date && b.date)) return null; // mixed forms with no anchor date
  const s = toMs(a);
  const e = toMs(b);
  return Number.isFinite(s) && Number.isFinite(e) && e >= s ? [s, e] : null;
}
function clockSpanMinutes(a, b, entryDate) {
  const iv = clockInterval(a, b, entryDate);
  return iv ? (iv[1] - iv[0]) / 60000 : null;
}
// Minutes covered by the UNION of intervals — overlapping work units are one stretch of the
// day, not two (AI-RULES worklog timing: union, never sum).
function unionMinutes(intervals) {
  const sorted = [...intervals].sort((x, y) => x[0] - y[0]);
  let total = 0;
  let cs = null;
  let ce = null;
  for (const [st, en] of sorted) {
    if (cs === null || st > ce) {
      if (cs !== null) total += ce - cs;
      cs = st;
      ce = en;
    } else if (en > ce) {
      ce = en;
    }
  }
  if (cs !== null) total += ce - cs;
  return total / 60000;
}
// Multi-line flow list: `spans: [` with items on the following lines. Join the (comment-stripped)
// lines and cut at the bracket that closes the list (outside quotes); unclosed → null.
function collectFlowList(lines) {
  const text = lines.map((l) => stripYamlComment(l)).join(" ").trim();
  let depth = 0;
  let end = -1;
  scanUnquoted(text, (c, i) => {
    if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") {
      depth--;
      if (depth === 0 && c === "]") {
        end = i;
        return true;
      }
    }
    return false;
  });
  return end > 0 ? text.slice(0, end + 1) : null;
}
function readWorklogTiming(path) {
  let txt;
  try {
    txt = readFileSync(path, "utf8").replace(/^\uFEFF/, ""); // a leading UTF-8 BOM is not content
  } catch {
    return null;
  }
  // Both delimiters must be a line that is exactly `---` (trailing spaces / CR allowed): a line like
  // `---not-a-delimiter` does not close the block, so an unclosed frontmatter yields no timing.
  const fmMatch = txt.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?(?:\n|$)/);
  if (!fmMatch) return null;
  const lines = fmMatch[1].split(/\r?\n/);
  const top = {};
  let spanLines = null;
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (!kv) continue;
    top[kv[1]] = kv[2];
    if (kv[1] === "spans") {
      spanLines = [kv[2]];
      for (let j = i + 1; j < lines.length && !/^[A-Za-z0-9_]+:/.test(lines[j]); j++) spanLines.push(lines[j]);
    }
  }
  const fileDate = (basename(path).match(/^(\d{4}-\d{2}-\d{2})/) || [])[1] || null;
  const created = unquoteYaml(stripYamlComment(top.created || ""));
  const entryDate = validIsoDate(created) ? created : validIsoDate(fileDate) ? fileDate : null;
  // spans: block list ("- start: ..." items) or a one-line flow list of {start: .., finish: ..} maps.
  // Comments are stripped OUTSIDE quotes only; clock values go through parseClock's own strip too.
  const spans = [];
  if (spanLines) {
    const head = stripYamlComment(spanLines[0]);
    if (head.startsWith("[") && head !== "[]") {
      const list = collectFlowList([head, ...spanLines.slice(1)]);
      const flow = list ? parseFlowSpans(list) : null;
      if (flow) spans.push(...flow);
    } else if (head === "") {
      let cur = null;
      let blockKeyCol = -1; // >= 0 while inside a `key: |` / `key: >` block scalar
      for (const raw of spanLines.slice(1)) {
        const indent = raw.length - raw.trimStart().length;
        if (blockKeyCol >= 0) {
          if (raw.trim() === "" || indent > blockKeyCol) continue; // block scalar content, not fields
          blockKeyCol = -1;
        }
        const m = raw.match(/^(\s*)(-\s+)?([A-Za-z_]+)\s*:\s*(.*)$/);
        if (!m) continue;
        if (/^[|>][0-9+-]*$/.test(stripYamlComment(m[4]))) blockKeyCol = m[1].length + (m[2] ? m[2].length : 0);
        m.splice(1, 1); // keep the old group numbering below: m[1] dash, m[2] key, m[3] value
        if (m[1]) {
          cur = {};
          spans.push(cur);
        }
        if (cur && (m[2] === "start" || m[2] === "finish")) cur[m[2]] = stripYamlComment(m[3]);
      }
    }
  }
  if (spans.length > 0) {
    const intervals = [];
    for (const s of spans) {
      const a = parseClock(s.start);
      const b = parseClock(s.finish);
      const iv = a && b ? clockInterval(a, b, entryDate) : null;
      if (iv) intervals.push(iv); // an unobserved/unreadable endpoint is excluded, never guessed
    }
    const counted = intervals.length;
    return { kind: "spans", spans: spans.length, counted, excluded: spans.length - counted, minutes: Math.round(unionMinutes(intervals)) };
  }
  const st = parseClock(top.started);
  if (!st) return null;
  const fin = parseClock(top.finished);
  const d = fin ? clockSpanMinutes(st, fin, entryDate) : null;
  return {
    kind: "envelope",
    started: st.text,
    finished: fin ? fin.text : null,
    minutes: d === null ? null : Math.round(d),
  };
}

// ── recent activity ─────────────────────────────────────────────────────────
function recentWorklogs(n = 6) {
  if (!DATA_DIR) return [];
  return listMd(join(DATA_DIR, "worklog"), { recursive: true })
    .sort((a, b) => basename(b).localeCompare(basename(a)))
    .slice(0, n)
    .map((p) => ({ name: basename(p), title: h1Title(p), path: relPath(p), timing: readWorklogTiming(p) }));
}
function freshness() {
  const f = { ontosIndex: null, latestSession: null };
  if (!DATA_DIR) return f;
  try {
    f.ontosIndex = statSync(join(DATA_DIR, "_indexes", "ontos.sqlite")).mtime.toISOString();
  } catch {
    /* no index */
  }
  // newest jsonl mtime under the normalized session archive (from the shared, cached archive walk)
  const newest = scanArchive().newest;
  if (newest) f.latestSession = new Date(newest).toISOString();
  return f;
}
function relPath(abs) {
  try {
    return DATA_DIR ? relative(DATA_DIR, abs).replace(/\\/g, "/") : basename(abs);
  } catch {
    return basename(abs);
  }
}
function handoffDetail(p) {
  let openSteps = 0;
  const steps = [];
  try {
    for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*(?:[-*]|\d+[.)])\s+\[\s\]\s+(.+\S)\s*$/);
      if (m) {
        openSteps++;
        if (steps.length < 3) steps.push(m[1].trim());
      }
    }
  } catch {
    /* best-effort */
  }
  const dm = basename(p).match(/(\d{4}-\d{2}-\d{2})/);
  return { name: basename(p), path: relPath(p), title: h1Title(p), openSteps, steps, date: dm ? dm[1] : "" };
}
function activeHandoffs() {
  if (!DATA_DIR) return [];
  return listMd(join(DATA_DIR, "_handoff"))
    .filter((p) => !basename(p).startsWith("_INDEX"))
    .sort((a, b) => basename(b).localeCompare(basename(a)))
    .map(handoffDetail);
}

// ── the live status payload (cheap; safe to poll) ───────────────────────────
// ── current activity (tail the live agent session transcript) ───────────────
// Claude Code and Codex use different JSONL shapes, so we normalize the newest
// project transcript into user/assistant/tool events before rendering activity.
// This is "last action" granularity (transcripts update at message/tool boundaries),
// not a live token stream. Read-only.
function transcriptsDir() {
  if (!INSTANCE_ROOT) return null;
  const enc = INSTANCE_ROOT.replace(/[:\\/]/g, "-"); // each :/\ → one dash (C:\…\my-vortex → C--…-my-vortex)
  return join(homedir(), ".claude", "projects", enc);
}
function newestTranscript() {
  const dir = transcriptsDir();
  if (!dir || !existsSync(dir)) return null;
  let best = null, bestM = 0;
  for (const e of readdirSync(dir)) {
    if (!e.endsWith(".jsonl")) continue;
    try {
      const m = statSync(join(dir, e)).mtimeMs;
      if (m > bestM) { bestM = m; best = join(dir, e); }
    } catch { /* skip */ }
  }
  return best ? { path: best, mtime: bestM } : null;
}
function codexSessionsDir() {
  return join(homedir(), ".codex", "sessions");
}
// The answer depends only on the transcript's FIRST line (session meta), which Codex never rewrites,
// so it is memoized per path (2026-12-07: re-opening every session file on every status build was
// ~0.4 s of blocking per call). Only a DEFINITE answer is memoized: a file whose first line is not
// complete yet (just created, still being written) or cannot be read answers false WITHOUT being
// remembered, so it is re-checked next time. Bounded; on overflow the map is dropped and rebuilt lazily.
const codexProjectMemo = new Map();
function codexSessionForThisProject(path) {
  if (codexProjectMemo.has(path)) return codexProjectMemo.get(path);
  const v = codexSessionForThisProjectUncached(path);
  if (v === null) return false;
  if (codexProjectMemo.size >= 20000) codexProjectMemo.clear();
  codexProjectMemo.set(path, v);
  return v;
}
// true / false when the first line is complete and parses; null when undecidable right now
function codexSessionForThisProjectUncached(path) {
  try {
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(Math.min(65536, statSync(path).size));
      const n = readSync(fd, buf, 0, buf.length, 0);
      const text = buf.subarray(0, n).toString("utf8");
      const nl = text.indexOf("\n");
      if (nl < 0) return null;   // first line not finished yet
      const o = JSON.parse(text.slice(0, nl));
      const cwd = o?.payload?.cwd;
      return !!(cwd && INSTANCE_ROOT && resolve(cwd).toLowerCase() === resolve(INSTANCE_ROOT).toLowerCase());
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}
// The walk below stats every Codex session file on this PC (hundreds; ~25 ms per status build), so WHICH file is the
// newest is reused for CODEX_NEWEST_TTL_MS; its mtime is read fresh on every call, so a running session still
// competes with the Claude transcript on its current time. A newly started Codex session is picked up that much later.
const CODEX_NEWEST_TTL_MS = 15_000;
let codexNewestCache = { at: 0, value: null };
function newestCodexTranscript() {
  const now = Date.now();
  if (now - codexNewestCache.at >= CODEX_NEWEST_TTL_MS) codexNewestCache = { at: now, value: scanNewestCodexTranscript() };
  const v = codexNewestCache.value;
  if (!v) return null;
  try { return { ...v, mtime: statSync(v.path).mtimeMs }; } catch { codexNewestCache = { at: 0, value: null }; return null; }
}
function scanNewestCodexTranscript() {
  const root = codexSessionsDir();
  if (!existsSync(root)) return null;
  let best = null, bestM = 0;
  const walk = (d) => {
    let ents;
    try {
      ents = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".jsonl")) {
        try {
          const m = statSync(p).mtimeMs;
          if (m > bestM && codexSessionForThisProject(p)) { bestM = m; best = p; }
        } catch { /* skip */ }
      }
    }
  };
  walk(root);
  return best ? { path: best, mtime: bestM, host: "codex" } : null;
}
// A HUMAN-conversation codex session (TUI), as opposed to an agent-driven headless
// `codex exec` run (cross-checks). The meta line stamps it: originator "codex-tui" /
// source "cli" = interactive; "codex_exec" / "exec" = headless. Unreadable -> false.
// Memoized per path like codexSessionForThisProject (same first-line-only answer, 2026-12-07);
// an unfinished or unreadable first line answers false without being remembered.
const codexInteractiveMemo = new Map();
function codexSessionIsInteractive(path) {
  if (codexInteractiveMemo.has(path)) return codexInteractiveMemo.get(path);
  const v = codexSessionIsInteractiveUncached(path);
  if (v === null) return false;
  if (codexInteractiveMemo.size >= 20000) codexInteractiveMemo.clear();
  codexInteractiveMemo.set(path, v);
  return v;
}
function codexSessionIsInteractiveUncached(path) {
  try {
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(Math.min(65536, statSync(path).size));
      const n = readSync(fd, buf, 0, buf.length, 0);
      const text = buf.subarray(0, n).toString("utf8");
      const nl = text.indexOf("\n");
      if (nl < 0) return null;   // first line not finished yet
      const o = JSON.parse(text.slice(0, nl));
      const src = o?.payload?.source;
      const orig = String(o?.payload?.originator || "");
      if (src === "exec" || /exec/i.test(orig)) return false;
      return src === "cli" || /tui/i.test(orig);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}
// The token card's codex source (user decision 2026-07-09): "the codex a HUMAN is
// talking to right now" — ANY folder (interactive codex usually runs in ~, not in this
// project), but interactive sessions only; agent `codex exec` runs never qualify.
// TTL-cached (Codex review): this scans the WHOLE sessions tree (not just this
// project's), and the token card is polled — without a cache the walk cost would
// scale with total codex history on every poll.
const INTERACTIVE_TX_CACHE_MS = 5000;
let interactiveTxCache = { at: 0, value: null };
function newestInteractiveCodexTranscript() {
  const now = Date.now();
  if (now - interactiveTxCache.at < INTERACTIVE_TX_CACHE_MS) return interactiveTxCache.value;
  interactiveTxCache = { at: now, value: scanNewestInteractiveCodexTranscript() };
  return interactiveTxCache.value;
}
function scanNewestInteractiveCodexTranscript() {
  const root = codexSessionsDir();
  if (!existsSync(root)) return null;
  let best = null, bestM = 0;
  const walk = (d) => {
    let ents;
    try {
      ents = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".jsonl")) {
        try {
          const m = statSync(p).mtimeMs;
          if (m > bestM && codexSessionIsInteractive(p)) { bestM = m; best = p; }
        } catch { /* skip */ }
      }
    }
  };
  walk(root);
  return best ? { path: best, mtime: bestM, host: "codex" } : null;
}
function codexTranscriptsForThisProject() {
  const root = codexSessionsDir();
  if (!existsSync(root)) return [];
  const out = [];
  const walk = (d) => {
    let ents;
    try {
      ents = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".jsonl")) {
        try {
          if (codexSessionForThisProject(p)) out.push({ path: p, mtime: statSync(p).mtimeMs, host: "codex" });
        } catch { /* skip */ }
      }
    }
  };
  walk(root);
  return out;
}
function newestTokenTranscript() {
  const claude = newestTranscript();
  const codex = newestCodexTranscript();
  if (codex && (!claude || codex.mtime >= claude.mtime)) return codex;
  return claude ? { ...claude, host: "claude-code" } : null;
}
function newestActivityTranscript() {
  return newestTokenTranscript();
}
function sessionIdFromTranscriptPath(p, host) {
  const stem = basename(p).replace(/\.jsonl$/, "");
  if (host === "codex") {
    const m = stem.match(/([0-9a-f]{4,}-[0-9a-f-]{20,})$/i);
    return m ? m[1] : stem;
  }
  return stem;
}
function tailJsonl(path, bytes = 450000) {
  let txt = "";
  try {
    const sz = statSync(path).size;
    const start = Math.max(0, sz - bytes);
    const fd = openSync(path, "r");
    try {
      const len = sz - start;
      const buf = Buffer.alloc(len);
      const n = readSync(fd, buf, 0, len, start);
      txt = buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
    const lines = txt.split("\n").filter(Boolean);
    if (start > 0 && lines.length) lines.shift(); // drop the partial first line
    return lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {
    return [];
  }
}
const ACTIVITY_WIDE_TAIL_BYTES = 4000000;
// Return a STABLE label KEY (tool.*), not a localized string — the dashboard page translates it
// per the active UI language (i18n). The raw tool name is the fallback for anything unmapped.
function toolLabel(name, input) {
  const cmd = (input && (input.command || input.cmd)) || "";
  if (name === "Bash" || name === "PowerShell" || name === "shell_command" || name === "functions.shell_command") {
    if (/codex\s+exec/.test(cmd)) return "tool.codex";
    if (/npm\s+publish/.test(cmd)) return "tool.publish";
    if (/npm\s+(i|install|audit)/.test(cmd)) return "tool.audit";
    if (/git\s+(commit|push)/.test(cmd)) return "tool.git";
    if (/verify\.mjs|--check|\btest\b/.test(cmd)) return "tool.verify";
    if (/rebuild-ontos|reindex/.test(cmd)) return "tool.reindex";
    return "tool.shell";
  }
  if (name === "Task" || name === "Agent") return "tool.subagent";
  if (name === "WebFetch" || name === "WebSearch") return "tool.web";
  if (name === "web_search_call") return "tool.web";
  if (name === "Edit" || name === "Write" || name === "MultiEdit" || name === "NotebookEdit" || name === "apply_patch") return "tool.edit";
  if (name === "Read") return "tool.read";
  if (name === "Grep" || name === "Glob") return "tool.search";
  if (name === "ToolSearch") return "tool.toolsearch";
  return name || "tool.generic";
}
function textFromParts(parts, types) {
  if (typeof parts === "string") return parts;
  if (!Array.isArray(parts)) return "";
  const allowed = new Set(types);
  return parts
    .filter((p) => p && allowed.has(p.type) && typeof p.text === "string")
    .map((p) => p.text)
    .join(" ");
}
function cleanActivityTopic(raw) {
  return String(raw || "")
    .replace(/\[현재 시각[^\]]*\]/g, "")
    .replace(/\[Image[^\]]*\]/gi, "")
    .replace(/<image\b[^>]*>/gi, "")
    .replace(/<\/image>/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}
function isRealUserTopic(raw) {
  const text = cleanActivityTopic(raw);
  if (!text) return false;
  if (/^# AGENTS\.md instructions\b/i.test(text)) return false;
  if (/^<INSTRUCTIONS>/i.test(text)) return false;
  if (/^<environment_context>/i.test(text)) return false;
  if (/^<permissions instructions>/i.test(text)) return false;
  if (/<local-command-(stdout|stderr|caveat|metadata|command)>/i.test(text)) return false;
  if (/^<task-notification>/i.test(text)) return false;
  return true;
}
function safeJsonObject(s) {
  if (!s || typeof s !== "string") return {};
  try {
    const o = JSON.parse(s);
    return o && typeof o === "object" ? o : {};
  } catch {
    return {};
  }
}
function normalizeActivityEntries(host, entries) {
  const out = [];
  for (const e of entries) {
    if (host === "codex") {
      const p = e.payload || {};
      if (e.type !== "response_item") continue;
      if (p.type === "message" && p.role === "user") {
        const text = textFromParts(p.content, ["input_text"]);
        if (isRealUserTopic(text)) out.push({ kind: "user", text: cleanActivityTopic(text) });
      } else if (p.type === "message" && p.role === "assistant") {
        const text = textFromParts(p.content, ["output_text"]);
        if (text.trim()) out.push({ kind: "assistant", text: text.trim() });
      } else if (p.type === "function_call") {
        out.push({ kind: "tool", tool: toolLabel(p.name, safeJsonObject(p.arguments)) });
      } else if (p.type === "custom_tool_call") {
        out.push({ kind: "tool", tool: toolLabel(p.name || "apply_patch", {}) });
      } else if (p.type === "web_search_call") {
        out.push({ kind: "tool", tool: toolLabel("web_search_call", {}) });
      }
      continue;
    }

    if (e.type === "user") {
      const c = e.message && e.message.content;
      if (Array.isArray(c) && c.some((p) => p && p.type === "tool_result")) continue;
      const text = textFromParts(c, ["text"]);
      if (isRealUserTopic(text)) out.push({ kind: "user", text: cleanActivityTopic(text) });
    } else if (e.type === "assistant") {
      const parts = e.message && e.message.content;
      if (!Array.isArray(parts)) continue;
      for (const p of parts) {
        if (p && p.type === "text" && typeof p.text === "string" && p.text.trim()) {
          out.push({ kind: "assistant", text: p.text.trim() });
        } else if (p && p.type === "tool_use") {
          out.push({ kind: "tool", tool: toolLabel(p.name, p.input) });
        }
      }
    }
  }
  return out;
}
function activity() {
  const t = newestActivityTranscript();
  if (!t) return { available: false };
  const host = t.host || "claude-code";
  let entries = normalizeActivityEntries(host, tailJsonl(t.path));
  // Codex turns can carry large image/tool records. If the cheap tail misses the
  // latest user turn, widen once so the topic does not go blank.
  if (!entries.some((e) => e.kind === "user")) {
    entries = normalizeActivityEntries(host, tailJsonl(t.path, ACTIVITY_WIDE_TAIL_BYTES));
  }
  // Boundary = the last GENUINE user turn (the current question). Everything we report about the
  // "current" turn must come from AFTER this index — otherwise, while the agent is still thinking,
  // we'd show the PREVIOUS answer/tools under the new question (a real bug the user caught).
  let lastUserIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].kind !== "user") continue;
    lastUserIdx = i;
    break;
  }
  // topic: cleaned text of the last user turn; fall back to earlier turns if it was image-only/empty
  let topic = "";
  for (let i = lastUserIdx; i >= 0 && !topic; i--) {
    const e = entries[i];
    if (e.kind !== "user") continue;
    if (e.text) topic = e.text;
  }
  topic = topic.slice(0, 220);
  // current-turn assistant content = entries strictly AFTER the last user turn
  let lastText = "";
  const tools = [];
  for (let i = lastUserIdx + 1; i < entries.length; i++) {
    const e = entries[i];
    if (e.kind === "assistant" && e.text) lastText = e.text;
    if (e.kind === "tool" && e.tool) tools.push(e.tool);
  }
  const recent = tools.slice(-6);
  const thinking = lastText === "" && tools.length === 0; // user asked; agent hasn't produced anything yet
  return {
    available: true,
    host,
    session: sessionIdFromTranscriptPath(t.path, host).slice(0, 8),
    ageMs: Date.now() - t.mtime,
    topic,
    thinking,
    // STABLE keys (act.* / tool.*) — the dashboard page localizes them. recent[] are already tool.* keys.
    lastAction: thinking ? "act.thinking" : recent.length ? recent[recent.length - 1] : "act.writing",
    recentTools: recent,
    lastText: lastText.slice(0, 240),
  };
}

// ── "now" slot (/api/now): what is running right now, in one shape (vortex-now/1) ──
// Two kinds of source, merged:
//  - local: this machine's AI sessions, from the per-session board files the
//    `vortex now-record` hook keeps under data/_indexes/now/sessions/;
//  - remote: JSON endpoints listed in `.agent/vortex.json → dashboard.now.sources`
//    ([{ id, label, url }]) and `dashboard.now.feeds` ([{ id, label, url, tokenEnv?, headers?, ca? }])
//    that already speak vortex-now/1 (e.g. a home-lab status service). The dashboard knows nothing
//    about what is behind them; each source carries its own fetched-at time and error so a dead feed
//    never looks healthy. A source that sends credentials (every `feeds` entry, and a `sources` entry
//    with tokenEnv / token / headers / ca) is AUTHENTICATED: https only, and fetched only under a local
//    approval of the exact request (now-feeds.mjs, now-approvals.mjs).
// Read-only apart from the approval records, which only the approve / revoke routes change.
const NOW_SCHEMA = "vortex-now/1";
// Test hook: VORTEX_DASHBOARD_TEST_NOW_TTL_MS shortens the pause between fetches (200 ms at least).
const NOW_REMOTE_TTL_MS = (() => {
  const t = Number(process.env.VORTEX_DASHBOARD_TEST_NOW_TTL_MS);
  return Number.isInteger(t) && t >= 200 && t <= 10_000 ? t : 10_000;
})();
// 5 s (was 3 s, 2026-12-07): the abort timer is wall-clock, so any synchronous work elsewhere in this
// process while a fetch is in flight eats into it. The main stall (blocking PowerShell in /api/status)
// is gone, but a margin keeps a short remaining stall from flipping healthy sources to "unreachable".
const NOW_REMOTE_TIMEOUT_MS = FEED_TIMEOUT_MS;
const NOW_REMOTE_MAX_BYTES = FEED_MAX_BYTES;
const NOW_SESSION_QUIET_MS = 30 * 60_000;   // idle session with nothing running → hidden after this
const NOW_SESSION_LOST_MS = 60 * 60_000;    // "working" but no sign of life → unknown
const NOW_SESSION_DROP_MS = 12 * 60 * 60_000;
const NOW_KEEP_FINISHED_MS = 15 * 60_000;     // same as the recorder's KEEP_FINISHED_MS
// id -> { url, at, result, lastGood }: the newest outcome of the background refresher of each remote source
const nowRemoteCache = new Map();
// id -> { src, timer, running }: one single-flight refresher per configured source
const nowRefreshers = new Map();
const nowHist = createNowHistory();
// the last APPLIED source list, in config order (null = none applied yet); reused when the config cannot be read
let nowAppliedSources = null;
let nowAppliedRejected = [];

// `sources` and `feeds` (one id namespace: an id used twice rejects every entry with it, see now-feeds.mjs).
function nowConfig() {
  try {
    const raw = readFileSync(join(INSTANCE_ROOT, ".agent", "vortex.json"), "utf8");
    return parseNowSources(JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw));
  } catch (e) {
    // no config file = no sources; any other failure (half-written file, busy) must not look like "no sources"
    // (a config that was applied once and then goes missing is a failure too: a briefly missing file must not wipe state)
    return e && e.code === "ENOENT" && nowAppliedSources === null ? { sources: [], rejected: [] } : { sources: [], rejected: [], failed: true };
  }
}

// ── approval records of authenticated sources (now-approvals.mjs) ──
// The server is the only writer while it runs: it takes the records' lock the first time it needs them and keeps
// it. If the lock is busy or the store unusable, authenticated sources are not fetched (retried every 5 s).
let nowApprovals = null;
let nowApprovalsError = null;
let nowApprovalsRetryAt = 0;
let nowListenPort = null;
// revoked in memory although the file could not be saved: stays revoked for this process even after a reload
const nowRevokedUnsaved = new Set();
// id -> Set of { abort, mark }: authenticated requests in flight per source (normally one)
const nowInflight = new Map();
// Every use re-checks on disk that the lock still holds this server's nonce (before a send, before a result is
// stored, before an answer is committed): a server that lost the lock while paused must not act on its memory.
// A lost lock drops everything fetched under approvals (requests, caches, histories) before the records are
// opened again from the file.
function nowApprovalStore() {
  if (nowApprovals && !nowApprovals.closed && nowApprovals.verify()) return { store: nowApprovals };
  if (nowApprovals) {
    nowApprovals.close();
    nowApprovals = null;
    const ids = new Set([...nowInflight.keys()]);
    for (const [id, r] of nowRefreshers) if (r.src.authed) ids.add(id);
    for (const [id, e] of nowRemoteCache) if (e && "mark" in e) ids.add(id);
    for (const id of ids) nowForgetApproved(id);
  }
  if (!INSTANCE_ROOT) return { error: "approval store unavailable" };
  if (Date.now() < nowApprovalsRetryAt) return { error: nowApprovalsError };
  const o = openApprovals(INSTANCE_ROOT, { holder: "server", port: nowListenPort || undefined });
  if (o.store) {
    nowApprovals = o.store;
    nowApprovalsError = null;
    if (o.store.recreated) console.log("[dashboard] the approval records could not be read and were started over: approve authenticated sources again (vortex dashboard feeds approve <id>)");
    return { store: o.store };
  }
  nowApprovalsError = o.error || "approval store busy";
  nowApprovalsRetryAt = Date.now() + 5_000;
  return { error: nowApprovalsError };
}
// The current approval mark of a source ("<epoch>:<counter>"), or null. Data is valid only while its mark EQUALS this.
function nowCurrentMark(id) {
  return nowMarkIn(nowApprovalStore().store, id);
}
// The mark of a source in ONE store object already obtained: a decision that needs the mark, the record and the
// fingerprint takes them all from the same store (a lost lock between two lookups cannot mix two stores).
function nowMarkIn(store, id) {
  if (!store || nowRevokedUnsaved.has(id)) return null;
  return store.mark(id);
}
// Forget everything of a source that was fetched under an approval (either address): abort its request, drop
// cache, history and publishing mark (first-receipt records stay: they only ever make deadlines earlier).
function nowForgetApproved(id) {
  const flights = nowInflight.get(id);
  // Test hook: VORTEX_DASHBOARD_TEST_KEEP_INFLIGHT=1 leaves requests running so the cache-store check is exercised.
  if (flights && process.env.VORTEX_DASHBOARD_TEST_KEEP_INFLIGHT !== "1") { for (const f of flights) f.abort(); nowInflight.delete(id); }
  nowResetSource(id);
}

// Background-task completions announced INSIDE a long turn reach the transcript as
// <task-notification> queue records long before the next Stop hook refreshes the board,
// so read them back (newest wins; only when the notice is newer than the board entry, so
// a resumed sub-agent is not marked done by its earlier notice). The transcript is read
// INCREMENTALLY — a long turn can append megabytes, and a fixed tail window would let an
// early notice scroll out of view — starting from at most the last 8 MB. Only the first
// 16 KB of each line is kept while reading: a notice record is identified by its start,
// so an arbitrarily long line costs no more memory than that.
const NOW_FIRST_READ_BYTES = 8 * 1024 * 1024;
const NOW_READ_STEP_BYTES = 1024 * 1024;
const NOW_LINE_HEAD_BYTES = 16 * 1024;
const NOW_NOTICE_KEEP_MS = 24 * 3600_000;
const NOW_NOTICE_MAX = 2000;
const nowNoticeCache = new Map(); // path -> { offset, head, headFull, skipFirst, map }
function nowNoticeFromLine(line, complete) {
  if (!line.includes("task-notification")) return null;
  let type, op, ts, content;
  if (complete) {
    // Only the harness's own queue record counts — a user or assistant message that merely
    // QUOTES a notification (as text) is a different record type and is ignored.
    let rec;
    try { rec = JSON.parse(line); } catch { return null; }
    ({ type, operation: op, timestamp: ts, content } = rec || {});
  } else {
    // a line longer than the kept head: read the record's leading fields directly. Only flat
    // string fields may sit between timestamp and content (as in the records Claude Code
    // writes), so a nested object's own "content" key can never be taken for the record's.
    const m = line.match(/^\{"type":"(queue-operation)","operation":"(enqueue)","timestamp":"([^"]{1,40})"(?:,"[A-Za-z_]{1,40}":"[^"\\]{0,200}")*,"content":"(<task-notification>[^]*)$/);
    if (!m) return null;
    [, type, op, ts, content] = m;
    content = content.replace(/\\n/g, "\n"); // JSON-escaped line breaks inside the string
  }
  if (type !== "queue-operation" || op !== "enqueue" || typeof content !== "string" || !content.startsWith("<task-notification>")) return null;
  const id = (content.match(/^<task-notification>\s*<task-id>([A-Za-z0-9_-]{1,80})<\/task-id>/) || [])[1];
  const status = (content.match(/<status>([a-z_]+)<\/status>/) || [])[1];
  const at = Date.parse(ts || "");
  return id && status && Number.isFinite(at) ? { id, status, at } : null;
}
function nowRememberNotice(map, n) {
  const prev = map.get(n.id);
  if (prev && prev.at >= n.at) return;
  map.set(n.id, { status: n.status, at: n.at });
  if (map.size <= NOW_NOTICE_MAX) return;
  // over the cap: drop anything older than a day, then the oldest notices BY TIME
  // (notices are not always read in time order, so insertion order is not enough)
  const cutoff = Date.now() - NOW_NOTICE_KEEP_MS;
  for (const [k, v] of map) if (v.at < cutoff) map.delete(k);
  if (map.size > NOW_NOTICE_MAX) {
    const byAge = [...map].sort((x, y) => x[1].at - y[1].at);
    for (const [k] of byAge.slice(0, map.size - NOW_NOTICE_MAX)) map.delete(k);
  }
}
// Open a transcript path taken from a board file for reading, only if it is a regular file.
// Non-blocking open, THEN the type check on the open descriptor: a check before the open could
// be raced by swapping the path for a FIFO with no writer, which would block the open (and with
// it the whole dashboard). Returns the descriptor or throws.
const NOW_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0);
function nowOpenRegular(path) {
  const fd = openSync(path, NOW_OPEN_FLAGS);
  try { if (fstatSync(fd).isFile()) return fd; } catch { /* fall through */ }
  try { closeSync(fd); } catch { /* closed */ }
  throw new Error("not a regular file");
}

function nowTaskNotices(path) {
  let st;
  try { st = statSync(path); } catch { return null; }
  if (!st.isFile()) return null;   // cheap early skip; the open itself re-checks (nowOpenRegular)
  let c = nowNoticeCache.get(path);
  try {
    if (!c || st.size < c.offset) {
      // first look (or the file was replaced): start near the end; skip a partial first line
      // only when the byte before the start is not a line break
      const start = Math.max(0, st.size - NOW_FIRST_READ_BYTES);
      let skipFirst = false;
      if (start > 0) {
        const one = Buffer.alloc(1);
        const fd0 = nowOpenRegular(path);
        try { readSync(fd0, one, 0, 1, start - 1); } finally { closeSync(fd0); }
        skipFirst = one[0] !== 10;
      }
      c = { offset: start, head: [], headLen: 0, headFull: false, skipFirst, map: new Map() };
      nowNoticeCache.set(path, c);
      if (nowNoticeCache.size > 32) nowNoticeCache.delete(nowNoticeCache.keys().next().value);
    }
    if (st.size === c.offset) return c.map;
    const fd = nowOpenRegular(path);
    try {
      const buf = Buffer.alloc(NOW_READ_STEP_BYTES);
      while (c.offset < st.size) {
        const got = readSync(fd, buf, 0, Math.min(st.size - c.offset, NOW_READ_STEP_BYTES), c.offset);
        if (got <= 0) break;
        c.offset += got;
        let from = 0;
        for (;;) {
          const nl = buf.indexOf(10, from);
          const end = nl === -1 || nl >= got ? got : nl;
          // keep at most NOW_LINE_HEAD_BYTES of the current line
          if (!c.headFull && end > from) {
            const room = NOW_LINE_HEAD_BYTES - c.headLen;
            const take = Math.min(room, end - from);
            c.head.push(Buffer.from(buf.subarray(from, from + take)));
            c.headLen += take;
            if (take < end - from) c.headFull = true;
          }
          if (nl === -1 || nl >= got) break;
          if (c.skipFirst) c.skipFirst = false;
          else {
            const n = nowNoticeFromLine(Buffer.concat(c.head).toString("utf8"), !c.headFull);
            if (n) nowRememberNotice(c.map, n);
          }
          c.head = []; c.headLen = 0; c.headFull = false;
          from = nl + 1;
        }
      }
    } finally { closeSync(fd); }
  } catch { /* unreadable → keep what we have */ }
  return c ? c.map : null;
}
const NOW_NOTICE_STATUS = { completed: "done", failed: "failed", killed: "stopped", stopped: "stopped", cancelled: "stopped" };

// What the end of a session's transcript says:
//  - turnEndedAt (ms, 0 = not so): the LAST conversation record is an end-of-turn record. That
//    record ("system" / "turn_duration") is written once per turn, after any Stop hook that
//    blocked and made the turn continue; a new turn starts with a "user" record.
//  - continued: a "continued-in" record comes after the last conversation record: the host
//    carried the session on under a NEW session id, and no SessionEnd ever comes for this one.
// Bookkeeping records (snapshots, queue operations, attachments, cost state) are skipped.
const NOW_TAIL_BYTES = 64 * 1024;
function nowTranscriptEnd(path) {
  const out = { turnEndedAt: 0, continued: false };
  let fd;
  try {
    // the path comes from a board file: only a regular file is read (see nowOpenRegular)
    fd = nowOpenRegular(path);
    const size = fstatSync(fd).size;
    const len = Math.min(size, NOW_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (!l || l[0] !== "{") continue;
      let e;
      try { e = JSON.parse(l); } catch { continue; }   // the cut first line of the tail, or a torn write
      if (e && e.type === "continued-in") { out.continued = true; continue; }
      if (!e || (e.type !== "user" && e.type !== "assistant" && e.type !== "system")) continue;
      if (e.type === "system" && e.subtype === "turn_duration") { out.turnEndedAt = Date.parse(e.timestamp) || 0; return out; }
      if (e.type === "system") continue;   // stop-hook summaries and the like
      return out;
    }
    return out;
  } catch { return out; }
  finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
}

// Model + reasoning effort of a worker, read from the tail of its transcript (never guessed:
// a field the transcript does not carry stays absent). Claude Code: the LAST assistant record's
// message.model and top-level effort; Codex: the LAST turn_context record's payload.model and
// payload.effort. Cached on (path, mtime, size) so the dashboard's poll does not re-read.
const NOW_MODEL_TAIL_BYTES = 512 * 1024;
const nowModelCache = new Map(); // path -> { mtimeMs, size, v }
function nowModelEffort(path, host) {
  let st;
  try { st = statSync(path); } catch { return undefined; }
  if (!st.isFile()) return undefined;
  const key = host + "|" + path;
  const hit = nowModelCache.get(key);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.v;
  let v, failed = false;
  let fd;
  try {
    fd = nowOpenRegular(path);
    const size = fstatSync(fd).size;
    const len = Math.min(size, NOW_MODEL_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (!l || l[0] !== "{") continue;
      let e;
      try { e = JSON.parse(l); } catch { continue; }   // the cut first line of the tail, or a torn write
      if (!e || typeof e !== "object") continue;
      let model, effort;
      if (host === "codex") {
        if (e.type !== "turn_context" || !e.payload || typeof e.payload !== "object") continue;
        model = nowTag(e.payload.model); effort = nowTag(e.payload.effort);
      } else {
        if (e.type !== "assistant" || !e.message || typeof e.message !== "object") continue;
        model = nowTag(e.message.model); effort = nowTag(e.effort);
        if (model === "<synthetic>" || model === "synthetic") model = undefined;
      }
      if (model || effort) { v = { model, effort }; break; }
    }
  } catch { v = undefined; failed = true; }   // a failed read is never cached
  finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
  if (failed) return undefined;
  if (nowModelCache.size >= 500) nowModelCache.clear();
  nowModelCache.set(key, { mtimeMs: st.mtimeMs, size: st.size, v });
  return v;
}
// A sub-agent's own transcript sits next to the session's: <session>/subagents/agent-<id>.jsonl
function nowSubagentModel(sessionTranscript, taskId) {
  if (typeof sessionTranscript !== "string" || !sessionTranscript.endsWith(".jsonl")) return undefined;
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(taskId)) return undefined;
  return nowModelEffort(sessionTranscript.slice(0, -6) + sep + "subagents" + sep + "agent-" + taskId + ".jsonl", "claude");
}

function localNow(nowMs) {
  const res = { id: "local", label: "", kind: "pc", state: "ok" };
  const meters = collector.meters(); // measured values only; none yet -> no meters key at all
  if (meters.length) res.meters = meters;
  // while a local AI tool uses the GPU, the GPU memory budget bar (only with a usable single GPU value);
  // split per model when an enabled local runtime reports models resident in VRAM (runtime-api.mjs)
  const aiMem = localMemory(collector.getGpu(), aiDetector.getDetected(), runtimeWatcher.getModels());
  if (aiMem) res.memory = aiMem;
  const out = { resources: [res], items: [], quiet: 0 };
  if (!INSTANCE_ROOT) return out;
  const dir = join(INSTANCE_ROOT, "data", "_indexes", "now", "sessions");
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return out; }
  for (const f of files) {
    let s;
    try { s = JSON.parse(readFileSync(join(dir, f), "utf8")); } catch { continue; }
    if (!s || typeof s.sessionId !== "string") continue;
    let live = Date.parse(s.updatedAt) || 0;
    if (typeof s.transcriptPath === "string") {
      try { live = Math.max(live, statSync(s.transcriptPath).mtimeMs); } catch { /* transcript moved/gone */ }
    }
    const age = nowMs - live;
    if (age > NOW_SESSION_DROP_MS || s.state === "ended") continue;
    const tail = typeof s.transcriptPath === "string" ? nowTranscriptEnd(s.transcriptPath) : null;
    // continued under a new session id: this session is over (its board file stays behind,
    // possibly "working" with a sub-agent "running" whose stop is reported to the new session)
    // -> hidden like an ended one. Only the transcript decides: new conversation after the record
    // (resumed under the same id) shows it again; a late hook touching the board file does not.
    if (tail && tail.continued) continue;
    const tasks = Object.values(s.tasks || {}).filter((t) => t && typeof t.id === "string");
    // read notices whenever a background task is running OR was closed as done (a snapshot may
    // have closed one whose failure notice is the real outcome)
    if (typeof s.transcriptPath === "string" && tasks.some((t) => (t.status === "running" || t.status === "done") && t.type !== "schedule" && !t.id.startsWith("tu:"))) {
      const notices = nowTaskNotices(s.transcriptPath);
      if (notices) for (const t of tasks) {
        const n = notices.get(t.id);
        const to = n && NOW_NOTICE_STATUS[n.status];
        if (!to) continue;
        if (t.status === "running" && n.at > (Date.parse(t.updatedAt) || 0)) {
          t.status = to;
          t.endedAt = new Date(n.at).toISOString();
        } else if (t.status === "done" && to !== "done" && n.at >= (Date.parse(t.lastRunningAt || t.startedAt) || Infinity)) {
          // a snapshot closed it as done after the task had already reported failing/stopping:
          // the notice is the more specific outcome (a notice older than the task's last run,
          // e.g. a resumed sub-agent's earlier failure, does not apply)
          t.status = to;
          t.endedAt = new Date(n.at).toISOString();
        }
      }
    }
    // finished entries stay 15 minutes — applied here too, since the board file is only
    // pruned when that session's next hook fires
    for (let i = tasks.length - 1; i >= 0; i--) {
      const t = tasks[i];
      if (t.status !== "running" && nowMs - (Date.parse(t.endedAt || t.updatedAt) || 0) > NOW_KEEP_FINISHED_MS) tasks.splice(i, 1);
    }
    const running = tasks.filter((t) => t.status === "running");
    // "working" on the board but the transcript's last record is the end of a turn, written
    // after the board last went working: the turn is over (e.g. a queued prompt the host
    // merged into the previous turn, so its own Stop never comes) -> show idle
    let boardWorking = s.state === "working";
    if (boardWorking && tail) {
      const ended = tail.turnEndedAt;
      const atState = s.at && typeof s.at.state === "number" ? s.at.state : 0;
      const since = atState || (typeof s.since === "string" ? Date.parse(s.since) : 0) || 0;
      if (ended && ended > since) boardWorking = false;
    }
    if (!boardWorking && running.length === 0 && age > NOW_SESSION_QUIET_MS) { out.quiet++; continue; }
    const sid = s.sessionId.slice(0, 8);
    const state = boardWorking ? (age > NOW_SESSION_LOST_MS ? "unknown" : "running") : "waiting";
    const sessId = "local:s:" + sid;
    const sessModel = typeof s.transcriptPath === "string" ? nowModelEffort(s.transcriptPath, "claude") : undefined;
    out.items.push({
      id: sessId, kind: "session", resource: "local", state,
      title: nowStr(s.topic, 90) || nowStr(s.project, 60),
      detail: [nowStr(s.project, 60), nowStr(s.cwd, 60)].filter(Boolean).join(" / "),
      owner: "Claude Code " + sid,
      model: sessModel?.model, effort: sessModel?.effort,
      startedAt: nowIso(s.since), updatedAt: new Date(live).toISOString(),
    });
    for (const t of tasks) {
      const st = NOW_ITEM_STATES.has(t.status) ? t.status : "unknown";
      const sub = t.type === "subagent" ? nowSubagentModel(s.transcriptPath, t.id) : undefined;
      out.items.push({
        id: "local:t:" + nowStr(t.id, 60), parent: sessId, resource: "local",
        kind: ["subagent", "shell", "review", "schedule"].includes(t.type) ? t.type : "other",
        state: st === "running" && state === "unknown" ? "unknown" : st,
        title: nowStr(t.title, 90),
        model: sub?.model, effort: sub?.effort,
        startedAt: nowIso(t.startedAt), endedAt: nowIso(t.endedAt), updatedAt: nowIso(t.updatedAt),
      });
    }
  }
  return out;
}

// ── remote documents: origins, time rules and publishing marks (now-normalize.mjs) ──
// id -> first-receipt memo (now-normalize.mjs seenSample): the "first received" half of each sample's effective
// observation time. Every received document records into it, kept or not, and nothing but time empties it (not a
// reset, a revocation, a re-pointed source or an origin missing from a document), so a sample received again can
// never get a later deadline.
const nowSeen = new Map();
// id -> { id, counter }: the newest publishing mark (`publishEpoch`) taken from a source
const nowPublish = new Map();
// The LAN address of a feed gets this long to prove its identity (TLS against the feed's CA) before the
// outside address is used instead.
const NOW_LAN_PROBE_MS = 1000;
function nowSeenOf(id) {
  let m = nowSeen.get(id);
  if (!m) { m = new Map(); nowSeen.set(id, m); }
  return m;
}
// What this server keeps of a source's documents: cache, history, publishing mark (the first-receipt memo stays).
function nowResetSource(id) {
  nowRemoteCache.delete(id);
  nowHist.drop(id);
  nowPublish.delete(id);
}

// The error shown for a source is one of a few FIXED phrases, never the raw exception text:
// runtime messages can quote request data (an invalid header value carries the token itself).
class NowSourceError extends Error {}
function nowSourceErrorText(e) {
  if (e instanceof NowSourceError) return e.message; // our own fixed phrases below
  if (e?.name === "AbortError") return "timeout";
  if (e instanceof SyntaxError) return "invalid JSON";
  if (e instanceof TypeError && /header/i.test(String(e.message))) return "invalid token header";
  return "unreachable";
}

// A fetched body → the result of a good read. Normalize FIRST: a document that cannot be read must fail the
// source, not show it healthy. A `withdrawn` document carries no data whatever it contains.
function nowAcceptDoc(text, src, receivedMs, meta, seen) {
  const doc = JSON.parse(text);
  if (doc?.schema !== NOW_SCHEMA) throw new NowSourceError("not " + NOW_SCHEMA);
  if (doc.publishEpoch !== undefined && !parsePublishEpoch(doc.publishEpoch)) throw new NowSourceError("invalid document");
  let body;
  try { body = normalizeNowDoc(doc, src.id, { receivedMs, seen }); } catch { throw new NowSourceError("invalid document"); }
  const out = { ...meta, ok: true, generatedAt: nowIso(doc.generatedAt), origins: body.withdrawn ? [] : body.origins };
  if (body.publishEpoch !== undefined) out.publishEpoch = body.publishEpoch;
  if (body.withdrawn) return { meta: { ...out, withdrawn: true }, resources: [], items: [], notices: [] };
  return { meta: out, resources: body.resources, items: body.items, notices: body.notices };
}

// What of a cached result may be shown at `nowMs`: values of origins that are no longer live are removed (the
// resource identity stays, marked), and the source carries its origins and earliest deadline (`expiresAt`).
function nowLiveResult(result, nowMs) {
  const m = result.meta;
  if (!Array.isArray(m.origins)) return result;
  const body = expireNowBody({ resources: result.resources, items: result.items, notices: result.notices, origins: m.origins }, nowMs);
  const meta = { ...m, origins: body.origins, stale: !m.ok || body.origins.some((o) => o.lapse && o.lapse !== "unpublished") };
  const exp = earliestExpiry(body.origins);
  if (exp) meta.expiresAt = exp; else delete meta.expiresAt;
  return { ...result, meta, resources: body.resources, items: body.items, notices: body.notices };
}

// One fetch of a source WITHOUT credentials, run by that source's background refresher (never by a
// request). Credentialed sources go through fetchAuthedSource below. `hit` is the previous cache entry,
// used only for the last good picture.
async function fetchNowSource(src, hit) {
  const nowMs = Date.now();
  const meta = { id: src.id, label: nowStr(src.label, 40) || src.id, kind: "remote", ok: false, fetchedAt: new Date(nowMs).toISOString() };
  let result;
  try {
    const headers = { accept: "application/json" };
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), NOW_REMOTE_TIMEOUT_MS);
    let res, text;
    try {
      res = await fetch(src.url, { headers, signal: ctl.signal, redirect: "error" });
      if (!res.ok) { try { await res.body?.cancel(); } catch { /* closed */ } throw new NowSourceError("HTTP " + res.status); }
      const len = Number(res.headers.get("content-length") || 0);
      if (len > NOW_REMOTE_MAX_BYTES) { try { await res.body?.cancel(); } catch { /* closed */ } throw new NowSourceError("too large"); }
      // Count DECODED bytes while streaming and stop at the limit — a missing or lying
      // Content-Length (chunked, compressed) must not make us buffer the whole body.
      const chunks = [];
      let got = 0;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got += value.byteLength;
        if (got > NOW_REMOTE_MAX_BYTES) { try { await reader.cancel(); } catch { /* closed */ } throw new NowSourceError("too large"); }
        chunks.push(value);
      }
      text = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
    } finally { clearTimeout(timer); }
    result = nowAcceptDoc(text, src, Date.now(), meta, nowSeenOf(src.id));
  } catch (e) {
    meta.error = nowSourceErrorText(e);
    // keep the last good picture (its values still expire on their own deadlines) instead of an empty slot —
    // but only one fetched from THIS url (an edited source must not keep showing the old address's data)
    const same = hit && hit.url === src.url;
    const prev = !same ? null : hit.result?.meta?.ok ? hit.result : (hit.lastGood || null);
    result = prev
      ? { ...prev, meta: { ...prev.meta, ok: false, stale: true, error: meta.error, fetchedAt: meta.fetchedAt } }
      : { meta, resources: [], items: [], notices: [] };
  }
  const lastGood = result.meta.ok ? result : hit && hit.url === src.url ? hit.lastGood : undefined;
  return { url: src.url, at: nowMs, result, lastGood };
}

// One fetch of an AUTHENTICATED source. Before anything is sent: the configuration is re-read (unreadable →
// nothing is sent), the entry still exists, the approval store is ours, TLS verification is not switched off,
// and ONE request snapshot is built and its fingerprint compared with the approval; that same snapshot object
// is what goes out (check 1 of 3: the mark is taken here, in the same synchronous step as the send). A refused
// fetch carries `mark: null` and no data, so nothing fetched earlier stays on screen under a refusal.
// The returned entry carries the mark it was fetched under; the refresher stores it only while that mark is
// still the current one (check 2), and /api/now shows it only while it still is (check 3).
//
// A `feeds` entry with a `lan` address: that address is tried first, with its own approval. A TLS-only
// connection (no request, no credential) must prove the server's identity against the LAN entry's CA within
// NOW_LAN_PROBE_MS; only then is everything re-checked and the LAN request sent. Otherwise the outside address
// is used, with its own credentials and approval. Each address is approved separately (record "<id>:lan").
async function fetchAuthedSource(src, hit) {
  const nowMs = Date.now();
  const meta = { id: src.id, label: nowStr(src.label, 40) || src.id, kind: "remote", auth: true, ok: false, fetchedAt: new Date(nowMs).toISOString() };
  const refuse = (error) => {
    const rec = nowApprovals && !nowApprovals.closed ? nowApprovals.record(src.id) : null;
    return { url: src.url, at: nowMs, mark: null, result: { meta: { ...meta, error, approval: null, ...(rec?.state === "revoked" ? { revoked: true } : {}) }, resources: [], items: [], notices: [] } };
  };
  // Everything that decides one send of `route`, read again now → { snap, mark, key } | { error, fatal? }
  const plan = (route) => {
    const cfg = nowConfig();
    if (cfg.failed) return { error: "config unreadable", fatal: true };
    const cur = cfg.sources.find((s) => s.id === src.id);
    if (!cur || !cur.authed || cur.url !== src.url) return { error: "not configured", fatal: true };
    if (tlsVerificationDisabled()) return { error: "TLS verification disabled", fatal: true };
    const entry = route === "lan" ? routeEntry(cur, "lan") : cur;
    if (!entry) return { error: "no LAN address", none: true };
    // one store object for the whole decision (mark, record, fingerprint), taken once
    const g = nowApprovalStore();
    if (!g.store) return { error: g.error, fatal: true };
    const store = g.store;
    const key = recordKey(src.id, route);
    const mark = nowMarkIn(store, key);
    // an address without an approval opens no file: its CA path is checked, the file is read only once approved
    const snap = buildSnapshot(entry, { instanceRoot: INSTANCE_ROOT, skipCa: !mark });
    if (snap.error) return { error: snap.error };
    if (!mark) return { error: store.record(key)?.state === "revoked" ? "revoked" : "not approved" };
    if (store.record(key).fp !== store.fingerprint(canonicalSnapshot(snap))) return { error: "changed since approval" };
    return { snap, mark, key };
  };
  const lan = plan("lan");
  if (lan.fatal) return refuse(lan.error);
  // why the LAN address was not used (a fixed phrase), shown with the source: a misconfigured LAN address must
  // not hide behind a working outside one
  let lanError = lan.none ? undefined : lan.error;
  if (lan.snap) {
    const probe = await probeTls(lan.snap, NOW_LAN_PROBE_MS);
    if (probe.ok) {
      // the probe awaited: decide again, and send only the exact request whose server was just checked
      const again = plan("lan");
      if (again.fatal) return refuse(again.error);
      if (again.snap && again.mark === lan.mark && canonicalSnapshot(again.snap) === canonicalSnapshot(lan.snap)) return nowSendAuthed(src, hit, meta, again, "lan");
      lanError = again.error || "changed since approval";
    } else lanError = probe.error;
  }
  const out = plan("outside");
  if (!out.snap) { const r = refuse(out.error); if (lanError) r.result.meta.lanError = lanError; return r; }
  return nowSendAuthed(src, hit, lanError ? { ...meta, lanError } : meta, out, "outside");
}
// The send itself (synchronously after the plan was checked) and the result entry.
async function nowSendAuthed(src, hit, meta0, { snap, mark, key }, route) {
  const nowMs = Date.now();
  const meta = { ...meta0, approval: mark, route };
  const call = sendSnapshot(snap, { timeoutMs: NOW_REMOTE_TIMEOUT_MS, maxBytes: NOW_REMOTE_MAX_BYTES });
  const flight = { abort: call.abort, mark };
  if (!nowInflight.has(src.id)) nowInflight.set(src.id, new Set());
  nowInflight.get(src.id).add(flight);
  let result;
  try {
    result = nowAcceptDoc(await call.promise, src, Date.now(), meta, nowSeenOf(src.id));
  } catch (e) {
    meta.error = e instanceof SyntaxError ? "invalid JSON" : e instanceof NowSourceError ? e.message : feedErrorText(e);
    // the last good picture is kept (marked stale) only when it was fetched from this url under THIS approval
    // ... and never for a request this server cut itself (a forget dropped that picture on purpose)
    const same = hit && hit.url === src.url && hit.mark === mark && meta.error !== "aborted";
    const prev = !same ? null : hit.result?.meta?.ok ? hit.result : (hit.lastGood || null);
    if (prev) {
      // the picture is old, the reasons are this fetch's own (a LAN failure of an earlier fetch is not repeated)
      const m = { ...prev.meta, ok: false, stale: true, error: meta.error, fetchedAt: meta.fetchedAt, approval: mark, route };
      if (meta.lanError) m.lanError = meta.lanError; else delete m.lanError;
      result = { ...prev, meta: m };
    } else result = { meta, resources: [], items: [], notices: [] };
  } finally {
    const set = nowInflight.get(src.id);
    if (set) { set.delete(flight); if (!set.size) nowInflight.delete(src.id); }
  }
  // a request this server cut itself (a forget) passes on no earlier picture either
  const sameApproval = hit && hit.url === src.url && hit.mark === mark && meta.error !== "aborted";
  return {
    url: src.url, mark, key, at: nowMs,
    result,
    lastGood: result.meta.ok ? result : sameApproval ? hit.lastGood : undefined,
  };
}

// Publishing marks (`publishEpoch`): a new publisher run (another id) voids everything kept from the previous
// one; within one run, an answer whose counter is below one already taken is dropped (→ false); a `withdrawn`
// answer clears the source's data and history at once. Answers of one source arrive in request order (one
// request at a time), so no list of retired ids is needed.
function nowPublishGate(id, entry) {
  const m = entry.result.meta;
  if (!m.ok) return true;
  const p = parsePublishEpoch(m.publishEpoch);
  if (p) {
    const last = nowPublish.get(id);
    if (last && last.id === p.id && p.counter < last.counter) return false;
    if (last && last.id !== p.id) { nowRemoteCache.delete(id); nowHist.drop(id); }
    nowPublish.set(id, p);
  }
  if (m.withdrawn) { entry.lastGood = undefined; nowHist.drop(id); }
  return true;
}

// Where a source points: its url, its LAN url (feeds) and whether it is authenticated. A change starts it over.
function nowSameTarget(a, b) {
  const lan = (s) => (s.lan && typeof s.lan === "object" && typeof s.lan.url === "string" ? s.lan.url : "");
  return a.url === b.url && !!a.authed === !!b.authed && lan(a) === lan(b);
}

// Background refresh: each configured source gets its own loop (fetch, record, wait, repeat), so a
// slow or hung source delays nobody and /api/now never waits for a fetch.
function nowRefreshLoop(id) {
  const r = nowRefreshers.get(id);
  if (!r || r.running) return;
  r.running = true;
  const src = r.src;
  (src.authed ? fetchAuthedSource : fetchNowSource)(src, nowRemoteCache.get(id)).then((entry) => {
    if (nowRefreshers.get(id) !== r || !nowSameTarget(r.src, src)) return; // removed or re-pointed meanwhile
    if (src.authed) {
      // check 2: a result fetched under an approval mark that is no longer the current one is dropped
      if (entry.mark !== null && entry.mark !== nowCurrentMark(entry.key)) return;
      if (entry.mark === null) { nowRemoteCache.set(id, entry); nowHist.drop(id); return; } // refused: nothing to show or record
    }
    if (!nowPublishGate(id, entry)) return;
    nowRemoteCache.set(id, entry);
    const t = Date.now();
    const live = nowLiveResult(entry.result, t);
    // only live values remain in `live`: an origin that lapsed loses its lines, the others keep recording
    nowHist.observeRemote(id, t, { ...live.meta, stale: !live.meta.ok }, live.resources);
  }).catch(() => { /* the fetchers handle their own errors */ }).finally(() => {
    r.running = false;
    if (nowRefreshers.get(id) !== r) return;
    // an approval made while this fetch ran asks for the next one right away
    const wait = r.kick ? 0 : NOW_REMOTE_TTL_MS;
    r.kick = false;
    r.timer = setTimeout(() => nowRefreshLoop(id), wait);
    if (r.timer.unref) r.timer.unref();
  });
}
// Fetch a source now (after an approval) instead of waiting for its next turn.
function nowKickRefresher(id) {
  const r = nowRefreshers.get(id);
  if (!r) return;
  if (r.running) { r.kick = true; return; }
  clearTimeout(r.timer);
  nowRefreshLoop(id);
}
// Make the running refreshers match the configuration: start new ones, restart a re-pointed one,
// stop and forget removed ones (their cache and history go with them).
function syncNowRefreshers(sources) {
  nowAppliedSources = sources;
  const ids = new Set(sources.map((s) => s.id));
  for (const [id, r] of [...nowRefreshers]) {
    const s = sources.find((x) => x.id === id);
    if (s && nowSameTarget(s, r.src)) { r.src = s; continue; } // other fields (headers, label) apply from the next fetch
    clearTimeout(r.timer);
    nowRefreshers.delete(id);
    nowResetSource(id); // a re-pointed source starts over; a removed one is pruned below anyway
  }
  for (const id of [...nowRemoteCache.keys()]) if (!ids.has(id)) nowResetSource(id);
  for (const id of [...nowPublish.keys()]) if (!ids.has(id)) nowResetSource(id);
  // memos of sources no longer configured stay while they hold records that still matter (time empties them)
  for (const [id, m] of [...nowSeen]) { if (ids.has(id)) continue; pruneSeen(m, Date.now()); if (!m.size) nowSeen.delete(id); }
  nowHist.prune(ids);
  for (const s of sources) {
    if (nowRefreshers.has(s.id)) continue;
    nowRefreshers.set(s.id, { src: s, timer: null, running: false });
    nowRefreshLoop(s.id);
  }
}
// What a request sees of a source: only the cache, with the values that are still live. Before its first
// report: a fixed "no report yet" error (same shape as a failed source).
function readNowSource(src, nowMs) {
  const e = nowRemoteCache.get(src.id);
  if (!e || e.url !== src.url) {
    return { meta: { id: src.id, label: nowStr(src.label, 40) || src.id, kind: "remote", ok: false, fetchedAt: new Date(nowMs).toISOString(), error: "no report yet" }, resources: [], items: [], notices: [] };
  }
  return nowLiveResult(e.result, nowMs);
}
// An authenticated source as a request sees it: the approval decides first; cached data is shown only when it
// was fetched under the CURRENT approval mark of the address it came from (equality, never order).
function readAuthedSource(src, nowMs, suspended) {
  const base = { id: src.id, label: nowStr(src.label, 40) || src.id, kind: "remote", auth: true, ok: false, fetchedAt: new Date(nowMs).toISOString() };
  const empty = (error, extra = {}) => ({ meta: { ...base, error, approval: null, ...extra }, resources: [], items: [], notices: [] });
  if (suspended) return empty(suspended);
  const e = nowRemoteCache.get(src.id);
  // a refusal found while fetching that does not depend on the approval (bad url, missing variable, TLS switched
  // off) explains more than "not approved" and needs no approval store
  const APPROVAL_REASONS = /^(not approved|revoked|changed since approval|approval store (busy|unavailable))$/;
  if (e && e.url === src.url && e.mark === null && !APPROVAL_REASONS.test(e.result.meta.error || "")) return { ...e.result, meta: { ...e.result.meta, approval: null } };
  const g = nowApprovalStore();
  if (!g.store) return empty(g.error);
  const lanKey = recordKey(src.id, "lan");
  const anyMark = nowMarkIn(g.store, src.id) || nowMarkIn(g.store, lanKey);
  if (!anyMark) {
    const revoked = [src.id, lanKey].some((k) => g.store.record(k)?.state === "revoked" || nowRevokedUnsaved.has(k));
    return empty(revoked ? "revoked" : "not approved", revoked ? { revoked: true } : {});
  }
  if (!e || e.url !== src.url) return empty("no report yet", { approval: anyMark });
  if (e.mark === null) return { ...e.result, meta: { ...e.result.meta, approval: anyMark } }; // refused by the last fetch, no data
  if (e.mark !== nowMarkIn(g.store, e.key)) return empty("no report yet", { approval: anyMark });
  return nowLiveResult(e.result, nowMs);
}
// Check 3, right before an /api/now response is committed: any authenticated source whose approval mark changed
// since the document was built loses all its data in this response.
function commitNowDoc(doc) {
  // the store is taken only when an approved authenticated source needs it (a dashboard without one opens no
  // approval file), and then once for the whole answer (no store: nothing authenticated is shown)
  let store;
  for (const meta of doc.sources) {
    if (!meta.auth || !meta.approval) continue;
    if (store === undefined) store = nowApprovalStore().store || null;
    // the address the data came from decides; a source without data yet may carry either address's mark
    const keys = meta.route ? [recordKey(meta.id, meta.route)] : [recordKey(meta.id, "outside"), recordKey(meta.id, "lan")];
    if (keys.some((k) => nowMarkIn(store, k) === meta.approval)) continue;
    const pre = meta.id + ":";
    doc.resources = doc.resources.filter((r) => !String(r.id).startsWith(pre));
    doc.items = doc.items.filter((it) => !String(it.id).startsWith(pre));
    doc.notices = doc.notices.filter((n) => n.source !== meta.id);
    for (const k of ["generatedAt", "stale", "origins", "expiresAt", "publishEpoch", "withdrawn", "route", "lanError"]) delete meta[k];
    Object.assign(meta, { ok: false, error: "revoked", approval: null, revoked: true, approvals: [nowMarkIn(store, meta.id) || "", nowMarkIn(store, recordKey(meta.id, "lan")) || ""].join("|") });
  }
  return doc;
}

// The knowledge-graph extraction batch started from the /extraction page runs in its own process and is not a
// Claude session, so no hook records it: it is read from its run marker (the same read the /extraction page uses)
// and shown as a "This PC" item (now-extract.mjs). Without the ontos add-on there is nothing to show.
const nowExtract = createExtractTracker();
async function localExtraction(nowMs) {
  let run = null, markerPresent = false;
  const om = DATA_DIR ? await getOntosModule() : null;
  const en = om && om.enrich;
  if (en && typeof en.readExtractionRun === "function") {
    try { run = en.readExtractionRun(DATA_DIR) || null; } catch { run = null; }
    if (!run) {
      // still on disk but not live: the runner did not end cleanly (it removes the marker when the batch ends)
      try { markerPresent = existsSync(typeof en.extractionRunPath === "function" ? en.extractionRunPath(DATA_DIR) : join(DATA_DIR, "_indexes", "ontos-extract-run.json")); } catch { markerPresent = false; }
    }
  }
  return nowExtract.items(run, nowMs, { markerPresent });
}

async function buildNow() {
  const nowMs = Date.now();
  const local = localNow(nowMs);
  const extraction = await localExtraction(nowMs);
  const doc = {
    schema: NOW_SCHEMA,
    generatedAt: new Date(nowMs).toISOString(),
    sources: [{ id: "local", label: "", kind: "local", ok: true, fetchedAt: new Date(nowMs).toISOString(), quietSessions: local.quiet }],
    resources: [...local.resources],
    items: [...local.items, ...extraction],
    notices: [],
  };
  const cfg = nowConfig();
  // A config that could not be read is not "no sources": sources WITHOUT credentials keep the last applied list,
  // order, caches and histories; authenticated sources send nothing new and show nothing until it reads again.
  const cfgSources = cfg.failed ? (nowAppliedSources || []).map((s) => nowRefreshers.get(s.id)?.src || s) : cfg.sources;
  if (!cfg.failed) { syncNowRefreshers(cfgSources); nowAppliedRejected = cfg.rejected; }
  const remote = cfgSources.map((s) => (s.authed ? readAuthedSource(s, nowMs, cfg.failed ? "config unreadable" : null) : readNowSource(s, nowMs)));
  // both current approval marks of an authenticated source (outside and LAN): the page compares these, so moving
  // between the two addresses is not mistaken for an approval change
  cfgSources.forEach((s, i) => {
    if (s.authed && nowApprovals && !nowApprovals.closed) remote[i] = { ...remote[i], meta: { ...remote[i].meta, approvals: [nowMarkIn(nowApprovals, s.id) || "", nowMarkIn(nowApprovals, recordKey(s.id, "lan")) || ""].join("|") } };
  });
  for (const r of remote) {
    doc.sources.push(r.meta);
    doc.items.push(...r.items);
    doc.notices.push(...r.notices);
  }
  // ids used twice across `sources` and `feeds`: every entry with that id is refused (shown once, no data)
  for (const r of nowAppliedRejected) doc.sources.push({ id: r.id, label: r.id, kind: "remote", ok: false, fetchedAt: new Date(nowMs).toISOString(), error: r.error });
  // meter history (`hist`): this PC first, then sources in config order; copies, the cache is not touched
  const groups = nowHist.decorate([{ id: "local", resources: local.resources }, ...remote.map((r, i) => ({ id: cfgSources[i].id, resources: r.resources }))]);
  doc.resources = groups.flatMap((g) => g.resources);
  return doc;
}

// ── background workers (vector index worker + ontology extraction) ──────────
// Two DIFFERENT shapes (verified against the framework source):
//  • Vector/recall index worker = a REAL detached process, guarded by a lock file at
//    data/_indexes/.vectorize.lock (format "<pid>-<hrtime>"; stale if >6h OR owner PID dead).
//    So we can say "running / idle / dead-lock" for real.
//  • Ontology extraction = agent-mediated WITHIN a session (NOT a standing daemon). There is no
//    durable worker lock, but we can still probe SHORT-LIVED ingest/scan processes + the ontos DB
//    write heartbeat to distinguish "actively moving / waiting for an agent / likely stalled".
const VECTORIZE_LOCK_TTL_MS = 6 * 60 * 60 * 1000; // mirrors base acquireVectorizeLock
const EXTRACTION_RECENT_WRITE_MS = 2 * 60 * 1000;
const EXTRACTION_STALL_MS = 10 * 60 * 1000;
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!e && e.code === "EPERM"; // EPERM = exists but not ours; ESRCH = gone
  }
}
function readVectorizeWorker() {
  const out = { lockPresent: false, running: false, pid: null, ageMs: null, ttlExpired: false, ownerDead: false };
  if (!DATA_DIR) return out;
  const lockPath = join(DATA_DIR, "_indexes", ".vectorize.lock");
  if (!existsSync(lockPath)) return out;
  out.lockPresent = true;
  try {
    const pid = parseInt(readFileSync(lockPath, "utf8").trim().split("-")[0], 10);
    out.pid = Number.isFinite(pid) ? pid : null;
    out.ageMs = Date.now() - statSync(lockPath).mtimeMs;
    out.ttlExpired = out.ageMs >= VECTORIZE_LOCK_TTL_MS;
    out.ownerDead = !pidAlive(out.pid);
    out.running = !out.ttlExpired && !out.ownerDead;
  } catch {
    /* best-effort */
  }
  return out;
}
const EXTRACTION_PROCESS_CACHE_MS = 2000;
let extractionProcessCache = { at: 0, value: null };
function liveExtractionProcesses() {
  const now = Date.now();
  if (extractionProcessCache.value && now - extractionProcessCache.at < EXTRACTION_PROCESS_CACHE_MS) {
    return { ...extractionProcessCache.value, pids: [...(extractionProcessCache.value.pids || [])], kinds: [...(extractionProcessCache.value.kinds || [])], agentHosts: [...(extractionProcessCache.value.agentHosts || [])] };
  }
  const counts = liveAgentProcessCounts();
  const agentHosts = Object.keys(counts).filter((h) => (counts[h] || 0) > 0);
  const value = { running: false, pids: [], kinds: [], agentHosts };
  if (process.platform === "win32") {
    const out = psOutput(
      "$p=Get-CimInstance Win32_Process | Where-Object { " +
        "($_.Name -ieq 'node.exe' -or $_.Name -ieq 'npm.exe') -and " +
        "($_.CommandLine -match 'enrich-conversation|enrich-ontos|vortex catch-up') " +
      "}; " +
      "$p | ForEach-Object { " +
        "$kind = if($_.CommandLine -match 'enrich-conversation'){ 'enrich-conversation' } " +
                "elseif($_.CommandLine -match 'vortex catch-up'){ 'vortex catch-up' } " +
                "else { 'enrich-ontos' }; " +
        "Write-Output ($_.ProcessId.ToString() + '|' + $kind) }"
    );
    for (const line of String(out || "").split(/\r?\n/).filter(Boolean)) {
      const [pidStr, kind] = line.split("|");
      const pid = parseInt(pidStr, 10);
      if (Number.isFinite(pid)) value.pids.push(pid);
      if (kind) value.kinds.push(kind);
    }
    value.running = value.pids.length > 0;
    value.kinds = [...new Set(value.kinds)];
  }
  extractionProcessCache = { at: now, value };
  return { ...value, pids: [...value.pids], kinds: [...value.kinds], agentHosts: [...value.agentHosts] };
}
// Ontos autopilot = a standing pwsh supervisor loop (.codex/ontos-autopilot.ps1) that drains the
// extraction backlog every N minutes. It is NOT node/npm, so liveExtractionProcesses() never sees it.
// Source of truth = the .codex/ontos-autopilot.pid file THIS instance's autopilot writes. We anchor on
// that exact PID (never a "first pwsh that mentions ontos-autopilot" — that could bind to another
// instance or a reused PID) and, on Windows, confirm the live process really IS our pwsh autopilot
// (right name + ontos-autopilot in its CommandLine) before trusting it / reading its -Interval/-Host/-Model.
const AUTOPILOT_PROCESS_CACHE_MS = 2000;
let autopilotProcessCache = { at: 0, pid: null, value: undefined };
// Probe ONE pid on Windows and classify it relative to THIS instance's autopilot. Returns:
//   { ours:true, intervalMinutes, host, model } — confirmed: pwsh + ontos-autopilot under THIS instance root
//   { ours:false }                              — a process is there but it is NOT our autopilot (PID reused)
//   null                                        — no/empty output (process gone, or the probe itself failed)
// Anchoring on the instance's own script path is what stops a *different* instance's autopilot (which would
// also be pwsh+ontos-autopilot) from misbinding when it happens to reuse this pid. Targeted -Filter, not a walk.
function autopilotProcByPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const now = Date.now();
  if (autopilotProcessCache.value !== undefined && autopilotProcessCache.pid === pid && now - autopilotProcessCache.at < AUTOPILOT_PROCESS_CACHE_MS) {
    return autopilotProcessCache.value;
  }
  let value = null;
  if (process.platform === "win32") {
    const out = psOutput(
      `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; ` +
      "if($p){ Write-Output ($p.Name + '|' + $p.CommandLine) }"
    );
    const line = String(out || "").split(/\r?\n/).filter(Boolean)[0];
    if (line) {
      const bar = line.indexOf("|");
      const name = line.slice(0, bar).trim();
      const cmd = line.slice(bar + 1);
      const scriptPath = join(INSTANCE_ROOT, ".codex", "ontos-autopilot.ps1").toLowerCase();
      const ours = /^(pwsh|powershell)\.exe$/i.test(name) && /ontos-autopilot/i.test(cmd) && cmd.toLowerCase().includes(scriptPath);
      if (ours) {
        const interval = (cmd.match(/-IntervalMinutes\s+(\d+)/i) || [])[1];
        value = {
          ours: true,
          intervalMinutes: interval ? Number(interval) : null,
          host: (cmd.match(/-HostName\s+(\S+)/i) || [])[1] || null,
          model: (cmd.match(/-Model\s+(\S+)/i) || [])[1] || null,
        };
      } else {
        value = { ours: false }; // some process holds this pid, but it isn't our autopilot
      }
    }
    // no line → value stays null (process gone, or probe failed — caller falls back to pidAlive)
  }
  autopilotProcessCache = { at: now, pid, value };
  return value;
}
function readAutopilot() {
  const out = { present: false, running: false, pid: null, ageMs: null, intervalMinutes: null, host: null, model: null, pidFileStale: false };
  if (!INSTANCE_ROOT) return out;
  const pidPath = join(INSTANCE_ROOT, ".codex", "ontos-autopilot.pid");
  if (!existsSync(pidPath)) return out; // not configured → caller renders nothing
  let filePid = null;
  try {
    filePid = parseInt(readFileSync(pidPath, "utf8").trim().split(/\s+/)[0], 10);
    out.ageMs = Date.now() - statSync(pidPath).mtimeMs;
  } catch {
    /* best-effort */
  }
  if (!Number.isInteger(filePid) || filePid <= 0) return out; // empty/corrupt pid file → treat as not configured
  out.present = true;
  out.pid = filePid;
  // pidAlive() is the source of truth for "running" on every platform (incl. Windows) — it never depends on
  // a PowerShell probe succeeding, so a slow/failed CIM call can't flip a live autopilot to "stale".
  if (!pidAlive(filePid)) {
    out.pidFileStale = true; // pid no longer exists → genuinely stale/crashed
    return out;
  }
  out.running = true;
  if (process.platform === "win32") {
    const proc = autopilotProcByPid(filePid);
    if (proc && proc.ours === false) {
      // pid is alive but a DIFFERENT process now holds it (reused) — not our autopilot
      out.running = false;
      out.pidFileStale = true;
    } else if (proc && proc.ours) {
      out.intervalMinutes = proc.intervalMinutes;
      out.host = proc.host;
      out.model = proc.model;
    }
    // proc === null → probe inconclusive; trust pidAlive (running=true), just without metadata
  }
  return out;
}
async function readWorkers(sessions) {
  const total = (sessions && sessions.total) || 0;
  const byHost = (sessions && sessions.byHost) || {};
  const idToHost = (sessions && sessions.idToHost) || {};
  const mtimeIso = (file) => {
    try {
      return statSync(join(DATA_DIR, "_indexes", file)).mtime.toISOString();
    } catch {
      return null;
    }
  };
  const workers = {
    autopilot: readAutopilot(),
    vectorize: readVectorizeWorker(),
    // "indexed" = sessions that actually have vectors (searchable by /recall), NOT the new-style
    // completion-marker count (session_index_state) — most sessions were indexed before that marker
    // existed, so the marker count badly understates real coverage. session_chunks is the truth.
    index: { available: false, indexed: 0, total, indexable: total, empty: 0, live: 0, pending: 0, orphans: 0, markers: 0, lastUpdate: null },
    extraction: {
      available: false, extracted: 0, completed: 0, scanned: 0, scanOnly: 0, total, pending: 0, legacyPending: 0, chunkFailed: 0,
      relProposed: 0, relConfirmed: 0, objProposed: 0, objConfirmed: 0, lastExtract: null,
      lastTouched: null, lastTouchedAgeMs: null, state: "none", activePids: [], activeKinds: [], agentHosts: [],
      liveWorkers: 0, workerPids: [], perHost: [],
    },
  };
  if (!DATA_DIR) return workers;
  const D = await getDatabase();
  if (!D) return workers;
  const withDb = (file, fn) => {
    const p = join(DATA_DIR, "_indexes", file);
    if (!existsSync(p)) return;
    let conn;
    try {
      conn = new D(p, { readonly: true, fileMustExist: true });
      const n = (sql) => {
        try {
          return conn.prepare(sql).get()?.n ?? 0;
        } catch {
          return 0;
        }
      };
      const val = (sql, col) => {
        try {
          return conn.prepare(sql).get()?.[col] ?? null;
        } catch {
          return null;
        }
      };
      const all = (sql) => {
        try {
          return conn.prepare(sql).all();
        } catch {
          return [];
        }
      };
      fn(n, val, all);
    } catch {
      /* db locked / unreadable */
    } finally {
      try {
        conn?.close();
      } catch {
        /* ignore */
      }
    }
  };
  // memory.sqlite → vector index progress. indexed = vectorized sessions that STILL have a current
  // normalized transcript file (the INTERSECTION with idToHost), NOT the raw DISTINCT session_id count.
  // Stale sessions whose transcript was pruned/renamed linger in session_chunks; counting them raw
  // pushed the numerator past the denominator (e.g. 186/176). Intersect + clamp so indexed ≤ total.
  withDb("memory.sqlite", (n, val, all) => {
    const known = new Set(Object.keys(idToHost));
    const vecIds = all("SELECT DISTINCT session_id FROM session_chunks").map((r) => r.session_id);
    const vecSet = new Set(vecIds);
    const present = vecIds.filter((id) => known.has(id)).length;
    workers.index.indexed = Math.min(present, total);
    workers.index.orphans = Math.max(0, vecIds.length - present); // vectorized but no current transcript file
    workers.index.markers = n("SELECT COUNT(*) n FROM session_index_state"); // new-style completion stamps (info)
    // "empty" = sessions the indexer VISITED and found nothing embeddable (expected 0 chunks) that still have
    // no vectors — e.g. trivial probe/ping sessions ("Reply with exactly: ok"). They can NEVER produce chunks,
    // so counting them as pending showed a phantom backlog that never clears. Exclude from the denominator:
    // progress is measured against sessions that actually have content (indexable = total − empty).
    const emptyIds = all("SELECT session_id FROM session_index_state WHERE expected = 0").map((r) => r.session_id);
    const emptySet = new Set(emptyIds);
    workers.index.empty = emptyIds.filter((id) => known.has(id) && !vecSet.has(id)).length;
    // Exclude the CURRENT live session from the count. Its transcript is still open, so the indexer
    // cannot vectorize it yet (it only indexes CLOSED sessions), yet the mid-session archive tick has
    // already written its normalized file — so it would otherwise sit as a permanent phantom "+1
    // unindexed" every time you glance mid-conversation. Drop it from the denominator the same way empty
    // sessions are dropped, but ONLY when it is genuinely the unindexed live one (known · not vectorized
    // · not empty), so a REAL backlog (other unindexed sessions) still shows. liveId = the newest live
    // agent transcript for this instance (Claude Code or Codex).
    const liveTs = [
      newestTranscript() ? { ...newestTranscript(), host: "claude-code" } : null,
      ...codexTranscriptsForThisProject(),
    ].filter(Boolean);
    // "live" must mean ACTIVELY OPEN, not merely newest. A live session's transcript is appended every
    // turn, so require a recent mtime. Without this we would hide a genuine backlog — a just-closed-but-
    // unindexed session, or the newest of many stranded sessions if the indexer died — because those are
    // NOT being written and so fall outside the window (Codex 2026-06-28: "newest" ≠ "live"). The 15-min
    // window matches the archive-tick cadence; a session idle longer simply reappears as 1 pending (honest).
    const LIVE_RECENT_MS = 15 * 60 * 1e3;
    const liveIds = new Set();
    for (const liveT of liveTs) {
      const liveAgeMs = Date.now() - liveT.mtime;
      const liveFresh = liveAgeMs >= 0 && liveAgeMs < LIVE_RECENT_MS; // >=0 guards clock skew
      const liveId = sessionIdFromTranscriptPath(liveT.path, liveT.host);
      if (liveFresh && liveId && known.has(liveId) && !vecSet.has(liveId) && !emptySet.has(liveId)) liveIds.add(liveId);
    }
    workers.index.live = liveIds.size;
    workers.index.indexable = Math.max(0, total - workers.index.empty - workers.index.live);
    workers.index.available = true;
    workers.index.pending = Math.max(0, workers.index.indexable - workers.index.indexed);
  });
  workers.index.lastUpdate = mtimeIso("memory.sqlite"); // ≈ when the worker last wrote the index (run end)
  // ontos.sqlite → extraction watermark + proposal counts
  workers.extraction.lastTouched = mtimeIso("ontos.sqlite"); // actual sqlite write heartbeat (scan/ingest/confirm)
  withDb("ontos.sqlite", (n, val, all) => {
    const completedRows = n("SELECT COUNT(*) n FROM conversation_extraction_state WHERE extracted_at IS NOT NULL");
    const stateRows = all("SELECT transcript_id, extracted_at FROM conversation_extraction_state");
    workers.extraction.completed = completedRows;
    workers.extraction.extracted = completedRows; // keep legacy field name aligned to true completion
    workers.extraction.scanned = stateRows.length;
    workers.extraction.scanOnly = Math.max(0, workers.extraction.scanned - workers.extraction.completed);
    workers.extraction.lastExtract = val("SELECT MAX(extracted_at) m FROM conversation_extraction_state", "m"); // date-granularity
    // per-host: distinguish truly completed transcripts from scan-only watermarks.
    const completedByHost = {};
    const scanOnlyByHost = {};
    for (const r of stateRows) {
      const h = idToHost[r.transcript_id] || "?";
      if (r.extracted_at) completedByHost[h] = (completedByHost[h] || 0) + 1;
      else scanOnlyByHost[h] = (scanOnlyByHost[h] || 0) + 1;
    }
    const legacyTotal = byHost["?"] || 0;
    const legacyCompleted = completedByHost["?"] || 0;
    workers.extraction.legacyPending = Math.max(0, legacyTotal - legacyCompleted);
    workers.extraction.perHost = Object.keys(byHost)
      .filter((h) => h !== "?")
      .sort()
      .map((h) => {
        const completed = completedByHost[h] || 0;
        const scanOnly = scanOnlyByHost[h] || 0;
        return { host: h, extracted: completed, completed, scanOnly, total: byHost[h], pending: Math.max(0, byHost[h] - completed) };
      });
    workers.extraction.chunkFailed = n("SELECT COUNT(*) n FROM conversation_chunk_state WHERE status LIKE 'failed%'");
    workers.extraction.relProposed = n("SELECT COUNT(*) n FROM relation_proposals WHERE confirmed IS NULL AND rejected_at IS NULL");
    workers.extraction.relConfirmed = n("SELECT COUNT(*) n FROM relation_proposals WHERE confirmed IS NOT NULL");
    workers.extraction.objProposed = n("SELECT COUNT(*) n FROM object_proposals WHERE confirmed IS NULL AND rejected_at IS NULL");
    workers.extraction.objConfirmed = n("SELECT COUNT(*) n FROM object_proposals WHERE confirmed IS NOT NULL");
    workers.extraction.available = true;
    workers.extraction.pending = Math.max(0, total - workers.extraction.completed);
  });
  if (workers.extraction.lastTouched) {
    const t = Date.parse(workers.extraction.lastTouched);
    workers.extraction.lastTouchedAgeMs = Number.isFinite(t) ? Math.max(0, Date.now() - t) : null;
  }
  // Tiered extraction (2026-07-06 decision): split the card into the three tiers —
  // conversation mining (the per-host counters above), worklog mining (its own ledger,
  // enrichment_state via ontos's enrichmentStatus — hash-aware, same math as the session
  // report), and curated extraction (no progress concept: rebuilt whole each run, so it
  // shows RESULTS + last index write). Plus the advisory live-run marker.
  workers.extraction.worklog = null;
  workers.extraction.curated = null;
  workers.extraction.run = null;
  try {
    const om = await getOntosModule();
    if (om && DATA_DIR) {
      const dbp = join(DATA_DIR, "_indexes", "ontos.sqlite");
      if (om.sqlite && om.enrich && typeof om.enrich.enrichmentStatus === "function" && existsSync(dbp)) {
        const st = new om.sqlite.OntosStore(dbp);
        try {
          const es = om.enrich.enrichmentStatus(st, DATA_DIR, { categories: ["worklog"] });
          const w = es?.categories?.worklog;
          if (w && typeof w.total === "number") {
            workers.extraction.worklog = { total: w.total, mined: w.enriched, pending: w.pending };
          }
          const c = st.counts();
          workers.extraction.curated = { objects: c.objects, relations: c.relations, indexMtime: mtimeIso("ontos.sqlite") };
        } finally {
          st.close();
        }
      }
      if (om.enrich && typeof om.enrich.readExtractionRun === "function") {
        workers.extraction.run = om.enrich.readExtractionRun(DATA_DIR) || null;
      }
    }
  } catch {
    /* older ontos / probe failure — the tier split simply doesn't render */
  }
  const xp = liveExtractionProcesses();
  workers.extraction.activePids = xp.pids;
  workers.extraction.activeKinds = xp.kinds;
  workers.extraction.agentHosts = xp.agentHosts;
  workers.extraction.workerPids = liveExtractionWorkerPids();
  workers.extraction.liveWorkers = workers.extraction.workerPids.length;
  // State is intentionally just TWO values (user decision 2026-06-26): running (구동) / idle (유휴).
  // The old recent/waiting/stalled/done gradations — which drove an amber LED — were dropped as noise:
  // the card now answers only "is an extraction worker actively processing right now, or not". Running =
  // a live extraction/agent process, OR a standing autopilot loop that still has backlog left to drain
  // (a live runner with pending work is draining even between DB writes). Everything else is idle. The
  // detail text still reports the last DB-write age, so "when did it last do something" is not lost.
  if (!workers.extraction.available) {
    workers.extraction.state = "none";
  } else if (xp.running || (workers.autopilot && workers.autopilot.running && workers.extraction.pending > 0)) {
    workers.extraction.state = "running";
  } else {
    workers.extraction.state = "idle";
  }
  return workers;
}

// Small bounded POST-body reader (the extraction run route takes its targets as JSON).
function readRequestBody(req, maxBytes) {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) { rejectBody(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rejectBody);
  });
}

// ── extraction detail items (the /extraction page's data) ───────────────────
// Local-time YYYY-MM-DD (worklog file dates are local wall-clock days, not UTC).
function localIsoDate(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
// Quiet period after the last edit before a past-day worklog counts as finished.
// `.agent/vortex.json` → dashboard.worklogWritingWindowMinutes (default 60).
function worklogWritingWindowMs() {
  let minutes = 60;
  try {
    const cfg = JSON.parse(readFileSync(join(INSTANCE_ROOT, ".agent", "vortex.json"), "utf8"));
    const v = Number(cfg?.dashboard?.worklogWritingWindowMinutes);
    if (Number.isFinite(v) && v >= 0) minutes = v;
  } catch { /* no config → default */ }
  return minutes * 60 * 1000;
}

// Extraction sync (ontos.sync.enabled === true): this read-only view shows the LAST projection and
// its time (design §15.6); it triggers a background reconcile (rebuild-ontos runs the full
// reconcile in sync mode) at most once per minute while the page polls. Actions keep going through
// the CLIs (the runner → enrich-* --emit/--ingest), which reconcile + recheck on their own.
const SYNC_RECONCILE_MIN_INTERVAL_MS = 60_000;
let syncReconcileAt = 0;
let syncReconcileRunning = false;
function maybeBackgroundSyncReconcile() {
  const now = Date.now();
  if (syncReconcileRunning || now - syncReconcileAt < SYNC_RECONCILE_MIN_INTERVAL_MS) return false;
  const root = DATA_DIR ? resolve(DATA_DIR, "..") : null;
  const script = root ? join(root, "node_modules", "@vortex-os", "ontos", "scripts", "rebuild-ontos.mjs") : null;
  if (!script || !existsSync(script)) return false;
  syncReconcileAt = now;
  syncReconcileRunning = true;
  execFile(process.execPath, [script, "--data-dir", DATA_DIR], { timeout: 120000, windowsHide: true }, () => {
    syncReconcileRunning = false;
  });
  return true;
}

// Per-item extracted/pending status for BOTH minable kinds. Worklog rows are
// hash-aware when the installed ontos ships the helpers (same math as the session
// report); conversation rows are id-level (extracted_at stamp), matching the
// worker-panel counters. Read-only; a missing add-on returns available:false.
async function extractionItems() {
  const out = { available: false, reason: null, indexMissing: false, running: null, worklog: [], conversation: [] };
  if (!DATA_DIR) {
    out.reason = "no-data-dir";
    return out;
  }
  const om = await getOntosModule();
  if (!om) {
    out.reason = "ontos-missing"; // base without the add-on — the page renders an install notice
    return out;
  }
  out.available = true;
  try {
    if (om.enrich && typeof om.enrich.readExtractionRun === "function") {
      out.running = om.enrich.readExtractionRun(DATA_DIR) || null;
    }
  } catch {
    /* treated as not running */
  }
  const dbp = join(DATA_DIR, "_indexes", "ontos.sqlite");
  if (!existsSync(dbp) || !om.sqlite) {
    out.indexMissing = true; // add-on installed but no index yet — softer notice than "no add-on"
    return out;
  }
  // Extraction sync: read the last projection, show its time, refresh it in the background.
  let syncOn = false;
  try {
    syncOn = typeof om.syncEnabledFromConfig === "function" && om.syncEnabledFromConfig(DATA_DIR) === true;
  } catch {
    syncOn = false;
  }
  if (syncOn) {
    out.sync = { enabled: true, projectedAt: null, reconcileTriggered: maybeBackgroundSyncReconcile() };
    try {
      const st0 = new om.sqlite.OntosStore(dbp);
      try {
        out.sync.projectedAt = typeof st0.getSyncProjectedAt === "function" ? st0.getSyncProjectedAt() : null;
      } finally {
        st0.close();
      }
    } catch {
      /* projection time unreadable — shown as unknown */
    }
  }
  // worklog rows
  try {
    if (om.enrich && typeof om.enrich.listEnrichableRecords === "function") {
      const st = new om.sqlite.OntosStore(dbp);
      try {
        const parse = om.__frontmatter?.parseFrontmatter;
        const stamped = new Set(st.allEnrichmentPaths().map((p) => resolve(p)));
        const today = localIsoDate(new Date());
        const windowMs = worklogWritingWindowMs();
        for (const { path } of om.enrich.listEnrichableRecords(DATA_DIR, ["worklog"])) {
          let extracted = false;
          let date = null;
          let writing = false;
          try {
            if (syncOn && parse && typeof om.sync?.recordInputHashFor === "function") {
              // Sync mode: done = the projection's watermark for THIS input (recordInputHash),
              // or a still-valid legacy 16-hex watermark (§7 step 7).
              const { frontmatter, body } = parse(readFileSync(path, "utf8"));
              const stamp = st.getExtractionHash(path);
              const rec = { path, category: "worklog", frontmatter, body };
              extracted = stamp != null && (stamp === om.sync.recordInputHashFor(rec) || stamp === om.enrich.extractionHash(rec));
              date = typeof om.enrich.recordDate === "function" ? om.enrich.recordDate(path, frontmatter) : null;
            } else if (parse && typeof om.enrich.needsEnrichment === "function") {
              const { frontmatter, body } = parse(readFileSync(path, "utf8"));
              extracted = !om.enrich.needsEnrichment(st, { path, category: "worklog", frontmatter, body });
              date = typeof om.enrich.recordDate === "function" ? om.enrich.recordDate(path, frontmatter) : null;
            } else {
              extracted = stamped.has(resolve(path)); // id-level fallback (older ontos)
              date = typeof om.enrich.recordDate === "function" ? om.enrich.recordDate(path, {}) : null;
            }
          } catch {
            /* unreadable file — keep as pending */
          }
          // "작성 중" = a pending worklog that is probably still growing: today's entry (every
          // session's `vortex log` appends to it all day), or one modified within the window
          // (a midnight-crossing session keeps writing to YESTERDAY's file). Any append changes
          // the content hash and sends an extracted record back to pending, so mining it now
          // is usually wasted. Manual per-row extraction still works.
          if (!extracted) {
            let ageMs = Infinity;
            try { ageMs = Date.now() - statSync(path).mtimeMs; } catch { /* keep Infinity */ }
            writing = date === today || (ageMs >= 0 && ageMs < windowMs);
          }
          out.worklog.push({ rel: relative(DATA_DIR, path).replace(/\\/g, "/"), date, extracted, writing });
        }
      } finally {
        st.close();
      }
    }
  } catch {
    /* worklog list unavailable — tab renders empty */
  }
  // conversation rows
  try {
    const st = new om.sqlite.OntosStore(dbp);
    try {
      const done = new Set(typeof st.extractedTranscriptIds === "function" ? st.extractedTranscriptIds() : []);
      const root = join(DATA_DIR, "_session-archive", "normalized");
      const walk = (dir) => {
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          const p = join(dir, e.name);
          if (e.isDirectory()) walk(p);
          else if (e.isFile() && e.name.endsWith(".jsonl")) {
            const id = e.name.slice(0, -".jsonl".length);
            out.conversation.push({
              rel: relative(DATA_DIR, p).replace(/\\/g, "/"),
              id,
              host: basename(dirname(p)),
              extracted: done.has(id),
            });
          }
        }
      };
      walk(root);
    } finally {
      st.close();
    }
  } catch {
    /* conversation list unavailable — tab renders empty */
  }
  out.worklog.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || a.rel.localeCompare(b.rel));
  out.conversation.sort((a, b) => b.rel.localeCompare(a.rel)); // path carries YYYY/MM — newest first
  return out;
}

// Close the spawn→first-marker race: right after launching a runner, report busy until
// its marker appears (or 8s passes — a runner that failed to start must not wedge the UI).
let extractionSpawnAt = 0;

// ── add-on notice page — a missing add-on reads as "install to unlock", never as an error ──
function addonNoticeHtml(title, msgHtml) {
  return `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${htmlEscape(title)}</title>
<style>body{margin:0;background:#0f1115;color:#e6e9ef;font:15px/1.7 "Segoe UI","Malgun Gothic",system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh}
.card{max-width:560px;margin:24px;background:#171a21;border:1px solid #2a2f3a;border-radius:12px;padding:26px 30px}
h1{font-size:18px;margin:0 0 12px}code{background:#1e2330;border-radius:4px;padding:1px 6px}
a{color:#7aa2f7}</style></head><body><div class="card"><h1>🧩 ${htmlEscape(title)}</h1><p>${msgHtml}</p><p><a href="/">← 대시보드로</a></p></div></body></html>`;
}

// ── /extraction — the extraction detail page (tabs · per-item buttons · polling) ──
function extractionPageHtml() {
  // Self-contained page in the dashboard's dark idiom. All data comes from
  // /api/extraction/items (polled every 4s while a run is live, 15s otherwise);
  // runs go through POST /api/extraction/run with the dashboard header.
  return `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>지식그래프 추출 상세</title>
<style>
  :root{--bg:#0f1115;--card:#171a21;--line:#2a2f3a;--ink:#e6e9ef;--mut:#9aa3b2;--ok:#39d98a;--warn:#e8b65a;--acc:#7aa2f7}
  *{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 "Segoe UI","Malgun Gothic",system-ui,sans-serif}
  header{padding:14px 20px;border-bottom:1px solid var(--line);background:var(--card);display:flex;align-items:center;gap:14px;flex-wrap:wrap}
  h1{font-size:18px;margin:0}
  header a{color:var(--acc);text-decoration:none;font-size:13px}
  #runbar{padding:10px 20px;border-bottom:1px solid var(--line);font-size:13.5px;display:none;background:#1a2030}
  #runbar .sp{display:inline-block;width:11px;height:11px;border:2px solid var(--acc);border-top-color:transparent;border-radius:50%;animation:spin 1s linear infinite;vertical-align:-1px;margin-right:7px}
  @keyframes spin{to{transform:rotate(360deg)}}
  nav{display:flex;gap:2px;padding:12px 20px 0}
  nav button{background:var(--card);border:1px solid var(--line);border-bottom:none;color:var(--mut);padding:8px 16px;border-radius:8px 8px 0 0;cursor:pointer;font:inherit;font-size:13.5px}
  nav button.on{color:var(--ink);background:#1e2330;font-weight:600}
  main{padding:0 20px 40px}
  .panel{background:#131720;border:1px solid var(--line);border-radius:0 10px 10px 10px;padding:14px 16px}
  .bar{display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap;font-size:13px;color:var(--mut)}
  .bar button{background:var(--acc);border:none;color:#0b0d12;font:inherit;font-size:13px;font-weight:600;border-radius:7px;padding:6px 13px;cursor:pointer}
  .bar button:disabled{opacity:.35;cursor:default}
  .bar label{cursor:pointer}
  .provider{display:flex;align-items:center;gap:7px;margin-right:3px}
  .provider .seg{display:flex;border:1px solid var(--line);border-radius:6px;overflow:hidden}
  .provider .seg button{background:#171c26;color:var(--mut);border:0;border-right:1px solid var(--line);border-radius:0;padding:5px 10px;font-weight:400}
  .provider .seg button:last-child{border-right:0}
  .provider .seg button.on{background:#26334e;color:var(--ink);font-weight:600}
  table{width:100%;border-collapse:collapse;font-size:13.5px}
  td{padding:6px 8px;border-bottom:1px solid #1e232e;vertical-align:middle}
  td.path{word-break:break-all;color:var(--ink)}
  td.st{white-space:nowrap;width:110px}
  td.ck{width:30px}td.act{width:90px;text-align:right}
  .pill{display:inline-block;border-radius:20px;padding:1px 9px;font-size:12px}
  .pill.done{background:rgba(57,217,138,.13);color:var(--ok)}
  .pill.pend{background:rgba(232,182,90,.13);color:var(--warn)}
  .pill.busy{background:rgba(122,162,247,.15);color:var(--acc)}
  .pill.live{background:rgba(154,163,178,.14);color:var(--mut)}
  td .go{background:#232b3d;border:1px solid #33405c;color:var(--acc);font:inherit;font-size:12px;border-radius:6px;padding:3px 11px;cursor:pointer}
  td .go:disabled{opacity:.3;cursor:default}
  .muted{color:var(--mut)}
  .note{font-size:12.5px;color:var(--mut);margin:10px 2px}
  .warnbar{background:rgba(232,182,90,.1);border:1px solid rgba(232,182,90,.35);color:var(--warn);border-radius:8px;padding:8px 12px;margin:0 0 10px;font-size:12.5px;display:none}
  .gate{background:rgba(122,162,247,.08);border:1px solid rgba(122,162,247,.35);color:var(--ink);border-radius:8px;padding:14px 16px;margin:0 0 10px;font-size:13.5px;line-height:1.8;display:none}
  .gate code{background:#1e2330;border-radius:4px;padding:1px 6px}
</style></head><body>
<header><h1>지식그래프 추출 상세</h1><a href="/">← 대시보드</a><span class="muted" id="sum" style="font-size:12.5px"></span></header>
<div id="runbar"><span class="sp"></span><span id="runtxt"></span></div>
<nav>
  <button id="tabW" class="on">워크로그 마이닝</button>
  <button id="tabC">대화 마이닝 (normalized)</button>
</nav>
<main><div class="panel">
  <div class="gate" id="gate"></div>
  <div class="warnbar" id="costwarn">⚠️ 대화 마이닝은 <b>토큰을 많이 씁니다</b> — 대화 원문을 약 6,000자 조각으로 나눠 조각마다 LLM을 1회씩 호출합니다. 긴 대화 1건이 수십 회 호출이 될 수 있고, 세션이 이어져 내용이 바뀐 대화는 처음부터 다시 추출됩니다. 꼭 필요한 대화만 골라 돌리는 것을 권장합니다.</div>
  <div class="bar">
    <div class="provider" id="provider"><span>추출 엔진</span><span class="seg"><button id="useCodex" type="button">Codex 경제형 자동</button><button id="useClaude" type="button">Claude 경제형 자동</button></span></div>
    <button id="runSel" disabled>선택 항목 추출</button>
    <label><input type="checkbox" id="selAll"> 미추출 전체선택</label>
    <span id="cnt"></span>
  </div>
  <table><tbody id="rows"></tbody></table>
  <div class="note" id="note"></div>
</div></main>
<script>
(function(){
  var kind = "worklog";          // current tab
  var data = null;               // last /api/extraction/items payload
  var launched = {};             // rel -> true for rows THIS page sent to the runner
  var worklogBackend = localStorage.getItem("vortex.extraction.worklogBackend") === "claude" ? "claude" : "codex";
  var prevLive = { worklog: {}, conversation: {} };  // rel -> last seen 작성 중 state (transition detection)
  var sel = { worklog: {}, conversation: {} };  // per-tab rel -> true — selection SURVIVES re-renders
                                 // (the poll rebuilds the rows every 4-15s, which used to wipe every
                                 // checkbox mid-scroll) and never leaks across tabs
  var timer = null;
  function esc(s){return String(s).replace(/[&<>"]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]})}
  function running(){ return !!(data && data.running); }
  function rows(){ return data ? (kind === "worklog" ? data.worklog : data.conversation) : []; }
  function render(){
    var list = rows();
    var busy = running();
    // ontos 애드온 없음 / 색인 없음 — 오류가 아니라 "애드온 종속 기능" 안내로 보여준다.
    var gate = document.getElementById("gate");
    var noAddon = !!(data && !data.available);
    if (noAddon) {
      gate.innerHTML = '<b>이 기능은 지식그래프(ontos) 애드온이 설치되어 있어야 동작합니다.</b><br>'
        + '워크로그·대화 마이닝과 지식 그래프는 <code>@vortex-os/ontos</code> 애드온 기능입니다. '
        + '인스턴스 폴더에서 <code>npm i @vortex-os/ontos</code>를 실행해 설치한 뒤 이 페이지를 새로고침해 주세요.';
      gate.style.display = "block";
    } else if (data && data.indexMissing) {
      gate.innerHTML = '<b>ontos 색인이 아직 없습니다.</b><br>'
        + '에이전트 세션을 한 번 시작하면 자동으로 만들어지고, 직접 만들려면 인스턴스 폴더에서 <code>npx rebuild-ontos</code>를 실행하면 됩니다.';
      gate.style.display = "block";
    } else {
      gate.style.display = "none";
    }
    document.querySelector(".bar").style.display = noAddon ? "none" : "flex";
    document.querySelector("table").style.display = noAddon ? "none" : "";
    document.getElementById("note").style.display = noAddon ? "none" : "";
    document.getElementById("tabW").className = kind === "worklog" ? "on" : "";
    document.getElementById("tabC").className = kind === "conversation" ? "on" : "";
    document.getElementById("provider").style.display = kind === "worklog" ? "flex" : "none";
    document.getElementById("useCodex").className = worklogBackend === "codex" ? "on" : "";
    document.getElementById("useClaude").className = worklogBackend === "claude" ? "on" : "";
    document.getElementById("useCodex").disabled = busy;
    document.getElementById("useClaude").disabled = busy;
    var rb = document.getElementById("runbar");
    if (busy) {
      var r = data.running;
      var prog = (typeof r.done === "number" && typeof r.total === "number") ? (r.done + "/" + r.total) : "";
      var engine = r.backend && r.model ? " · " + r.backend + "/" + r.model : "";
      document.getElementById("runtxt").textContent = "추출 진행 중 — " + (r.kind === "worklog" ? "워크로그" : r.kind === "conversation" ? "대화" : r.kind) + " " + prog + engine + " · 완료되면 목록이 자동 갱신됩니다 (다른 추출 버튼은 잠금)";
      rb.style.display = "block";
    } else { rb.style.display = "none"; if (Object.keys(launched).length && data) launched = {}; }
    var html = "";
    var pendCount = 0, doneCount = 0, liveCount = 0;
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      if (it.extracted) doneCount++; else if (it.writing) liveCount++; else pendCount++;
      if (it.extracted && sel[kind][it.rel]) delete sel[kind][it.rel];   // done → drop from selection
      // pending → 작성 중 while selected (another session appended) → drop it, so a stale pick
      // is not submitted; a MANUAL re-check afterwards sticks (prev is then already true).
      if (it.writing && prevLive[kind][it.rel] === false) delete sel[kind][it.rel];
      prevLive[kind][it.rel] = !!it.writing;
      var st = it.extracted ? '<span class="pill done">추출됨</span>'
             : (busy && launched[it.rel]) ? '<span class="pill busy">추출중..</span>'
             : it.writing ? '<span class="pill live" title="아직 내용이 늘어나는 중인 기록입니다(오늘 날짜이거나 최근에 수정됨). 지금 추출해도 내용이 바뀌면 다시 미추출로 돌아갑니다.">작성 중</span>'
             : '<span class="pill pend">미추출</span>';
      var meta = kind === "worklog" ? (it.date || "") : (it.host || "");
      // "작성 중" rows keep their checkbox/button (manual extraction still allowed) but are
      // excluded from 미추출 전체선택 via the extra "live" class.
      html += '<tr><td class="ck">' + (it.extracted ? "" : '<input type="checkbox" class="pick' + (it.writing ? " live" : "") + '" data-rel="' + esc(it.rel) + '"' + (sel[kind][it.rel] ? " checked" : "") + (busy ? " disabled" : "") + '>') + '</td>'
            + '<td class="path">' + esc(it.rel) + (meta ? ' <span class="muted">· ' + esc(meta) + '</span>' : "") + '</td>'
            + '<td class="st">' + st + '</td>'
            + '<td class="act">' + (it.extracted ? "" : '<button class="go" data-rel="' + esc(it.rel) + '"' + (busy ? " disabled" : "") + '>추출</button>') + '</td></tr>';
    }
    document.getElementById("rows").innerHTML = html || '<tr><td class="muted">항목 없음</td></tr>';
    document.getElementById("cnt").textContent = "미추출 " + pendCount + (liveCount ? " · 작성 중 " + liveCount : "") + " · 추출됨 " + doneCount;
    document.getElementById("costwarn").style.display = (kind === "conversation" && !noAddon) ? "block" : "none";
    document.getElementById("sum").textContent = noAddon ? "ontos 애드온 필요" : (data && data.indexMissing ? "색인 없음"
      : (data && data.sync ? "동기화 투영 기준 " + (data.sync.projectedAt ? String(data.sync.projectedAt).replace("T", " ").slice(0, 16) + " UTC" : "(아직 없음)") : ""));
    document.getElementById("note").textContent = kind === "worklog"
      ? "워크로그 마이닝: 요약 기록만 LLM으로 분석 — 대화 마이닝의 약 1/20 비용. 결과는 후보(candidate) 지식으로 쌓여 바로 조심스럽게 활용되고, 사용자가 맞다고 하면 확정됩니다. 순차 처리라 한 건당 1분 안팎 걸립니다. '작성 중'은 오늘 날짜이거나 최근 수정된 기록으로, 내용이 더 붙으면 다시 미추출로 돌아가므로 전체선택에서 뺍니다(개별 추출은 가능)."
      : "대화 마이닝: 대화 원문을 청크로 나눠 LLM 분석 — 고비용. 버튼 클릭이 곧 명시적 1회 옵트인입니다(대화 마이닝은 기본으로 꺼져 있으며, 이 버튼은 고른 대화만 한 번 실행합니다). 결과는 후보 지식으로 쌓입니다.";
    wire();
  }
  function wire(){
    var picks = document.querySelectorAll(".pick");
    var btn = document.getElementById("runSel");
    function refresh(){
      var n = 0; for (var k in sel[kind]) if (sel[kind][k]) n++;
      btn.disabled = running() || n === 0;
      // sequential runner ≈ 1 item/min — show a rough duration once the batch gets big
      var engine = kind === "worklog" ? (worklogBackend === "codex" ? "Codex 경제형으로 " : "Claude 경제형으로 ") : "";
      btn.textContent = n > 0 ? engine + "선택 " + n + "개 추출" + (n > 30 ? " (약 " + n + "분 소요)" : "") : "선택 항목 추출";
    }
    for (var i = 0; i < picks.length; i++) picks[i].onchange = function(e){
      var rel = e.target.getAttribute("data-rel");
      if (e.target.checked) sel[kind][rel] = true; else delete sel[kind][rel];
      refresh();
    };
    document.getElementById("selAll").onchange = function(e){
      // operate on the CURRENT tab's pending rows (all rows are rendered — no pagination);
      // "작성 중" rows are skipped — they would just flip back to pending on the next append
      for (var i = 0; i < picks.length; i++) {
        if (e.target.checked && picks[i].classList.contains("live")) continue;   // un-check clears everything
        var rel = picks[i].getAttribute("data-rel");
        picks[i].checked = e.target.checked;
        if (e.target.checked) sel[kind][rel] = true; else delete sel[kind][rel];
      }
      refresh();
    };
    btn.onclick = function(){
      var rels = []; for (var k in sel[kind]) if (sel[kind][k]) rels.push(k);
      run(rels);
    };
    var gos = document.querySelectorAll(".go");
    for (var i = 0; i < gos.length; i++) gos[i].onclick = function(){ run([this.getAttribute("data-rel")]); };
    refresh();
  }
  function run(rels){
    if (!rels.length || running()) return;
    // conversation mining is the token-heavy path — make the cost explicit at the click.
    // NB: this whole page is a server-side TEMPLATE LITERAL — any backslash escape meant
    // for the BROWSER needs a doubled backslash here (and even comments pass through this
    // string), or the served script dies with a SyntaxError.
    if (kind === "conversation" && !confirm(
      "대화 마이닝 " + rels.length + "건을 시작합니다.\\n\\n" +
      "대화 원문을 약 6,000자 조각으로 나눠 조각마다 LLM을 1회씩 호출하는 고비용 작업입니다 — 긴 대화 1건이 수십 회 호출이 될 수 있습니다.\\n\\n진행할까요?")) return;
    for (var i = 0; i < rels.length; i++) { launched[rels[i]] = true; delete sel[kind][rels[i]]; }
    document.getElementById("selAll").checked = false;
    // targets go in the POST BODY (JSON): a full backlog of long Korean paths overflows a URL query
    fetch("/api/extraction/run", {
      method: "POST",
      headers: { "x-vortex-dashboard": "1", "content-type": "application/json" },
      body: JSON.stringify({ kind: kind, targets: rels, backend: kind === "worklog" ? worklogBackend : undefined })
    }).then(function(r){ return r.json(); }).then(function(j){
      if (!j.started) { alert(j.error || "실행 실패"); launched = {}; }
      // optimistic busy: fake a running state until the first real poll sees the marker
      if (j.started && data) data.running = data.running || { kind: kind, done: 0, total: rels.length, backend: j.backend || "source-host", model: "economy-auto" };
      render(); schedule(true);
    }).catch(function(){ launched = {}; render(); });
  }
  function load(){
    fetch("/api/extraction/items").then(function(r){ return r.json(); }).then(function(j){
      data = j; render(); schedule();
    }).catch(function(){ schedule(); });
  }
  function schedule(fast){
    if (timer) clearTimeout(timer);
    timer = setTimeout(load, fast || running() ? 4000 : 15000);
  }
  document.getElementById("tabW").onclick = function(){ kind = "worklog"; document.getElementById("selAll").checked = false; render(); };
  document.getElementById("tabC").onclick = function(){ kind = "conversation"; document.getElementById("selAll").checked = false; render(); };
  document.getElementById("useCodex").onclick = function(){ worklogBackend = "codex"; localStorage.setItem("vortex.extraction.worklogBackend", worklogBackend); render(); };
  document.getElementById("useClaude").onclick = function(){ worklogBackend = "claude"; localStorage.setItem("vortex.extraction.worklogBackend", worklogBackend); render(); };
  load();
})();
</script></body></html>`;
}

// ── (다) installed @vortex-os/* versions — read straight from node_modules ───
// Minimal semver, mirroring base's session-rituals/semver.ts (kept local: no new deps, and the
// dashboard must not import base internals). Whole-string match; anything else → null.
// Stricter than base on one point (SemVer §2/§9): numeric core fields and numeric prerelease
// identifiers must not carry leading zeros ("01.2.3", "1.2.3-01" are malformed → null).
const SEMVER_FULL =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
function parseSemver(v) {
  if (typeof v !== "string") return null;
  const m = SEMVER_FULL.exec(v);
  if (!m) return null;
  if (m[4] !== undefined && m[4].split(".").some((id) => /^0\d+$/.test(id))) return null;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (nums.some((n) => !Number.isSafeInteger(n))) return null;
  return { nums, pre: m[4] !== undefined };
}
// True only when `latest` is a STABLE version strictly newer than `installed` (a prerelease
// `latest` is never surfaced; same core: release outranks prerelease). Null/unparseable → false.
function isStableUpdate(latest, installed) {
  const a = parseSemver(latest);
  const b = parseSemver(installed);
  if (!a || !b || a.pre) return false;
  for (let i = 0; i < 3; i++) if (a.nums[i] !== b.nums[i]) return a.nums[i] > b.nums[i];
  return b.pre; // equal core: newer only when the installed one is a prerelease
}
// The session-start update check records what it found in <data>/_indexes/update-status.json
// (machine-local, advisory). This marker only READS it — it never contacts the registry (the health check's npm audit does).
// Missing / torn / malformed → no markers.
function readUpdateStatus() {
  if (!DATA_DIR) return null;
  try {
    const raw = JSON.parse(readFileSync(join(DATA_DIR, "_indexes", "update-status.json"), "utf8"));
    if (!raw || typeof raw !== "object" || typeof raw.checkedAt !== "string") return null;
    const latest = new Map();
    if (typeof raw.baseLatest === "string") latest.set("base", raw.baseLatest);
    if (Array.isArray(raw.addons)) {
      for (const a of raw.addons) {
        if (a && typeof a.name === "string" && typeof a.latest === "string") latest.set(a.name.replace(/^@vortex-os\//, ""), a.latest);
      }
    }
    return latest;
  } catch {
    return null;
  }
}
function readVersions() {
  if (!INSTANCE_ROOT) return null;
  const out = [];
  const recorded = readUpdateStatus();
  for (const n of ["base", "ontos", "code-map", "computer-use", "memory-extended"]) {
    try {
      const pj = JSON.parse(readFileSync(join(INSTANCE_ROOT, "node_modules", "@vortex-os", n, "package.json"), "utf8"));
      if (pj && pj.version) {
        const latest = recorded ? recorded.get(n) : undefined;
        // installed version is re-read on every request, so updating clears the marker at once
        out.push({ name: n, version: pj.version, ...(isStableUpdate(latest, pj.version) ? { newer: latest } : {}) });
      }
    } catch { /* not installed → skip */ }
  }
  return out;
}

// ── (나) computer-use companion — last audit activity (cu-<day>.jsonl) ───────
// The audit log stores tool + timestamp only (spoken/captured CONTENT is HMAC'd, not plaintext),
// so we surface "last tool + when + how active recently", never the actual words/pixels.
function readCompanion() {
  const dir = join(process.env.LOCALAPPDATA || join(homedir(), ".local", "share"), "vortex-computer-use", "audit");
  const out = { available: false, lastTool: null, lastAt: null, recent60: 0 };
  let files;
  try { files = readdirSync(dir).filter((f) => /^cu-.*\.jsonl$/.test(f)).sort(); } catch { return out; }
  if (!files.length) return out;
  let lines;
  try { lines = readFileSync(join(dir, files[files.length - 1]), "utf8").trim().split("\n").filter(Boolean); } catch { return out; }
  if (!lines.length) return out;
  out.available = true;
  try { const last = JSON.parse(lines[lines.length - 1]); out.lastTool = last.tool || null; out.lastAt = last.ts || null; } catch { /* */ }
  const now = Date.now();
  for (let i = lines.length - 1; i >= 0 && i > lines.length - 300; i--) {
    try { const o = JSON.parse(lines[i]); if (now - Date.parse(o.ts) < 60000) out.recent60++; else break; } catch { /* */ }
  }
  return out;
}

// ── (가) token meter — sum the CURRENT session transcript's usage (mtime-cached) ─
// Claude Code transcripts carry per-message `message.usage` (input/output/cache tokens).
// `total` = CUMULATIVE spend across every turn (a budget gauge — grows forever, can hit millions).
// `ctx*` = CURRENT context-window occupancy ≈ the LAST request's input+cache tokens (a point-in-time
//   fill, bounded by the window) — distinct from total, mirrors what the statusline shows. Window size
//   is inferred from the model id ([1m] → 1M, else 200K). Cached on (path,mtime) so a 5s poll doesn't
//   re-read an unchanged multi-MB transcript.
// A transcript only grows (one JSON line per record), so a changed one is read from where the last read stopped
// and the sums carry over (2026-12-12: the whole file was parsed again on every status build while a session was
// active — about 0.1 s per 30 MB, every few seconds, growing with the session). Only complete lines are carried
// over; the text after the last line break is counted for this answer only when it is already a whole record (a
// line still being written is not), and is carried over once its line break arrives. A file that got shorter, or
// whose bytes just before the last stopping point changed (it was replaced or cut, not appended to), is read again
// from the start. So is any file whose last full read is TOK_FULL_READ_MS old: a rewrite inside the part already
// read (no writer does this; an edit by hand could) is then wrong for at most that long, at the cost of one full
// read per 10 minutes instead of one per poll.
const _tokCache = new Map();
const TOK_MARK_BYTES = 256;
const TOK_FULL_READ_MS = 10 * 60_000;
// The complete lines added to `path` since `prev` ({ offset, seam, fullAt } from the last call, or null), and the
// text after the last line break (`rest`). → { lines, rest, fresh, next } (fresh = read from the start), or null
// when the file cannot be read.
function readAppendedLines(path, prev, nowMs = Date.now()) {
  let fd;
  const bytesAt = (pos, len) => {
    const b = Buffer.alloc(len);
    let got = 0;
    while (got < len) { const n = readSync(fd, b, got, len - got, pos + got); if (n <= 0) break; got += n; }
    return b.subarray(0, got);
  };
  const seamAt = (offset) => bytesAt(offset - Math.min(TOK_MARK_BYTES, offset), Math.min(TOK_MARK_BYTES, offset)).toString("latin1");
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const from = prev && nowMs - prev.fullAt < TOK_FULL_READ_MS && size >= prev.offset && seamAt(prev.offset) === prev.seam ? prev.offset : 0;
    const buf = bytesAt(from, size - from);
    const end = buf.lastIndexOf(10); // "\n"
    const lines = end < 0 ? [] : buf.subarray(0, end).toString("utf8").split("\n");
    const offset = from + end + 1;
    return { lines, rest: buf.subarray(end + 1).toString("utf8"), fresh: from === 0,
      next: { offset, seam: seamAt(offset), fullAt: from === 0 ? nowMs : prev.fullAt } };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ }
  }
}
function cleanTokenVal(v) {
  if (!v) return null;
  const { transcriptMtime, ...rest } = v;
  return rest;
}
function readTokenTranscript(t) {
  if (!t) return null;
  const key = `${t.host}\0${t.path}`;
  const cached = _tokCache.get(key);
  const nowMs = Date.now();
  if (cached && cached.mtime === t.mtime && cached.val && nowMs - cached.pos.fullAt < TOK_FULL_READ_MS) return cached.val;
  const read = readAppendedLines(t.path, cached && cached.pos, nowMs);
  if (!read) return null;
  if (t.host === "codex") {
    const lastOf = (prev, l) => {
      if (!l) return prev;
      let o; try { o = JSON.parse(l); } catch { return prev; }
      return o?.type === "event_msg" && o?.payload?.type === "token_count" ? o.payload.info || null : prev;
    };
    let carried = read.fresh ? null : cached.sums.last;
    for (const l of read.lines) carried = lastOf(carried, l);
    const last = lastOf(carried, read.rest);
    const keep = (val) => { _tokCache.set(key, { mtime: t.mtime, pos: read.next, sums: { last: carried }, val }); return val; };
    if (!last) return keep(null);
    const total = last.total_token_usage || {};
    const lu = last.last_token_usage || {};
    const input = total.input_tokens || 0;
    const output = total.output_tokens || 0;
    const cacheRead = total.cached_input_tokens || 0;
    const cacheCreate = 0;
    const ctxUsed = lu.input_tokens || 0;
    const ctxWindow = last.model_context_window || 0;
    const ctxPct = ctxWindow > 0 ? Math.min(100, Math.round((ctxUsed / ctxWindow) * 100)) : 0;
    const val = { input, output, cacheRead, cacheCreate, total: total.total_tokens || (input + output + cacheRead),
      ctxUsed, ctxWindow, ctxPct, model: "codex", host: "codex", transcriptMtime: t.mtime, transcriptAt: t.mtime };
    return keep(val);
  }
  const add = (s, l) => {
    if (!l) return;
    let o; try { o = JSON.parse(l); } catch { return; }
    const u = o && o.message && o.message.usage;
    if (!u) return;
    s.input += u.input_tokens || 0; s.output += u.output_tokens || 0;
    s.cacheRead += u.cache_read_input_tokens || 0; s.cacheCreate += u.cache_creation_input_tokens || 0;
    // current context fill = this request's in-context tokens (input + both caches; output is generated, not in-context).
    // Keep the LAST one seen → the most recent request's occupancy; track the MAX to infer the window tier.
    const cu = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    if (cu > 0) { s.ctxUsed = cu; if (cu > s.maxCtx) s.maxCtx = cu; if (o.message.model) s.model = o.message.model; }
  };
  const sums = read.fresh ? { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, ctxUsed: 0, maxCtx: 0, model: "" } : { ...cached.sums };
  for (const l of read.lines) add(sums, l);
  const shown = { ...sums };
  add(shown, read.rest); // a whole record without its line break yet counts now, and is carried over once the break arrives
  const { input, output, cacheRead, cacheCreate, ctxUsed, maxCtx, model } = shown;
  // Window size isn't recorded in the transcript (the model logs as e.g. "claude-opus-4-8", the [1m] tier
  // marker is dropped). So: honor an explicit override (VORTEX_DASHBOARD_CTX_WINDOW, set by launch.mjs to
  // match the model this instance runs), else infer the tier — once occupancy has ever exceeded 200K the
  // window must be the 1M tier; below that it's ambiguous, so assume the 200K baseline.
  const envWin = parseInt(process.env.VORTEX_DASHBOARD_CTX_WINDOW || "", 10);
  const ctxWindow = Number.isFinite(envWin) && envWin > 0 ? envWin : (maxCtx > 200000 ? 1000000 : 200000);
  const ctxPct = ctxWindow > 0 ? Math.min(100, Math.round((ctxUsed / ctxWindow) * 100)) : 0;
  const val = { input, output, cacheRead, cacheCreate, total: input + output + cacheRead + cacheCreate,
    ctxUsed, ctxWindow, ctxPct, model, host: "claude-code", transcriptMtime: t.mtime, transcriptAt: t.mtime };
  _tokCache.set(key, { mtime: t.mtime, pos: read.next, sums, val });
  return val;
}
// A token card claims to describe the CURRENT session — so a host whose newest
// transcript is old AND has no live process is dropped (a weeks-old codex session
// at 88% context reads as "happening now", which misled; 2026-07-08 fix).
// Codex (user decision 2026-07-09): the card shows the newest HUMAN (TUI) session
// from any folder, and only while a human codex process is alive or the transcript
// is fresh — agent `codex exec` cross-checks neither appear nor keep the card up.
// If no human is using codex, the card simply isn't shown.
const TOKEN_FRESH_MS = 30 * 60_000;
function readTokens() {
  const claude = newestTranscript();
  const transcripts = [
    claude ? { ...claude, host: "claude-code" } : null,
    newestInteractiveCodexTranscript()
  ].filter(Boolean);
  const live = liveAgentProcessCounts();
  const now = Date.now();
  const liveFor = (host) => (host === "codex" ? liveInteractiveCodexCount() : (live[host] || 0));
  const byHost = transcripts
    .filter((t) => now - (t.mtime || 0) < TOKEN_FRESH_MS || liveFor(t.host) > 0)
    .map(readTokenTranscript).filter(Boolean);
  if (!byHost.length) return null;
  const latest = byHost.reduce((a, b) => (b.transcriptMtime || 0) > (a.transcriptMtime || 0) ? b : a);
  return { ...cleanTokenVal(latest), byHost: byHost.map(cleanTokenVal) };
}

// ── (라) active sessions + handoff kanban ────────────────────────────────────
// activeSessions = host-aware live-ish agent sessions. Claude prefers the framework statusline's
// own count cache; Codex is counted from this project's recent session transcripts. Transcript mtime
// is a rough liveness signal, but it is better for this dashboard than showing Claude-only zero while
// Codex is actively writing. Kanban = hand-off checkbox items (`- [ ]` → todo, `- [x]` → done).
//
// psOutput is stale-while-revalidate and NEVER blocks the event loop (2026-12-07). It used to run
// PowerShell with execFileSync; /api/status calls it ~4 times, so one status build froze the whole
// server for 1-3 s (measured with --cpu-prof: spawnSync was the top self-time). Any remote /api/now
// fetch in flight during that freeze hit its 3 s abort timer even though the response had already
// arrived in ~0.2 s, so every remote source flipped to "unreachable (timeout)" together.
// Now: return the last output for this exact script immediately, and if it is older than
// PS_REFRESH_MS start ONE async refresh in the background (per script). The very first call returns
// null (callers already treat null as "unknown → 0"), and a failed refresh stores null like before.
const PS_REFRESH_MS = 2000;
const PS_TIMEOUT_MS = 3000;
const psCache = new Map(); // script -> { at, out, busy }
function psOutput(script) {
  if (process.platform !== "win32") return null;
  let c = psCache.get(script);
  if (!c) { c = { at: 0, out: null, busy: false }; psCache.set(script, c); }
  if (!c.busy && Date.now() - c.at >= PS_REFRESH_MS) {
    c.busy = true;
    try {
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
        { timeout: PS_TIMEOUT_MS, encoding: "utf8", windowsHide: true },
        (err, stdout) => { c.busy = false; c.at = Date.now(); c.out = err ? null : String(stdout).trim(); });
    } catch {
      c.busy = false; c.at = Date.now(); c.out = null;
    }
  }
  return c.out;
}
function psCount(script) {
  const out = psOutput(script);
  if (out == null) return null;
  try {
    const n = parseInt(out, 10);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}
function liveClaudeProcessCount() {
  const n = psCount(
    "@(Get-CimInstance Win32_Process | Where-Object { " +
      "($_.Name -ieq 'claude.exe' -and $_.ExecutablePath -notmatch 'AnthropicClaude' -and $_.CommandLine -notmatch '--type=') -or " +
      "($_.Name -ieq 'node.exe' -and $_.CommandLine -match 'node_modules[\\\\/](?:@anthropic-ai[\\\\/])?claude') " +
    "}).Count"
  );
  return n == null ? 0 : n;
}
function liveCodexProcessCount() {
  const n = psCount(
    "$p=Get-CimInstance Win32_Process; " +
    "$native=@($p|Where-Object { $_.Name -ieq 'codex.exe' }).Count; " +
    "if($native -gt 0){$native}else{@($p|Where-Object { $_.Name -ieq 'node.exe' -and $_.CommandLine -match '@openai[\\\\/]codex[\\\\/]bin[\\\\/]codex\\.js' }).Count}"
  );
  return n == null ? 0 : n;
}
// Interactive (human TUI) codex processes only — excludes `codex exec` by command
// line. A null CommandLine (access denied) is kept: errs toward showing the card,
// the same fail-open direction as the rest of the panel. Cached like the others.
const INTERACTIVE_CODEX_CACHE_MS = 2000;
let interactiveCodexCache = { at: 0, value: null };
function liveInteractiveCodexCount() {
  const now = Date.now();
  if (interactiveCodexCache.value != null && now - interactiveCodexCache.at < INTERACTIVE_CODEX_CACHE_MS) {
    return interactiveCodexCache.value;
  }
  const n = psCount(
    "$p=Get-CimInstance Win32_Process; " +
    "$native=@($p|Where-Object { $_.Name -ieq 'codex.exe' -and $_.CommandLine -notmatch '\\sexec(\\s|$)' }).Count; " +
    "if($native -gt 0){$native}else{@($p|Where-Object { $_.Name -ieq 'node.exe' -and $_.CommandLine -match '@openai[\\\\/]codex[\\\\/]bin[\\\\/]codex\\.js' -and $_.CommandLine -notmatch '\\sexec(\\s|$)' }).Count}"
  );
  const v = n == null ? 0 : n;
  interactiveCodexCache = { at: now, value: v };
  return v;
}
const AGENT_PROCESS_CACHE_MS = 2000;
let agentProcessCountsCache = { at: 0, value: null };
function liveAgentProcessCounts() {
  const now = Date.now();
  if (agentProcessCountsCache.value && now - agentProcessCountsCache.at < AGENT_PROCESS_CACHE_MS) {
    return { ...agentProcessCountsCache.value };
  }
  const out = psOutput(
    "$p=Get-CimInstance Win32_Process; " +
    // Human sessions only (user decision 2026-07-07): extraction workers carry the
    // VORTEX_ONTOS_WORKER marker in their command line — exclude them from the count
    // (the extraction card's worker chip still shows them separately).
    // Also exclude Claude Code's own infrastructure (2026-07-08 fix — the count read 5
    // with ONE real session open): the background daemon (`claude.exe daemon run`), its
    // pty host (`--bg-pty-host`), and any claude.exe whose PARENT is another claude.exe
    // (daemon-spawned helpers/session runners). A human session is launched from a
    // terminal, so its parent is never claude.exe.
    "$cl=@($p|Where-Object { " +
      "($_.Name -ieq 'claude.exe' -and $_.ExecutablePath -notmatch 'AnthropicClaude' -and $_.CommandLine -notmatch '--type=') -or " +
      "($_.Name -ieq 'node.exe' -and $_.CommandLine -match 'node_modules[\\\\/](?:@anthropic-ai[\\\\/])?claude') " +
    "}); " +
    "$ids=@($cl|ForEach-Object ProcessId); " +
    "$claude=@($cl|Where-Object { " +
      "$ids -notcontains $_.ParentProcessId -and " +
      "$_.CommandLine -notmatch 'VORTEX_ONTOS_WORKER' -and " +
      "$_.CommandLine -notmatch '\\sdaemon\\s+run|--bg-pty-host' " +
    "}).Count; " +
    "$native=@($p|Where-Object { $_.Name -ieq 'codex.exe' }).Count; " +
    "if($native -gt 0){$codex=$native}else{$codex=@($p|Where-Object { $_.Name -ieq 'node.exe' -and $_.CommandLine -match '@openai[\\\\/]codex[\\\\/]bin[\\\\/]codex\\.js' }).Count}; " +
    "Write-Output \"$claude,$codex\""
  );
  const [claude, codex] = String(out || "").split(",").map((v) => parseInt(v, 10));
  const value = {
    "claude-code": Number.isFinite(claude) ? claude : 0,
    codex: Number.isFinite(codex) ? codex : 0
  };
  agentProcessCountsCache = { at: now, value };
  return { ...value };
}
let extractionWorkerCache = { at: 0, value: [] };
const EXTRACTION_WORKER_CACHE_MS = 2000;
// Live extraction worker PIDs — the claude.exe processes the autopilot spawned to read chunks. Each
// worker's extraction prompt carries the VORTEX_ONTOS_WORKER marker (passed as a CLI arg), so the
// worker's claude.exe command line contains it; the interactive Claude Code session never does. The
// cmd.exe / pwsh wrappers also carry the marker, so we match claude.exe ONLY → one PID per live worker.
// Returned as a PID list so the dashboard can show 워커1:pid · 워커2:pid …; the count is its length.
function liveExtractionWorkerPids() {
  const now = Date.now();
  if (now - extractionWorkerCache.at < EXTRACTION_WORKER_CACHE_MS) return [...extractionWorkerCache.value];
  const out = psOutput(
    "@(Get-CimInstance Win32_Process | Where-Object { " +
      "$_.Name -ieq 'claude.exe' -and $_.CommandLine -match 'VORTEX_ONTOS_WORKER' } | " +
      "ForEach-Object { $_.ProcessId }) -join ','"
  );
  const pids = String(out || "").split(",").map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isFinite(n) && n > 0);
  extractionWorkerCache = { at: now, value: pids };
  return [...pids];
}
function readKanban() {
  const out = { activeSessions: 0, activeByHost: { "claude-code": 0, codex: 0 }, todo: 0, done: 0, items: [] };
  out.activeByHost = liveAgentProcessCounts();
  out.activeSessions = out.activeByHost["claude-code"] + out.activeByHost.codex;
  for (const p of listMd(join(DATA_DIR, "_handoff"))) {
    let txt; try { txt = readFileSync(p, "utf8"); } catch { continue; }
    for (const m of txt.matchAll(/^\s*-\s*\[([ xX])\]\s+(.+)$/gm)) {
      const done = m[1].toLowerCase() === "x";
      if (done) out.done++; else out.todo++;
      if (out.items.length < 40) out.items.push({ done, text: m[2].trim().slice(0, 120) });
    }
  }
  return out;
}

// ── GPU / VRAM — cross-vendor, cached (≤1 probe / 3s). Added after a GPU/VRAM crash so a spike is visible.
//    Tier 1 nvidia-smi (richest: used/total/util/temp). Tier 2 (AMD/Intel/iGPU) = WDDM WMI perf classes,
//    whose property names are English regardless of OS locale — unlike Get-Counter paths, which are
//    localized (e.g. Korean) and break an English-path query. Returns null when no GPU info is obtainable. ──
// The GPU probe now lives in collector.mjs: it runs in the background (async, single-flight, hard
// timeout) and this request path only reads the cache, so a slow nvidia-smi never blocks the server.
function readGpu() { return collector.getGpu(); }
async function buildStatus() {
  const ontos = await readOntos();
  const failures = readFailures();
  const sessions = readSessions();
  const workers = await readWorkers(sessions);
  return {
    generatedAt: new Date().toISOString(),
    dataDir: DATA_DIR,
    server: serverIdentity(),
    counts: {
      memory: countMd("_memory"),
      worklog: countMd("worklog", { recursive: true }),
      decisions: countMd("decision-log"),
      runbooks: countMd("runbooks"),
      handoffsActive: activeHandoffs().length,
      failuresOpen: failures.open,
      sessions: sessions.total,
      inbox: countMd("inbox"),
    },
    ontos,
    failures,
    sessions,
    workers,
    versions: readVersions(),
    gpu: readGpu(),
    companion: readCompanion(),
    tokens: readTokens(),
    kanban: readKanban(),
    freshness: freshness(),
    activity: activity(),
    recent: { worklogs: recentWorklogs(), handoffs: activeHandoffs().slice(0, 8) },
  };
}

// ── health (EXPENSIVE: vortex doctor; cached, on demand only) ───────────────
let healthCache = { at: 0, data: null };
const HEALTH_TTL_MS = 5 * 60 * 1000;
function runDoctor() {
  return new Promise((resolve) => {
    if (!DATA_DIR) return resolve({ error: "no data dir" });
    const bin = join(DATA_DIR, "..", "node_modules", "@vortex-os", "base", "bin", "vortex.mjs");
    if (!existsSync(bin)) return resolve({ error: "vortex CLI not found" });
    execFile(
      process.execPath,
      [bin, "doctor"],
      { cwd: join(DATA_DIR, ".."), timeout: 30000, windowsHide: true },
      (err, stdout) => {
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve({ error: "doctor produced no parseable JSON" });
        }
      },
    );
  });
}
async function getHealth(force) {
  const now = Date.now();
  if (!force && healthCache.data && now - healthCache.at < HEALTH_TTL_MS) {
    return { ...healthCache.data, cached: true, ageMs: now - healthCache.at };
  }
  const data = await runDoctor();
  healthCache = { at: now, data };
  return { ...data, cached: false, ageMs: 0 };
}

// ── server ──────────────────────────────────────────────────────────────────
// ── safe fix actions (allowlisted; the ONLY things /api/fix will run) ───────
// Keyed, never free text. Each is idempotent / reversible-ish and does not touch the user's
// records: audit fix → lockfile; reindex / rebuild-ontos → regenerated indexes. Run ONLY on an
// explicit, CSRF-guarded POST from the dashboard page (see /api/fix).
const INSTANCE_ROOT = DATA_DIR ? resolve(DATA_DIR, "..") : null;
const FIX_ACTIONS = {
  audit: { label: "npm audit fix", shell: "npm audit fix" }, // fixed string; npm is npm.cmd on Windows → needs a shell
  reindex: {
    label: "vortex reindex",
    argv: INSTANCE_ROOT ? [join(INSTANCE_ROOT, "node_modules", "@vortex-os", "base", "bin", "vortex.mjs"), "reindex"] : null,
  },
  "rebuild-ontos": {
    label: "rebuild-ontos",
    argv: INSTANCE_ROOT ? [join(INSTANCE_ROOT, "node_modules", "@vortex-os", "ontos", "scripts", "rebuild-ontos.mjs")] : null,
  },
};

function htmlEscape(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
}
// ── tiny dependency-free Markdown renderer (for the read-only .md viewer) ─────
// Renders the common constructs in the user's own notes (headings · bold/italic · lists ·
// blockquotes · code · links · wikilinks · hr). Input is HTML-escaped FIRST, so it cannot inject
// markup; only an allowlisted href scheme (http/https/relative) becomes a real link.
function mdInline(s) {
  s = s.replace(/`([^`]+)`/g, (_, c) => `<code>${c}</code>`);
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, txt, url) => {
    if (!/^(https?:\/\/|\/|\.\.?\/)/.test(url)) return m; // only safe schemes → real link, else leave literal
    const safe = url.replace(/"/g, "&quot;");
    return `<a href="${safe}" target="_blank" rel="noopener">${txt}</a>`;
  });
  s = s.replace(/\[\[([^\]]+)\]\]/g, (_, t) => `<span class="wl">${t}</span>`); // wikilink → styled, not a link
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  return s;
}
function mdToHtml(src) {
  const E = htmlEscape;
  const lines = String(src).replace(/\r\n?/g, "\n").split("\n");
  let html = "", i = 0, inUl = false, inOl = false;
  const closeLists = () => { if (inUl) { html += "</ul>"; inUl = false; } if (inOl) { html += "</ol>"; inOl = false; } };
  const isBlocky = (l) => /^(#{1,6}\s|```|\s*>|\s*[-*+]\s|\s*\d+[.)]\s)/.test(l) || /^\s*([-*_])\1\1+\s*$/.test(l);
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {                                   // fenced code
      closeLists(); i++; let code = "";
      while (i < lines.length && !/^```/.test(lines[i])) { code += lines[i] + "\n"; i++; }
      i++; html += `<pre><code>${E(code)}</code></pre>`; continue;
    }
    if (/^\s*([-*_])\1\1+\s*$/.test(line)) { closeLists(); html += "<hr>"; i++; continue; } // hr
    const h = line.match(/^(#{1,6})\s+(.*)$/);                 // heading
    if (h) { closeLists(); html += `<h${h[1].length}>${mdInline(E(h[2]))}</h${h[1].length}>`; i++; continue; }
    if (/^\s*>/.test(line)) {                                  // blockquote (recurse on inner)
      closeLists(); let q = "";
      while (i < lines.length && /^\s*>/.test(lines[i])) { q += lines[i].replace(/^\s*>\s?/, "") + "\n"; i++; }
      html += `<blockquote>${mdToHtml(q)}</blockquote>`; continue;
    }
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);                // unordered list
    if (ul) { if (inOl) { html += "</ol>"; inOl = false; } if (!inUl) { html += "<ul>"; inUl = true; } html += `<li>${mdInline(E(ul[1]))}</li>`; i++; continue; }
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);              // ordered list
    if (ol) { if (inUl) { html += "</ul>"; inUl = false; } if (!inOl) { html += "<ol>"; inOl = true; } html += `<li>${mdInline(E(ol[1]))}</li>`; i++; continue; }
    if (/^\s*$/.test(line)) { closeLists(); i++; continue; }   // blank
    closeLists();                                             // paragraph
    let para = line; i++;
    while (i < lines.length && !/^\s*$/.test(lines[i]) && !isBlocky(lines[i])) { para += "\n" + lines[i]; i++; }
    html += `<p>${mdInline(E(para)).replace(/\n/g, "<br>")}</p>`;
  }
  closeLists();
  return html;
}
// pull a leading `---\n…\n---` frontmatter block out so it can be shown compact (not as body noise)
function splitFrontmatter(src) {
  const m = String(src).match(/^---\n([\s\S]*?)\n---\n?/);
  return m ? { fm: m[1], body: src.slice(m[0].length) } : { fm: null, body: src };
}
// ── extra docs/diagram pages (instance-authored, optional) ──────────────────
// Served at /pages/<slug> from the manifest in pages.mjs (single source of truth — the
// menu and the launcher self-check read the same list). Only manifest FILENAMES ever reach
// the filesystem — nothing from the URL does — so there is no traversal surface.
// Dir resolution: --pages-dir flag > VORTEX_DASHBOARD_PAGES_DIR env > legacy sibling layout
// (SCRIPT_DIR's parent, for a pre-promotion copy still living inside data/). A relative
// value resolves against INSTANCE_ROOT. SECURITY: the resolved dir must live INSIDE the
// instance root (realpath, so symlink tricks don't escape) — these pages are served as
// same-origin HTML with access to the dashboard's APIs, so an outside dir is refused.
function resolvePagesDir() {
  const want = argVal("--pages-dir", process.env.VORTEX_DASHBOARD_PAGES_DIR || "");
  const legacy = join(SCRIPT_DIR, "..");
  const candidate = want
    ? isAbsolute(want) ? want : INSTANCE_ROOT ? resolve(INSTANCE_ROOT, want) : null
    : EXTRA_PAGES.some((p) => existsSync(join(legacy, p.file))) ? legacy : null;
  if (!candidate || !INSTANCE_ROOT) return null;
  try {
    const caseNorm = (s) => (process.platform === "win32" ? s.toLowerCase() : s);
    const real = realpathSync(candidate);
    const root = realpathSync(INSTANCE_ROOT);
    const rel = relative(caseNorm(root), caseNorm(real));
    const inside = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    if (!inside) {
      console.log(`[dashboard] pages dir refused (outside the instance): ${candidate}`);
      return null;
    }
    return real;
  } catch {
    return null; // dir missing/unreadable → just no extra pages
  }
}
const PAGES_DIR = resolvePagesDir();
// Packaged snapshots of the pipeline docs (dashboard/pages/ inside the base package) — every
// install gets the internal-structure pages, not only the author's machine (2026-08-13). An
// instance-authored copy in --pages-dir (the author's live originals) overrides per file.
const PACKAGED_PAGES_DIR = join(SCRIPT_DIR, "pages");
const pageBySlug = new Map(EXTRA_PAGES.map((p) => [p.slug, p]));
// Availability is re-checked per call, so a newly-authored page appears without a restart.
function availablePages() {
  return EXTRA_PAGES.filter(
    (p) => (PAGES_DIR && existsSync(join(PAGES_DIR, p.file))) || existsSync(join(PACKAGED_PAGES_DIR, p.file))
  );
}
// ── code-map (코드맵) — 대상/색인/그래프 API ─────────────────────────────────
// Reads go through the code-map library (pointer/generation-safe readers);
// index runs are ATTACHED child processes of the SHIM with cwd + VORTEX_REPO_ROOT
// pinned to the instance root — the June-23 nested-data incident class is
// double-guarded here (the shim itself also refuses outside an instance).
let cmStoreMod = null;
async function getCodeMapStoreMod() {
  if (!INSTANCE_ROOT) return null;
  if (!cmStoreMod) {
    const p = join(INSTANCE_ROOT, "node_modules", "@vortex-os", "code-map", "dist", "store.js");
    if (!existsSync(p)) return null;
    try {
      cmStoreMod = await import(pathToFileURL(p).href);
    } catch {
      return null;
    }
  }
  return cmStoreMod;
}
function codeMapTargets() {
  // The machine-local list (data/_indexes/code-map.targets.json) is authoritative
  // — it's per-PC, like the index DB. Fall back to the legacy synced config but
  // keep only targets that resolve on THIS machine (mirrors the library's one-time
  // migration), so the page never shows another PC's dead paths.
  const norm = (x) => ({ solution: String(x?.solution || ""), root: String(x?.root || "") });
  try {
    const raw = JSON.parse(readFileSync(join(INSTANCE_ROOT, "data", "_indexes", "code-map.targets.json"), "utf8"));
    if (Array.isArray(raw?.targets)) return raw.targets.map(norm).filter((x) => x.root);
  } catch {
    /* no local list yet -> fall through to legacy */
  }
  try {
    const cfg = JSON.parse(readFileSync(join(INSTANCE_ROOT, ".agent", "vortex.json"), "utf8"));
    const t = cfg?.codeMap?.targets;
    if (Array.isArray(t)) {
      return t
        .map(norm)
        .filter((x) => x.root)
        .filter((x) => {
          try {
            return statSync(resolve(INSTANCE_ROOT, x.root)).isDirectory();
          } catch {
            return false;
          }
        });
    }
  } catch {
    /* no config */
  }
  return [];
}
// one code-map job at a time; the page polls /api/code-map/job for the log tail
const cmJob = { running: false, kind: "", startedAt: 0, endedAt: 0, exitCode: null, lines: [] };
function cmJobPush(chunk) {
  for (const l of String(chunk).split(/\r?\n/)) {
    const line = l.replace(/\s+$/, "");
    if (!line || /ExperimentalWarning|--trace-warnings/.test(line)) continue;
    cmJob.lines.push(line.slice(0, 400));
    if (cmJob.lines.length > 300) cmJob.lines.splice(0, cmJob.lines.length - 300);
  }
}
function cmSpawn(args, kindLabel) {
  const shim = join(INSTANCE_ROOT, "node_modules", "@vortex-os", "code-map", "scripts", "code-map.mjs");
  if (!existsSync(shim)) return { error: "code-map이 설치되어 있지 않습니다" };
  cmJob.running = true;
  cmJob.kind = kindLabel;
  cmJob.startedAt = Date.now();
  cmJob.endedAt = 0;
  cmJob.exitCode = null;
  cmJob.lines = [];
  cmJobPush(`$ code-map ${args.join(" ")}`);
  try {
    const c = spawn(process.execPath, [shim, ...args], {
      cwd: INSTANCE_ROOT,
      windowsHide: true,
      env: { ...process.env, VORTEX_REPO_ROOT: INSTANCE_ROOT },
    });
    c.stdout.on("data", (d) => cmJobPush(d));
    c.stderr.on("data", (d) => cmJobPush(d));
    c.on("error", (e) => {
      cmJobPush(`spawn error: ${e.message}`);
      cmJob.running = false;
      cmJob.endedAt = Date.now();
      cmJob.exitCode = -1;
    });
    c.on("exit", (code) => {
      cmJob.running = false;
      cmJob.endedAt = Date.now();
      cmJob.exitCode = code;
      cmJobPush(`(종료 코드 ${code})`);
    });
  } catch (e) {
    cmJob.running = false;
    cmJob.endedAt = Date.now();
    cmJob.exitCode = -1;
    cmJobPush(`spawn failed: ${e.message}`);
    return { error: "실행에 실패했습니다" };
  }
  return { started: true };
}
const CM_BUCKET_SQL = `
  COUNT(e.id) AS total,
  SUM(CASE WHEN e.resolution IN ('resolved','inferred') THEN 1 ELSE 0 END) AS ok,
  SUM(CASE WHEN e.resolution_reason IN ('external-module','global-builtin','receiver-builtin','receiver-external') THEN 1 ELSE 0 END) AS external,
  SUM(CASE WHEN e.resolution_reason IN ('local-binding','receiver-local') THEN 1 ELSE 0 END) AS localb,
  SUM(CASE WHEN e.resolution_reason IN ('receiver-unknown','method-not-found','no-containing-class') THEN 1 ELSE 0 END) AS needstype,
  SUM(CASE WHEN e.resolution_reason LIKE 'ambiguous%' THEN 1 ELSE 0 END) AS ambig,
  SUM(CASE WHEN e.resolution_reason IN ('module-unresolved','name-not-exported') THEN 1 ELSE 0 END) AS broken,
  SUM(CASE WHEN e.resolution_reason = 'no-candidate' THEN 1 ELSE 0 END) AS unknown`;
async function codeMapStatus() {
  const targets = codeMapTargets();
  const out = { installed: false, targets, projects: [], job: cmJobPublic() };
  const mod = await getCodeMapStoreMod();
  if (!mod) return out;
  out.installed = true;
  let store = null;
  try {
    store = await mod.openStore(INSTANCE_ROOT, { readonly: true });
    const db = store.db;
    const projects = db.prepare(`SELECT id, solution, root, vcs_head, dirty, indexed_at FROM projects ORDER BY solution`).all();
    for (const p of projects) {
      const files = db.prepare(`SELECT COUNT(*) AS n FROM files WHERE project_id = ?`).get(p.id).n;
      const syms = db.prepare(`SELECT COUNT(*) AS n FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.project_id = ?`).get(p.id).n;
      const perLang = db
        .prepare(
          `SELECT f.lang, COUNT(DISTINCT f.id) AS files, ${CM_BUCKET_SQL}
           FROM files f LEFT JOIN edges e ON e.src_file_id = f.id
           WHERE f.project_id = ? GROUP BY f.lang ORDER BY files DESC`,
        )
        .all(p.id);
      const tot = db.prepare(`SELECT ${CM_BUCKET_SQL} FROM edges e WHERE e.project_id = ?`).get(p.id);
      out.projects.push({
        id: p.id,
        solution: p.solution,
        root: p.root,
        head: p.vcs_head ? String(p.vcs_head).slice(0, 8) : null,
        dirty: !!p.dirty,
        indexedAt: p.indexed_at,
        files,
        symbols: syms,
        buckets: tot,
        perLang,
      });
    }
  } catch {
    /* empty/locked index — return what we have */
  } finally {
    try { store?.close(); } catch { /* already closed */ }
  }
  return out;
}
// 함수별 한국어 한 줄 설명 오버레이 — 에이전트가 소스를 읽고 생성해 두는 사이드카.
// 키: "<프로젝트 solution>::<파일 상대경로>::<qualified_name 또는 name>" → 한국어 설명.
// (solution 접두사: 프로젝트끼리 같은 상대경로·심볼명이 겹칠 수 있어 — Codex 지적 2026-08-10)
let cmDocsKoCache = { mtime: -1, map: {} };
function codeMapDocsKo() {
  if (!INSTANCE_ROOT) return {};
  const p = join(INSTANCE_ROOT, "data", "_indexes", "code-map.docs-ko.json");
  try {
    const st = statSync(p);
    if (st.mtimeMs !== cmDocsKoCache.mtime) {
      // 내용 검증: 객체가 아니거나 값이 문자열이 아니면 버린다 (깨진 파일이 hubs 응답을 500으로 만들지 않게)
      const raw = JSON.parse(readFileSync(p, "utf8"));
      const map = {};
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === "string" && v.trim()) map[k] = v.slice(0, 200);
        }
      }
      cmDocsKoCache = { mtime: st.mtimeMs, map };
    }
  } catch {
    cmDocsKoCache = { mtime: -1, map: {} };
  }
  return cmDocsKoCache.map;
}
function cmJobPublic() {
  return {
    running: cmJob.running,
    kind: cmJob.kind,
    startedAt: cmJob.startedAt,
    endedAt: cmJob.endedAt,
    exitCode: cmJob.exitCode,
    lines: cmJob.lines.slice(-120),
  };
}
/** Neighborhood subgraph for the drill-down view: seed symbol → graded
 *  callers+callees, breadth-first up to `hops`, hard node/link caps so a hub
 *  symbol can never return an unreadable hairball. */
async function codeMapGraph(projectId, symbolId, hops) {
  const mod = await getCodeMapStoreMod();
  if (!mod) return { error: "not installed" };
  let store = null;
  try {
    store = await mod.openStore(INSTANCE_ROOT, { readonly: true });
    const db = store.db;
    const NODE_CAP = 140;
    const LINK_CAP = 420;
    const symById = db.prepare(
      `SELECT s.id, s.name, s.kind, s.line, s.exported, f.path FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?`,
    );
    const calleesOf = db.prepare(
      `SELECT DISTINCT e.dst_symbol_id AS id FROM edges e
       WHERE e.kind = 'call' AND e.resolution IN ('resolved','inferred') AND e.dst_symbol_id IS NOT NULL
         AND e.src_symbol_id IN (SELECT id FROM symbols WHERE id = ? OR container_id = ?) LIMIT 60`,
    );
    const callersOf = db.prepare(
      `SELECT DISTINCT COALESCE(s2.container_id, e.src_symbol_id) AS id FROM edges e
       LEFT JOIN symbols s2 ON s2.id = e.src_symbol_id AND s2.kind NOT IN ('function','method','class')
       WHERE e.kind = 'call' AND e.resolution IN ('resolved','inferred') AND e.dst_symbol_id = ?
         AND e.src_symbol_id IS NOT NULL LIMIT 60`,
    );
    const linkRows = db.prepare(
      `SELECT DISTINCT e.src_symbol_id AS s, e.dst_symbol_id AS d, e.resolution AS r FROM edges e
       WHERE e.kind = 'call' AND e.resolution IN ('resolved','inferred')
         AND e.src_symbol_id IS NOT NULL AND e.dst_symbol_id IS NOT NULL`,
    );
    const nodes = new Map();
    const addNode = (id, depth) => {
      if (id == null || nodes.has(id) || nodes.size >= NODE_CAP) return false;
      const row = symById.get(id);
      if (!row) return false;
      nodes.set(id, { id, name: row.name, kind: row.kind, file: String(row.path).replace(/\\/g, "/"), line: row.line, exported: !!row.exported, depth });
      return true;
    };
    addNode(symbolId, 0);
    let frontier = [symbolId];
    for (let h = 1; h <= hops && frontier.length && nodes.size < NODE_CAP; h++) {
      const next = [];
      for (const id of frontier) {
        for (const r of calleesOf.all(id, id)) if (addNode(r.id, h)) next.push(r.id);
        for (const r of callersOf.all(id)) if (addNode(r.id, h)) next.push(r.id);
        if (nodes.size >= NODE_CAP) break;
      }
      frontier = next;
    }
    // links among the collected node set (both endpoints mapped to container-level nodes)
    const links = [];
    const seen = new Set();
    for (const e of linkRows.all()) {
      const s = nodes.has(e.s) ? e.s : null;
      const d = nodes.has(e.d) ? e.d : null;
      if (s == null || d == null || s === d) continue;
      const key = s + ">" + d;
      if (seen.has(key)) continue;
      seen.add(key);
      links.push({ source: s, target: d, resolution: e.r });
      if (links.length >= LINK_CAP) break;
    }
    return { nodes: [...nodes.values()], links, truncated: nodes.size >= NODE_CAP || links.length >= LINK_CAP };
  } catch (e) {
    return { error: String(e?.message || e) };
  } finally {
    try { store?.close(); } catch { /* already closed */ }
  }
}

// Usage strip (/api/usage): see usage.mjs. VORTEX_USAGE_HOME overrides the home directory (tests).
const getUsage = createUsage({
  home: process.env.VORTEX_USAGE_HOME || homedir(),
  root: INSTANCE_ROOT,
  testDelayMs: Number(process.env.VORTEX_USAGE_TEST_DELAY_MS) || 0, // test hook only
  getConfig: async () => {
    try { return JSON.parse(await readFileAsync(join(INSTANCE_ROOT, ".agent", "vortex.json"), "utf8"))?.dashboard?.usage || {}; } catch { return {}; }
  },
});

function send(res, code, body, type = "application/json") {
  // Shared hamburger menu on EVERY served HTML page: inject /menu.js into successful full-page
  // HTML responses (dashboard, /graph, /concepts, /extraction, /pages/*) so the left drawer
  // works everywhere without editing each page. Skipped when the page already carries it.
  if (
    code === 200 && typeof body === "string" && String(type).startsWith("text/html") &&
    // already carries the menu? match a real script tag, not just the substring (a doc SHOWING
    // the string in a code sample must not suppress its own menu) — Codex review fix
    !/<script\b[^>]*\bsrc=["'][^"']*\/menu\.js["']/i.test(body)
  ) {
    const tag = '<script src="/menu.js" defer></script>';
    // inject before the LAST </body> (case-insensitive) — the first one could be inside a code
    // sample/string in a doc page, which would corrupt the page — Codex review fix
    const idx = body.toLowerCase().lastIndexOf("</body>");
    body = idx >= 0 ? body.slice(0, idx) + tag + body.slice(idx) : body + "\n" + tag;
  }
  res.writeHead(code, {
    "content-type": type,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}
// DNS-rebinding guard: a malicious page can point its own hostname at 127.0.0.1 and then
// read this loopback server cross-origin. The browser still sends THAT hostname as Host,
// so accepting only loopback names closes the trick. No Host header (curl HTTP/1.0 probes)
// stays allowed — the attack requires a browser, and browsers always send Host.
function hostAllowed(req) {
  const raw = String(req.headers.host || "");
  if (!raw) return true;
  const name = raw.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return name === "127.0.0.1" || name === "localhost" || name === "::1";
}
const server = http.createServer(async (req, res) => {
  try {
    if (!hostAllowed(req)) return send(res, 403, "forbidden host", "text/plain");
    const url = (req.url || "/").split("?")[0];
    if (url === "/" || url === "/index.html") {
      const html = join(SCRIPT_DIR, "index.html");
      return existsSync(html)
        ? send(res, 200, readFileSync(html, "utf8"), "text/html; charset=utf-8")
        : send(res, 500, "index.html missing", "text/plain");
    }
    if (url === "/now.js") {
      const f = join(SCRIPT_DIR, "now.js");
      if (!existsSync(f)) return send(res, 404, "now.js missing", "text/plain");
      return send(res, 200, readFileSync(f, "utf8"), "application/javascript; charset=utf-8");
    }
    if (url === "/menu.js") {
      const f = join(SCRIPT_DIR, "menu.js");
      if (!existsSync(f)) return send(res, 404, "menu.js missing", "text/plain");
      // Prepend the availability list so the drawer only shows /pages/* entries that exist
      // on THIS machine (an instance without the authored diagram pages hides them).
      const avail = availablePages().map(({ slug, icon, label, dev }) => ({ slug, icon, label, dev }));
      const inject = `window.__vxPages = ${JSON.stringify(avail)};\n`;
      return send(res, 200, inject + readFileSync(f, "utf8"), "application/javascript; charset=utf-8");
    }
    if (url.startsWith("/pages/")) {
      // The authored pages cross-link each other as "vortex-*.html" (they also open as
      // plain files) — accept the .html-suffixed form as an alias of the slug (Codex R1 #6).
      const page = pageBySlug.get(url.slice("/pages/".length).replace(/\.html$/, ""));
      if (!page) return send(res, 404, "unknown page", "text/plain");
      // An instance-authored copy (--pages-dir) wins; the packaged snapshot is the fallback.
      const instAbs = PAGES_DIR ? join(PAGES_DIR, page.file) : null;
      if (instAbs && existsSync(instAbs)) {
        // The DIR is containment-checked at boot, but a manifest-named FILE inside it could
        // itself be a symlink pointing outside the instance — realpath the file too and
        // serve it only from within the instance (Codex round 2).
        try {
          const caseNorm = (s) => (process.platform === "win32" ? s.toLowerCase() : s);
          const rel = relative(caseNorm(realpathSync(INSTANCE_ROOT)), caseNorm(realpathSync(instAbs)));
          if (rel.startsWith("..") || isAbsolute(rel)) return send(res, 404, "page outside the instance", "text/plain");
        } catch {
          return send(res, 404, "page unreadable", "text/plain");
        }
        return send(res, 200, readFileSync(instAbs, "utf8"), "text/html; charset=utf-8");
      }
      const pkgAbs = join(PACKAGED_PAGES_DIR, page.file);
      if (!existsSync(pkgAbs)) return send(res, 404, "page file missing", "text/plain");
      return send(res, 200, readFileSync(pkgAbs, "utf8"), "text/html; charset=utf-8");
    }
    if (url === "/ontology") {
      // The ONTOLOGY view is the knowledge-graph viewer in ontology mode — the same renderer, so
      // node shapes, sizes, intro and controls cannot drift apart from /graph (they did, three
      // times, while this was a separate hand-written page). Ontology mode adds the domain/range
      // rule table and draws the relation name on the focused node's edges; everything else is
      // identical by construction. Generated fresh per request, like /graph.
      if (!DATA_DIR) return send(res, 500, "<p>data dir not found</p>", "text/html");
      // 표현 선택은 /graph 와 같은 "기억하는 래퍼 + iframe" 으로 처리한다. 뷰어를 직접
      // 서빙하면 선택을 담아 둘 곳이 없어 방문마다 2D 로 되돌아간다(운영자 관측 2026-08-23).
      // 저장 키는 /graph 와 분리한다 — 두 화면의 선택이 서로 간섭하면 안 된다.
      let ov = "";
      try { ov = new URL(req.url, "http://localhost").searchParams.get("v") || ""; } catch { /* bad url */ }
      if (ov !== "2d" && ov !== "3d") {
        const w =
          '<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><title>온톨로지 스키마</title>' +
          '<style>html,body{margin:0;height:100%;background:#0b0d12;font-family:"Segoe UI","Malgun Gothic",sans-serif}' +
          '#sel{position:fixed;top:10px;right:14px;z-index:10;background:rgba(23,26,33,.92);border:1px solid #2a2f3a;border-radius:8px;padding:6px 9px;color:#e6e9ef;font-size:14px;box-shadow:0 2px 10px rgba(0,0,0,.5)}' +
          '#sel select{background:#1e222b;color:#e6e9ef;border:1px solid #2a2f3a;border-radius:6px;padding:4px 8px;font:inherit;cursor:pointer;margin-left:4px}' +
          '#gf{position:absolute;inset:0;width:100%;height:100%;border:0}</style></head><body>' +
          '<div id="sel">표현 <select id="v"><option value="2d">2D · Canvas</option><option value="3d">3D · WebGPU</option></select></div>' +
          '<iframe id="gf" allow="fullscreen"></iframe>' +
          '<script>(function(){var K="ontosOntologyVariant",x=localStorage.getItem(K);' +
          'if(x!=="2d"&&x!=="3d")x="2d";' +
          'function src(v){return "/ontology?v="+v+"&embed=1"}' +
          'document.getElementById("v").value=x;document.getElementById("gf").src=src(x);' +
          'document.getElementById("v").addEventListener("change",function(e){var v=e.target.value;' +
          'localStorage.setItem(K,v);document.getElementById("gf").src=src(v);});})();</scr' + 'ipt></body></html>';
        return send(res, 200, w, "text/html; charset=utf-8");
      }
      // 3D 생성기도 같은 합성 모듈(schema-graph.mjs)을 쓰므로 표현을 바꿔도 같은 스키마가 나온다.
      // 다만 자기관계 고리는 선 기반 3D 렌더러로 그릴 수 없어 2D 에서만 보인다.
      const genFile = ov === "3d" ? "gen-edgeflow-webgpu.mjs" : "gen.mjs";
      const genPath = INSTANCE_ROOT
        ? join(INSTANCE_ROOT, "node_modules", "@vortex-os", "ontos", "scripts", "graph-viewer", genFile)
        : null;
      if (!genPath || !existsSync(genPath)) {
        return send(res, 200, addonNoticeHtml("온톨로지 그래프",
          "온톨로지 그래프는 <code>@vortex-os/ontos</code> 애드온(그래프 생성기 포함)이 필요합니다.<br>" +
          "인스턴스 폴더에서 <code>npm i @vortex-os/ontos@latest</code> 를 실행한 뒤 새로고침해 주세요."),
          "text/html; charset=utf-8");
      }
      if (!existsSync(join(DATA_DIR, "_indexes", "ontos.sqlite"))) {
        return send(res, 200, addonNoticeHtml("온톨로지 그래프",
          "ontos 색인이 아직 없습니다.<br>인스턴스 폴더에서 <code>npx rebuild-ontos</code> 를 실행해 주세요."),
          "text/html; charset=utf-8");
      }
      const outFile = join(tmpdir(), "vortex-ontology-" + process.pid + ".html");
      try {
        await new Promise((ok, bad) => {
          execFile(process.execPath, [genPath, DATA_DIR, outFile],
            // windowsHide: 없으면 자식 프로세스가 콘솔 창을 번쩍 띄운다(이 서버는 detached 로 도는
            // 백그라운드 프로세스라 더 눈에 띈다). 이 파일의 다른 execFile 호출은 전부 붙어 있었고
            // 내가 추가한 이 호출만 빠져 있었다 — 운영자 관측 2026-08-23.
            { timeout: 60000, windowsHide: true, env: { ...process.env, ONTOS_VIEW: "schema" } },
            (err) => (err ? bad(err) : ok(undefined)));
        });
        return send(res, 200, readFileSync(outFile, "utf8"), "text/html; charset=utf-8");
      } catch (e) {
        return send(res, 500, "<p>온톨로지 그래프 생성 실패: " + String(e && e.message).slice(0, 200) + "</p>",
          "text/html; charset=utf-8");
      }
    }
    if (url.startsWith("/api/ontology/instances")) {
      // 스키마 노드를 클릭하면 그 유형/관계의 실제 인스턴스를 돌려준다.
      let q;
      try { q = new URL(req.url, "http://localhost").searchParams; } catch { q = null; }
      const t = q?.get("type") || "";
      const r = q?.get("rel") || "";
      if (!t && !r) return send(res, 400, JSON.stringify({ error: "type or rel required" }));
      const data = await readOntologyInstances(t ? "type" : "rel", t || r, q?.get("limit"));
      return send(res, 200, JSON.stringify(data));
    }
    if (url === "/api/ontology/graph") {
      return send(res, 200, JSON.stringify(await readOntologyGraph()));
    }
    if (url === "/concepts") {
      // Concept guide (static, read fresh per request like index.html so edits need no restart).
      const cg = join(SCRIPT_DIR, "concepts.html");
      return existsSync(cg)
        ? send(res, 200, readFileSync(cg, "utf8"), "text/html; charset=utf-8")
        : send(res, 404, "concepts.html missing", "text/plain");
    }
    if (url === "/code-map") {
      // 코드맵 페이지 (static, read fresh per request so edits need no restart).
      const cm = join(SCRIPT_DIR, "code-map.html");
      return existsSync(cm)
        ? send(res, 200, readFileSync(cm, "utf8"), "text/html; charset=utf-8")
        : send(res, 404, "code-map.html missing", "text/plain");
    }
    if (url === "/code-map/viz") {
      // 시각화 전용 전체 화면 지면 (2026-08-10 운영자: 위저드 안 560px는 좁다)
      const cmv = join(SCRIPT_DIR, "code-map-viz.html");
      return existsSync(cmv)
        ? send(res, 200, readFileSync(cmv, "utf8"), "text/html; charset=utf-8")
        : send(res, 404, "code-map-viz.html missing", "text/plain");
    }
    if (url === "/graph") {
      // Reuse the ontos-graph-viewer generators — generate a FRESH self-contained graph HTML from the
      // current ontos.sqlite and serve it (no duplication). ASYNC (execFile) so a slow build never blocks.
      // `?v=3d` → WebGPU particle/edge-flow viewer; `?v=2d` → Canvas viewer. Bare /graph serves a tiny
      // wrapper with a 2D/3D selector (remembered in localStorage, DEFAULT 3D) over a full-page iframe.
      if (!DATA_DIR) return send(res, 500, "<p>data dir not found</p>", "text/html");
      // Generators ship WITH @vortex-os/ontos (scripts/graph-viewer/); a legacy instance copy
      // in data/Tools/ontos-graph-viewer stays as a fallback. The old code required the legacy
      // path — author-machine-only, so every other install got a 404 here (2026-08-13 fix).
      const graphGen = (genFile) => {
        const pkg = INSTANCE_ROOT
          ? join(INSTANCE_ROOT, "node_modules", "@vortex-os", "ontos", "scripts", "graph-viewer", genFile)
          : null;
        if (pkg && existsSync(pkg)) return pkg;
        const legacy = join(DATA_DIR, "Tools", "ontos-graph-viewer", genFile);
        return existsSync(legacy) ? legacy : null;
      };
      const graphNotice = async () => {
        const om = await getOntosModule();
        return addonNoticeHtml("지식 그래프", om
          ? "설치된 ontos 애드온에 그래프 생성기가 없습니다 — <code>@vortex-os/ontos</code>를 최신 버전으로 업데이트해 주세요."
          : "지식 그래프는 <code>@vortex-os/ontos</code> 애드온이 설치되어 있어야 볼 수 있습니다.<br>" +
            "인스턴스 폴더에서 <code>npm i @vortex-os/ontos</code>를 실행해 설치한 뒤 이 페이지를 새로고침해 주세요.");
      };
      // add-on present but no index yet: the generators would throw opening the missing
      // sqlite and the page fell back to a raw 500 — show the softer notice instead (Codex R2 #1).
      const indexMissingNotice = () => existsSync(join(DATA_DIR, "_indexes", "ontos.sqlite")) ? null
        : addonNoticeHtml("지식 그래프", "ontos 색인이 아직 없습니다.<br>" +
            "에이전트 세션을 한 번 시작하면 자동으로 만들어지고, 직접 만들려면 인스턴스 폴더에서 <code>npx rebuild-ontos</code>를 실행해 주세요.");
      let v = "";
      try { v = new URL(req.url, "http://localhost").searchParams.get("v") || ""; } catch { /* bad url */ }
      if (v !== "2d" && v !== "3d") {
        if (!graphGen("gen.mjs") && !graphGen("gen-edgeflow-webgpu.mjs")) {
          return send(res, 200, await graphNotice(), "text/html; charset=utf-8");
        }
        const idxNotice = indexMissingNotice();
        if (idxNotice) return send(res, 200, idxNotice, "text/html; charset=utf-8");
        const wrapper =
          '<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><title>ontos 그래프</title>' +
          '<style>html,body{margin:0;height:100%;background:#0b0d12;font-family:"Segoe UI","Malgun Gothic",sans-serif}' +
          '#sel{position:fixed;top:10px;right:14px;z-index:10;background:rgba(23,26,33,.92);border:1px solid #2a2f3a;border-radius:8px;padding:6px 9px;color:#e6e9ef;font-size:14px;box-shadow:0 2px 10px rgba(0,0,0,.5)}' +
          '#sel select{background:#1e222b;color:#e6e9ef;border:1px solid #2a2f3a;border-radius:6px;padding:4px 8px;font:inherit;cursor:pointer;margin-left:4px}' +
          '#gf{position:absolute;inset:0;width:100%;height:100%;border:0}</style></head><body>' +
          '<div id="sel">표현 <select id="v"><option value="3d">3D · WebGPU (입자·번개)</option><option value="2d">2D · Canvas</option></select></div>' +
          '<iframe id="gf" allow="fullscreen"></iframe>' +
          '<script>(function(){var K="ontosGraphVariant",x=localStorage.getItem(K);if(x!=="2d"&&x!=="3d")x="3d";' +
          'var qp=new URLSearchParams(location.search),fq=qp.get("focus"),tq=qp.get("types"),vq=qp.get("v");' +
          // 다른 화면에서 v 를 지정해 넘어오면(파고들기: 2D 에서 눌렀으면 2D 로) 그것을 따르고 기억한다.
          'if(vq==="2d"||vq==="3d"){x=vq;localStorage.setItem(K,x);}' +
          'function src(v){return "/graph?v="+v+"&embed=1"+(fq?"&focus="+encodeURIComponent(fq):"")+(tq?"&types="+encodeURIComponent(tq):"")}document.getElementById("v").value=x;document.getElementById("gf").src=src(x);' +
          'document.getElementById("v").addEventListener("change",function(e){var nv=e.target.value;localStorage.setItem(K,nv);document.getElementById("gf").src=src(nv);});})();</script>' +
          "</body></html>";
        return send(res, 200, wrapper, "text/html; charset=utf-8");
      }
      const genFile = v === "3d" ? "gen-edgeflow-webgpu.mjs" : "gen.mjs";
      const gen = graphGen(genFile);
      if (!gen) return send(res, 200, await graphNotice(), "text/html; charset=utf-8");
      const idxNotice2 = indexMissingNotice();
      if (idxNotice2) return send(res, 200, idxNotice2, "text/html; charset=utf-8");
      const out = join(tmpdir(), v === "3d" ? "vortex-ontos-graph-3d.html" : "vortex-ontos-graph-2d.html");
      return execFile(process.execPath, [gen, DATA_DIR, out], { timeout: 25000, windowsHide: true }, (err) => {
        if (err) return send(res, 500, `<p>graph generation failed: ${htmlEscape(String(err.message || err))}</p>`, "text/html; charset=utf-8");
        try {
          send(res, 200, readFileSync(out, "utf8"), "text/html; charset=utf-8");
        } catch {
          send(res, 500, "<p>graph read failed</p>", "text/html; charset=utf-8");
        }
      });
    }
    if (url === "/view") {
      // Read-only source viewer. STRICT containment: resolve under DATA_DIR, realpath (symlink-safe),
      // require the real path to stay inside DATA_DIR, and only serve .md / .jsonl. Never lists/serves
      // anything else — defends against ?path=../../ traversal and symlink escape.
      if (!DATA_DIR) return send(res, 500, "data dir not found", "text/plain");
      let q = "";
      try {
        q = new URL(req.url, "http://localhost").searchParams.get("path") || "";
      } catch {
        /* bad url */
      }
      let real, rootReal;
      try {
        rootReal = realpathSync(DATA_DIR);
        real = realpathSync(resolve(DATA_DIR, q));
      } catch {
        return send(res, 404, "not found", "text/plain");
      }
      const rel = relative(rootReal, real);
      if (rel.startsWith("..") || isAbsolute(rel)) return send(res, 403, "outside data dir", "text/plain");
      if (!/\.(md|jsonl)$/i.test(real)) return send(res, 403, "only .md / .jsonl files", "text/plain");
      let st;
      try {
        st = statSync(real);
      } catch {
        return send(res, 404, "not found", "text/plain");
      }
      if (!st.isFile()) return send(res, 403, "not a regular file", "text/plain"); // dir / device / fifo → refuse
      const CAP = 200000;
      let body, note = "";
      try {
        if (st.size > CAP) {
          // Read only the first CAP bytes — never pull a huge file fully into memory (DoS guard, codex).
          const fd = openSync(real, "r");
          try {
            const buf = Buffer.alloc(CAP);
            const n = readSync(fd, buf, 0, CAP, 0);
            body = buf.subarray(0, n).toString("utf8");
          } finally {
            closeSync(fd);
          }
          note = `\n\n… (${CAP.toLocaleString()}바이트에서 잘림)`;
        } else {
          body = readFileSync(real, "utf8");
        }
      } catch {
        return send(res, 404, "not found", "text/plain");
      }
      const relDisp = rel.replace(/\\/g, "/");
      const isMd = /\.md$/i.test(real);
      let content;
      if (isMd) {
        const { fm, body: md } = splitFrontmatter(body + note);
        const fmBlock = fm ? `<div class="fm">${htmlEscape(fm)}</div>` : "";
        content = fmBlock + `<article class="md">${mdToHtml(md)}</article>`;
      } else {
        content = `<pre>${htmlEscape(body + note)}</pre>`; // .jsonl etc. → raw, as before
      }
      // Back link works whether opened in a new tab (no history → href="/" loads the dashboard) or the
      // same tab (history.back()). Either way the user lands back on the dashboard.
      const html =
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${htmlEscape(relDisp)}</title>` +
        `<style>body{background:#0f1115;color:#e6e9ef;font:14px/1.65 system-ui,"Segoe UI","Malgun Gothic","Apple SD Gothic Neo",sans-serif;margin:0;padding:18px 22px}` +
        `.wrap{max-width:860px;margin:0 auto}h1.title{font:600 14px system-ui;color:#7aa2f7;margin:0 0 4px;word-break:break-all}` +
        `.bar{color:#9aa3b2;font:12px system-ui;margin-bottom:16px}.bar a{color:#7aa2f7;text-decoration:none;border:1px solid #2a2f3a;border-radius:6px;padding:2px 9px;margin-right:8px}.bar a:hover{border-color:#7aa2f7}` +
        `.fm{color:#9aa3b2;font:12px/1.5 ui-monospace,Consolas,monospace;white-space:pre-wrap;background:#14171d;border:1px solid #2a2f3a;border-left:3px solid #2a2f3a;border-radius:6px;padding:8px 12px;margin-bottom:16px}` +
        `.md{word-wrap:break-word}.md h1,.md h2,.md h3,.md h4{line-height:1.3;margin:20px 0 8px}.md h1{font-size:23px;border-bottom:1px solid #2a2f3a;padding-bottom:5px}.md h2{font-size:19px;border-bottom:1px solid #2a2f3a;padding-bottom:4px}.md h3{font-size:16px}.md h4{font-size:14px;color:#cbd2de}` +
        `.md p{margin:9px 0}.md a{color:#7aa2f7}.md ul,.md ol{margin:8px 0;padding-left:24px}.md li{margin:3px 0}.md code{background:#1e222b;padding:1px 6px;border-radius:4px;font:12px ui-monospace,Consolas,monospace}` +
        `.md pre{background:#171a21;border:1px solid #2a2f3a;border-radius:8px;padding:12px 14px;overflow:auto}.md pre code{background:none;padding:0;font-size:12.5px;line-height:1.5}` +
        `.md blockquote{margin:10px 0;padding:2px 14px;border-left:3px solid #3a4150;color:#aab2c0}.md hr{border:0;border-top:1px solid #2a2f3a;margin:18px 0}` +
        `.md .wl{color:#7aa2f7;background:#1b2433;border-radius:4px;padding:0 5px;font-size:.95em}.md strong{color:#f0f3f9}` +
        `pre{white-space:pre-wrap;word-break:break-word;background:#171a21;border:1px solid #2a2f3a;border-radius:8px;padding:14px;font:12.5px/1.5 ui-monospace,Consolas,monospace}</style>` +
        `<div class="wrap"><div class="bar"><a href="/" onclick="if(window.history.length>1){history.back();return false}">← 뒤로</a><span>읽기 전용 · ${htmlEscape(relDisp)}</span></div>` +
        content + `</div>`;
      return send(res, 200, html, "text/html; charset=utf-8");
    }
    if (url === "/extraction") return send(res, 200, extractionPageHtml(), "text/html; charset=utf-8");
    if (url === "/api/extraction/items") return send(res, 200, JSON.stringify(await extractionItems()));
    if (url === "/api/extraction/run") {
      // Mutating route — same protections as /api/fix (POST + dashboard header + same-host origin),
      // plus a single-process guard: one extraction batch at a time, ever.
      if (req.method !== "POST") return send(res, 405, JSON.stringify({ error: "POST only" }));
      if (req.headers["x-vortex-dashboard"] !== "1") return send(res, 403, JSON.stringify({ error: "missing dashboard header" }));
      const origin2 = req.headers.origin;
      if (origin2 && !/^https?:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(origin2)) return send(res, 403, JSON.stringify({ error: "foreign origin" }));
      if (!DATA_DIR) return send(res, 400, JSON.stringify({ error: "data dir not found" }));
      let kind = "";
      let backend = "";
      let targetsRaw = [];
      // Preferred: JSON body {kind, targets:[...]} — a full backlog of long Korean rel paths
      // overflows a URL query / header-size limit. Query params kept as a fallback.
      if (/application\/json/i.test(String(req.headers["content-type"] || ""))) {
        try {
          const body = await readRequestBody(req, 512 * 1024);
          const j = JSON.parse(body || "{}");
          kind = typeof j.kind === "string" ? j.kind : "";
          backend = typeof j.backend === "string" ? j.backend : "";
          targetsRaw = Array.isArray(j.targets) ? j.targets.map((s) => String(s).trim()).filter(Boolean) : [];
        } catch {
          return send(res, 400, JSON.stringify({ error: "bad JSON body" }));
        }
      } else {
        try {
          const q = new URL(req.url, "http://localhost").searchParams;
          kind = q.get("kind") || "";
          backend = q.get("backend") || "";
          targetsRaw = (q.get("targets") || "").split(",").map((s) => s.trim()).filter(Boolean);
        } catch {
          /* bad url */
        }
      }
      if (kind !== "worklog" && kind !== "conversation") return send(res, 400, JSON.stringify({ error: "kind must be worklog|conversation" }));
      if (kind === "worklog") {
        if (!backend) backend = "codex";
        if (backend !== "claude" && backend !== "codex") return send(res, 400, JSON.stringify({ error: "backend must be claude|codex" }));
      } else {
        backend = "auto"; // conversation extraction always follows each transcript's source host
      }
      // Cap = a runaway backstop only (the whole worklog backlog is ~220): selection is no
      // longer limited to 20 — the sequential runner just takes ~1 min/item for big batches.
      if (targetsRaw.length === 0 || targetsRaw.length > 500) return send(res, 400, JSON.stringify({ error: "1..500 targets required" }));
      // Extraction is an ontos add-on feature: base alone still SHOWS the page, so a
      // missing add-on must read as "install the add-on", not as a server error (2026-08-13).
      const om = await getOntosModule();
      if (!om) {
        return send(res, 424, JSON.stringify({
          code: "ontos-addon-required",
          error: "지식그래프 추출은 ontos 애드온이 있어야 동작합니다. 인스턴스 폴더에서 `npm i @vortex-os/ontos` 실행 후 대시보드를 다시 열어 주세요.",
        }));
      }
      // single-process guard: a live marker (or a just-spawned runner that hasn't written
      // its marker yet) refuses a second batch — the UI shows 추출중 and disables buttons.
      let live = null;
      try {
        live = om?.enrich && typeof om.enrich.readExtractionRun === "function" ? om.enrich.readExtractionRun(DATA_DIR) : null;
      } catch {
        live = null;
      }
      if (live || Date.now() - extractionSpawnAt < 8000) {
        return send(res, 409, JSON.stringify({ error: "extraction already running", running: live }));
      }
      // Validate every target: inside the right subtree, right extension, exists. The
      // runner re-checks (belt+braces) — a traversal-y rel path dies here first.
      const baseDir = kind === "worklog" ? join(DATA_DIR, "worklog") : join(DATA_DIR, "_session-archive", "normalized");
      const ext = kind === "worklog" ? ".md" : ".jsonl";
      const abs = [];
      for (const rel of targetsRaw) {
        const p = resolve(DATA_DIR, rel);
        if (!p.startsWith(baseDir + sep) || !p.endsWith(ext) || !existsSync(p)) {
          return send(res, 400, JSON.stringify({ error: `invalid target: ${rel}` }));
        }
        abs.push(p);
      }
      // The runner ships WITH @vortex-os/ontos (scripts/) so every install has it; a legacy
      // instance copy in data/Tools keeps working as a fallback. The old code required the
      // data/Tools copy — a file that existed only on the author's machine, so every other
      // install got a 500 here (2026-08-13 fix).
      const packagedRunner = INSTANCE_ROOT
        ? join(INSTANCE_ROOT, "node_modules", "@vortex-os", "ontos", "scripts", "ontos-extract-runner.ps1")
        : null;
      const legacyRunner = join(DATA_DIR, "Tools", "ontos-extract-runner.ps1");
      const runner = packagedRunner && existsSync(packagedRunner) ? packagedRunner
        : existsSync(legacyRunner) ? legacyRunner : null;
      if (!runner) {
        return send(res, 424, JSON.stringify({
          code: "ontos-update-required",
          error: "설치된 ontos 애드온에 추출 러너가 없습니다 — @vortex-os/ontos를 최신 버전으로 업데이트해 주세요.",
        }));
      }
      // A big batch of long Korean paths can overflow the ~32K Windows command line —
      // hand the list over via a temp file instead (the runner deletes it after reading).
      const targetsJoined = abs.join(";");
      let runnerArgs;
      if (targetsJoined.length > 4000) {
        const tf = join(tmpdir(), `vortex-extract-targets-${Date.now()}-${Math.floor(Math.random() * 1e6)}.txt`);
        writeFileSync(tf, targetsJoined, "utf8");
        // -DataDir is explicit: the packaged runner lives under node_modules and cannot
        // derive the instance's data dir from its own location (the legacy data/Tools copy could).
        runnerArgs = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", runner, "-Kind", kind, "-Backend", backend, "-DataDir", DATA_DIR, "-TargetsFile", tf];
      } else {
        runnerArgs = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", runner, "-Kind", kind, "-Backend", backend, "-DataDir", DATA_DIR, "-Targets", targetsJoined];
      }
      // ATTACHED spawn on purpose: `detached: true` makes this pwsh exit 0 immediately
      // without running the script (reproduced 2026-07-06 — same spawn works attached,
      // pid-verified end-to-end). On Windows an attached child is NOT killed when the
      // parent exits (no job object), and the runner ingests per item, so even a server
      // restart mid-batch loses nothing beyond the in-flight item.
      const launchRunner = (exe, onError) => {
        try {
          const c = spawn(exe, runnerArgs, { stdio: "ignore", windowsHide: true, cwd: INSTANCE_ROOT || undefined });
          c.on("error", onError);
          c.unref();
          return true;
        } catch {
          onError();
          return false;
        }
      };
      // pwsh (7+) first; async spawn failure falls back to Windows PowerShell 5.1.
      launchRunner("pwsh", () => launchRunner("powershell", () => {}));
      extractionSpawnAt = Date.now();
      return send(res, 202, JSON.stringify({ started: true, kind, backend: kind === "worklog" ? backend : "source-host", targets: targetsRaw.length }));
    }
    // ── /api/code-map/* — 코드맵 페이지 전용 ─────────────────────────────────
    if (url === "/api/code-map/status") {
      if (!INSTANCE_ROOT) return send(res, 500, JSON.stringify({ error: "instance root not found" }));
      return send(res, 200, JSON.stringify(await codeMapStatus()));
    }
    if (url === "/api/code-map/job") return send(res, 200, JSON.stringify(cmJobPublic()));
    if (url === "/api/code-map/runs") {
      // 분석 실행 이력 — code-map이 남기는 추가 전용 로그(jsonl, 색인 재구축과 무관하게 보존)
      if (!INSTANCE_ROOT) return send(res, 500, JSON.stringify({ error: "instance root not found" }));
      const p = join(INSTANCE_ROOT, "data", "_indexes", "code-map.runs.jsonl");
      let runs = [];
      try {
        runs = readFileSync(p, "utf8").split("\n").filter(Boolean).slice(-30)
          .map((l) => { try { return JSON.parse(l); } catch { return null; } })
          .filter(Boolean).reverse();
      } catch { /* 아직 이력 없음 */ }
      return send(res, 200, JSON.stringify({ runs }));
    }
    if (url === "/api/code-map/symbols") {
      if (!INSTANCE_ROOT) return send(res, 500, JSON.stringify({ error: "instance root not found" }));
      let q = "", project = 0;
      try {
        const sp = new URL(req.url, "http://localhost").searchParams;
        q = (sp.get("q") || "").trim();
        project = Number(sp.get("project") || 0) || 0;
      } catch { /* bad url */ }
      if (q.length < 2 || q.length > 120) return send(res, 200, JSON.stringify({ symbols: [] }));
      const mod = await getCodeMapStoreMod();
      if (!mod) return send(res, 200, JSON.stringify({ symbols: [] }));
      let store = null;
      try {
        store = await mod.openStore(INSTANCE_ROOT, { readonly: true });
        // prefix match, exported+shortest first; LIKE escape for _ and %
        // 호출 지도의 시드가 될 수 있는 종류만 후보로 올린다 — 지역 변수까지
        // 검색에 노출돼 외톨이 노드가 그려지던 버그의 근본 수정 (2026-08-10).
        const esc = q.replace(/([%_\\])/g, "\\$1");
        const rows = store.db
          .prepare(
            `SELECT s.id, s.name, s.qualified_name, s.kind, s.line, s.exported, f.path, f.project_id
             FROM symbols s JOIN files f ON f.id = s.file_id
             WHERE s.name LIKE ? ESCAPE '\\' AND s.kind IN ('function','method','class')
               ${project ? "AND f.project_id = ?" : ""}
             ORDER BY (s.name = ?) DESC, (s.container_id IS NULL) DESC, s.exported DESC, LENGTH(s.name), s.name LIMIT 30`,
          )
          .all(...(project ? [esc + "%", project, q] : [esc + "%", q]));
        return send(res, 200, JSON.stringify({
          symbols: rows.map((r) => ({
            id: r.id, name: r.name, qname: r.qualified_name, kind: r.kind, line: r.line,
            exported: !!r.exported, file: String(r.path).replace(/\\/g, "/"), project: r.project_id,
          })),
        }));
      } catch {
        return send(res, 200, JSON.stringify({ symbols: [] }));
      } finally {
        try { store?.close(); } catch { /* already closed */ }
      }
    }
    if (url === "/api/code-map/graph") {
      if (!INSTANCE_ROOT) return send(res, 500, JSON.stringify({ error: "instance root not found" }));
      let symbol = 0, hops = 2, project = 0;
      try {
        const sp = new URL(req.url, "http://localhost").searchParams;
        symbol = Number(sp.get("symbol") || 0) || 0;
        project = Number(sp.get("project") || 0) || 0;
        hops = Math.min(3, Math.max(1, Number(sp.get("hops") || 2) || 2));
      } catch { /* bad url */ }
      if (!symbol) return send(res, 400, JSON.stringify({ error: "symbol id required" }));
      void project; // seed symbol already pins the project
      return send(res, 200, JSON.stringify(await codeMapGraph(project, symbol, hops)));
    }
    if (url === "/api/code-map/hubs") {
      // 하단 패널용 주요 함수 목록: 호출받는 횟수(incoming) 순 — Sourcetrail의
      // "심볼 중심 탐색"과 CodeScene의 "핫스팟 우선" 패턴 차용 (2026-08-10).
      if (!INSTANCE_ROOT) return send(res, 500, JSON.stringify({ error: "instance root not found" }));
      let project = 0, limit = 60;
      try {
        const sp = new URL(req.url, "http://localhost").searchParams;
        project = Number(sp.get("project") || 0) || 0;
        limit = Math.min(200, Math.max(10, Number(sp.get("limit") || 60) || 60));
      } catch { /* bad url */ }
      if (!project) return send(res, 400, JSON.stringify({ error: "project id required" }));
      const mod = await getCodeMapStoreMod();
      if (!mod) return send(res, 500, JSON.stringify({ error: "code-map not installed" }));
      let store = null;
      try {
        store = await mod.openStore(INSTANCE_ROOT, { readonly: true });
        const rows = store.db.prepare(
          `SELECT s.id, s.name, s.qualified_name AS qname, s.kind, s.line, s.exported, s.signature, s.doc, f.path,
                  (SELECT COUNT(*) FROM edges e WHERE e.dst_symbol_id = s.id AND e.kind = 'call'
                     AND e.resolution IN ('resolved','inferred')) AS incoming,
                  (SELECT COUNT(*) FROM edges e WHERE e.kind = 'call' AND e.dst_symbol_id IS NOT NULL
                     AND e.src_symbol_id IN (SELECT s2.id FROM symbols s2 WHERE s2.id = s.id OR s2.container_id = s.id)) AS outgoing
           FROM symbols s JOIN files f ON f.id = s.file_id
           WHERE f.project_id = ? AND s.container_id IS NULL AND s.kind IN ('function','class','method')
           ORDER BY incoming DESC, s.exported DESC, outgoing DESC LIMIT ?`,
        ).all(project, limit);
        const docsKo = codeMapDocsKo();
        const solution = (store.db.prepare(`SELECT solution FROM projects WHERE id = ?`).get(project) || {}).solution || "";
        return send(res, 200, JSON.stringify({
          symbols: rows.map((r) => {
            const file = String(r.path).replace(/\\/g, "/");
            return {
              id: r.id, name: r.name, qname: r.qname, kind: r.kind, line: r.line, exported: !!r.exported,
              signature: r.signature ? String(r.signature).slice(0, 160) : null,
              doc: r.doc ? String(r.doc).slice(0, 220) : null,
              docKo: docsKo[`${solution}::${file}::${r.qname || r.name}`] || null,
              file,
              incoming: r.incoming, outgoing: r.outgoing,
            };
          }),
        }));
      } catch (e) {
        return send(res, 500, JSON.stringify({ error: String(e?.message || e) }));
      } finally {
        try { store?.close(); } catch { /* already closed */ }
      }
    }
    if (url === "/api/code-map/overview") {
      // 전체 구조(파일 지도): 파일 = 노드(크기∝심볼 수, 색=언어), 임포트 = 선(굵기∝횟수).
      // 검색 없이 프로젝트만 고르면 아키텍처가 한눈에 보이는 뷰 (2026-08-10 운영자 요청).
      if (!INSTANCE_ROOT) return send(res, 500, JSON.stringify({ error: "instance root not found" }));
      let project = 0;
      try { project = Number(new URL(req.url, "http://localhost").searchParams.get("project") || 0) || 0; } catch { /* bad url */ }
      if (!project) return send(res, 400, JSON.stringify({ error: "project id required" }));
      const mod = await getCodeMapStoreMod();
      if (!mod) return send(res, 500, JSON.stringify({ error: "code-map not installed" }));
      let store = null;
      try {
        store = await mod.openStore(INSTANCE_ROOT, { readonly: true });
        const db = store.db;
        const files = db.prepare(
          `SELECT f.id, f.path, f.lang, COUNT(s.id) AS syms FROM files f
           LEFT JOIN symbols s ON s.file_id = f.id
           WHERE f.project_id = ? GROUP BY f.id`,
        ).all(project);
        const links = db.prepare(
          `SELECT i.file_id AS src, i.resolved_file_id AS dst, COUNT(*) AS n FROM imports i
           JOIN files f ON f.id = i.file_id
           WHERE f.project_id = ? AND i.resolved_file_id IS NOT NULL AND i.resolved_file_id != i.file_id
           GROUP BY i.file_id, i.resolved_file_id`,
        ).all(project);
        // 파일별 대표(내보낸) 심볼 몇 개 — 클릭 시 함수 지도로 파고드는 손잡이
        const tops = db.prepare(
          `SELECT s.file_id AS fid, s.id, s.name FROM symbols s JOIN files f ON f.id = s.file_id
           WHERE f.project_id = ? AND s.exported = 1 AND s.container_id IS NULL
             AND s.kind IN ('function','class','method') ORDER BY s.file_id, s.line`,
        ).all(project);
        const topBy = new Map();
        for (const t of tops) {
          const arr = topBy.get(t.fid) || [];
          if (arr.length < 5) { arr.push({ id: t.id, name: t.name }); topBy.set(t.fid, arr); }
        }
        // 상한: 노드가 많으면 연결도(degree)+심볼 수 상위만 남긴다
        const NODE_CAP = 260;
        const degree = new Map();
        for (const l of links) {
          degree.set(l.src, (degree.get(l.src) || 0) + l.n);
          degree.set(l.dst, (degree.get(l.dst) || 0) + l.n);
        }
        let keep = files;
        let truncated = false;
        if (files.length > NODE_CAP) {
          keep = [...files].sort((a, b) => ((degree.get(b.id) || 0) + b.syms) - ((degree.get(a.id) || 0) + a.syms)).slice(0, NODE_CAP);
          truncated = true;
        }
        const keepIds = new Set(keep.map((f) => f.id));
        return send(res, 200, JSON.stringify({
          nodes: keep.map((f) => ({
            id: f.id, path: String(f.path).replace(/\\/g, "/"), lang: f.lang, symbols: f.syms,
            degree: degree.get(f.id) || 0, top: topBy.get(f.id) || [],
          })),
          links: links.filter((l) => keepIds.has(l.src) && keepIds.has(l.dst)).map((l) => ({ source: l.src, target: l.dst, n: l.n })),
          truncated,
        }));
      } catch (e) {
        return send(res, 500, JSON.stringify({ error: String(e?.message || e) }));
      } finally {
        try { store?.close(); } catch { /* already closed */ }
      }
    }
    if (url === "/api/code-map/browse") {
      // 폴더 선택 모달용 디렉터리 목록. 브라우저의 기본 폴더 선택창은 보안상 절대
      // 경로를 내주지 않으므로, 루프백 전용 서버가 대신 나열한다 (읽기 전용 — 이름만,
      // 파일 내용은 어떤 경로로도 안 나감). fetch 전용이라 대시보드 헤더를 요구.
      if (req.headers["x-vortex-dashboard"] !== "1") return send(res, 403, JSON.stringify({ error: "missing dashboard header" }));
      let dirQ = "";
      try { dirQ = new URL(req.url, "http://localhost").searchParams.get("dir") || ""; } catch { /* bad url */ }
      const drives = [];
      for (let c = 65; c <= 90; c++) {
        const d = String.fromCharCode(c) + ":\\";
        try { if (existsSync(d)) drives.push(d); } catch { /* locked drive */ }
      }
      let dir = dirQ ? resolve(dirQ) : "";
      if (!dir) {
        const docs = join(homedir(), "Documents");
        dir = existsSync(docs) ? docs : homedir();
      }
      let entries = [];
      let error = null;
      try {
        entries = readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && !/^(\$|System Volume Information)/i.test(e.name))
          .map((e) => {
            let hasGit = false;
            try { hasGit = existsSync(join(dir, e.name, ".git")); } catch { /* denied */ }
            return { name: e.name, git: hasGit };
          })
          .sort((a, b) => (b.git - a.git) || a.name.localeCompare(b.name, "ko"));
      } catch (e) {
        error = "폴더를 열 수 없습니다 (권한 또는 경로 문제)";
      }
      const parent = dirname(dir);
      return send(res, 200, JSON.stringify({
        dir,
        parent: parent !== dir ? parent : null,
        isGit: existsSync(join(dir, ".git")),
        dirs: entries.slice(0, 400),
        drives,
        home: homedir(),
        docs: existsSync(join(homedir(), "Documents")) ? join(homedir(), "Documents") : null,
        error,
      }));
    }
    if (url === "/api/code-map/index") {
      // Mutating route — same protections as /api/fix (POST + dashboard header + same-host origin).
      if (req.method !== "POST") return send(res, 405, JSON.stringify({ error: "POST only" }));
      if (req.headers["x-vortex-dashboard"] !== "1") return send(res, 403, JSON.stringify({ error: "missing dashboard header" }));
      const orig = req.headers.origin;
      if (orig && !/^https?:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(orig)) return send(res, 403, JSON.stringify({ error: "foreign origin" }));
      if (!INSTANCE_ROOT) return send(res, 500, JSON.stringify({ error: "instance root not found" }));
      if (cmJob.running) return send(res, 409, JSON.stringify({ error: "이미 분석이 진행 중입니다", job: cmJobPublic() }));
      let solution = "", full = false;
      try {
        const body = JSON.parse((await readRequestBody(req, 64 * 1024)) || "{}");
        solution = typeof body.solution === "string" ? body.solution.trim() : "";
        full = body.full === true;
      } catch {
        return send(res, 400, JSON.stringify({ error: "bad JSON body" }));
      }
      // --full rebuilds ALL targets by design (cannot be combined with --solution)
      const args = ["index"];
      if (full) args.push("--full");
      else if (solution) {
        if (!codeMapTargets().some((t) => t.solution === solution)) return send(res, 400, JSON.stringify({ error: "unknown solution" }));
        args.push("--solution", solution);
      }
      const r = cmSpawn(args, full ? "전체 재구축" : solution ? `분석: ${solution}` : "분석(증분)");
      return send(res, r.error ? 500 : 202, JSON.stringify(r.error ? r : { started: true, job: cmJobPublic() }));
    }
    if (url === "/api/code-map/add-target") {
      // Mutating route — registers via the shim (per-machine data/_indexes/code-map.targets.json), then indexes.
      if (req.method !== "POST") return send(res, 405, JSON.stringify({ error: "POST only" }));
      if (req.headers["x-vortex-dashboard"] !== "1") return send(res, 403, JSON.stringify({ error: "missing dashboard header" }));
      const orig2 = req.headers.origin;
      if (orig2 && !/^https?:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(orig2)) return send(res, 403, JSON.stringify({ error: "foreign origin" }));
      if (!INSTANCE_ROOT) return send(res, 500, JSON.stringify({ error: "instance root not found" }));
      if (cmJob.running) return send(res, 409, JSON.stringify({ error: "이미 작업이 진행 중입니다", job: cmJobPublic() }));
      let root = "", solution = "";
      try {
        const body = JSON.parse((await readRequestBody(req, 64 * 1024)) || "{}");
        root = typeof body.root === "string" ? body.root.trim() : "";
        solution = typeof body.solution === "string" ? body.solution.trim() : "";
      } catch {
        return send(res, 400, JSON.stringify({ error: "bad JSON body" }));
      }
      if (!root) return send(res, 400, JSON.stringify({ error: "root path required" }));
      if (solution && !/^[\w.-]{1,64}$/.test(solution)) return send(res, 400, JSON.stringify({ error: "solution: 영문/숫자/._- 만" }));
      // 검증: 실제로 존재하는 디렉터리만 (경로 자체는 로컬 사용자의 선택 — loopback 전용 서버)
      const abs = resolve(INSTANCE_ROOT, root);
      let stat0 = null;
      try { stat0 = statSync(abs); } catch { /* missing */ }
      if (!stat0 || !stat0.isDirectory()) return send(res, 400, JSON.stringify({ error: `폴더가 없습니다: ${abs}` }));
      if (codeMapTargets().some((t) => resolve(INSTANCE_ROOT, t.root) === abs)) {
        return send(res, 409, JSON.stringify({ error: "이미 등록된 대상입니다" }));
      }
      const args2 = ["add-target", abs];
      if (solution) args2.push("--solution", solution);
      const r2 = cmSpawn(args2, `등록+분석: ${solution || basename(abs)}`);
      return send(res, r2.error ? 500 : 202, JSON.stringify(r2.error ? r2 : { started: true, job: cmJobPublic() }));
    }
    if (url === "/api/code-map/remove-target") {
      // Destructive route — drops a project's rows from the index and unregisters the
      // target. Same protections as the other mutating routes (POST + dashboard header
      // + same-host origin). The CLI owns the actual deletion so store-schema knowledge
      // stays in one place; the dashboard never deletes rows itself.
      if (req.method !== "POST") return send(res, 405, JSON.stringify({ error: "POST only" }));
      if (req.headers["x-vortex-dashboard"] !== "1") return send(res, 403, JSON.stringify({ error: "missing dashboard header" }));
      const orig3 = req.headers.origin;
      if (orig3 && !/^https?:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(orig3)) return send(res, 403, JSON.stringify({ error: "foreign origin" }));
      if (!INSTANCE_ROOT) return send(res, 500, JSON.stringify({ error: "instance root not found" }));
      if (cmJob.running) return send(res, 409, JSON.stringify({ error: "분석이 진행 중입니다 — 끝난 뒤에 삭제하세요", job: cmJobPublic() }));
      let solution = "", keepIndex = false, vacuum = true;
      try {
        const body = JSON.parse((await readRequestBody(req, 64 * 1024)) || "{}");
        solution = typeof body.solution === "string" ? body.solution.trim() : "";
        keepIndex = body.keepIndex === true;
        vacuum = body.vacuum !== false;
      } catch {
        return send(res, 400, JSON.stringify({ error: "bad JSON body" }));
      }
      // A NAME only — never a path. `remove-target` also accepts a path selector, so
      // letting an arbitrary string through would widen what this route can address.
      if (!solution || !/^[\w.-]{1,64}$/.test(solution)) {
        return send(res, 400, JSON.stringify({ error: "solution: 영문/숫자/._- 만 (1~64자)" }));
      }
      // Must match something that actually exists — a registered target OR an indexed
      // project (an analysis can outlive its registration). A typo then deletes nothing.
      const known = codeMapTargets().some((t) => t.solution === solution)
        || ((await codeMapStatus()).projects || []).some((p) => p.solution === solution);
      if (!known) return send(res, 404, JSON.stringify({ error: `그런 이름의 대상·분석이 없습니다: ${solution}` }));
      const args3 = ["remove-target", solution, "--yes"];
      if (keepIndex) args3.push("--keep-index");
      else if (vacuum) args3.push("--vacuum");
      const r3 = cmSpawn(args3, keepIndex ? `등록 해제: ${solution}` : `분석 삭제: ${solution}`);
      return send(res, r3.error ? 500 : 202, JSON.stringify(r3.error ? r3 : { started: true, job: cmJobPublic() }));
    }
    if (url === "/api/status") return send(res, 200, JSON.stringify(await buildStatus()));
    if (url === "/api/usage") return send(res, 200, JSON.stringify(await getUsage()));
    if (url === "/api/now") {
      const doc = await buildNow();
      return send(res, 200, JSON.stringify(commitNowDoc(doc))); // check 3: no await between this and the send
    }
    if (url === "/api/now/feeds/approve" || url === "/api/now/feeds/revoke") {
      // Approval records of authenticated sources (now-feeds.mjs). Same protections as the other changing
      // routes (POST + the dashboard's own header + a same-host or absent Origin), JSON body { id, route?: "lan", confirm? }.
      if (req.method !== "POST") return send(res, 405, JSON.stringify({ error: "POST only" }));
      if (req.headers["x-vortex-dashboard"] !== "1") return send(res, 403, JSON.stringify({ error: "missing dashboard header" }));
      const origF = req.headers.origin;
      if (origF && !/^https?:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(origF)) return send(res, 403, JSON.stringify({ error: "foreign origin" }));
      if (!INSTANCE_ROOT) return send(res, 500, JSON.stringify({ error: "instance root not found" }));
      // Only the user who owns the records may use these routes: the caller must present the nonce from the
      // owner-only lock file (another account on this PC can reach loopback but cannot read that file).
      // A request without any key is refused before the store is opened, so it never creates records or the lock.
      const key = req.headers["x-vortex-approval-key"];
      if (typeof key !== "string" || !key) return send(res, 401, JSON.stringify({ error: "approval key required" }));
      const g0 = nowApprovalStore();
      if (!g0.store) return send(res, 503, JSON.stringify({ error: g0.error }));
      if (!g0.store.keyMatches(key)) return send(res, 401, JSON.stringify({ error: "approval key required" }));
      let body;
      try { body = JSON.parse((await readRequestBody(req, 16 * 1024)) || "{}"); } catch { return send(res, 400, JSON.stringify({ error: "bad JSON body" })); }
      const id = typeof body?.id === "string" ? body.id : "";
      if (!ID_RE.test(id)) return send(res, 400, JSON.stringify({ error: "invalid id" }));
      const g = nowApprovalStore();
      if (!g.store || g.store !== g0.store) return send(res, 503, JSON.stringify({ error: g.error || "approval store changed" }));
      if (url.endsWith("/revoke")) {
        // Synchronous from here to the answer: the file is written first, then this process forgets every request,
        // cache entry and history of the source, and only then does the caller hear "revoked".
        // both addresses of the source (outside and LAN) are revoked together
        const r = revokeStep({ store: g.store, id });
        if (r.body.revoked) {
          if (r.body.persisted === false) for (const k of [id, recordKey(id, "lan")]) nowRevokedUnsaved.add(k);
          nowForgetApproved(id);
        }
        return send(res, r.status, JSON.stringify(r.body));
      }
      const cfg = nowConfig();
      if (cfg.failed) return send(res, 409, JSON.stringify({ error: "config unreadable" }));
      const route = body.route === "lan" ? "lan" : "outside";
      const lk = lookupEntry(cfg, id, route);
      if (!lk.entry) return send(res, lk.status, JSON.stringify({ error: lk.error }));
      const confirm = typeof body.confirm === "string" ? body.confirm : undefined;
      const r = await approveStep({ store: g.store, entry: lk.entry, confirm, instanceRoot: INSTANCE_ROOT });
      if (r.body.approved) {
        nowRevokedUnsaved.delete(recordKey(id, route));
        nowForgetApproved(id); // anything fetched under an earlier approval is void
        syncNowRefreshers(cfg.sources);
        nowAppliedRejected = cfg.rejected;
        nowKickRefresher(id);
      }
      return send(res, r.status, JSON.stringify(r.body));
    }
    // Cheap launcher probe — identity only, none of buildStatus's file-system sweep.
    if (url === "/api/server") return send(res, 200, JSON.stringify({ server: serverIdentity() }));
    if (url === "/api/health") return send(res, 200, JSON.stringify(await getHealth((req.url || "").includes("force=1"))));
    if (url === "/api/fix") {
      // Mutating route (one of several — see also /api/extraction/run and the /api/code-map/*
      // POST routes). Runs only an ALLOWLISTED action (FIX_ACTIONS), only on POST, only with the
      // dashboard's own custom header + a same-host (or absent) Origin — so a random web page you
      // visit cannot CSRF localhost into running `npm audit fix` etc.
      if (req.method !== "POST") return send(res, 405, JSON.stringify({ error: "POST only" }));
      if (req.headers["x-vortex-dashboard"] !== "1") return send(res, 403, JSON.stringify({ error: "missing dashboard header" }));
      const origin = req.headers.origin;
      if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(origin)) return send(res, 403, JSON.stringify({ error: "foreign origin" }));
      let key = "";
      try {
        key = new URL(req.url, "http://localhost").searchParams.get("key") || "";
      } catch {
        /* bad url */
      }
      // own-property only — so "__proto__"/"toString"/"constructor" can't slip past as "known" keys.
      if (!Object.hasOwn(FIX_ACTIONS, key)) return send(res, 400, JSON.stringify({ error: "unknown fix key" }));
      if (!INSTANCE_ROOT) return send(res, 400, JSON.stringify({ error: "instance root not found — fixes unavailable" }));
      const action = FIX_ACTIONS[key];
      if (action.argv === null) return send(res, 400, JSON.stringify({ error: "fix unavailable" }));
      const cwd = INSTANCE_ROOT;
      const outputOf = (stdout, stderr) => `${stdout || ""}\n${stderr || ""}`.trim().slice(-4000) || "(no output)";
      const done = (err, stdout, stderr) => send(res, 200, JSON.stringify({ key, label: action.label, ok: !err, output: outputOf(stdout, stderr) }));
      if (action.shell) {
        // The only shell action is `npm audit fix` (fixed literal strings, no interpolation). It exits 1
        // whenever vulnerabilities remain, even when it changed nothing, so its exit code alone cannot
        // tell "broken" from "nothing more it can do". Follow it with `npm audit --json` (also exits 1
        // while any remain; its stdout is still the report) and send a validated summary
        // (audit-result.mjs): result = clean | remaining | failed | unknown, plus the counts.
        exec(action.shell, { cwd, timeout: 180000, windowsHide: true }, (err, stdout, stderr) => {
          exec("npm audit --json", { cwd, timeout: 60000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (_auditErr, auditStdout) => {
            let packageJsonText = null;
            try {
              packageJsonText = readFileSync(join(cwd, "package.json"), "utf8");
            } catch {
              /* no package.json → no overrides */
            }
            const { ok, result, audit } = auditFixOutcome({ fixOk: !err, auditStdout, packageJsonText });
            send(res, 200, JSON.stringify({ key, label: action.label, ok, result, audit, output: outputOf(stdout, stderr) }));
          });
        });
        return;
      }
      execFile(process.execPath, action.argv, { cwd, timeout: 180000, windowsHide: true }, done);
      return;
    }
    return send(res, 404, JSON.stringify({ error: "not found" }));
  } catch (e) {
    send(res, 500, JSON.stringify({ error: String((e && e.message) || e) }));
  }
});

// ── auto-exit: shut down when the LAST AI session (any host) closes ─────────
// The user's ORIGINAL spec was "when Claude closes, the dashboard stops". The singleton launcher (one
// dashboard shared across many terminals / hosts) later dropped that shutdown. Restored 2026-06-26 as
// the CORRECT form: stop only when the LAST AI session is gone — Claude Code AND Codex, not Claude-only.
//
// "How many AI agent sessions are open?" — counts BOTH hosts with the SAME filters as
// liveAgentProcessCounts(), so the panel and the shutdown agree. Claude Code = native claude.exe (minus
// Desktop's AnthropicClaude install + Electron --type= children) OR an npm node.exe wrapper
// (node_modules/[@anthropic-ai/]claude) — counting the node.exe wrapper fixes the old "npm install →
// claude.exe count is 0 → false shutdown" caveat, so auto-exit is now safe on either build. Codex =
// native codex.exe OR node.exe running @openai/codex/bin/codex.js. Background ontos extraction workers
// (claude.exe carrying VORTEX_ONTOS_WORKER) ARE counted on purpose: while the autopilot is grinding —
// often unattended — the dashboard should stay up so the run can be watched; it exits once that ends too.
// Returns null on a failed probe → "unknown", which NEVER counts as zero (uncertainty must not shut down).
function countAgentSessions() {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      const script =
        "$p=Get-CimInstance Win32_Process; " +
        "$claude=@($p|Where-Object { " +
          "($_.Name -ieq 'claude.exe' -and $_.ExecutablePath -notmatch 'AnthropicClaude' -and $_.CommandLine -notmatch '--type=') -or " +
          "($_.Name -ieq 'node.exe' -and $_.CommandLine -match 'node_modules[\\\\/](?:@anthropic-ai[\\\\/])?claude') " +
        "}).Count; " +
        "$native=@($p|Where-Object { $_.Name -ieq 'codex.exe' }).Count; " +
        "if($native -gt 0){$codex=$native}else{$codex=@($p|Where-Object { $_.Name -ieq 'node.exe' -and $_.CommandLine -match '@openai[\\\\/]codex[\\\\/]bin[\\\\/]codex\\.js' }).Count}; " +
        "Write-Output ($claude + $codex)";
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
        { timeout: 4000, windowsHide: true }, (err, stdout) => {
          if (err) return resolve(null); // probe failed → unknown (never treat as 0)
          const n = Number.parseInt(String(stdout).trim(), 10);
          resolve(Number.isFinite(n) ? n : null);
        });
    } else {
      // Linux/mac: claude + codex by process name; pgrep exit 1 = no match = 0, any other error = unknown.
      execFile("pgrep", ["-x", "claude"], { timeout: 4000, windowsHide: true }, (e1, o1) => {
        const c = e1 ? (e1.code === 1 ? 0 : null) : String(o1).split(/\r?\n/).filter(Boolean).length;
        execFile("pgrep", ["-x", "codex"], { timeout: 4000, windowsHide: true }, (e2, o2) => {
          const x = e2 ? (e2.code === 1 ? 0 : null) : String(o2).split(/\r?\n/).filter(Boolean).length;
          const known = (c || 0) + (x || 0);
          if (known > 0) return resolve(known);               // at least one host CONFIRMED alive → keep running
          if (c === null || x === null) return resolve(null); // total looks 0 but a probe was unknown → unknown, never shut down
          resolve(0);                                         // both probes succeeded and both 0 → confirmed zero
        });
      });
    }
  });
}
// Exit only after the count is a CONFIRMED 0 for two consecutive checks (~2 min grace) — a failed
// probe (null) resets the streak, so uncertainty never triggers a shutdown.
function startAutoExitMonitor() {
  const CHECK_MS = 60_000, NEEDED = 2;
  let zeroStreak = 0;
  setInterval(async () => {
    const n = await countAgentSessions();
    if (n === null) { zeroStreak = 0; return; }
    if (n <= 0) {
      if (++zeroStreak >= NEEDED) {
        console.log("[dashboard] no AI session (Claude/Codex) left — self-exiting");
        process.exit(0);
      }
    } else {
      zeroStreak = 0;
    }
  }, CHECK_MS);
}

function listen(port, triesLeft = 10) {
  server.once("error", (e) => {
    if (e.code === "EADDRINUSE" && SINGLETON) {
      console.log(`[dashboard] port ${port} already serving — another instance owns it; exiting (singleton)`);
      process.exit(0);
    }
    if (e.code === "EADDRINUSE" && triesLeft > 0) {
      listen(port + 1, triesLeft - 1);
    } else {
      console.error(`[dashboard] could not listen: ${e.message}`);
      process.exit(1);
    }
  });
  server.listen(port, "127.0.0.1", () => {
    // the approval records' lock names this port, so `vortex dashboard feeds` finds the owner
    nowListenPort = port;
    if (nowApprovals && !nowApprovals.closed) nowApprovals.announce({ port });
    const u = `http://127.0.0.1:${port}/`;
    console.log(`[dashboard] VortEX status dashboard on ${u}${PKG_VERSION ? ` (base ${PKG_VERSION})` : ""}`);
    console.log(`[dashboard] data dir: ${DATA_DIR || "(NOT FOUND — pass --data-dir)"}`);
    if (PAGES_DIR) console.log(`[dashboard] pages dir: ${PAGES_DIR}`);
    console.log(`[dashboard] loopback only · viewing never changes records (explicit buttons only) · Ctrl-C to stop`);
    if (AUTO_EXIT) {
      console.log(`[dashboard] auto-exit on · will stop when the last AI session (Claude/Codex) closes`);
      startAutoExitMonitor();
    }
    if (OPEN) {
      const cmd = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
      const args = process.platform === "win32" ? ["/c", "start", "", u] : [u];
      try {
        execFile(cmd, args, { windowsHide: true });
      } catch {
        /* opening is best-effort */
      }
    }
  });
}
// Background collector (CPU, memory, GPU). Test hook: VORTEX_DASHBOARD_COLLECTOR_RUNNER names a module
// whose default export replaces the command runner, so tests need no real GPU.
let collectorRunner;
if (process.env.VORTEX_DASHBOARD_COLLECTOR_RUNNER) {
  try { collectorRunner = (await import(pathToFileURL(process.env.VORTEX_DASHBOARD_COLLECTOR_RUNNER).href)).default; } catch { /* default runner */ }
}
// With the test runner hook the commands are fixed bare names: the fake runner does not care what is installed
// on this PC.
const collectorCommands = collectorRunner ? { nvidia: "nvidia-smi", powershell: "powershell.exe" } : resolveCommands();
const collector = createCollector({ run: collectorRunner, commands: collectorCommands });
// Local AI tool detection (dashboard/ai-detect.mjs): process list only, no network, command lines never leave
// the scanner. Config: `dashboard.aiDetect: false` turns it off, `dashboard.aiTools` adds registry entries.
// Test hook: VORTEX_DASHBOARD_AI_PROCS names a JSON file { procs, gpuPids } that replaces the real process scan
// (the collector test hook alone also replaces it, with an empty list).
const aiProcsFile = process.env.VORTEX_DASHBOARD_AI_PROCS;
// One config reader for the scanner and the runtime watcher (the same fail-closed rules for both).
const dashboardConfig = INSTANCE_ROOT ? createConfigReader({ readFile: () => readFileAsync(join(INSTANCE_ROOT, ".agent", "vortex.json"), "utf8"), log: (m) => console.log(m) }) : async () => ({});
const aiDetector = createAiDetector({
  commands: collectorCommands,
  getConfig: dashboardConfig,
  // with the collector test hook and no process file the scan sees an empty process list (tests stay hermetic)
  listProcesses: aiProcsFile ? async () => JSON.parse(await readFileAsync(aiProcsFile, "utf8")) : collectorRunner ? async () => ({ procs: [], gpuPids: null }) : undefined,
});
aiDetector.start();
// Opt-in local runtime queries (dashboard/runtime-api.mjs): only the runtimes enabled in `dashboard.localRuntimes`
// are asked, on 127.0.0.1, in the background. Nothing configured (the default) means no request at all.
const runtimeWatcher = createRuntimeWatcher({ getConfig: dashboardConfig });
runtimeWatcher.start();
// Wait for the first sample, at most 3 s, then listen either way (GPU fields stay absent until a success).
await collector.startupWait();
collector.start();
// Meter history of this PC. The sampler looks every second and records each group of values (CPU, memory,
// GPU) once, when the collector has a NEW observation of it; a group that was not refreshed (a stuck probe)
// leaves a null instead of repeating the old value.
const localHistSeen = {};
function sampleLocalHist() { nowHist.observeLocal(Date.now(), [{ id: "local", meters: collector.meters({ maxAgeMs: 7500, seen: localHistSeen }) }]); }
sampleLocalHist();
{ const t = setInterval(sampleLocalHist, 1000); if (t.unref) t.unref(); }
// Remote sources refresh in the background from the start, so the first /api/now already has their reports.
{ const c = nowConfig(); if (!c.failed) { syncNowRefreshers(c.sources); nowAppliedRejected = c.rejected; } }
// the approval records' lock is released on a normal exit; a killed server leaves it to be taken over (owner gone)
process.on("exit", () => { try { nowApprovals?.close(); } catch { /* best effort */ } });
listen(WANT_PORT);
