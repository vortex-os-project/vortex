#!/usr/bin/env node
// Verify scenarios for @vortex-os/memory-extended/sessionArchive
// Run after `npm run build`. Exits 0 on full pass, 1 if any scenario fails.

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, cpSync, rmSync, readFileSync, writeFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import {
  stripAnsi,
  applyRedact,
  deriveTurnIdsByUserBoundary,
  SessionArchiveStore,
  ingest,
  claudeCodeAdapter,
  codexAdapter,
  geminiAdapter,
  claudeDesktopAdapter,
  MAX_TRANSCRIPT_BYTES,
} from "../dist/sessionArchive/index.js";
import {
  Consolidator,
  collectRecentSessions,
  loadRejectedFingerprints,
  recordRejection,
  resetRejected,
} from "../dist/consolidate/index.js";
import {
  MemorySqliteStore,
  driftCheck,
  rebuildFromMemoryDir,
} from "../dist/sqlite/index.js";
import {
  MemoryVectorStore,
  BruteForceBackend,
  normalize,
  segmentByEmbedding,
  buildTurnUnits,
  SessionChunkStore,
  rebuildSessionVectors,
} from "../dist/vector/index.js";
import {
  recall,
  parseIntent,
  renderRecallHits,
  fuse,
  fusionKey,
  fetchK,
  TOOL_RESULT_MULTIPLIER,
} from "../dist/recall/index.js";
import {
  createRecallServer,
  recallToolDefinition,
  RECALL_TOOL_NAME,
  runRecall,
  DEFAULT_SERVER_KEY,
  claudeDesktopConfigPath,
  buildRecallServerEntry,
  mergeServerEntry,
  parseExistingConfig,
  serializeConfig,
  LIST_MEMORIES_TOOL_NAME,
  GET_MEMORY_TOOL_NAME,
  listMemoriesToolDefinition,
  getMemoryToolDefinition,
  runListMemories,
  runGetMemory,
  SUGGEST_DOCUMENT_TOOL_NAME,
  WRITE_DOCUMENT_TOOL_NAME,
  DECLINE_DOCUMENT_TOOL_NAME,
  suggestDocumentToolDefinition,
  writeDocumentToolDefinition,
  declineDocumentToolDefinition,
  runSuggestDocument,
  runWriteDocument,
  runDeclineDocument,
} from "../dist/mcp/index.js";

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.message}`);
    failed++;
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.message}`);
    failed++;
  }
}

console.log("");
console.log("[memory-extended / sessionArchive] verify scenarios");
console.log("=".repeat(64));

// ─── 1. normalize helpers ──────────────────────────────────────
console.log("\n1. normalize helpers");

check("stripAnsi removes CSI color sequences", () => {
  const input = "\x1b[31mred\x1b[0m + \x1b[1;32mbold-green\x1b[0m";
  assert.equal(stripAnsi(input), "red + bold-green");
});

check("stripAnsi leaves plain text intact", () => {
  assert.equal(stripAnsi("hello world"), "hello world");
});

check("deriveTurnIdsByUserBoundary advances on user_message", () => {
  const events = [
    { kind: "user_message" },
    { kind: "assistant_message" },
    { kind: "tool_call" },
    { kind: "user_message" },
    { kind: "assistant_message" },
  ];
  const turns = deriveTurnIdsByUserBoundary(events);
  assert.deepEqual([...turns], ["turn-0", "turn-0", "turn-0", "turn-1", "turn-1"]);
});

check("applyRedact returns fresh session, original untouched", () => {
  const session = {
    host: "claude-code",
    sessionId: "s1",
    cwd: "/x",
    startedAt: "2026-01-01T00:00:00Z",
    events: [
      { kind: "user_message", turnId: "t0", at: "2026-01-01T00:00:00Z", text: "Bearer: abc123" },
    ],
  };
  const redacted = applyRedact(session, {
    redact: (ev) => (ev.kind === "user_message" ? { ...ev, text: "[REDACTED]" } : ev),
  });
  assert.equal(redacted.events[0].text, "[REDACTED]");
  assert.equal(session.events[0].text, "Bearer: abc123");
});

check("applyRedact noop when no hook provided", () => {
  const session = { host: "x", sessionId: "s", cwd: "", startedAt: "", events: [] };
  assert.equal(applyRedact(session, undefined), session);
  assert.equal(applyRedact(session, {}), session);
});

// ─── 2. SessionArchiveStore ────────────────────────────────────
console.log("\n2. SessionArchiveStore");

const tmp = mkdtempSync(join(tmpdir(), "vortex-sessionArchive-"));

try {
  const store = new SessionArchiveStore(tmp);

  check("archive directory paths resolved", () => {
    assert.ok(store.archiveDir.endsWith("_session-archive"));
    assert.ok(store.rawDir.endsWith("raw"));
    assert.ok(store.normalizedDir.endsWith("normalized"));
  });

  check("hasIngested false on unknown session", () => {
    assert.equal(store.hasIngested("claude-code", "unknown", 0), false);
  });

  const session = {
    host: "claude-code",
    sessionId: "test-session-1",
    cwd: "/test/cwd",
    startedAt: "2026-05-28T12:00:00Z",
    endedAt: "2026-05-28T12:05:00Z",
    model: "claude-opus-4-7",
    events: [
      { kind: "user_message", turnId: "turn-0", at: "2026-05-28T12:00:00Z", text: "hello" },
      { kind: "assistant_message", turnId: "turn-0", at: "2026-05-28T12:00:05Z", text: "world" },
      { kind: "tool_call", turnId: "turn-0", at: "2026-05-28T12:00:10Z", name: "bash", input: { cmd: "ls" }, toolUseId: "tu-1" },
      { kind: "tool_result", turnId: "turn-0", at: "2026-05-28T12:00:11Z", toolUseId: "tu-1", content: "file1.txt" },
    ],
  };

  // A REAL raw source file: rows WITH a raw copy store the source clock
  // verbatim, which is what the exact-mtime assertions below pin. (A raw-less
  // row intentionally stores the normalized file's own clock instead — see
  // writeSession — covered by the reindex tests.)
  const rawSrc = join(tmp, "src-test-session-1.jsonl");
  writeFileSync(rawSrc, '{"type":"x"}\n', "utf8");

  check("writeSession persists + hasIngested true at same mtime", () => {
    store.writeSession(session, rawSrc, 1000);
    assert.equal(store.hasIngested("claude-code", "test-session-1", 1000), true);
  });

  check("hasIngested false when mtime advanced past stored", () => {
    assert.equal(store.hasIngested("claude-code", "test-session-1", 1500), false);
  });

  check("listIngested returns the row", () => {
    const rows = store.listIngested();
    const match = rows.find((r) => r.sessionId === "test-session-1");
    assert.ok(match, "session should be listed");
    assert.equal(match.host, "claude-code");
    assert.equal(match.mtimeMs, 1000);
  });

  check("writeSession idempotent — same id, higher mtime replaces", () => {
    const updated = {
      ...session,
      events: [
        ...session.events,
        { kind: "user_message", turnId: "turn-1", at: "2026-05-28T12:01:00Z", text: "follow-up" },
      ],
    };
    store.writeSession(updated, rawSrc, 2000);
    const rows = store.listIngested();
    const match = rows.find((r) => r.sessionId === "test-session-1");
    assert.equal(match.mtimeMs, 2000);
  });

  check("listSessions: reviewed_at is null before any review", () => {
    const match = store.listSessions().find((r) => r.sessionId === "test-session-1");
    assert.ok(match, "session should be listed");
    assert.equal(match.reviewedAt, null);
  });

  check("onlyUnreviewed includes a never-reviewed session", () => {
    const rows = store.listSessions({ onlyUnreviewed: true });
    assert.ok(rows.some((r) => r.sessionId === "test-session-1"));
  });

  check("markReviewed stamps reviewed_at; onlyUnreviewed then excludes it", () => {
    store.markReviewed("claude-code", "test-session-1", "2026-05-30T21:00:00Z");
    const reviewed = store.listSessions().find((r) => r.sessionId === "test-session-1");
    assert.equal(reviewed.reviewedAt, "2026-05-30T21:00:00Z");
    const unreviewed = store.listSessions({ onlyUnreviewed: true });
    assert.ok(!unreviewed.some((r) => r.sessionId === "test-session-1"));
  });

  check("migrate adds reviewed_at to a pre-existing old-schema DB", () => {
    const oldTmp = mkdtempSync(join(tmpdir(), "vortex-sessionArchive-old-"));
    mkdirSync(join(oldTmp, "_session-archive"), { recursive: true });
    const dbPath = join(oldTmp, "_session-archive", "metadata.sqlite");
    const raw = new Database(dbPath);
    raw.exec(`CREATE TABLE ingested_sessions (
      host TEXT NOT NULL, session_id TEXT NOT NULL, cwd TEXT NOT NULL,
      started_at TEXT NOT NULL, ended_at TEXT, model TEXT, event_count INTEGER NOT NULL,
      raw_path TEXT NOT NULL, normalized_path TEXT NOT NULL, ingested_at TEXT NOT NULL,
      source_mtime_ms INTEGER NOT NULL, PRIMARY KEY (host, session_id));`);
    raw.prepare(`INSERT INTO ingested_sessions
      (host, session_id, cwd, started_at, ended_at, model, event_count, raw_path, normalized_path, ingested_at, source_mtime_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run("claude-code", "old-1", "/x", "2026-05-01T00:00:00Z", null, null, 1, "", "n.jsonl", "2026-05-01T00:00:00Z", 1);
    raw.close();
    // Opening the store runs migrate() — the old DB gains the reviewed_at column.
    const migrated = new SessionArchiveStore(oldTmp);
    const old = migrated.listSessions().find((r) => r.sessionId === "old-1");
    assert.ok(old, "old row present after migration");
    assert.equal(old.reviewedAt, null);
    migrated.markReviewed("claude-code", "old-1", "2026-05-30T22:00:00Z");
    assert.equal(
      migrated.listSessions().find((r) => r.sessionId === "old-1").reviewedAt,
      "2026-05-30T22:00:00Z",
    );
    migrated.close();
    rmSync(oldTmp, { recursive: true, force: true });
  });

  check("reindexFromNormalized indexes normalized files missing from the DB (cross-PC pull)", () => {
    // PC #1: ingest a session → writes normalized text + a DB row.
    const srcDir = mkdtempSync(join(tmpdir(), "vortex-reindex-src-"));
    const s1 = new SessionArchiveStore(srcDir);
    s1.writeSession({
      host: "claude-code",
      sessionId: "pulled-1",
      cwd: "/other-pc",
      startedAt: "2026-05-29T10:00:00Z",
      endedAt: "2026-05-29T10:01:00Z",
      model: "m",
      events: [
        { kind: "user_message", turnId: "t0", at: "2026-05-29T10:00:00Z", text: "from the other PC" },
        { kind: "assistant_message", turnId: "t0", at: "2026-05-29T10:00:05Z", text: "noted" },
      ],
    }, null, 500);
    s1.close();

    // PC #2: only the normalized text arrives (via git); the DB is gitignored,
    // so it starts empty here.
    const dstDir = mkdtempSync(join(tmpdir(), "vortex-reindex-dst-"));
    mkdirSync(join(dstDir, "_session-archive"), { recursive: true });
    cpSync(
      join(srcDir, "_session-archive", "normalized"),
      join(dstDir, "_session-archive", "normalized"),
      { recursive: true },
    );
    const s2 = new SessionArchiveStore(dstDir);
    assert.equal(s2.listIngested().length, 0, "fresh DB has no rows before reindex");

    const r = s2.reindexFromNormalized();
    assert.equal(r.indexed, 1);
    assert.deepEqual([...r.sessionIds], ["pulled-1"]);
    const listed = s2.listSessions().find((x) => x.sessionId === "pulled-1");
    assert.ok(listed, "reindexed session is listed");
    assert.equal(listed.eventCount, 2);
    assert.equal(listed.reviewedAt, null, "a pulled session starts unreviewed");
    // events were reconstructed from the normalized JSONL, not just metadata
    assert.equal(s2.readSessionEvents("claude-code", "pulled-1").length, 2);
    // idempotent: a second pass finds nothing new
    assert.equal(s2.reindexFromNormalized().indexed, 0);

    s2.close();
    rmSync(srcDir, { recursive: true, force: true });
    rmSync(dstDir, { recursive: true, force: true });
  });

  check("reindexFromNormalized refreshes a PULLED session whose file grew; local rows untouched", () => {
    // A pulled session (raw_path "") whose normalized file is updated by a
    // later git pull (mid-life streaming) must be re-indexed; a locally
    // ingested session (raw_path set) must never be refreshed by this path.
    const root = mkdtempSync(join(tmpdir(), "vortex-reindex-upd-"));
    const mm = join(root, "_session-archive", "normalized", "2026", "09", "claude-code");
    mkdirSync(mm, { recursive: true });
    const header = JSON.stringify({
      kind: "session_header", host: "claude-code", sessionId: "upd-1", cwd: "/x",
      startedAt: "2026-09-01T00:00:00Z", endedAt: "2026-09-01T00:01:00Z", model: "m",
    });
    const ev = (i) => JSON.stringify({ kind: "user_message", turnId: `t${i}`, at: "2026-09-01T00:00:00Z", text: `line ${i}` });
    const file = join(mm, "upd-1.jsonl");
    writeFileSync(file, header + "\n" + ev(0) + "\n", "utf8");
    const past = (Date.now() - 60_000) / 1000;
    utimesSync(file, past, past);

    const s = new SessionArchiveStore(root);
    try {
      assert.equal(s.reindexFromNormalized().indexed, 1, "first snapshot indexed");
      assert.equal(s.readSessionEvents("claude-code", "upd-1").length, 1);
      assert.equal(s.reindexFromNormalized().indexed, 0, "unchanged file is skipped");

      // the file GROWS (a later pull) — strictly newer mtime
      writeFileSync(file, header + "\n" + ev(0) + "\n" + ev(1) + "\n", "utf8");
      const now = Date.now() / 1000;
      utimesSync(file, now, now);
      const r = s.reindexFromNormalized();
      assert.equal(r.indexed, 1, "updated pulled file must be re-indexed");
      assert.equal(s.readSessionEvents("claude-code", "upd-1").length, 2, "events refreshed to the new snapshot");
      assert.equal(s.reindexFromNormalized().indexed, 0, "idempotent after refresh");

      // locally-ingested row (raw copy present): touching its normalized file must NOT refresh it
      const rawSrc = join(root, "local-src.jsonl");
      writeFileSync(rawSrc, '{"type":"x"}\n', "utf8");
      s.writeSession({
        host: "claude-code", sessionId: "local-1", cwd: "/x",
        startedAt: "2026-09-01T01:00:00Z", endedAt: "2026-09-01T01:01:00Z", model: "m",
        events: [{ kind: "user_message", turnId: "t0", at: "2026-09-01T01:00:00Z", text: "local" }],
      }, rawSrc, 1_000);
      const localFile = join(root, "_session-archive", "normalized", "2026", "09", "claude-code", "local-1.jsonl");
      const future = (Date.now() + 60_000) / 1000;
      utimesSync(localFile, future, future);
      assert.equal(s.reindexFromNormalized().indexed, 0, "local rows are never refreshed by reindex");
      assert.equal(s.readSessionEvents("claude-code", "local-1").length, 1);

      // RAW-LESS local row (directory-backed host: no raw copy, LOGICAL source
      // clock): origin='local' must keep it out of reindex update detection,
      // and its stored clock must stay the source's own — a logical time the
      // wall clock has nothing to do with — so hasIngested still sees later
      // source updates (the Claude Desktop regression a review caught).
      s.writeSession({
        host: "claude-desktop", sessionId: "rawless-1", cwd: "/x",
        startedAt: "2026-09-01T02:00:00Z", endedAt: "2026-09-01T02:01:00Z", model: "m",
        events: [{ kind: "user_message", turnId: "t0", at: "2026-09-01T02:00:00Z", text: "desktop" }],
      }, null, 5_000);
      const rl = s.listIngested().find((r) => r.sessionId === "rawless-1");
      assert.equal(rl.mtimeMs, 5_000, "raw-less local row must keep the SOURCE (logical) clock");
      assert.equal(s.hasIngested("claude-desktop", "rawless-1", 6_000), false, "a later logical update must still be detected");
      assert.equal(s.reindexFromNormalized().indexed, 0, "a raw-less LOCAL row must not be treated as pulled");
    } finally {
      s.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  check("origin backfill: raw copy→local, raw-less file-host→pulled, raw-less desktop→unknown", () => {
    // A pre-`origin` DB: the column is added and backfilled on first open.
    const migDir = mkdtempSync(join(tmpdir(), "vortex-origin-mig-"));
    mkdirSync(join(migDir, "_session-archive"), { recursive: true });
    const dbPath = join(migDir, "_session-archive", "metadata.sqlite");
    const legacy = new Database(dbPath);
    legacy.exec(`CREATE TABLE ingested_sessions (
      host TEXT NOT NULL, session_id TEXT NOT NULL, cwd TEXT NOT NULL,
      started_at TEXT NOT NULL, ended_at TEXT, model TEXT,
      event_count INTEGER NOT NULL, raw_path TEXT NOT NULL,
      normalized_path TEXT NOT NULL, ingested_at TEXT NOT NULL,
      reviewed_at TEXT, source_mtime_ms INTEGER NOT NULL,
      PRIMARY KEY (host, session_id));`);
    const ins = legacy.prepare("INSERT INTO ingested_sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
    ins.run("claude-code", "m-raw", "/x", "2026-01-01T00:00:00Z", null, null, 1, "raw/claude-code/m-raw.jsonl", "normalized/x.jsonl", "2026-01-01T00:00:00Z", null, 1000);
    ins.run("claude-code", "m-pulled", "/x", "2026-01-01T00:00:00Z", null, null, 1, "", "normalized/y.jsonl", "2026-01-01T00:00:00Z", null, 1000);
    ins.run("claude-desktop", "m-desk", "/x", "2026-01-01T00:00:00Z", null, null, 1, "", "normalized/z.jsonl", "2026-01-01T00:00:00Z", null, 1000);
    legacy.close();
    const migStore = new SessionArchiveStore(migDir);
    migStore.close();
    const probe = new Database(dbPath, { readonly: true });
    const rows = Object.fromEntries(
      probe.prepare("SELECT session_id, origin FROM ingested_sessions").all().map((r) => [r.session_id, r.origin]),
    );
    probe.close();
    rmSync(migDir, { recursive: true, force: true });
    assert.equal(rows["m-raw"], "local", "raw copy proves local");
    assert.equal(rows["m-pulled"], "pulled", "raw-less file-host row backfills as pulled");
    assert.equal(rows["m-desk"], "", "ambiguous desktop row stays unknown (status-quo, never hijacked)");
  });

  check("writeSession rejects a path-traversal sessionId (no file escapes the archive)", () => {
    // A malicious / malformed adapter-supplied sessionId must not write outside
    // _session-archive/. Mirror of base validateSegment + assertContained.
    const travDir = mkdtempSync(join(tmpdir(), "vortex-traversal-"));
    const ts = new SessionArchiveStore(travDir);
    try {
      const evil = {
        host: "claude-code",
        sessionId: "../../evil",
        cwd: "/x",
        startedAt: "2026-05-29T10:00:00Z",
        events: [{ kind: "user_message", turnId: "t0", at: "2026-05-29T10:00:00Z", text: "x" }],
      };
      // normalized write path validates the sessionId segment → throws.
      assert.throws(() => ts.writeSession(evil, null, 1000), /sessionId|separators|outside the archive/);
      // and the traversal target was never created on disk
      let escaped = false;
      try { readFileSync(join(travDir, "evil.jsonl"), "utf8"); escaped = true; } catch { /* expected */ }
      try { readFileSync(join(tmpdir(), "evil.jsonl"), "utf8"); escaped = true; } catch { /* expected */ }
      assert.equal(escaped, false, "no file written outside the archive dir");

      // raw-copy path: a traversal sessionId with a real source file must also be refused.
      const realSrc = join(travDir, "src.jsonl");
      writeFileSync(realSrc, '{"type":"x"}\n', "utf8");
      assert.throws(
        () => ts.writeSession({ ...evil, sessionId: "../../raw-evil" }, realSrc, 1000),
        /sessionId|separators|outside the archive/,
      );
      let rawEscaped = false;
      try { readFileSync(join(tmpdir(), "raw-evil.jsonl"), "utf8"); rawEscaped = true; } catch { /* expected */ }
      assert.equal(rawEscaped, false, "raw copy did not escape the archive dir");
    } finally {
      ts.close();
      rmSync(travDir, { recursive: true, force: true });
    }
  });

  check("normalized files are host-segregated — same sessionId across hosts does not collide", () => {
    const started = "2026-05-28T12:00:00Z";
    const mk = (host, text) => ({
      host, sessionId: "dup-id", cwd: "/x", startedAt: started, endedAt: started,
      events: [{ kind: "user_message", turnId: "t0", at: started, text }],
    });
    store.writeSession(mk("claude-code", "from claude code"), null, 3000);
    store.writeSession(mk("codex", "from codex"), null, 3000);
    // Both DB rows survive — the key is (host, sessionId).
    const rows = store.listIngested().filter((r) => r.sessionId === "dup-id");
    assert.equal(rows.length, 2, "both hosts' rows present for the shared id");
    // Two distinct on-disk normalized files under a host subdir — neither overwritten.
    const ccFile = join(store.normalizedDir, "2026", "05", "claude-code", "dup-id.jsonl");
    const cxFile = join(store.normalizedDir, "2026", "05", "codex", "dup-id.jsonl");
    assert.ok(readFileSync(ccFile, "utf8").includes("from claude code"), "claude-code file intact");
    assert.ok(readFileSync(cxFile, "utf8").includes("from codex"), "codex file intact");
    assert.equal(store.readSessionEvents("claude-code", "dup-id").length, 1);
    assert.equal(store.readSessionEvents("codex", "dup-id").length, 1);
  });

  check("writeNormalized removes a legacy host-less file (layout migration)", () => {
    const started = "2026-07-15T00:00:00Z";
    // Simulate a pre-upgrade file at normalized/YYYY/MM/<id>.jsonl (no host dir).
    const legacyDir = join(store.normalizedDir, "2026", "07");
    mkdirSync(legacyDir, { recursive: true });
    const legacy = join(legacyDir, "mig-id.jsonl");
    writeFileSync(legacy, "stale pre-upgrade content\n", "utf8");
    store.writeSession({
      host: "claude-code", sessionId: "mig-id", cwd: "/x", startedAt: started, endedAt: started,
      events: [{ kind: "user_message", turnId: "t0", at: started, text: "fresh content" }],
    }, null, 4000);
    // Legacy sibling is gone; the authoritative host-segregated file holds the fresh content.
    let legacyGone = false;
    try { readFileSync(legacy, "utf8"); } catch { legacyGone = true; }
    assert.ok(legacyGone, "legacy host-less file should be removed");
    const current = readFileSync(join(store.normalizedDir, "2026", "07", "claude-code", "mig-id.jsonl"), "utf8");
    assert.ok(current.includes("fresh content"), "host-segregated file has the fresh content");
  });

  check("reindexFromNormalized prefers the host-segregated file over a legacy sibling", () => {
    // Both a legacy host-less file and a fresh host-segregated file exist for the
    // same (host, id) — e.g. both arrived on a fresh machine via git sync. The
    // host-segregated one must win regardless of walk order (no stale shadowing).
    const root = mkdtempSync(join(tmpdir(), "vortex-reindex-pref-"));
    const mm = join(root, "_session-archive", "normalized", "2026", "08");
    const body = (text) =>
      JSON.stringify({
        kind: "session_header", host: "claude-code", sessionId: "pref-1", cwd: "/x",
        startedAt: "2026-08-01T00:00:00Z", endedAt: "2026-08-01T00:01:00Z", model: "m",
      }) + "\n" +
      JSON.stringify({ kind: "user_message", turnId: "t0", at: "2026-08-01T00:00:00Z", text }) + "\n";
    mkdirSync(mm, { recursive: true });
    writeFileSync(join(mm, "pref-1.jsonl"), body("STALE legacy content"), "utf8"); // legacy host-less
    mkdirSync(join(mm, "claude-code"), { recursive: true });
    writeFileSync(join(mm, "claude-code", "pref-1.jsonl"), body("FRESH host content"), "utf8"); // host-segregated

    const s = new SessionArchiveStore(root);
    try {
      const r = s.reindexFromNormalized();
      assert.equal(r.indexed, 1, "the duplicate (host, id) is indexed exactly once");
      const events = s.readSessionEvents("claude-code", "pref-1");
      assert.equal(events.length, 1);
      assert.ok(
        (events[0].text ?? "").includes("FRESH host content"),
        `host-segregated file must win; got: ${events[0].text}`,
      );
    } finally {
      s.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  store.close();
} finally {
  // cleanup happens after the ingest scenarios finish; sub-scopes share the dir
}

// ─── 3. ingest orchestrator ────────────────────────────────────
console.log("\n3. ingest orchestrator");

await checkAsync("empty adapters → no hosts detected", async () => {
  const result = await ingest({ adapters: [], dataDir: tmp });
  assert.deepEqual([...result.hostsDetected], []);
  assert.equal(result.sessionsIngested, 0);
});

await checkAsync("fake adapter detect=true → 1 session ingested", async () => {
  const fakeAdapter = {
    host: "fake-a",
    async detect() { return true; },
    async list() {
      return [{
        host: "fake-a",
        sessionId: "fake-a-1",
        cwd: "/fake",
        path: join(tmp, "fake-a-source.jsonl"),     // doesn't have to exist — store accepts null source too
        mtimeMs: 0,                                  // ancient — past any live-skip window
        bytes: 100,
      }];
    },
    async read() {
      return {
        host: "fake-a",
        sessionId: "fake-a-1",
        cwd: "/fake",
        startedAt: "2026-05-28T12:00:00Z",
        events: [{ kind: "user_message", turnId: "turn-0", at: "2026-05-28T12:00:00Z", text: "hi" }],
      };
    },
  };
  const result = await ingest({ adapters: [fakeAdapter], dataDir: tmp });
  assert.deepEqual([...result.hostsDetected], ["fake-a"]);
  assert.equal(result.sessionsIngested, 1);
});

await checkAsync("ingest skips live (recent mtime) session", async () => {
  const liveAdapter = {
    host: "live-host",
    async detect() { return true; },
    async list() {
      return [{
        host: "live-host",
        sessionId: "live-1",
        cwd: "/x",
        path: join(tmp, "live.jsonl"),
        mtimeMs: Date.now(),                         // current — well within liveSkipMs
        bytes: 1,
      }];
    },
    async read() { throw new Error("read() must not be called for skipped live session"); },
  };
  const result = await ingest({
    adapters: [liveAdapter],
    dataDir: tmp,
    liveSessionSkipMs: 60_000,
  });
  assert.equal(result.sessionsIngested, 0);
  assert.equal(result.sessionsSkipped, 1);
});

await checkAsync("ingest idempotent — second call skips already-ingested", async () => {
  const adapter = {
    host: "idemp-host",
    async detect() { return true; },
    async list() {
      return [{
        host: "idemp-host",
        sessionId: "idemp-1",
        cwd: "/x",
        path: join(tmp, "idemp.jsonl"),
        mtimeMs: 500,
        bytes: 1,
      }];
    },
    async read() {
      return {
        host: "idemp-host",
        sessionId: "idemp-1",
        cwd: "/x",
        startedAt: "2026-05-28T12:00:00Z",
        events: [{ kind: "user_message", turnId: "t0", at: "2026-05-28T12:00:00Z", text: "hi" }],
      };
    },
  };
  const r1 = await ingest({ adapters: [adapter], dataDir: tmp });
  assert.equal(r1.sessionsIngested, 1);
  const r2 = await ingest({ adapters: [adapter], dataDir: tmp });
  assert.equal(r2.sessionsIngested, 0, "second call should not re-ingest");
  assert.equal(r2.sessionsSkipped, 1);
});

await checkAsync("ingest skips an over-cap descriptor without reading it", async () => {
  let readCalled = false;
  const oversizeAdapter = {
    host: "oversize-host",
    async detect() { return true; },
    async list() {
      return [{
        host: "oversize-host",
        sessionId: "huge-1",
        cwd: "/x",
        path: join(tmp, "huge.jsonl"),
        mtimeMs: 0,                                  // ancient — past any live-skip window
        bytes: MAX_TRANSCRIPT_BYTES + 1,             // one byte over the cap; no real file needed
      }];
    },
    async read() { readCalled = true; throw new Error("read() must not be called for an over-cap descriptor"); },
  };
  const skips = [];
  const result = await ingest({
    adapters: [oversizeAdapter],
    dataDir: tmp,
    onProgress: (e) => { if (e.kind === "skip") skips.push(e.reason); },
  });
  assert.equal(readCalled, false, "read() must be skipped for over-cap descriptor");
  assert.equal(result.sessionsIngested, 0);
  assert.equal(result.sessionsSkipped, 1);
  assert.ok(skips.includes("oversize"), `expected an 'oversize' skip event, got ${skips.join(",")}`);
});

await checkAsync("ingest still reads an at-cap descriptor (boundary is inclusive)", async () => {
  let readCalled = false;
  const atCapAdapter = {
    host: "atcap-host",
    async detect() { return true; },
    async list() {
      return [{
        host: "atcap-host",
        sessionId: "atcap-1",
        cwd: "/x",
        path: join(tmp, "atcap.jsonl"),
        mtimeMs: 0,
        bytes: MAX_TRANSCRIPT_BYTES,                 // exactly at the cap — allowed
      }];
    },
    async read() {
      readCalled = true;
      return {
        host: "atcap-host", sessionId: "atcap-1", cwd: "/x",
        startedAt: "2026-05-28T12:00:00Z",
        events: [{ kind: "user_message", turnId: "t0", at: "2026-05-28T12:00:00Z", text: "hi" }],
      };
    },
  };
  const result = await ingest({ adapters: [atCapAdapter], dataDir: tmp });
  assert.equal(readCalled, true, "at-cap descriptor should still be read");
  assert.equal(result.sessionsIngested, 1);
});

await checkAsync("ingest skips a session with no user input (opened-and-closed noise)", async () => {
  const makeAdapter = (sessionId) => ({
    host: "empty-host",
    async detect() { return true; },
    async list() {
      return [{
        host: "empty-host",
        sessionId,
        cwd: "/x",
        path: join(tmp, "empty.jsonl"),
        mtimeMs: 500,
        bytes: 1,
      }];
    },
    async read() {
      return {
        host: "empty-host",
        sessionId,
        cwd: "/x",
        startedAt: "2026-05-28T12:00:00Z",
        // Assistant/meta noise only — the user never typed.
        events: [{ kind: "assistant_message", turnId: "t0", at: "2026-05-28T12:00:00Z", text: "boot report" }],
      };
    },
  });
  const skips = [];
  const r1 = await ingest({
    adapters: [makeAdapter("empty-1")],
    dataDir: tmp,
    onProgress: (e) => { if (e.kind === "skip") skips.push(e.reason); },
  });
  assert.equal(r1.sessionsIngested, 0, "no-user-input session must not be archived");
  assert.equal(r1.sessionsSkipped, 1);
  assert.ok(skips.includes("no-user-input"), `expected a 'no-user-input' skip event, got ${skips.join(",")}`);
  // Opt-out: minUserMessages 0 archives everything (the pre-filter behavior).
  const r2 = await ingest({ adapters: [makeAdapter("empty-2")], dataDir: tmp, minUserMessages: 0 });
  assert.equal(r2.sessionsIngested, 1, "minUserMessages:0 must archive the same session");
});

await checkAsync("adapter detect throwing → error recorded, not fatal", async () => {
  const throwingAdapter = {
    host: "throws-detect",
    async detect() { throw new Error("simulated detect failure"); },
    async list() { return []; },
    async read() { throw new Error("unreachable"); },
  };
  const okAdapter = {
    host: "co-runner",
    async detect() { return true; },
    async list() { return []; },
    async read() { throw new Error("unreachable"); },
  };
  const result = await ingest({ adapters: [throwingAdapter, okAdapter], dataDir: tmp });
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].host, "throws-detect");
  // co-runner is still active
  assert.ok(result.hostsDetected.includes("co-runner"));
});

// ─── 4. host adapter detect probes (host absent ⇒ false, never crash) ───
console.log("\n4. host adapter detect probes");

const fakeEnv = {
  home: join(tmp, "no-such-home"),
  platform: process.platform,
  now: () => new Date(),
};

await checkAsync("claudeCodeAdapter.detect false when ~/.claude/projects missing", async () => {
  assert.equal(await claudeCodeAdapter.detect(fakeEnv), false);
});
await checkAsync("codexAdapter.detect false when ~/.codex/sessions missing", async () => {
  assert.equal(await codexAdapter.detect(fakeEnv), false);
});
await checkAsync("geminiAdapter.detect false when ~/.gemini/projects.json missing", async () => {
  assert.equal(await geminiAdapter.detect(fakeEnv), false);
});
await checkAsync("claudeDesktopAdapter.detect false when LevelDB dir missing", async () => {
  // also exercises the win32-vs-other branch via APPDATA fallback
  assert.equal(await claudeDesktopAdapter.detect(fakeEnv), false);
});

// ─── 4b. claudeCodeAdapter cwd → project-dir slug matching ──────
// Regression for the Windows bug where `encodeCwd` dropped the drive colon
// (`C:\…` → `C-…`) instead of mapping it to `-` (`C--…`), so the cwd filter
// matched no project dir and nothing was ever auto-archived on Windows.
// platform is forced per-case so this runs identically on any CI OS.
console.log("\n4b. claudeCodeAdapter cwd encoding");

await checkAsync("list matches the Windows C:\\ project dir via its C-- slug", async () => {
  const home = mkdtempSync(join(tmpdir(), "vortex-cc-enc-win-"));
  try {
    const winCwd = "C:\\Users\\foo\\proj";
    const slug = "C--Users-foo-proj"; // Claude Code's real on-disk encoding of winCwd
    const projDir = join(home, ".claude", "projects", slug);
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      join(projDir, "sess-win-1.jsonl"),
      JSON.stringify({ type: "user", timestamp: "2026-05-20T10:00:00Z", message: { content: "hi" } }) + "\n",
      "utf8",
    );
    const env = { home, platform: "win32", now: () => new Date() };
    const found = await claudeCodeAdapter.list({ cwd: winCwd, cwdAnywhere: false }, env);
    assert.equal(found.length, 1, "the C:\\ project dir must match its C-- slug");
    assert.equal(found[0].sessionId, "sess-win-1");
    const none = await claudeCodeAdapter.list({ cwd: "C:\\Users\\foo\\other", cwdAnywhere: false }, env);
    assert.equal(none.length, 0, "a non-matching cwd yields nothing");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

await checkAsync("list matches a POSIX project dir via its leading-dash slug", async () => {
  const home = mkdtempSync(join(tmpdir(), "vortex-cc-enc-posix-"));
  try {
    const posixCwd = "/home/foo/bar";
    const slug = "-home-foo-bar"; // every non-alnum → '-'
    const projDir = join(home, ".claude", "projects", slug);
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      join(projDir, "sess-posix-1.jsonl"),
      JSON.stringify({ type: "user", timestamp: "2026-05-20T10:00:00Z", message: { content: "hi" } }) + "\n",
      "utf8",
    );
    const env = { home, platform: "linux", now: () => new Date() };
    const found = await claudeCodeAdapter.list({ cwd: posixCwd, cwdAnywhere: false }, env);
    assert.equal(found.length, 1, "the POSIX cwd must match its leading-dash slug");
    assert.equal(found[0].sessionId, "sess-posix-1");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

await checkAsync("list slug handles dots/hyphens and a trailing separator", async () => {
  const home = mkdtempSync(join(tmpdir(), "vortex-cc-enc-misc-"));
  try {
    const seed = (slug) => {
      const d = join(home, ".claude", "projects", slug);
      mkdirSync(d, { recursive: true });
      writeFileSync(
        join(d, "s.jsonl"),
        JSON.stringify({ type: "user", timestamp: "2026-05-20T10:00:00Z", message: { content: "hi" } }) + "\n",
        "utf8",
      );
    };
    // dotted + already-hyphenated Windows path → dots and the existing hyphen all collapse to '-'
    seed("C--Users-a-b-my-proj");
    const winEnv = { home, platform: "win32", now: () => new Date() };
    assert.equal(
      (await claudeCodeAdapter.list({ cwd: "C:\\Users\\a.b\\my-proj", cwdAnywhere: false }, winEnv)).length,
      1,
      "dotted + hyphenated path matches its slug",
    );
    // POSIX cwd queried WITH a trailing separator must still match the slug that has none
    seed("-home-u-p");
    const posixEnv = { home, platform: "linux", now: () => new Date() };
    assert.equal(
      (await claudeCodeAdapter.list({ cwd: "/home/u/p/", cwdAnywhere: false }, posixEnv)).length,
      1,
      "trailing-separator cwd still matches",
    );
    // Root paths: trailing-separator trimming must NOT empty out or lose the drive.
    seed("-");
    assert.equal(
      (await claudeCodeAdapter.list({ cwd: "/", cwdAnywhere: false }, posixEnv)).length,
      1,
      "POSIX root '/' slugs to '-'",
    );
    seed("C--");
    assert.equal(
      (await claudeCodeAdapter.list({ cwd: "C:\\", cwdAnywhere: false }, winEnv)).length,
      1,
      "Windows drive root 'C:\\' slugs to 'C--'",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ─── consolidate namespace ─────────────────────────────────────
console.log("");
console.log("[memory-extended / consolidate] verify scenarios");
console.log("=".repeat(64));

const conTmp = mkdtempSync(join(tmpdir(), "memory-extended-consolidate-"));
try {
  const dataDir = join(conTmp, "data");
  const archiveStore = new SessionArchiveStore(dataDir);

  // Seed one session via the store directly (skipping ingest's adapter path
  // so the test stays focused on consolidate, not the adapter pipeline).
  const session = {
    host: "claude-code",
    sessionId: "verify-consolidate-session-1",
    cwd: conTmp,
    startedAt: "2026-05-29T01:00:00Z",
    endedAt: "2026-05-29T01:30:00Z",
    model: "test",
    events: [
      { idx: 0, turnId: "t1", kind: "user_message", at: "2026-05-29T01:00:00Z", text: "When we run /vortex sync, the order is pull -> install -> build -> verify, stop on first failure.", toolUseId: null },
      { idx: 1, turnId: "t1", kind: "assistant_message", at: "2026-05-29T01:00:05Z", text: "Confirmed. That is the canonical chain for the developer workflow.", toolUseId: null },
      { idx: 2, turnId: "t2", kind: "user_message", at: "2026-05-29T01:10:00Z", text: "Also: never silently auto-write a memory; always propose first.", toolUseId: null },
    ],
  };
  archiveStore.writeSession(session, null, Date.now());

  await checkAsync("collectRecentSessions returns seeded session", async () => {
    const sessions = collectRecentSessions(archiveStore, {});
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].metadata.sessionId, "verify-consolidate-session-1");
    assert.ok(sessions[0].events.some((e) => (e.text ?? "").includes("/vortex sync")));
  });

  const now = new Date("2026-05-29T02:00:00Z");

  // Mock LLMJudge — returns two candidates.
  const mockLlm = {
    host: "mock",
    async ask(prompt, expected) {
      assert.ok(prompt.includes("Sessions:"), "prompt should embed transcript");
      assert.equal(expected.shape, "json");
      return {
        candidates: [
          {
            name: "vortex-sync-chain",
            description: "/vortex sync 4단계 chain order",
            type: "feedback",
            body: "When running /vortex sync, the canonical chain is pull -> install -> build -> verify, stopping on first failure.",
            sourceExcerptIds: [
              { host: "claude-code", sessionId: "verify-consolidate-session-1", eventIdx: 0 },
              { host: "claude-code", sessionId: "verify-consolidate-session-1", eventIdx: 1 },
            ],
          },
          {
            name: "propose-not-auto-write",
            description: "Propose-not-auto-write principle",
            type: "feedback",
            body: "Never silently auto-write a memory; always propose first.",
            sourceExcerptIds: [
              { host: "claude-code", sessionId: "verify-consolidate-session-1", eventIdx: 2 },
            ],
          },
        ],
      };
    },
  };

  const consolidator = new Consolidator(archiveStore, conTmp, {
    defaultLookbackDays: 30,
  });

  await checkAsync("Consolidator.propose returns 2 candidates from mock LLM", async () => {
    const proposals = await consolidator.propose({}, { llm: mockLlm, now });
    assert.equal(proposals.length, 2);
    assert.equal(proposals[0].kind, "consolidate-memory");
    assert.equal(proposals[0].action.kind, "create-file");
    assert.equal(proposals[0].action.folderPath, "_memory");
    assert.equal(proposals[0].action.filename, "vortex-sync-chain.md");
  });

  await checkAsync("Consolidator: onAccept writes memory file + accepted.log entry", async () => {
    const proposals = await consolidator.propose({}, { llm: mockLlm, now });
    const first = proposals[0];
    const accept = await first.onAccept();
    assert.equal(accept.actionApplied, "create-file");
    const body = await readFile(accept.writtenPath, "utf8");
    assert.ok(body.includes("name: vortex-sync-chain"), "frontmatter should carry name");
    assert.ok(body.includes("## Sources"), "body should include Sources section");
    const acceptedLog = await readFile(
      join(conTmp, "data", "_session-archive", "consolidate", "accepted.log"),
      "utf8",
    );
    const lastLine = JSON.parse(acceptedLog.trim().split("\n").pop());
    assert.equal(lastLine.candidateName, "vortex-sync-chain");
  });

  await checkAsync("Consolidator: onDecline records rejection + short-circuits next run", async () => {
    // Fresh run: decline the second candidate.
    const proposals1 = await consolidator.propose({}, { llm: mockLlm, now });
    const declineable = proposals1.find((p) => p.candidate.name === "propose-not-auto-write");
    assert.ok(declineable, "second candidate should be present");
    await declineable.onDecline();
    const rejected = await loadRejectedFingerprints(conTmp, now);
    assert.equal(rejected.size, 1, "one fingerprint in rejected set");

    // Next run: the declined candidate is short-circuited.
    const proposals2 = await consolidator.propose({}, { llm: mockLlm, now });
    assert.ok(
      !proposals2.some((p) => p.candidate.name === "propose-not-auto-write"),
      "declined candidate should not re-surface",
    );
  });

  await checkAsync("rejection expiry: 31-day later read returns empty set", async () => {
    await resetRejected(conTmp);
    await recordRejection(conTmp, {
      fingerprint: "abc123",
      candidateName: "test",
      now,
    });
    const later = new Date(now.getTime() + 31 * 24 * 60 * 60 * 1000);
    const expired = await loadRejectedFingerprints(conTmp, later);
    assert.equal(expired.size, 0, "rejection should expire after 30 days");
  });

  await checkAsync("Consolidator returns [] when LLM produces no candidates", async () => {
    const silentLlm = {
      host: "mock-silent",
      async ask() {
        return { candidates: [] };
      },
    };
    const proposals = await consolidator.propose({}, { llm: silentLlm, now });
    assert.equal(proposals.length, 0);
  });

  await checkAsync("Consolidator drops invalid source IDs from LLM output", async () => {
    const sloppyLlm = {
      host: "mock-sloppy",
      async ask() {
        return {
          candidates: [
            {
              name: "sloppy-one",
              description: "candidate citing a session that does not exist",
              type: "feedback",
              body: "Body content.",
              sourceExcerptIds: [
                { host: "claude-code", sessionId: "ghost-session", eventIdx: 0 },
              ],
            },
            {
              name: "valid-one",
              description: "candidate citing a real session",
              type: "feedback",
              body: "Body content.",
              sourceExcerptIds: [
                { host: "claude-code", sessionId: "verify-consolidate-session-1", eventIdx: 0 },
              ],
            },
          ],
        };
      },
    };
    const proposals = await consolidator.propose({}, { llm: sloppyLlm, now });
    assert.equal(proposals.length, 1, "ghost-session candidate should be filtered out");
    assert.equal(proposals[0].candidate.name, "valid-one");
  });
} finally {
  // Windows holds SQLite WAL files open until close() — without it,
  // rmSync trips EPERM on the lock file. Wrap defensively because the
  // verify run is already valuable even if temp cleanup fails.
  try {
    archiveStore.close();
  } catch {
    // ignore
  }
  try {
    rmSync(conTmp, { recursive: true, force: true });
  } catch (e) {
    console.warn(`  WARN  temp cleanup skipped: ${e.message}`);
  }
}

// ─── sqlite namespace (Phase 11a) ──────────────────────────────
console.log("");
console.log("[memory-extended / sqlite] verify scenarios");
console.log("=".repeat(64));

const sqlTmp = mkdtempSync(join(tmpdir(), "memory-extended-sqlite-"));
let sqlStore;
try {
  const memoryDir = join(sqlTmp, "data", "_memory");
  await mkdir(memoryDir, { recursive: true });

  // Seed three memories with varied frontmatter.
  await writeFile(
    join(memoryDir, "feedback_korean_tone.md"),
    "---\nname: korean-tone\ndescription: 표준 문어체 톤 유지\ntype: feedback\nprivacy: internal\ncreated: 2026-05-20\nupdated: 2026-05-28\ntags: [korean, tone]\n---\n\nBody A.\n",
    "utf8",
  );
  await writeFile(
    join(memoryDir, "project_vortex.md"),
    "---\nname: project-vortex\ndescription: VortEX 진행\ntype: project\nprivacy: internal\ncreated: 2026-05-10\nupdated: 2026-05-29\ntags: [vortex, framework]\n---\n\nBody B.\n",
    "utf8",
  );
  await writeFile(
    join(memoryDir, "reference_link.md"),
    "---\nname: reference-link\ndescription: 외부 링크\ntype: reference\nprivacy: public\ncreated: 2026-05-01\nupdated: 2026-05-15\ntags: [reference]\n---\n\nBody C.\n",
    "utf8",
  );
  // No-frontmatter file — should be skipped.
  await writeFile(
    join(memoryDir, "bare_note.md"),
    "No frontmatter, just a note.\n",
    "utf8",
  );

  const dbPath = join(sqlTmp, "data", "_indexes", "memory.sqlite");
  sqlStore = new MemorySqliteStore(dbPath);

  await checkAsync("rebuildFromMemoryDir indexes 3 valid files, skips the bare one", async () => {
    const result = await rebuildFromMemoryDir(sqlStore, memoryDir);
    assert.equal(result.scanned, 4);
    assert.equal(result.upserted, 3);
    assert.equal(result.skipped, 1);
  });

  await checkAsync("byType returns matching rows", async () => {
    const fb = sqlStore.byType("feedback");
    assert.equal(fb.length, 1);
    assert.equal(fb[0].id, "feedback_korean_tone");
  });

  await checkAsync("byTag returns rows with the tag (deduplicated)", async () => {
    const korean = sqlStore.byTag("korean");
    assert.equal(korean.length, 1);
    assert.equal(korean[0].id, "feedback_korean_tone");
  });

  await checkAsync("byPrivacy filters correctly", async () => {
    const pub = sqlStore.byPrivacy("public");
    assert.equal(pub.length, 1);
    assert.equal(pub[0].id, "reference_link");
  });

  await checkAsync("updatedSince filters by ISO date", async () => {
    const fresh = sqlStore.updatedSince("2026-05-25");
    const ids = fresh.map((r) => r.id).sort();
    assert.deepEqual(ids, ["feedback_korean_tone", "project_vortex"]);
  });

  await checkAsync("composite query AND across fields, OR within list", async () => {
    const rows = sqlStore.query({
      type: ["feedback", "project"],
      tags: ["vortex", "korean"],
    });
    const ids = rows.map((r) => r.id).sort();
    assert.deepEqual(ids, ["feedback_korean_tone", "project_vortex"]);
  });

  await checkAsync("deleteById removes the row + its tags", async () => {
    assert.equal(sqlStore.deleteById("reference_link"), true);
    assert.equal(sqlStore.getById("reference_link"), null);
    assert.equal(sqlStore.byTag("reference").length, 0);
  });

  await checkAsync("driftCheck flags body-hash mismatch + missing-on-disk", async () => {
    // Mutate one file body on disk → mismatch.
    await writeFile(
      join(memoryDir, "feedback_korean_tone.md"),
      "---\nname: korean-tone\ndescription: 표준 문어체 톤 유지\ntype: feedback\nprivacy: internal\ncreated: 2026-05-20\nupdated: 2026-05-29\ntags: [korean, tone]\n---\n\nBody A mutated.\n",
      "utf8",
    );
    const report = await driftCheck(sqlStore, memoryDir);
    const kinds = report.drifted.map((d) => d.kind).sort();
    // body-hash-mismatch for feedback_korean_tone + missing-on-disk for reference_link
    assert.ok(kinds.includes("body-hash-mismatch"), `got ${kinds.join(",")}`);
    // reference_link was deleted from the store earlier — should not appear
    // as "missing-on-disk" because it was also deleted from sqlite.
    const missingOnDisk = report.drifted.filter((d) => d.kind === "missing-on-disk");
    assert.equal(missingOnDisk.length, 0, "no missing-on-disk after delete");
  });

  await checkAsync("rebuild after mutation closes body-hash drift (bare_note stays missing-in-sqlite by design)", async () => {
    await rebuildFromMemoryDir(sqlStore, memoryDir);
    const report = await driftCheck(sqlStore, memoryDir);
    // bare_note.md has no frontmatter — rebuild skips it on purpose, so it
    // surfaces as missing-in-sqlite. That is the intended signal: drift
    // check tells the operator there is a markdown file the sqlite index
    // can't represent yet (operator decision 3: log + skip, do not auto-fix).
    const bodyMismatch = report.drifted.filter((d) => d.kind === "body-hash-mismatch");
    assert.equal(bodyMismatch.length, 0, "no body-hash drift after rebuild");
    const missingInSqlite = report.drifted.filter((d) => d.kind === "missing-in-sqlite");
    assert.deepEqual(missingInSqlite.map((d) => d.id), ["bare_note"]);
  });

  await checkAsync("driftCheck flags missing-in-sqlite for new on-disk file", async () => {
    await writeFile(
      join(memoryDir, "user_profile.md"),
      "---\nname: user\ntype: user\nprivacy: personal\ncreated: 2026-05-29\nupdated: 2026-05-29\ntags: [user]\n---\n\nUser profile body.\n",
      "utf8",
    );
    const report = await driftCheck(sqlStore, memoryDir);
    const missing = report.drifted
      .filter((d) => d.kind === "missing-in-sqlite")
      .map((d) => d.id)
      .sort();
    // bare_note (no frontmatter, always skipped) + user_profile (new file
    // not yet in sqlite) — both surface, sorted by id.
    assert.deepEqual(missing, ["bare_note", "user_profile"]);
  });
} finally {
  try {
    sqlStore?.close();
  } catch {
    // ignore
  }
  try {
    rmSync(sqlTmp, { recursive: true, force: true });
  } catch (e) {
    console.warn(`  WARN  sqlite temp cleanup skipped: ${e.message}`);
  }
}

// ─── 6. vector + recall (Phase 11c) ────────────────────────────
console.log("\n6. vector namespace + recall hybrid (Phase 11c)");

// Deterministic fake embedder: hashing-trick bag-of-words. No model, no
// network. Texts sharing vocabulary get higher cosine — enough to test
// ranking-by-similarity behavior reproducibly (operator decision 7).
const EMBED_DIM = 64;
function fakeEmbed(text) {
  const v = new Float32Array(EMBED_DIM);
  const tokens = String(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const tok of tokens) {
    let h = 2166136261;
    for (let i = 0; i < tok.length; i++) {
      h ^= tok.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    v[Math.abs(h) % EMBED_DIM] += 1;
  }
  return Promise.resolve(v);
}

const vecTmp = mkdtempSync(join(tmpdir(), "memory-extended-vector-"));
let vSql;
let vVec;
try {
  const memDir = join(vecTmp, "_memory");
  await mkdir(memDir, { recursive: true });
  const write = (id, type, tags, body) =>
    writeFile(
      join(memDir, `${id}.md`),
      `---\nname: ${id}\ntype: ${type}\nprivacy: internal\ncreated: 2026-05-01\nupdated: 2026-05-20\ntags: [${tags.join(", ")}]\n---\n\n${body}\n`,
      "utf8",
    );
  await write("feedback_tone", "feedback", ["priming", "tone"], "답변 말투 표준 문어체 사용 자의적 카피 회피 priming 차단");
  await write("feedback_concise", "feedback", ["concise"], "답변 분량 축약 결론 먼저 부연 최소화");
  await write("project_vortex", "project", ["vortex"], "VortEX multi-agent personal work OS sqlite vector recall semantic search");
  await write("reference_tools", "reference", ["tools"], "calendar scheduler reminder timezone agenda meeting planner");

  const dbPath = join(vecTmp, "_indexes", "memory.sqlite");
  vSql = new MemorySqliteStore(dbPath);
  await rebuildFromMemoryDir(vSql, memDir);
  vVec = new MemoryVectorStore({ db: dbPath });

  await checkAsync("normalize: unit length for non-zero, dot of identical = 1", async () => {
    const u = normalize([3, 4]);
    assert.ok(Math.abs(Math.hypot(u[0], u[1]) - 1) < 1e-6);
    const v = await fakeEmbed("vector recall sqlite");
    const n = normalize(v);
    let dot = 0;
    for (let i = 0; i < n.length; i++) dot += n[i] * n[i];
    assert.ok(Math.abs(dot - 1) < 1e-6);
  });

  await checkAsync("normalize: zero vector stays zero (no NaN)", async () => {
    const z = normalize(new Float32Array(4));
    assert.deepEqual([...z], [0, 0, 0, 0]);
  });

  await checkAsync("vector rebuild indexes every memory", async () => {
    const res = await vVec.rebuild(vSql, fakeEmbed);
    assert.equal(res.indexed, 4);
    assert.equal(res.skipped, 0);
    assert.equal(vVec.count("memory"), 4);
  });

  await checkAsync("vector search ranks lexically-similar memory first", async () => {
    const hits = await vVec.search("vector recall sqlite semantic search", fakeEmbed, { k: 4 });
    assert.equal(hits[0].id, "project_vortex");
    assert.ok(hits[0].score >= hits[1].score); // sorted descending
  });

  await checkAsync("vector search honors id allowlist (hard-filter plumbing)", async () => {
    const ids = new Set(["feedback_tone", "feedback_concise"]);
    const hits = await vVec.search("vector recall sqlite", fakeEmbed, { k: 4, ids });
    assert.ok(hits.every((h) => ids.has(h.id)));
  });

  check("brute-force backend skips dimension mismatch", () => {
    // isolated DB so the dim-4 probe vector does not pollute the shared
    // memory_vectors table used by the prune / recall tests below.
    const b = new BruteForceBackend(join(vecTmp, "_indexes", "isolated.sqlite"));
    try {
      b.upsert({ id: "x", source: "memory", dim: 4, vector: normalize([1, 0, 0, 0]) });
      const hits = b.search(normalize([1, 0, 0]), { k: 5 }); // dim 3 vs stored 4
      assert.equal(hits.find((h) => h.id === "x"), undefined);
    } finally {
      b.close();
    }
  });

  await checkAsync("vector rebuild prunes stale vectors + skips unchanged (content-hash)", async () => {
    // All 4 are already embedded above. Drop one from sqlite, then rebuild:
    // the 3 survivors are unchanged (hash match) → re-embedded 0; the dropped
    // one's vector is pruned. This is the content-hash skip in action.
    vSql.deleteById("reference_tools");
    const res = await vVec.rebuild(vSql, fakeEmbed);
    assert.equal(res.indexed, 0, "unchanged memories are not re-embedded");
    assert.equal(res.skipped, 3);
    assert.equal(res.pruned, 1);
    assert.equal(vVec.count("memory"), 3);
    // restore for subsequent recall tests
    await rebuildFromMemoryDir(vSql, memDir);
    await vVec.rebuild(vSql, fakeEmbed);
    assert.equal(vVec.count("memory"), 4);
  });

  await checkAsync("vector rebuild re-embeds only the memory whose text changed", async () => {
    // Edit project_vortex's body on disk → its embeddable text (and hash) change.
    await write("project_vortex", "project", ["vortex"], "completely different body about gardening tomatoes and soil");
    await rebuildFromMemoryDir(vSql, memDir);
    const res = await vVec.rebuild(vSql, fakeEmbed);
    assert.equal(res.indexed, 1, "only the edited memory is re-embedded");
    assert.equal(res.skipped, 3);
    assert.equal(res.pruned, 0);
    // restore original body for the recall tests that follow
    await write("project_vortex", "project", ["vortex"], "VortEX multi-agent personal work OS sqlite vector recall semantic search");
    await rebuildFromMemoryDir(vSql, memDir);
    const back = await vVec.rebuild(vSql, fakeEmbed);
    assert.equal(back.indexed, 1, "reverting the text re-embeds it again");
  });

  await checkAsync("hash cap: a tail-only change beyond the embed cap does NOT re-embed (hash = capped input)", async () => {
    // A memory longer than the embed cap: the model only sees the capped
    // prefix, so the content hash must be over that SAME capped text — a
    // change past the cap used to flip the full-text hash and re-embed an
    // identical vector on every rebuild ("memory hash cap" follow-up).
    const head = "long memory prefix ".repeat(500); // ~9,500 chars > 8,000 cap
    await write("project_longmem", "project", ["long"], head + "tail A");
    await rebuildFromMemoryDir(vSql, memDir);
    const first = await vVec.rebuild(vSql, fakeEmbed);
    assert.equal(first.indexed, 1, "the new long memory embeds once");
    // tail-only edit (beyond the cap): capped input identical → skip, no re-embed
    await write("project_longmem", "project", ["long"], head + "tail B (changed far past the cap)");
    await rebuildFromMemoryDir(vSql, memDir);
    const tailOnly = await vVec.rebuild(vSql, fakeEmbed);
    assert.equal(tailOnly.indexed, 0, "tail-only change past the cap must not re-embed");
    // a change INSIDE the capped window still re-embeds
    await write("project_longmem", "project", ["long"], "CHANGED HEAD " + head + "tail B (changed far past the cap)");
    await rebuildFromMemoryDir(vSql, memDir);
    const headChange = await vVec.rebuild(vSql, fakeEmbed);
    assert.equal(headChange.indexed, 1, "in-window change must re-embed");
    // cleanup: drop the fixture so later counts stay as the suite expects
    rmSync(join(memDir, "project_longmem.md"));
    await rebuildFromMemoryDir(vSql, memDir);
    await vVec.rebuild(vSql, fakeEmbed);
    assert.equal(vVec.count("memory"), 4);
  });

  await checkAsync("vector rebuild { force } re-embeds every memory regardless of hash", async () => {
    // Corpus is unchanged here, so incremental would embed 0. force re-embeds
    // all — the escape hatch for an embedder/model change.
    const forced = await vVec.rebuild(vSql, fakeEmbed, { force: true });
    assert.equal(forced.indexed, 4);
    assert.equal(forced.skipped, 0);
    assert.equal(forced.pruned, 0);
    // back to incremental: unchanged again → embeds nothing
    const inc = await vVec.rebuild(vSql, fakeEmbed);
    assert.equal(inc.indexed, 0);
    assert.equal(inc.skipped, 4);
  });

  await checkAsync("rebuildFromMemoryDir prunes the orphan row of a deleted file", async () => {
    rmSync(join(memDir, "reference_tools.md"));
    const res = await rebuildFromMemoryDir(vSql, memDir);
    assert.equal(res.deleted, 1);
    assert.equal(vSql.getById("reference_tools"), null, "sqlite row gone");
    assert.equal(
      vSql.keywordSearch("calendar scheduler", { limit: 5 }).includes("reference_tools"),
      false,
      "FTS lane pruned in lockstep",
    );
    // the vector prune follows now that the sqlite row is gone
    await vVec.rebuild(vSql, fakeEmbed);
    assert.equal(vVec.count("memory"), 3);
    // restore
    await write("reference_tools", "reference", ["tools"], "calendar scheduler reminder timezone agenda meeting planner");
    await rebuildFromMemoryDir(vSql, memDir);
    await vVec.rebuild(vSql, fakeEmbed);
    assert.equal(vVec.count("memory"), 4);
  });

  await checkAsync("rebuildFromMemoryDir: a rename leaves no duplicate (old id pruned, new id added)", async () => {
    rmSync(join(memDir, "feedback_concise.md"));
    await write("feedback_brevity", "feedback", ["concise"], "답변 분량 축약 결론 먼저 부연 최소화");
    const res = await rebuildFromMemoryDir(vSql, memDir);
    assert.equal(vSql.getById("feedback_concise"), null, "old id removed");
    assert.ok(vSql.getById("feedback_brevity"), "new id present");
    assert.ok(res.deleted >= 1, "old id was pruned");
    // restore original id for the recall tests
    rmSync(join(memDir, "feedback_brevity.md"));
    await write("feedback_concise", "feedback", ["concise"], "답변 분량 축약 결론 먼저 부연 최소화");
    await rebuildFromMemoryDir(vSql, memDir);
    await vVec.rebuild(vSql, fakeEmbed);
  });

  await checkAsync("rebuildFromMemoryDir wipe-out guard: an empty dir does not prune a non-empty store", async () => {
    const guardTmp = mkdtempSync(join(tmpdir(), "memory-extended-guard-"));
    const gMem = join(guardTmp, "_memory");
    await mkdir(gMem, { recursive: true });
    const gSql = new MemorySqliteStore(join(guardTmp, "_indexes", "memory.sqlite"));
    try {
      await writeFile(join(gMem, "a.md"), "---\nname: a\ntype: reference\nprivacy: internal\n---\n\nbody a\n", "utf8");
      await rebuildFromMemoryDir(gSql, gMem);
      assert.equal(gSql.count(), 1);
      // Simulate a transient/partial read: the only file vanishes, then rebuild.
      rmSync(join(gMem, "a.md"));
      const res = await rebuildFromMemoryDir(gSql, gMem);
      assert.equal(res.scanned, 0);
      assert.equal(res.deleted, 0, "guard declines to wipe the index");
      assert.equal(gSql.count(), 1, "row preserved");
    } finally {
      gSql.close();
      try {
        rmSync(guardTmp, { recursive: true, force: true });
      } catch {
        // ignore cleanup races
      }
    }
  });

  check("parseIntent extracts type / tag / month, strips them from semantic text", () => {
    const intent = parseIntent("type:feedback #priming 5월 말투 관련", new Date("2026-05-29"));
    assert.deepEqual(intent.filters.type, ["feedback"]);
    assert.ok(intent.filters.tags.includes("priming"));
    assert.ok(intent.filters.updatedSinceMs !== undefined);
    assert.ok(!/type:|#priming|5월/.test(intent.semanticText));
    assert.ok(intent.semanticText.includes("말투"));
  });

  check("parseIntent leaves a plain query untouched", () => {
    const intent = parseIntent("비슷한 설계를 재사용하고 싶다");
    assert.deepEqual(intent.filters, {});
    assert.equal(intent.semanticText, "비슷한 설계를 재사용하고 싶다");
  });

  check("parseIntent does not treat bare English 'may' as a month", () => {
    const intent = parseIntent("how may I reuse this design");
    assert.equal(intent.filters.updatedSinceMs, undefined);
  });

  await checkAsync("recall returns structured hits (data, not a report)", async () => {
    const res = await recall(
      { query: "vector recall sqlite design", k: 3, mode: "semantic" },
      { sqlite: vSql, vector: vVec, embed: fakeEmbed },
    );
    assert.ok(Array.isArray(res.hits));
    assert.ok(res.hits.length > 0);
    const top = res.hits[0];
    assert.equal(top.id, "project_vortex");
    assert.equal(typeof top.score, "number");
    assert.equal(typeof top.excerpt, "string");
    assert.equal(top.type, "project");
  });

  await checkAsync("recall applies hard-filter when candidates >= k", async () => {
    const res = await recall(
      { query: "type:feedback 답변", k: 2, mode: "semantic" },
      { sqlite: vSql, vector: vVec, embed: fakeEmbed },
    );
    assert.deepEqual(res.stage.appliedFilters.type, ["feedback"]);
    assert.equal(res.stage.hardFilterDropped, false);
    assert.ok(res.hits.every((h) => h.type === "feedback"));
  });

  await checkAsync("recall drops too-narrow filter and searches full corpus", async () => {
    // only one reference memory exists; k=2 makes the filter too narrow
    const res = await recall(
      { query: "type:reference 답변 말투", k: 2, mode: "semantic" },
      { sqlite: vSql, vector: vVec, embed: fakeEmbed },
    );
    assert.equal(res.stage.hardFilterDropped, true);
    assert.deepEqual(res.stage.appliedFilters, {});
    assert.ok(res.hits.length > 0);
  });

  await checkAsync("recall skips a drifted vector (vector present, memory gone)", async () => {
    vSql.deleteById("project_vortex"); // remove memory but leave its vector
    const res = await recall(
      { query: "vector recall sqlite", k: 5, mode: "semantic" },
      { sqlite: vSql, vector: vVec, embed: fakeEmbed },
    );
    assert.ok(res.hits.every((h) => h.id !== "project_vortex"));
    // restore
    await rebuildFromMemoryDir(vSql, memDir);
    await vVec.rebuild(vSql, fakeEmbed);
  });

  check("renderRecallHits: empty + populated", () => {
    const empty = renderRecallHits({
      query: "nothing",
      intent: { filters: {}, semanticText: "nothing", notes: [] },
      stage: { appliedFilters: {}, hardFilterCandidates: 0, hardFilterDropped: false, corpusSize: 0 },
      hits: [],
    });
    assert.ok(empty.includes("No memories matched"));
    const populated = renderRecallHits({
      query: "x",
      intent: { filters: {}, semanticText: "x", notes: [] },
      stage: { appliedFilters: {}, hardFilterCandidates: 1, hardFilterDropped: false, corpusSize: 1 },
      hits: [
        { id: "a", source: "memory", score: 0.91, name: "alpha", description: "desc", type: "feedback", updated: "2026-05-20", tags: ["x"], excerpt: "body" },
      ],
    });
    assert.ok(populated.includes("alpha"));
    assert.ok(populated.includes("91%"));
  });
} finally {
  try { vVec?.close(); } catch { /* ignore */ }
  try { vSql?.close(); } catch { /* ignore */ }
  try {
    rmSync(vecTmp, { recursive: true, force: true });
  } catch (e) {
    console.warn(`  WARN  vector temp cleanup skipped: ${e.message}`);
  }
}

// ─── 7. session-archive vectorization (Phase 11c follow-up) ─────
console.log("\n7. session-archive vectorization + segmentation");

const sessTmp = mkdtempSync(join(tmpdir(), "memory-extended-session-"));
let sArchive;
let sVec;
let sChunks;
let sSql;
try {
  check("buildTurnUnits groups events by turn_id, skips empty/tool", () => {
    const units = buildTurnUnits([
      { idx: 0, turnId: "t1", kind: "user_message", at: "a", text: "hello", toolUseId: null },
      { idx: 1, turnId: "t1", kind: "assistant_message", at: "b", text: "world", toolUseId: null },
      { idx: 2, turnId: "t1", kind: "tool_call", at: "c", text: null, toolUseId: "x" },
      { idx: 3, turnId: "t2", kind: "user_message", at: "d", text: "next topic", toolUseId: null },
    ]);
    assert.equal(units.length, 2);
    assert.ok(units[0].text.includes("hello") && units[0].text.includes("world"));
    assert.equal(units[1].text, "next topic");
  });

  await checkAsync("segmentByEmbedding splits at a topic shift", async () => {
    const units = [
      { text: "vector recall sqlite embeddings", at: null },
      { text: "vector recall similarity cosine", at: null },
      { text: "vector recall hybrid search", at: null },
      { text: "calendar scheduler reminder agenda", at: null },
      { text: "calendar scheduler timezone planner", at: null },
      { text: "calendar scheduler meeting alert", at: null },
    ];
    const segs = await segmentByEmbedding(units, fakeEmbed, { threshold: 0.5, minUnits: 2 });
    assert.ok(segs.length >= 2, `expected >=2 segments, got ${segs.length}`);
    assert.ok(segs[0].text.includes("vector"));
    assert.ok(segs[segs.length - 1].text.includes("calendar"));
  });

  await checkAsync("segmentByEmbedding maxUnits forces a cut", async () => {
    const units = Array.from({ length: 6 }, (_, i) => ({ text: `same topic vector recall ${i}`, at: null }));
    const segs = await segmentByEmbedding(units, fakeEmbed, { maxUnits: 3, threshold: 0 });
    assert.ok(segs.length >= 2);
  });

  sArchive = new SessionArchiveStore(sessTmp);
  const mk = (turnId, kind, text) => ({ kind, turnId, at: "2026-05-20T10:00:00Z", text });
  sArchive.writeSession(
    {
      host: "claude-code",
      sessionId: "sess-1",
      cwd: "/x",
      startedAt: "2026-05-20T10:00:00Z",
      endedAt: "2026-05-20T11:00:00Z",
      model: "opus",
      events: [
        mk("t1", "user_message", "vector recall sqlite design question"),
        mk("t1", "assistant_message", "vector recall sqlite answer with embeddings"),
        mk("t2", "user_message", "vector recall similarity cosine more"),
        mk("t2", "assistant_message", "vector recall cosine reranker"),
        mk("t3", "user_message", "calendar scheduler reminder timezone agenda"),
        mk("t3", "assistant_message", "calendar scheduler planner meeting agenda"),
        mk("t4", "user_message", "calendar scheduler reminder timezone alert"),
        mk("t4", "assistant_message", "calendar scheduler meeting planner"),
      ],
    },
    null,
    1000,
  );

  const sDb = join(sessTmp, "_indexes", "memory.sqlite");
  sVec = new MemoryVectorStore({ db: sDb });
  sChunks = new SessionChunkStore(sDb);
  sSql = new MemorySqliteStore(sDb); // empty memories → session-only recall

  await checkAsync("rebuildSessions (turn default) stores one chunk per substantive turn", async () => {
    const r = await sVec.rebuildSessions(sArchive, fakeEmbed); // default granularity = turn
    assert.equal(r.sessions, 1);
    assert.equal(r.chunks, 4); // 4 turns, all longer than minTurnChars
    assert.equal(sVec.count("session-archive"), 4);
    assert.ok(sChunks.getById("claude-code/sess-1#0") !== null);
  });

  await checkAsync("recall returns hydrated session-archive hits", async () => {
    const res = await recall(
      { query: "vector recall sqlite", k: 3, mode: "semantic" },
      { sqlite: sSql, vector: sVec, embed: fakeEmbed, sessionChunks: sChunks },
    );
    assert.ok(res.hits.length > 0);
    const top = res.hits[0];
    assert.equal(top.source, "session-archive");
    assert.equal(top.type, "session");
    assert.ok(top.name.includes("claude-code"));
    assert.ok(top.excerpt.length > 0);
    assert.ok(top.tags.includes("claude-code"));
  });

  await checkAsync("semantic mode keeps PER-CHUNK session hits (legacy shape, Codex F1)", async () => {
    const res = await recall(
      { query: "vector recall sqlite", k: 3, mode: "semantic" },
      { sqlite: sSql, vector: sVec, embed: fakeEmbed, sessionChunks: sChunks },
    );
    const sess = res.hits.find((h) => h.source === "session-archive");
    assert.ok(sess, "a session hit is present");
    assert.ok(sess.id.includes("#"), "per-chunk hit id (host/sessionId#chunkIdx)");
    assert.ok(/part \d+/.test(sess.name), "name carries the chunk part number");
  });

  await checkAsync("recall drops session hits without sessionChunks dep (graceful)", async () => {
    const res = await recall(
      { query: "vector recall sqlite", k: 3, mode: "semantic" },
      { sqlite: sSql, vector: sVec, embed: fakeEmbed }, // no sessionChunks
    );
    assert.ok(res.hits.every((h) => h.source !== "session-archive"));
  });

  await checkAsync("rebuildSessions onlyMissing vectorizes only un-chunked sessions, prunes nothing", async () => {
    const t = mkdtempSync(join(tmpdir(), "vortex-onlymissing-"));
    const arch = new SessionArchiveStore(t);
    const mk2 = (turnId, kind, text) => ({ kind, turnId, at: "2026-05-21T10:00:00Z", text });
    arch.writeSession({
      host: "claude-code", sessionId: "om-1", cwd: "/x", startedAt: "2026-05-21T10:00:00Z",
      endedAt: "2026-05-21T10:30:00Z", model: "m",
      events: [mk2("t1", "user_message", "alpha topic one design question"), mk2("t1", "assistant_message", "alpha topic one detailed answer")],
    }, null, 1000);
    const db = join(t, "_indexes", "memory.sqlite");
    const vec = new MemoryVectorStore({ db });
    const chunks = new SessionChunkStore(db);
    try {
      // First pass: om-1 has no chunks → it is vectorized.
      const r1 = await vec.rebuildSessions(arch, fakeEmbed, { onlyMissing: true });
      assert.equal(r1.sessions, 1);
      const om1 = chunks.chunkIds("claude-code", "om-1").length;
      assert.ok(om1 >= 1);

      // Add a second session; onlyMissing again must skip om-1 (already chunked,
      // not pruned) and vectorize only om-2.
      arch.writeSession({
        host: "claude-code", sessionId: "om-2", cwd: "/x", startedAt: "2026-05-21T11:00:00Z",
        endedAt: "2026-05-21T11:30:00Z", model: "m",
        events: [mk2("t1", "user_message", "beta topic two design question"), mk2("t1", "assistant_message", "beta topic two detailed answer")],
      }, null, 1000);
      const r2 = await vec.rebuildSessions(arch, fakeEmbed, { onlyMissing: true });
      assert.equal(r2.sessions, 1, "only the new session is processed");
      assert.equal(r2.prunedSessions, 0, "onlyMissing must not prune");
      assert.equal(chunks.chunkIds("claude-code", "om-1").length, om1, "existing session's chunks untouched");
      assert.ok(chunks.chunkIds("claude-code", "om-2").length >= 1, "new session vectorized");

      // Third pass with nothing new: a no-op.
      const r3 = await vec.rebuildSessions(arch, fakeEmbed, { onlyMissing: true });
      assert.equal(r3.sessions, 0);
      assert.equal(r3.prunedSessions, 0);

      // STALENESS: re-ingest om-1 with MORE content (mid-life streaming pushes
      // the same session repeatedly) — its ingested_at advances, so onlyMissing
      // must re-embed om-1 even though chunks already exist; om-2 stays put.
      await new Promise((r) => setTimeout(r, 10)); // ensure a strictly newer ingested_at
      arch.writeSession({
        host: "claude-code", sessionId: "om-1", cwd: "/x", startedAt: "2026-05-21T10:00:00Z",
        endedAt: "2026-05-21T10:45:00Z", model: "m",
        events: [
          mk2("t1", "user_message", "alpha topic one design question"),
          mk2("t1", "assistant_message", "alpha topic one detailed answer"),
          mk2("t2", "user_message", "alpha follow-up about the second design point"),
          mk2("t2", "assistant_message", "alpha second detailed answer with more depth"),
        ],
      }, null, 2000);
      const r4 = await vec.rebuildSessions(arch, fakeEmbed, { onlyMissing: true });
      assert.equal(r4.sessions, 1, "the re-ingested session must be re-embedded");
      assert.ok(
        chunks.chunkIds("claude-code", "om-1").length > om1,
        "om-1 chunks must reflect the grown content",
      );

      // And once refreshed, another pass is a no-op again.
      const r5 = await vec.rebuildSessions(arch, fakeEmbed, { onlyMissing: true });
      assert.equal(r5.sessions, 0, "refreshed marker makes the next pass skip");
    } finally {
      chunks.close();
      vec.close();
      arch.close();
      rmSync(t, { recursive: true, force: true });
    }
  });

  await checkAsync("rebuildSessions RESUMES a session interrupted mid-embedding (durable, no restart, no re-embed)", async () => {
    const t = mkdtempSync(join(tmpdir(), "vortex-resume-"));
    const arch = new SessionArchiveStore(t);
    const ev = (turnId, text) => ({ kind: "user_message", turnId, at: "2026-05-22T10:00:00Z", text });
    arch.writeSession({
      host: "claude-code", sessionId: "rs-1", cwd: "/x", startedAt: "2026-05-22T10:00:00Z",
      endedAt: "2026-05-22T10:30:00Z", model: "m",
      events: [
        ev("t1", "first substantive turn about the overall design"),
        ev("t2", "second substantive turn about the data model"),
        ev("t3", "third substantive turn about the rollout plan"),
        ev("t4", "fourth substantive turn about the testing strategy"),
      ],
    }, null, 1000);
    const db = join(t, "_indexes", "memory.sqlite");
    const vec = new MemoryVectorStore({ db });
    const chunks = new SessionChunkStore(db);
    try {
      // Pass 1: crash AFTER embedding 2 of the 4 turns (simulate sleep/kill mid-run).
      let calls1 = 0;
      const crashingEmbed = (text, kind) => {
        if (++calls1 > 2) throw new Error("simulated crash mid-embedding");
        return fakeEmbed(text, kind);
      };
      await assert.rejects(
        vec.rebuildSessions(arch, crashingEmbed, { onlyMissing: true }),
        /simulated crash/,
        "the interrupted run propagates the crash",
      );
      // Durable progress: the 2 finished chunks survive, and the marker records the
      // full expected count so the session is known-INCOMPLETE (resumable, not done).
      assert.equal(chunks.chunkIds("claude-code", "rs-1").length, 2, "finished chunks survive the crash");
      const st = chunks.getState("claude-code", "rs-1");
      assert.ok(st && st.expected === 4, "completion marker records the full expected count");

      // Pass 2: resume — only the 2 REMAINING turns are embedded; the done ones are not.
      let calls2 = 0;
      const countingEmbed = (text, kind) => { calls2++; return fakeEmbed(text, kind); };
      const r2 = await vec.rebuildSessions(arch, countingEmbed, { onlyMissing: true });
      assert.equal(r2.chunks, 2, "resume embeds only the remaining chunks");
      assert.equal(calls2, 2, "resume does NOT re-embed the already-finished turns");
      assert.equal(chunks.chunkIds("claude-code", "rs-1").length, 4, "session is now complete");

      // Pass 3: complete + fresh → cheap no-op, zero embedding.
      let calls3 = 0;
      const countingEmbed3 = (text, kind) => { calls3++; return fakeEmbed(text, kind); };
      const r3 = await vec.rebuildSessions(arch, countingEmbed3, { onlyMissing: true });
      assert.equal(r3.sessions, 0, "complete session is skipped");
      assert.equal(calls3, 0, "no embedding on a complete, fresh session");
    } finally {
      chunks.close();
      vec.close();
      arch.close();
      rmSync(t, { recursive: true, force: true });
    }
  });

  await checkAsync("rebuildSessions granularity=segment merges turns into topic chunks", async () => {
    const r = await sVec.rebuildSessions(sArchive, fakeEmbed, {
      granularity: "segment",
      segment: { threshold: 0.5, minUnits: 2 },
    });
    assert.equal(r.sessions, 1);
    // vector-vocab turns merge, calendar-vocab turns merge → fewer chunks than the 4 turns.
    assert.ok(r.chunks >= 2 && r.chunks < 4, `expected 2–3 segment chunks, got ${r.chunks}`);
    assert.equal(sVec.count("session-archive"), r.chunks);
  });
} finally {
  try { sChunks?.close(); } catch { /* ignore */ }
  try { sVec?.close(); } catch { /* ignore */ }
  try { sSql?.close(); } catch { /* ignore */ }
  try { sArchive?.close(); } catch { /* ignore */ }
  try {
    rmSync(sessTmp, { recursive: true, force: true });
  } catch (e) {
    console.warn(`  WARN  session temp cleanup skipped: ${e.message}`);
  }
}

// ─── 8. mcp (recall tool surface) ──────────────────────────────
console.log("\n8. mcp namespace (recall tool over MCP)");

// SDK-free deterministic stub: createRecallServer needs the optional MCP SDK,
// but the tool definition + runRecall do not — test those unconditionally, then
// guard the server build on the SDK being installed (mirrors the embedder's
// optional-dep stance — verify never hard-requires an optional package).
const stubEmbed = () => Promise.resolve(new Float32Array(EMBED_DIM).fill(0.01));

check("mcp: recall tool definition name + required arg", () => {
  assert.equal(recallToolDefinition.name, RECALL_TOOL_NAME);
  assert.equal(recallToolDefinition.name, "recall");
  assert.deepEqual(recallToolDefinition.inputSchema.required, ["query"]);
  assert.ok(recallToolDefinition.inputSchema.properties.query, "query prop present");
  assert.ok(recallToolDefinition.inputSchema.properties.k, "k prop present");
  assert.ok(recallToolDefinition.inputSchema.properties.source, "source prop present");
});

await checkAsync("mcp: runRecall empty query short-circuits (no store opened)", async () => {
  const res = await runRecall(
    { query: "   " },
    { embed: stubEmbed, dbPath: "/__vortex_should_not_open__/memory.sqlite" },
  );
  assert.equal(res.hits.length, 0);
  assert.equal(res.query, "");
});

await checkAsync("mcp: runRecall on empty db returns [] and releases the lock", async () => {
  const d = mkdtempSync(join(tmpdir(), "memory-extended-mcp-"));
  await mkdir(join(d, "_indexes"), { recursive: true });
  const dbPath = join(d, "_indexes", "memory.sqlite");
  try {
    const res = await runRecall({ query: "any query" }, { embed: stubEmbed, dbPath });
    assert.ok(Array.isArray(res.hits), "hits is an array");
    assert.equal(res.hits.length, 0, "no hits on empty store");
  } finally {
    rmSync(d, { recursive: true, force: true }); // succeeds only if handles closed (Windows lock)
  }
});

await checkAsync("mcp: createRecallServer builds a connectable server (if SDK present)", async () => {
  let sdkPresent = true;
  try {
    await import("@modelcontextprotocol/sdk/server/index.js");
  } catch {
    sdkPresent = false;
  }
  if (!sdkPresent) {
    console.log("        (skipped — @modelcontextprotocol/sdk not installed)");
    return;
  }
  const server = await createRecallServer({ embed: stubEmbed, dbPath: "x.sqlite" });
  assert.equal(typeof server.connect, "function");
  assert.equal(typeof server.close, "function");
});

// ─── 9. mcp install (slice 2 — register in host config, pure helpers) ──
console.log("\n9. mcp install helpers (slice 2)");

check("install: config path is OS-correct (win32 / darwin / linux)", () => {
  // Build expected values with join() so the test is separator-agnostic
  // (join uses '\' on Windows, '/' on POSIX — hardcoded slashes would fail on Windows).
  const CFG = "claude_desktop_config.json";
  const win = claudeDesktopConfigPath({ platform: "win32", home: "C:\\Users\\x", appData: "C:\\Users\\x\\AppData\\Roaming" });
  assert.equal(win, join("C:\\Users\\x\\AppData\\Roaming", "Claude", CFG));
  assert.ok(win.includes("Roaming"), `win includes Roaming: ${win}`);
  const mac = claudeDesktopConfigPath({ platform: "darwin", home: "/Users/x" });
  assert.equal(mac, join("/Users/x", "Library", "Application Support", "Claude", CFG));
  const lin = claudeDesktopConfigPath({ platform: "linux", home: "/home/x" });
  assert.equal(lin, join("/home/x", ".config", "Claude", CFG));
});

check("install: buildRecallServerEntry default = npx vortex-mcp-recall --data-dir", () => {
  const e = buildRecallServerEntry({ dataDir: "/data" });
  assert.equal(e.command, "npx");
  assert.deepEqual(e.args, ["vortex-mcp-recall", "--data-dir", "/data"]);
});

check("install: buildRecallServerEntry requires dataDir", () => {
  assert.throws(() => buildRecallServerEntry({ dataDir: "  " }), /dataDir is required/);
});

check("install: merge into empty/missing config adds our key", () => {
  const { config, action, preservedKeys } = mergeServerEntry(null, buildRecallServerEntry({ dataDir: "/data" }));
  assert.equal(action, "added");
  assert.deepEqual(preservedKeys, []);
  assert.ok(config.mcpServers[DEFAULT_SERVER_KEY], "our key present");
});

check("install: merge PRESERVES other servers and top-level fields", () => {
  const existing = {
    someTopLevel: { a: 1 },
    mcpServers: {
      "other-tool": { command: "node", args: ["other.js"] },
    },
  };
  const { config, action, preservedKeys } = mergeServerEntry(existing, buildRecallServerEntry({ dataDir: "/data" }));
  assert.equal(action, "added");
  assert.deepEqual(preservedKeys, ["other-tool"]);
  assert.deepEqual(config.mcpServers["other-tool"], { command: "node", args: ["other.js"] });
  assert.deepEqual(config.someTopLevel, { a: 1 });
  assert.ok(config.mcpServers[DEFAULT_SERVER_KEY], "our key added alongside");
});

check("install: re-install UPDATES our key (idempotent), input not mutated", () => {
  const existing = { mcpServers: { [DEFAULT_SERVER_KEY]: { command: "npx", args: ["old"] } } };
  const frozen = JSON.stringify(existing);
  const { config, action } = mergeServerEntry(existing, buildRecallServerEntry({ dataDir: "/new" }));
  assert.equal(action, "updated");
  assert.deepEqual(config.mcpServers[DEFAULT_SERVER_KEY].args, ["vortex-mcp-recall", "--data-dir", "/new"]);
  assert.equal(JSON.stringify(existing), frozen, "input object was not mutated");
});

check("install: parseExistingConfig — empty → {}, malformed → throws", () => {
  assert.deepEqual(parseExistingConfig(""), {});
  assert.deepEqual(parseExistingConfig("   \n"), {});
  assert.deepEqual(parseExistingConfig(null), {});
  assert.throws(() => parseExistingConfig("{ not json "), /not valid JSON/);
  assert.throws(() => parseExistingConfig("[1,2,3]"), /not a JSON object/);
});

check("install: round-trip merge → serialize → parse is stable", () => {
  const { config } = mergeServerEntry(
    { mcpServers: { other: { command: "x", args: [] } } },
    buildRecallServerEntry({ dataDir: "/d" }),
  );
  const text = serializeConfig(config);
  assert.ok(text.endsWith("\n"), "trailing newline");
  const reparsed = parseExistingConfig(text);
  assert.deepEqual(reparsed, config);
});

// ─── 10. mcp read tools (slice 3 — list_memories / get_memory) ──
console.log("\n10. mcp read tools (slice 3)");

check("read tools: definitions name + required args", () => {
  assert.equal(listMemoriesToolDefinition.name, LIST_MEMORIES_TOOL_NAME);
  assert.equal(listMemoriesToolDefinition.name, "list_memories");
  assert.deepEqual(listMemoriesToolDefinition.inputSchema.required, []);
  assert.equal(getMemoryToolDefinition.name, GET_MEMORY_TOOL_NAME);
  assert.equal(getMemoryToolDefinition.name, "get_memory");
  assert.deepEqual(getMemoryToolDefinition.inputSchema.required, ["id"]);
});

// Self-contained seeded store (section 6's vecTmp is already cleaned up by here).
const readTmp = mkdtempSync(join(tmpdir(), "memory-extended-readtools-"));
let readDbPath;
try {
  const readMemDir = join(readTmp, "_memory");
  await mkdir(readMemDir, { recursive: true });
  const w = (id, type, tags, body) =>
    writeFile(
      join(readMemDir, `${id}.md`),
      `---\nname: ${id}\ntype: ${type}\nprivacy: internal\ncreated: 2026-05-01\nupdated: 2026-05-20\ntags: [${tags.join(", ")}]\n---\n\n${body}\n`,
      "utf8",
    );
  await w("feedback_tone", "feedback", ["tone"], "tone feedback body");
  await w("feedback_concise", "feedback", ["concise"], "concise feedback body");
  await w("project_vortex", "project", ["vortex"], "VortEX recall semantic search body");
  await w("reference_tools", "reference", ["tools"], "calendar scheduler body");
  readDbPath = join(readTmp, "_indexes", "memory.sqlite");
  const seed = new MemorySqliteStore(readDbPath);
  try {
    await rebuildFromMemoryDir(seed, readMemDir);
  } finally {
    seed.close();
  }

  await checkAsync("read tools: list_memories returns summaries without bodies", async () => {
    const res = await runListMemories({}, { dbPath: readDbPath });
    assert.equal(res.count, 4, `expected 4 memories, got ${res.count}`);
    const ids = res.memories.map((m) => m.id).sort();
    assert.deepEqual(ids, ["feedback_concise", "feedback_tone", "project_vortex", "reference_tools"]);
    assert.ok(res.memories.every((m) => !("body" in m)), "summaries carry no body");
    assert.ok(res.memories.every((m) => typeof m.name === "string"), "summaries carry name");
  });

  await checkAsync("read tools: list_memories filters by type", async () => {
    const res = await runListMemories({ type: "feedback" }, { dbPath: readDbPath });
    assert.equal(res.count, 2);
    assert.ok(res.memories.every((m) => m.type === "feedback"));
  });

  await checkAsync("read tools: list_memories respects limit", async () => {
    const res = await runListMemories({ limit: 1 }, { dbPath: readDbPath });
    assert.equal(res.count, 1);
  });

  await checkAsync("read tools: get_memory returns full body for a known id", async () => {
    const res = await runGetMemory({ id: "project_vortex" }, { dbPath: readDbPath });
    assert.equal(res.found, true);
    assert.equal(res.memory.id, "project_vortex");
    assert.ok(res.memory.body.includes("recall"), "full body present");
    assert.equal(res.memory.type, "project");
  });

  await checkAsync("read tools: get_memory miss + empty id → found:false", async () => {
    const miss = await runGetMemory({ id: "does_not_exist" }, { dbPath: readDbPath });
    assert.equal(miss.found, false);
    const empty = await runGetMemory({ id: "  " }, { dbPath: readDbPath });
    assert.equal(empty.found, false);
  });
} finally {
  rmSync(readTmp, { recursive: true, force: true }); // succeeds only if handles closed (Windows lock)
}

// ─── 11. mcp document tools (slice 4 — suggest / write / decline) ──
console.log("\n11. mcp document tools (slice 4)");

check("document tools: definitions name + required args", () => {
  assert.equal(suggestDocumentToolDefinition.name, SUGGEST_DOCUMENT_TOOL_NAME);
  assert.equal(suggestDocumentToolDefinition.name, "suggest_document");
  assert.deepEqual(suggestDocumentToolDefinition.inputSchema.required, ["topic", "name", "content"]);
  assert.equal(writeDocumentToolDefinition.name, WRITE_DOCUMENT_TOOL_NAME);
  assert.equal(writeDocumentToolDefinition.name, "write_document");
  assert.deepEqual(writeDocumentToolDefinition.inputSchema.required, ["topic", "name", "content"]);
  assert.equal(declineDocumentToolDefinition.name, DECLINE_DOCUMENT_TOOL_NAME);
  assert.deepEqual(declineDocumentToolDefinition.inputSchema.required, ["topic", "name"]);
});

const docTmp = mkdtempSync(join(tmpdir(), "memory-extended-doctools-"));
const fixedNow = new Date("2026-05-30T00:00:00Z");
try {
  // Neutral, domain-agnostic fixture — the framework repo carries no personal
  // data, so test content stays generic (no real environment specifics).
  const docArgs = {
    topic: "notes",
    name: "onboarding-summary",
    title: "Onboarding Summary",
    content: "Set up the repo, read the README, run the verify script.",
    description: "Quick-start notes for a new contributor",
    tags: ["guide", "starter"],
  };

  await checkAsync("suggest_document writes nothing, returns preview + fingerprint + target", async () => {
    const res = await runSuggestDocument(docArgs, { cwd: docTmp, now: fixedNow });
    assert.equal(res.ok, true);
    assert.equal(res.relPath, "data/notes/onboarding-summary.md");
    assert.equal(res.alreadyExists, false);
    assert.ok(res.fingerprint && res.fingerprint.length === 16, "16-char fingerprint");
    assert.ok(res.preview.includes("# Onboarding Summary"), "preview carries H1 title");
    assert.ok(res.preview.includes("type: document"), "preview carries frontmatter");
    // nothing on disk yet
    let wrote = false;
    try { await readFile(join(docTmp, "data", "notes", "onboarding-summary.md"), "utf8"); wrote = true; } catch { /* expected */ }
    assert.equal(wrote, false, "suggest must not write");
  });

  await checkAsync("suggest_document rejects path traversal in topic", async () => {
    const res = await runSuggestDocument({ ...docArgs, topic: "../escape" }, { cwd: docTmp, now: fixedNow });
    assert.equal(res.ok, false);
    assert.ok(res.error.includes(".."), "error mentions traversal");
  });

  await checkAsync("suggest_document rejects separators in name + _ meta topic", async () => {
    const sep = await runSuggestDocument({ ...docArgs, name: "a/b" }, { cwd: docTmp, now: fixedNow });
    assert.equal(sep.ok, false);
    const meta = await runSuggestDocument({ ...docArgs, topic: "_memory" }, { cwd: docTmp, now: fixedNow });
    assert.equal(meta.ok, false);
  });

  // Non-underscore system dirs (worklog/decision-log/runbooks/hubs) are also
  // reserved — a bespoke "_-prefix only" check let them through. And a colon in
  // the name opens an NTFS alternate data stream; reject it (assertSafeBasename).
  await checkAsync("suggest/write_document reject reserved system dirs + colon in name", async () => {
    for (const tool of [runSuggestDocument, runWriteDocument]) {
      for (const topic of ["hubs", "worklog", "decision-log", "runbooks"]) {
        const res = await tool({ ...docArgs, topic }, { cwd: docTmp, now: fixedNow });
        assert.equal(res.ok, false, `${tool.name} should reject reserved system dir ${JSON.stringify(topic)}`);
        assert.ok(res.error.includes("reserved system directory"), `error names the reserved dir for ${topic}`);
      }
      const colon = await tool({ ...docArgs, name: "C:evil" }, { cwd: docTmp, now: fixedNow });
      assert.equal(colon.ok, false, `${tool.name} should reject a colon in name (NTFS ADS)`);
    }
  });

  // Guard-bypass regression: a leading '.' segment ('./_memory', './/_memory')
  // normalizes to '_memory/…', which a raw-first-segment check would let through.
  // The normalized-path check must reject every variant (suggest AND write).
  await checkAsync("suggest/write_document reject normalized-_-dir bypass (./_memory, .//_memory)", async () => {
    for (const tool of [runSuggestDocument, runWriteDocument]) {
      for (const topic of ["./_memory", ".//_memory"]) {
        const res = await tool({ ...docArgs, topic }, { cwd: docTmp, now: fixedNow });
        assert.equal(res.ok, false, `${tool.name} should reject topic ${JSON.stringify(topic)}`);
        assert.ok(
          /auto-managed|relative path under data/.test(res.error ?? ""),
          `${tool.name} error should name the _ dir / data guard, got: ${res.error}`,
        );
        // and nothing was planted in the protected dir
        let planted = false;
        try { await readFile(join(docTmp, "data", "_memory", "onboarding-summary.md"), "utf8"); planted = true; } catch { /* expected */ }
        assert.equal(planted, false, `${tool.name} must not write into data/_memory`);
      }
    }
  });

  await checkAsync("write_document still creates a normal './'-prefixed topic (canonical rel path)", async () => {
    const res = await runWriteDocument(
      { ...docArgs, topic: "./reports", name: "weekly" },
      { cwd: docTmp, now: fixedNow },
    );
    assert.equal(res.ok, true);
    // './reports' canonicalizes to data/reports/… (no leading './')
    assert.equal(res.relPath, "data/reports/weekly.md");
    const body = await readFile(res.writtenPath, "utf8");
    assert.ok(body.includes("type: document"), "wrote a real document");
  });

  await checkAsync("write_document creates the file with frontmatter", async () => {
    const res = await runWriteDocument(docArgs, { cwd: docTmp, now: fixedNow });
    assert.equal(res.ok, true);
    assert.equal(res.relPath, "data/notes/onboarding-summary.md");
    const body = await readFile(res.writtenPath, "utf8");
    assert.ok(body.includes("title: Onboarding Summary"), "frontmatter title");
    assert.ok(body.includes("type: document"), "type document");
    assert.ok(body.includes("Set up the repo"), "body content");
    assert.ok(body.includes("tags: [document, guide, starter]"), "tags merged");
  });

  await checkAsync("write_document refuses to overwrite an existing file", async () => {
    const res = await runWriteDocument(docArgs, { cwd: docTmp, now: fixedNow });
    assert.equal(res.ok, false);
    assert.ok(res.error.includes("already exists"), "overwrite guard");
  });

  await checkAsync("suggest_document flags an already-existing target", async () => {
    const res = await runSuggestDocument(docArgs, { cwd: docTmp, now: fixedNow });
    assert.equal(res.ok, true);
    assert.equal(res.alreadyExists, true, "should report the file now exists");
  });

  await checkAsync("decline_document records a decline (best-effort, ok)", async () => {
    const res = await runDeclineDocument({ topic: "notes", name: "something-else" }, { cwd: docTmp, now: fixedNow });
    assert.equal(res.ok, true);
    assert.ok(res.fingerprint && res.fingerprint.length === 16, "decline fingerprint");
  });

  await checkAsync("decline_document then suggest_document(same topic,name) → previouslyDeclined=true", async () => {
    const topic = "notes";
    const name = "declined-then-suggested";
    // Not yet declined → suggest reports previouslyDeclined=false.
    const before = await runSuggestDocument({ ...docArgs, topic, name }, { cwd: docTmp, now: fixedNow });
    assert.equal(before.ok, true);
    assert.equal(before.previouslyDeclined, false, "fresh suggestion is not pre-declined");
    // Decline records a rel-only fingerprint under the mcp-document kind.
    const declined = await runDeclineDocument({ topic, name }, { cwd: docTmp, now: fixedNow });
    assert.equal(declined.ok, true);
    // Suggest again with DIFFERENT body content: the rel-only decline key must
    // still match (decline can't know the body), so suppression fires.
    const after = await runSuggestDocument(
      { ...docArgs, topic, name, content: "Different body text than before." },
      { cwd: docTmp, now: fixedNow },
    );
    assert.equal(after.ok, true);
    assert.equal(after.previouslyDeclined, true, "a recorded decline suppresses the later suggestion");
  });

  await checkAsync("decline suppression expires (suggest 31 days later → previouslyDeclined=false)", async () => {
    const topic = "notes";
    const name = "decline-expiry-check";
    await runDeclineDocument({ topic, name }, { cwd: docTmp, now: fixedNow });
    const within = await runSuggestDocument({ ...docArgs, topic, name }, { cwd: docTmp, now: fixedNow });
    assert.equal(within.previouslyDeclined, true, "still suppressed inside the 30-day window");
    const later = new Date(fixedNow.getTime() + 31 * 24 * 60 * 60 * 1000);
    const after = await runSuggestDocument({ ...docArgs, topic, name }, { cwd: docTmp, now: later });
    assert.equal(after.previouslyDeclined, false, "decline suppression expires after 30 days");
  });

  await checkAsync("write_document validates required content", async () => {
    const res = await runWriteDocument({ topic: "notes", name: "x", content: "  " }, { cwd: docTmp, now: fixedNow });
    assert.equal(res.ok, false);
    assert.ok(res.error.includes("content is required"));
  });
} finally {
  rmSync(docTmp, { recursive: true, force: true });
}

// ─── memory_fts keyword lane (P3 hybrid search) ────────────────
console.log("\nmemory_fts keyword lane (P3)");
{
  const ftsTmp = mkdtempSync(join(tmpdir(), "vortex-memfts-"));
  const ftsDbPath = join(ftsTmp, "data", "_indexes", "memory.sqlite");
  const mkRow = (id, name, body) => ({
    id, name, description: "", type: "feedback", privacy: "internal",
    created: "2026-06-01", updated: "2026-06-02", body,
    bodyHash: "h-" + id, frontmatterJson: "{}", tags: [],
  });
  const ftsStore = new MemorySqliteStore(ftsDbPath);
  ftsStore.upsert(mkRow("payment", "결제 오류 메모", "결제오류가 자주 발생한다. ENOENT 에러도 본다."));
  ftsStore.upsert(mkRow("search", "검색 점검", "검색 오류 로그를 점검했다."));
  ftsStore.upsert(mkRow("other", "기타 항목", "관련 없는 일반 설명 문단이다."));

  check("trigram matches a >=3-codepoint Korean substring", () => {
    assert.deepEqual(ftsStore.keywordSearch("결제오류", { limit: 5 }), ["payment"]);
  });
  check("identifier match is case-folded (enoent -> ENOENT)", () => {
    assert.deepEqual(ftsStore.keywordSearch("enoent", { limit: 5 }), ["payment"]);
  });
  check("2-codepoint term recovered via LIKE fallback", () => {
    assert.deepEqual(ftsStore.keywordSearch("오류", { limit: 5 }).sort(), ["payment", "search"]);
  });
  check("ids allowlist restricts the keyword lane", () => {
    assert.deepEqual(ftsStore.keywordSearch("오류", { limit: 5, ids: new Set(["search"]) }), ["search"]);
  });
  check("whitespace-only query returns empty", () => {
    assert.deepEqual(ftsStore.keywordSearch("   ", { limit: 5 }), []);
  });
  check("edit (INSERT OR REPLACE) does not desync memory_fts", () => {
    ftsStore.upsert(mkRow("payment", "환불 메모", "환불내역 정리 완료. 해당 항목 제거됨."));
    assert.deepEqual(ftsStore.keywordSearch("결제오류", { limit: 5 }), [], "stale term gone");
    assert.deepEqual(ftsStore.keywordSearch("환불내역", { limit: 5 }), ["payment"], "new term found");
  });
  check("deleteById clears the memory_fts row", () => {
    assert.equal(ftsStore.deleteById("search"), true);
    assert.deepEqual(ftsStore.keywordSearch("검색", { limit: 5 }), []);
  });
  ftsStore.close();

  check("backfill repopulates memory_fts when it predates the feature", () => {
    // Simulate an instance whose memory.sqlite predates memory_fts: wipe it.
    const raw = new Database(ftsDbPath);
    raw.exec("DELETE FROM memory_fts");
    raw.close();
    // Reopening runs the constructor backfill from `memories`.
    const reopened = new MemorySqliteStore(ftsDbPath);
    const hit = reopened.keywordSearch("환불내역", { limit: 5 });
    reopened.close();
    assert.deepEqual(hit, ["payment"]);
  });
  rmSync(ftsTmp, { recursive: true, force: true });
}

// ─── sessionArchive events_fts keyword lane + trigram migration (P3) ──
console.log("\nsessionArchive events_fts keyword lane + trigram migration (P3)");
{
  const sevTmp = mkdtempSync(join(tmpdir(), "vortex-sev-"));
  const sevDbPath = join(sevTmp, "_session-archive", "metadata.sqlite");
  // Build an OLD-schema DB (unicode61 events_fts, single AFTER INSERT trigger)
  // so the constructor's migrate() upgrade path is exercised.
  mkdirSync(join(sevTmp, "_session-archive"), { recursive: true });
  const oldDb = new Database(sevDbPath);
  oldDb.exec(`
    CREATE TABLE events (
      host TEXT NOT NULL, session_id TEXT NOT NULL, idx INTEGER NOT NULL,
      turn_id TEXT, kind TEXT NOT NULL, at TEXT NOT NULL, text TEXT, tool_use_id TEXT,
      PRIMARY KEY (host, session_id, idx)
    );
    CREATE VIRTUAL TABLE events_fts USING fts5(text, content='events', content_rowid='rowid');
    CREATE TRIGGER events_ai AFTER INSERT ON events BEGIN
      INSERT INTO events_fts(rowid, text) VALUES (new.rowid, new.text);
    END;
  `);
  const insEv = oldDb.prepare(
    "INSERT INTO events (host, session_id, idx, turn_id, kind, at, text, tool_use_id) VALUES (?,?,?,?,?,?,?,?)",
  );
  insEv.run("claude-code", "s1", 0, "t0", "assistant_message", "2026-06-02T01:00:00Z", "설계 결정은 코덱스로 교차검증한다.", null);
  insEv.run("claude-code", "s1", 1, "t0", "tool_result", "2026-06-02T01:00:05Z", "ENOENT: 결제오류 로그 라인", "tu-1");
  const oldSql = oldDb.prepare("SELECT sql FROM sqlite_master WHERE name='events_fts'").get().sql;
  oldDb.close();

  check("fixture starts on unicode61 (no trigram)", () => {
    assert.ok(!/trigram/i.test(oldSql), "fixture should be pre-migration unicode61");
  });

  const sev = new SessionArchiveStore(sevTmp); // constructor runs migrate()
  check("migrate upgrades events_fts to trigram and rebuilds the index", () => {
    const hits = sev.searchEvents("교차검증", { limit: 5 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].sessionId, "s1");
    assert.equal(hits[0].kind, "assistant_message");
  });
  check("searchEvents surfaces tool_result text with its kind (forensic)", () => {
    const hits = sev.searchEvents("결제오류", { limit: 5 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].kind, "tool_result");
  });
  check("searchEvents case-folds identifiers (enoent -> ENOENT)", () => {
    const hits = sev.searchEvents("enoent", { limit: 5 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].idx, 1);
  });
  check("FTS5-operator-bearing query is phrase-quoted, not thrown", () => {
    assert.doesNotThrow(() => sev.searchEvents("C:/path/to: NEAR", { limit: 5 }));
  });
  check("whitespace-only query returns empty", () => {
    assert.deepEqual(sev.searchEvents("   ", { limit: 5 }), []);
  });
  check("post-migration triggers index a newly written session", () => {
    sev.writeSession(
      {
        host: "codex", sessionId: "s2", cwd: "/x", startedAt: "2026-06-02T02:00:00Z",
        events: [{ kind: "user_message", turnId: "t0", at: "2026-06-02T02:00:00Z", text: "검색 인덱스 재구축 확인" }],
      },
      null,
      2000,
    );
    const hits = sev.searchEvents("인덱스", { limit: 5 });
    assert.ok(hits.some((h) => h.sessionId === "s2"), "new event searchable via trigram");
  });
  check("migration verify gate: live events_fts DDL is trigram + index non-empty (§5)", () => {
    const raw = new Database(sevDbPath);
    const ddl = raw.prepare("SELECT sql FROM sqlite_master WHERE name='events_fts'").get().sql;
    const cnt = raw.prepare("SELECT count(*) AS c FROM events_fts").get().c;
    raw.close();
    assert.ok(/trigram/i.test(ddl), "live DDL must contain trigram after migrate()");
    assert.ok(cnt > 0, "rebuilt index must be non-empty when events is non-empty");
  });
  sev.close();
  rmSync(sevTmp, { recursive: true, force: true });
}

// ─── RRF fusion (P3) ───────────────────────────────────────────
console.log("\nRRF fusion (P3)");
{
  const lane = (name, items) => ({ name, items });
  const item = (key, opts = {}) => ({
    key,
    weight: opts.weight ?? 1,
    score: opts.score ?? 0.9,
    recency: opts.recency ?? null,
  });

  check("single lane preserves rank order", () => {
    const out = fuse([lane("semantic", [item("a"), item("b"), item("c")])], 5);
    assert.deepEqual(out.map((e) => e.key), ["a", "b", "c"]);
  });

  check("cross-lane reinforcement ranks a both-lane hit first", () => {
    const sem = lane("semantic", [item("onlyA"), item("shared")]);
    const kw = lane("keyword", [item("onlyB"), item("shared")]);
    const out = fuse([sem, kw], 5);
    assert.equal(out[0].key, "shared");
    assert.deepEqual([...out[0].lanes].sort(), ["keyword", "semantic"]);
  });

  check("empty lane contributes nothing (no rank-1 phantom)", () => {
    const out = fuse([lane("semantic", []), lane("keyword", [item("x")])], 5);
    assert.deepEqual(out.map((e) => e.key), ["x"]);
    assert.equal(out[0].lanes.length, 1);
  });

  check("tool downweight can drop a rank-1 tool hit below a rank-2 normal hit", () => {
    const out = fuse(
      [lane("keyword", [item("tool", { weight: TOOL_RESULT_MULTIPLIER }), item("norm", { weight: 1 })])],
      5,
    );
    assert.deepEqual(out.map((e) => e.key), ["norm", "tool"]);
  });

  check("equal fusedScore tie-break is total (falls to key asc)", () => {
    const out = fuse([lane("semantic", [item("b")]), lane("keyword", [item("a")])], 5);
    assert.deepEqual(out.map((e) => e.key), ["a", "b"]);
  });

  check("recency breaks a fusedScore tie (newer first)", () => {
    const out = fuse(
      [lane("semantic", [item("old", { recency: "2026-01-01" })]), lane("keyword", [item("new", { recency: "2026-06-01" })])],
      5,
    );
    assert.deepEqual(out.map((e) => e.key), ["new", "old"]);
  });

  check("one contribution per lane per item (dup in a lane ignored)", () => {
    const out = fuse([lane("keyword", [item("x"), item("x"), item("y")])], 5);
    const x = out.find((e) => e.key === "x");
    assert.equal(x.rankByLane.keyword, 1);
    assert.equal(out.length, 2);
  });

  check("fusionKey is value-equal and source-scoped", () => {
    assert.equal(fusionKey("memory", "m1"), fusionKey("memory", "m1"));
    assert.notEqual(fusionKey("memory", "m1"), fusionKey("session-archive", "m1"));
  });

  check("fetchK over-fetches at least 20", () => {
    assert.equal(fetchK(3), 20);
    assert.equal(fetchK(10), 40);
  });
}

// ─── recall modes: keyword / semantic / hybrid (P3) ────────────
console.log("\nrecall modes: keyword / semantic / hybrid (P3)");
{
  const emTmp = mkdtempSync(join(tmpdir(), "vortex-recallmodes-"));
  const emDb = join(emTmp, "data", "_indexes", "memory.sqlite");
  const emSql = new MemorySqliteStore(emDb);
  const emVec = new MemoryVectorStore({ db: emDb });
  const emArchive = new SessionArchiveStore(emTmp);
  const emChunks = new SessionChunkStore(emDb);
  const mkRow = (id, name, body) => ({
    id, name, description: "", type: "feedback", privacy: "internal",
    created: "2026-06-01", updated: "2026-06-02", body, bodyHash: "h-" + id, frontmatterJson: "{}", tags: [],
  });
  emSql.upsert(mkRow("alpha", "결제 메모", "결제오류 처리 절차를 정리한다."));
  emSql.upsert(mkRow("beta", "검색 메모", "검색 인덱스 튜닝 기록."));
  emArchive.writeSession(
    {
      host: "claude-code", sessionId: "s1", cwd: "/x", startedAt: "2026-06-02T03:00:00Z",
      events: [{ kind: "user_message", turnId: "t0", at: "2026-06-02T03:00:00Z", text: "결제오류 스택트레이스를 분석했다." }],
    },
    null,
    1000,
  );
  const deps = { sqlite: emSql, vector: emVec, embed: fakeEmbed, sessionChunks: emChunks, sessionArchive: emArchive };
  let ready;
  const ensure = () => (ready ??= (async () => {
    await emVec.rebuild(emSql, fakeEmbed);
    await emVec.rebuildSessions(emArchive, fakeEmbed);
  })());

  await checkAsync("keyword mode finds the exact-term memory + session hits", async () => {
    await ensure();
    const res = await recall({ query: "결제오류", k: 5, mode: "keyword" }, deps);
    const ids = res.hits.map((h) => h.id);
    assert.ok(ids.includes("alpha"), "memory keyword hit");
    assert.ok(res.hits.some((h) => h.source === "session-archive"), "session keyword hit");
    assert.equal(res.stage.mode, "keyword");
  });

  await checkAsync("keyword-only hit gets a non-zero rank-confidence score (no [0%] defect)", async () => {
    await ensure();
    const res = await recall({ query: "결제오류", k: 5, mode: "keyword" }, deps);
    assert.ok(res.hits[0].score > 0 && res.hits[0].score <= 1);
  });

  await checkAsync("hybrid marks lane provenance and runs both lanes", async () => {
    await ensure();
    const res = await recall({ query: "결제오류", k: 5, mode: "hybrid" }, deps);
    const alpha = res.hits.find((h) => h.id === "alpha");
    assert.ok(alpha && alpha.lanes.includes("keyword"), "alpha matched by the keyword lane");
    assert.equal(typeof alpha.fusedScore, "number");
    assert.deepEqual([...res.stage.lanesRun].sort(), ["keyword", "semantic"]);
    const sess = res.hits.find((h) => h.source === "session-archive");
    assert.ok(sess && !sess.id.includes("#"), "hybrid session hit is session-level (no chunk id, §13)");
  });

  await checkAsync("memory hard-filter does NOT empty the session lane (R8)", async () => {
    await ensure();
    const res = await recall({ query: "type:feedback 결제오류", k: 2, mode: "hybrid" }, deps);
    assert.deepEqual(res.stage.appliedFilters.type, ["feedback"], "filter applied");
    assert.ok(res.hits.some((h) => h.source === "session-archive"), "session hit survives a memory filter");
  });

  await checkAsync("session lane skipped gracefully without sessionArchive dep", async () => {
    await ensure();
    const res = await recall({ query: "결제오류", k: 5, mode: "hybrid" }, { sqlite: emSql, vector: emVec, embed: fakeEmbed });
    assert.ok(res.hits.every((h) => h.source !== "session-archive"));
    assert.ok(res.hits.some((h) => h.id === "alpha"), "memory hybrid still works");
  });

  emChunks.close();
  emArchive.close();
  emVec.close();
  emSql.close();
  rmSync(emTmp, { recursive: true, force: true });
}

// ─── embedder model cache: per-user dir + legacy carry-over ────
{
  const { defaultModelCacheDir, migrateLegacyModelCache } = await import("../dist/vector/index.js");
  const mcTmp = mkdtempSync(join(tmpdir(), "vortex-modelcache-"));
  const MODEL = "Xenova/multilingual-e5-small";
  const OLD = new Date(Date.now() - 10 * 60 * 1000); // settled (older than the 2-min window)
  const makeLegacy = (root, { settled = true, tokenizer = true } = {}) => {
    const d = join(root, "Xenova", "multilingual-e5-small");
    mkdirSync(join(d, "onnx"), { recursive: true });
    const files = [[join(d, "config.json"), "{}"], [join(d, "onnx", "model.onnx"), "weights"]];
    if (tokenizer) files.push([join(d, "tokenizer.json"), "{}"]);
    for (const [f, body] of files) {
      writeFileSync(f, body);
      if (settled) utimesSync(f, OLD, OLD);
    }
  };

  check("model cache: default is a per-user dir outside node_modules", () => {
    const prev = process.env.VORTEX_MX_MODEL_DIR;
    delete process.env.VORTEX_MX_MODEL_DIR;
    try {
      const d = defaultModelCacheDir();
      assert.ok(!/node_modules/.test(d), d);
      assert.ok(/[\\/]\.vortex[\\/]memory-extended[\\/]models$/.test(d), d);
      process.env.VORTEX_MX_MODEL_DIR = "  /custom/models  ";
      assert.equal(defaultModelCacheDir(), "/custom/models");
      process.env.VORTEX_MX_MODEL_DIR = "   ";
      assert.ok(/memory-extended[\\/]models$/.test(defaultModelCacheDir()));
    } finally {
      if (prev === undefined) delete process.env.VORTEX_MX_MODEL_DIR;
      else process.env.VORTEX_MX_MODEL_DIR = prev;
    }
  });

  await checkAsync("model cache: legacy in-package model is copied over (source kept)", async () => {
    const legacy = join(mcTmp, "a-legacy"), target = join(mcTmp, "a-target");
    makeLegacy(legacy);
    assert.equal(await migrateLegacyModelCache(legacy, target, MODEL), "migrated");
    assert.equal(readFileSync(join(target, "Xenova", "multilingual-e5-small", "onnx", "model.onnx"), "utf8"), "weights");
    assert.equal(readFileSync(join(legacy, "Xenova", "multilingual-e5-small", "config.json"), "utf8"), "{}");
    // second run: already there → no-op
    assert.equal(await migrateLegacyModelCache(legacy, target, MODEL), "skipped");
  });

  await checkAsync("model cache: no legacy model / same dir / unsafe id → skipped, nothing created", async () => {
    const target = join(mcTmp, "b-target");
    assert.equal(await migrateLegacyModelCache(join(mcTmp, "nope"), target, MODEL), "skipped");
    assert.equal(await migrateLegacyModelCache(null, target, MODEL), "skipped");
    assert.equal(await migrateLegacyModelCache(target, target, MODEL), "skipped");
    const legacy = join(mcTmp, "b-legacy");
    makeLegacy(legacy);
    assert.equal(await migrateLegacyModelCache(legacy, target, "../escape"), "skipped");
    assert.equal(await migrateLegacyModelCache(legacy, target, "Xenova/../../x"), "skipped");
    assert.throws(() => readFileSync(join(target, "Xenova", "multilingual-e5-small", "config.json")));
  });

  await checkAsync("model cache: incomplete or still-downloading legacy model is not copied", async () => {
    const target = join(mcTmp, "c-target");
    const noCfg = join(mcTmp, "c-nocfg");
    mkdirSync(join(noCfg, "Xenova", "multilingual-e5-small", "onnx"), { recursive: true });
    writeFileSync(join(noCfg, "Xenova", "multilingual-e5-small", "onnx", "model.onnx"), "half");
    assert.equal(await migrateLegacyModelCache(noCfg, target, MODEL), "skipped");
    const noTok = join(mcTmp, "c-notok");
    makeLegacy(noTok, { tokenizer: false });
    assert.equal(await migrateLegacyModelCache(noTok, target, MODEL), "skipped");
    const fresh = join(mcTmp, "c-fresh"); // just written → may be mid-download
    makeLegacy(fresh, { settled: false });
    assert.equal(await migrateLegacyModelCache(fresh, target, MODEL), "skipped");
    const noOnnx = join(mcTmp, "c-noonnx");
    makeLegacy(noOnnx);
    rmSync(join(noOnnx, "Xenova", "multilingual-e5-small", "onnx", "model.onnx"));
    assert.equal(await migrateLegacyModelCache(noOnnx, target, MODEL), "skipped");
    assert.throws(() => readFileSync(join(target, "Xenova", "multilingual-e5-small", "config.json")));
  });

  await checkAsync("model cache: stale temp copies from a killed run are swept, fresh ones kept", async () => {
    const legacy = join(mcTmp, "e-legacy"), target = join(mcTmp, "e-target");
    makeLegacy(legacy);
    const U = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
    const stale = join(target, "Xenova", `multilingual-e5-small.tmp-1-${U}`);
    const live = join(target, "Xenova", `multilingual-e5-small.tmp-2-${U}`);
    const lookalike = join(target, "Xenova", "multilingual-e5-small.tmp-custom"); // someone else's model
    const uuidV1 = join(target, "Xenova", "multilingual-e5-small.tmp-1-0b1c2d3e-4f50-1a6b-8c7d-9e0f1a2b3c4d");
    for (const d of [stale, live, lookalike, uuidV1]) mkdirSync(d, { recursive: true });
    const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const d of [stale, lookalike, uuidV1]) utimesSync(d, longAgo, longAgo);
    assert.equal(await migrateLegacyModelCache(legacy, target, MODEL), "migrated");
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(stale), false, "stale temp should be removed");
    assert.equal(existsSync(live), true, "a recent temp may be an active migration");
    assert.equal(existsSync(lookalike), true, "a non-temp folder sharing the prefix must survive");
    assert.equal(existsSync(uuidV1), true, "only randomUUID's v4 shape is ours");
  });

  await checkAsync("model cache: concurrent carry-overs leave one complete copy, no temp dirs", async () => {
    const legacy = join(mcTmp, "d-legacy"), target = join(mcTmp, "d-target");
    makeLegacy(legacy);
    const results = await Promise.all([1, 2, 3, 4].map(() => migrateLegacyModelCache(legacy, target, MODEL)));
    assert.ok(results.includes("migrated"), JSON.stringify(results));
    assert.equal(readFileSync(join(target, "Xenova", "multilingual-e5-small", "onnx", "model.onnx"), "utf8"), "weights");
    const { readdirSync } = await import("node:fs");
    const left = readdirSync(join(target, "Xenova"));
    assert.deepEqual(left, ["multilingual-e5-small"], JSON.stringify(left));
  });

  await checkAsync("model cache: localFilesOnly on an uncached model fails fast with no network request", async () => {
    // transformers 4.x discovers files through the global cache and the network
    // before honouring local_files_only, so the embedder must stop first.
    // Optional dependency: like the MCP SDK check above, skip when it is not installed
    // (npm install --omit=optional) — verify never hard-requires an optional package (PR #57 round 1).
    try { await import("@huggingface/transformers"); } catch {
      console.log("        (skipped — @huggingface/transformers not installed)");
      return;
    }
    const { createLocalEmbedder } = await import("../dist/vector/index.js");
    const empty = join(mcTmp, "f-empty");
    mkdirSync(empty, { recursive: true });
    const realFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      throw new TypeError("network disabled in verify");
    };
    try {
      const embed = createLocalEmbedder({ localFilesOnly: true, cacheDir: empty });
      await assert.rejects(embed("hello", "passage"), /not in the local cache/);
      assert.deepEqual(calls, []);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  rmSync(mcTmp, { recursive: true, force: true });
}

// ─── cleanup ───────────────────────────────────────────────────
rmSync(tmp, { recursive: true, force: true });

console.log("");
console.log("=".repeat(64));
if (failed === 0) {
  console.log(`ALL CHECKS PASSED (${passed} scenarios)`);
  process.exit(0);
} else {
  console.log(`${failed} FAILED of ${passed + failed}`);
  process.exit(1);
}
