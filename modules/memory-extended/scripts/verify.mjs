#!/usr/bin/env node
// Verify scenarios for @vortex-os/memory-extended/sessionArchive
// Run after `npm run build`. Exits 0 on full pass, 1 if any scenario fails.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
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
} from "../dist/sessionArchive/index.js";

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

  check("writeSession persists + hasIngested true at same mtime", () => {
    store.writeSession(session, null, 1000);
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
    store.writeSession(updated, null, 2000);
    const rows = store.listIngested();
    const match = rows.find((r) => r.sessionId === "test-session-1");
    assert.equal(match.mtimeMs, 2000);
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
        events: [],
      };
    },
  };
  const r1 = await ingest({ adapters: [adapter], dataDir: tmp });
  assert.equal(r1.sessionsIngested, 1);
  const r2 = await ingest({ adapters: [adapter], dataDir: tmp });
  assert.equal(r2.sessionsIngested, 0, "second call should not re-ingest");
  assert.equal(r2.sessionsSkipped, 1);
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
