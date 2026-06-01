// Verify session-rituals: construct a registry, dispatch each command
// against a temporary data tree, assert the structured results.
//
// Uses os.tmpdir() rather than the repository's data/ to avoid mutating
// real content during verification.
//
// Run from the repository root:
//   npm run verify --workspace=@vortex-os/session-rituals
// Or directly:
//   node plugins/session-rituals/scripts/verify.mjs

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeContext, loadVortexConfig, resolveEnvironment, vortexConfigPath } from "@vortex-os/core";
import { runSlash } from "@vortex-os/slash-commands";
import {
  createRitualRegistry,
  collectSessionStartReport,
  renderSessionStartReport,
  detectWorklogGaps,
  ensureWorklogEntry,
  ensureVortexHooks,
  parseSettings,
  serializeSettings,
  SESSION_START_COMMAND,
  SESSION_END_COMMAND,
  collectAgenda,
  renderAgenda,
  extractOpenTasks,
  extractNextUp,
  catchUpSessions,
  computeCurateFingerprint,
  validateCuratePayload,
  runCurateCandidates,
  runCuratePreview,
  runCurateAccept,
  runCurateDecline,
} from "@vortex-os/session-rituals";

let failed = false;
const log = (...a) => console.log("[verify-session-rituals]", ...a);
const fail = (...a) => {
  console.error("[verify-session-rituals] FAIL —", ...a);
  failed = true;
};

const tmp = await mkdtemp(join(tmpdir(), "vortex-session-rituals-"));
log("temp repo root:", tmp);

try {
  // Seed a minimal data tree: 2 memory files (one is MEMORY.md, ignored),
  // 1 worklog for today, 1 decision-log entry.
  const dataDir = join(tmp, "data");
  const today = todayIso();
  const [year, month] = today.split("-");

  await mkdir(join(dataDir, "_memory"), { recursive: true });
  await writeFile(
    join(dataDir, "_memory", "test-memory.md"),
    "---\nname: test\ndescription: test memory\ntype: feedback\n---\n\nbody\n",
    "utf8",
  );
  await writeFile(
    join(dataDir, "_memory", "MEMORY.md"),
    "# Memory Index\n- test\n",
    "utf8",
  );

  await mkdir(join(dataDir, "worklog", year, month), { recursive: true });
  await writeFile(
    join(dataDir, "worklog", year, month, `${today}-verify-test.md`),
    "---\ntype: worklog\ncreated: " +
      today +
      "\n---\n\n# Today's worklog\n\nbody\n",
    "utf8",
  );

  await mkdir(join(dataDir, "decision-log"), { recursive: true });
  await writeFile(
    join(dataDir, "decision-log", "2026-04-01-verify-test.md"),
    "---\ntype: decision-log\nstatus: active\n---\n\n# Test\n",
    "utf8",
  );

  await mkdir(join(dataDir, "runbooks"), { recursive: true });
  await writeFile(
    join(dataDir, "runbooks", "verify-test-runbook.md"),
    "---\ntype: runbook\nstatus: active\nlast_tested: 2026-04-01\n---\n\n# Verify runbook\n",
    "utf8",
  );

  await mkdir(join(dataDir, "hubs"), { recursive: true });
  await writeFile(
    join(dataDir, "hubs", "_HUB-verify-test.md"),
    "---\ntype: hub\nstatus: active\n---\n\n# Verify hub\n",
    "utf8",
  );

  const registry = createRitualRegistry();
  const context = makeContext(tmp);

  // Assert all 5 commands are registered.
  const expected = ["session-start", "reindex", "decision", "log", "vortex", "agenda"];
  for (const name of expected) {
    if (!registry.has(name)) fail(`command "${name}" not registered`);
  }
  log(`registry size: ${registry.list().length} (expected 6)`);

  // /session-start
  const startReport = await runSlash("/session-start", { registry, context });
  if (!startReport || typeof startReport !== "object") {
    fail("session-start did not return a report object");
  } else {
    log(
      `session-start counts: _memory=${startReport.counts._memory} worklog=${startReport.counts.worklog} decision-log=${startReport.counts["decision-log"]}`,
    );
    if (startReport.counts._memory !== 1) fail(`_memory count expected 1, got ${startReport.counts._memory}`);
    if (startReport.counts.worklog !== 1) fail(`worklog count expected 1, got ${startReport.counts.worklog}`);
    if (startReport.counts["decision-log"] !== 1) {
      fail(`decision-log count expected 1, got ${startReport.counts["decision-log"]}`);
    }
  }

  // memory two-tier surfacing: session start lists `scope: always` rules and
  // flags a stale `_INDEX.md` (a memory newer than the index).
  {
    const mtRoot = await mkdtemp(join(tmpdir(), "vortex-memtier-"));
    try {
      const md = join(mtRoot, "data", "_memory");
      await mkdir(md, { recursive: true });
      await writeFile(join(md, "always-rule.md"), "---\nname: r\nscope: always\n---\n\nrule body\n", "utf8");
      await writeFile(join(md, "ondemand-fact.md"), "---\nname: f\n---\n\nfact body\n", "utf8");
      await writeFile(join(md, "_INDEX.md"), "# idx\n", "utf8");
      // Backdate the index so a memory counts as newer → stale (deterministic).
      const past = new Date(Date.now() - 60_000);
      await utimes(join(md, "_INDEX.md"), past, past);

      const rep = await collectSessionStartReport(makeContext(mtRoot), { environment: null });
      const hasAlways = rep.alwaysOnRules.some((r) => r.slug === "always-rule");
      const hasOnDemand = rep.alwaysOnRules.some((r) => r.slug === "ondemand-fact");
      if (!hasAlways) {
        fail(`alwaysOnRules should include 'always-rule', got ${JSON.stringify(rep.alwaysOnRules.map((r) => r.slug))}`);
      } else if (hasOnDemand) {
        fail("on-demand memory must not appear in alwaysOnRules");
      } else if (!rep.memoryIndexStale) {
        fail("memoryIndexStale should be true (a memory is newer than _INDEX.md)");
      } else {
        const out = renderSessionStartReport(rep, {});
        if (!out.includes("always-on rules (loaded below): always-rule")) {
          fail("render missing the always-on rules line");
        } else if (!out.includes("rule body")) {
          fail("render must inject the always-on rule BODY, not just its name");
        } else if (!out.includes("memory index may be stale")) {
          fail("render missing the stale-index warning");
        } else {
          log("memory two-tier OK (always-on body injected, on-demand excluded, stale flagged)");
        }
      }
    } finally {
      await rm(mtRoot, { recursive: true, force: true });
    }
  }

  // /reindex (all) — 5 seeded + 5 missing (projects/reference/reports/inbox/templates).
  const reindexResults = await runSlash("/reindex", { registry, context });
  if (!Array.isArray(reindexResults) || reindexResults.length !== 10) {
    fail(`reindex expected 10 results, got ${reindexResults?.length}`);
  } else {
    const seeded = new Set(["_memory", "worklog", "decision-log", "runbooks", "hubs"]);
    for (const r of reindexResults) {
      log(`reindex ${r.dir}: ${r.status} (${r.entries} entries, ${r.bytes} bytes)`);
      const expected = seeded.has(r.dir) ? "written" : "missing";
      if (r.status !== expected) {
        fail(`reindex ${r.dir} expected "${expected}", got "${r.status}"`);
      }
    }
    // Re-run: seeded targets should be unchanged, missing ones stay missing.
    const second = await runSlash("/reindex", { registry, context });
    for (const r of second) {
      const expected = seeded.has(r.dir) ? "unchanged" : "missing";
      if (r.status !== expected) {
        fail(`reindex ${r.dir} second run expected "${expected}", got "${r.status}"`);
      }
    }
    log("reindex idempotent OK (seeded=unchanged, missing=missing)");
  }

  // /reindex _memory (single target)
  const single = await runSlash("/reindex _memory", { registry, context });
  if (!Array.isArray(single) || single.length !== 1 || single[0].dir !== "_memory") {
    fail(`reindex _memory expected 1 result with dir=_memory, got ${JSON.stringify(single)}`);
  } else {
    log(`reindex single target: dir=${single[0].dir} status=${single[0].status}`);
  }

  // /decision — create a fresh entry, then verify it was written.
  const slugForToday = `verify-${Date.now()}`;
  const decisionResult = await runSlash(
    `/decision ${slugForToday} Verify test decision`,
    { registry, context },
  );
  if (!decisionResult || !decisionResult.path) {
    fail("decision did not return a path");
  } else {
    const written = await readFile(decisionResult.path, "utf8");
    if (!written.includes("type: decision-log")) {
      fail("decision file missing type:decision-log frontmatter");
    } else if (!written.includes("# Verify test decision")) {
      fail("decision file missing H1 title");
    } else {
      log(`decision wrote: ...${decisionResult.path.slice(-50)} (date=${decisionResult.date} slug=${decisionResult.slug})`);
    }
  }

  // /log — append a section to today's entry.
  const logResult = await runSlash("/log Appended by verify", { registry, context });
  if (!logResult || !logResult.path) {
    fail("log did not return a path");
  } else {
    const updated = await readFile(logResult.path, "utf8");
    if (!updated.includes("## Appended by verify")) {
      fail("worklog file missing appended section header");
    } else {
      log(`log appended section to ${logResult.date}-${logResult.keyword}`);
    }
  }

  // /vortex — root command with subcommands. Use a fresh temp tree so
  // init runs against a clean slate without colliding with seeded data.
  await verifyVortex(log, fail);

  // /curate — opt-in command exposed only when an LLMJudge is supplied.
  await verifyCurate(log, fail);

  // session-start report (SessionStart hook helper) — collect + render.
  // Own isolated tree so earlier tests' writes (e.g. /decision) don't skew counts.
  {
    const ssTmp = await mkdtemp(join(tmpdir(), "vortex-session-start-"));
    try {
      const ssData = join(ssTmp, "data");
      const t = todayIso();
      const [yy, mm] = t.split("-");
      await mkdir(join(ssData, "_memory"), { recursive: true });
      await writeFile(join(ssData, "_memory", "m1.md"), "---\nname: m1\n---\n\nbody\n", "utf8");
      await writeFile(join(ssData, "_memory", "MEMORY.md"), "# idx\n", "utf8"); // ignored by count
      await mkdir(join(ssData, "worklog", yy, mm), { recursive: true });
      await writeFile(join(ssData, "worklog", yy, mm, `${t}-today.md`), "---\ntype: worklog\n---\n\n# Today's worklog\n\nbody\n", "utf8");
      await mkdir(join(ssData, "decision-log"), { recursive: true });
      await writeFile(join(ssData, "decision-log", "2026-04-01-d1.md"), "---\ntype: decision-log\n---\n\n# d\n", "utf8");

      const ssCtx = makeContext(ssTmp);
      const r = await collectSessionStartReport(ssCtx, { environment: "home", now: new Date("2026-05-30T09:00:00Z") });
      if (r.counts["_memory"] !== 1 || r.counts["worklog"] !== 1 || r.counts["decision-log"] !== 1) {
        fail(`session-start report counts — expected 1/1/1, got ${JSON.stringify(r.counts)}`);
      } else if (!r.recentWorklog || r.recentWorklog.title !== "Today's worklog") {
        fail(`session-start report recentWorklog — expected "Today's worklog", got ${JSON.stringify(r.recentWorklog)}`);
      } else if (!r.recentWorklog.path.startsWith("worklog/")) {
        fail(`session-start report recentWorklog.path — expected worklog/..., got ${r.recentWorklog.path}`);
      } else if (r.environment !== "home") {
        fail(`session-start report environment — expected "home", got ${r.environment}`);
      } else {
        log(`session-start report collect OK (counts 1/1/1, recent="${r.recentWorklog.title}", env=home)`);
      }

      const md = renderSessionStartReport(r, { git: { ran: true, summary: "diverged", conflict: true } });
      if (!md.includes("EX executes it")) fail(`session-start render — missing boot banner tagline`);
      else if (!md.includes("env: home")) fail(`session-start render — missing env`);
      else if (!md.includes("⚠") || !md.toLowerCase().includes("resolve manually")) fail(`session-start render — missing conflict marker`);
      else if (!md.includes("Today's worklog")) fail(`session-start render — missing recent worklog`);
      else log(`session-start report render OK (banner + env + conflict marker + recent worklog)`);

      // recentWorklogDates includes today's seeded worklog; detectWorklogGaps is a pure diff.
      if (!r.recentWorklogDates.includes(t)) {
        fail(`recentWorklogDates — expected today ${t} present, got ${JSON.stringify(r.recentWorklogDates)}`);
      } else {
        log(`recentWorklogDates OK (today present)`);
      }
      const gaps = detectWorklogGaps(["2020-01-02", "2020-01-01", t, "2020-01-01"], r.recentWorklogDates);
      if (gaps.length !== 2 || gaps[0] !== "2020-01-01" || gaps[1] !== "2020-01-02") {
        fail(`detectWorklogGaps — expected [2020-01-01, 2020-01-02] (today excluded, dedup, sorted), got ${JSON.stringify(gaps)}`);
      } else {
        log(`detectWorklogGaps OK (commit days minus present, dedup + sorted, today excluded)`);
      }

      // Empty instance — no data dir → all missing, no worklog/dates, no env.
      const r2 = await collectSessionStartReport(makeContext(join(ssTmp, "empty-instance")));
      if (r2.missing.length !== 3 || r2.recentWorklog !== null || r2.environment !== null || r2.recentWorklogDates.length !== 0) {
        fail(`session-start report empty — expected 3 missing + null worklog/env + no dates, got missing=${r2.missing.length} wl=${JSON.stringify(r2.recentWorklog)} env=${r2.environment} dates=${r2.recentWorklogDates.length}`);
      } else {
        log(`session-start report empty-instance OK (3 missing dirs, no worklog, no dates, no env)`);
      }
    } finally {
      await rm(ssTmp, { recursive: true, force: true });
    }
  }

  // worklog auto-write — ensureWorklogEntry (the create primitive).
  {
    const wlTmp = await mkdtemp(join(tmpdir(), "vortex-worklog-write-"));
    try {
      const wlCtx = makeContext(wlTmp);
      const now = new Date("2026-05-30T09:00:00Z");

      const r1 = await ensureWorklogEntry(wlCtx, { now, body: "auto net body" });
      if (!r1.created) {
        fail(`ensureWorklogEntry — first call should create (created=true), got false`);
      } else if (!existsSync(r1.path)) {
        fail(`ensureWorklogEntry — file not written at ${r1.path}`);
      } else {
        const raw = await readFile(r1.path, "utf8");
        if (!raw.includes("type: worklog") || !raw.includes("# 2026-05-30 worklog") || !raw.includes("auto net body")) {
          fail(`ensureWorklogEntry — content wrong:\n${raw}`);
        } else {
          log(`ensureWorklogEntry create OK (${r1.date}: frontmatter + title + body)`);
        }
      }

      // Idempotent — second call must not overwrite, same path, created=false.
      const r2 = await ensureWorklogEntry(wlCtx, { now, body: "SHOULD NOT APPEAR" });
      const raw2 = existsSync(r2.path) ? await readFile(r2.path, "utf8") : "";
      if (r2.created || r2.path !== r1.path || raw2.includes("SHOULD NOT APPEAR")) {
        fail(`ensureWorklogEntry idempotent — expected no-op, got created=${r2.created} overwrite=${raw2.includes("SHOULD NOT APPEAR")}`);
      } else {
        log(`ensureWorklogEntry idempotent OK (no overwrite)`);
      }

      // Respects an existing entry that uses a different keyword for that date.
      await mkdir(join(wlTmp, "data", "worklog", "2026", "04"), { recursive: true });
      await writeFile(
        join(wlTmp, "data", "worklog", "2026", "04", "2026-04-01-foo.md"),
        "---\ntype: worklog\ncreated: 2026-04-01\n---\n\n# Foo\n",
        "utf8",
      );
      const r3 = await ensureWorklogEntry(wlCtx, { now: new Date("2026-04-01T10:00:00Z"), keyword: "worklog" });
      if (r3.created || r3.keyword !== "foo" || !r3.path.endsWith("2026-04-01-foo.md")) {
        fail(`ensureWorklogEntry existing-keyword — expected created=false pointing at foo, got created=${r3.created} keyword=${r3.keyword}`);
      } else {
        log(`ensureWorklogEntry respects existing same-date entry OK (keyword=foo, not duplicated)`);
      }
    } finally {
      await rm(wlTmp, { recursive: true, force: true });
    }
  }

  // vortex config — loadVortexConfig (defaults / merge / invalid) + resolveEnvironment.
  {
    const cfgTmp = await mkdtemp(join(tmpdir(), "vortex-config-"));
    try {
      const cfgCtx = makeContext(cfgTmp);

      // Missing file → defaults (all auto on, no environments).
      const d = loadVortexConfig(cfgCtx);
      if (!d.autoRecord.sessionStart || !d.autoRecord.worklog || !d.autoRecord.decision || !d.autoRecord.ambientRecall || d.environments.length !== 0) {
        fail(`loadVortexConfig defaults — expected all-on + no env, got ${JSON.stringify(d)}`);
      } else {
        log(`loadVortexConfig defaults OK (missing file → all auto on)`);
      }

      // Written config → merged over defaults.
      const cfgPath = vortexConfigPath(cfgCtx);
      await mkdir(cfgCtx.agentDir, { recursive: true });
      await writeFile(cfgPath, JSON.stringify({
        autoRecord: { worklog: false },
        environments: [{ label: "home", pathExists: "/x/home" }, { label: "work", hostname: "WORKBOX" }],
      }), "utf8");
      const c = loadVortexConfig(cfgCtx);
      if (c.autoRecord.worklog !== false || c.autoRecord.sessionStart !== true || c.environments.length !== 2) {
        fail(`loadVortexConfig merge — got ${JSON.stringify(c)}`);
      } else {
        log(`loadVortexConfig merge OK (worklog off, others on, 2 env rules)`);
      }

      // Invalid JSON → defaults (never throws).
      await writeFile(cfgPath, "{ not json", "utf8");
      const inv = loadVortexConfig(cfgCtx);
      if (inv.autoRecord.worklog !== true || inv.environments.length !== 0) {
        fail(`loadVortexConfig invalid — expected defaults, got ${JSON.stringify(inv)}`);
      } else {
        log(`loadVortexConfig invalid-JSON → defaults OK`);
      }

      // resolveEnvironment — each signal kind + first-match + null.
      const cfg = {
        autoRecord: d.autoRecord,
        environments: [
          { label: "home", pathExists: "/only/home" },
          { label: "work", hostname: "workbox" },
          { label: "ci", envVar: { name: "CI", equals: "true" } },
        ],
      };
      const home = resolveEnvironment(cfg, { pathExists: (p) => p === "/only/home" });
      const work = resolveEnvironment(cfg, { hostname: "WORKBOX", pathExists: () => false });
      const ci = resolveEnvironment(cfg, { env: { CI: "true" }, pathExists: () => false });
      const none = resolveEnvironment(cfg, { env: { CI: "false" }, pathExists: () => false });
      if (home !== "home") fail(`resolveEnvironment pathExists — expected home, got ${home}`);
      else if (work !== "work") fail(`resolveEnvironment hostname (case-insensitive) — expected work, got ${work}`);
      else if (ci !== "ci") fail(`resolveEnvironment envVar equals — expected ci, got ${ci}`);
      else if (none !== null) fail(`resolveEnvironment no-match — expected null, got ${none}`);
      else log(`resolveEnvironment OK (pathExists / hostname / envVar / first-match / null)`);
    } finally {
      await rm(cfgTmp, { recursive: true, force: true });
    }
  }

  // catch-up — archive this machine's transcripts (a) + index git-pulled
  // normalized transcripts from another machine (b), in one start-of-session pass.
  {
    const cuRoot = await mkdtemp(join(tmpdir(), "vortex-catchup-"));
    try {
      const cuCtx = makeContext(cuRoot);

      // (b) Seed a normalized transcript "pulled from another machine": text on
      // disk under the archive, but no local DB row yet.
      const normDir = join(cuCtx.dataDir, "_session-archive", "normalized", "2026", "05");
      await mkdir(normDir, { recursive: true });
      const header = JSON.stringify({
        kind: "session_header", host: "claude-code", sessionId: "pulled-x",
        cwd: "/another-pc", startedAt: "2026-05-20T09:00:00Z",
        endedAt: "2026-05-20T09:01:00Z", model: "m", cliVersion: "1",
      });
      const pev = JSON.stringify({ kind: "user_message", turnId: "t0", at: "2026-05-20T09:00:00Z", text: "hi from another pc" });
      await writeFile(join(normDir, "pulled-x.jsonl"), header + "\n" + pev + "\n", "utf8");

      // (a) A fake adapter yields one local session for the current project, so
      // the scan never touches the real ~/.claude.
      const fakeAdapter = {
        host: "claude-code",
        async detect() { return true; },
        async list() {
          return [{ host: "claude-code", sessionId: "local-y", cwd: cuCtx.repoRoot, path: join(cuCtx.dataDir, "missing.jsonl"), mtimeMs: 1, bytes: 10 }];
        },
        async read() {
          return {
            host: "claude-code", sessionId: "local-y", cwd: cuCtx.repoRoot,
            startedAt: "2026-05-30T10:00:00Z", endedAt: "2026-05-30T10:01:00Z", model: "m",
            events: [{ kind: "user_message", turnId: "t0", at: "2026-05-30T10:00:00Z", text: "local hello" }],
          };
        },
      };

      const result = await catchUpSessions(cuCtx, { adapters: [fakeAdapter], cwd: cuCtx.repoRoot });
      if (result.ingestedLocal !== 1) {
        fail(`catch-up ingestedLocal — expected 1, got ${result.ingestedLocal}`);
      } else if (result.indexedPulled !== 1) {
        fail(`catch-up indexedPulled — expected 1 (pulled-x), got ${result.indexedPulled}`);
      } else if (result.errors !== 0) {
        fail(`catch-up errors — expected 0, got ${result.errors}`);
      } else {
        log(`catch-up OK (archived 1 local + indexed 1 pulled, 0 errors)`);
      }
    } finally {
      await rm(cuRoot, { recursive: true, force: true });
    }
  }

  // catch-up DEFAULT adapter set — with no explicit `adapters`, the scan must
  // cover every CLI host (Claude Code + Codex + Gemini), not just Claude Code,
  // so one session-start folds in all agents' same-project sessions. A sandbox
  // `env.home` keeps the scan off the real home dir; `env.now` is far-future so
  // the just-written files are not treated as still-live and skipped.
  {
    const cuRoot = await mkdtemp(join(tmpdir(), "vortex-catchup-multi-"));
    const fakeHome = await mkdtemp(join(tmpdir(), "vortex-catchup-home-"));
    try {
      const cuCtx = makeContext(cuRoot);
      const cwd = "/proj/app";
      const env = { home: fakeHome, platform: "linux", now: () => new Date("2030-01-01T00:00:00Z") };

      // Claude Code: ~/.claude/projects/<slug>/<id>.jsonl  (slug = every non-alnum → '-')
      const ccDir = join(fakeHome, ".claude", "projects", "-proj-app");
      await mkdir(ccDir, { recursive: true });
      await writeFile(
        join(ccDir, "cc-1.jsonl"),
        JSON.stringify({ type: "user", timestamp: "2026-05-20T10:00:00Z", message: { content: "hi from claude" } }) + "\n",
        "utf8",
      );

      // Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl, cwd in the first-line header
      const cxDir = join(fakeHome, ".codex", "sessions", "2026", "05", "20");
      await mkdir(cxDir, { recursive: true });
      await writeFile(
        join(cxDir, "rollout-2026-05-20-00000000-0000-0000-0000-000000000001.jsonl"),
        JSON.stringify({ type: "session_meta", timestamp: "2026-05-20T10:00:00Z", payload: { cwd, model: "gpt" } }) + "\n" +
          JSON.stringify({ type: "response_item", timestamp: "2026-05-20T10:00:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi from codex" }] } }) + "\n",
        "utf8",
      );

      // Gemini: ~/.gemini/projects.json maps cwd → name; chats under ~/.gemini/tmp/<name>/chats
      const gmRoot = join(fakeHome, ".gemini");
      await mkdir(join(gmRoot, "tmp", "projA", "chats"), { recursive: true });
      await writeFile(join(gmRoot, "projects.json"), JSON.stringify({ [cwd]: "projA" }), "utf8");
      await writeFile(
        join(gmRoot, "tmp", "projA", "chats", "session-1.jsonl"),
        JSON.stringify({ sessionId: "g1", projectHash: "h", startTime: "2026-05-20T10:00:00Z" }) + "\n" +
          JSON.stringify({ type: "user", ts: "2026-05-20T10:00:01Z", content: "hi from gemini" }) + "\n",
        "utf8",
      );

      // No explicit adapters → exercises the DEFAULT set.
      const result = await catchUpSessions(cuCtx, { cwd, env });
      if (result.ingestedLocal !== 3) {
        fail(`catch-up default adapters — expected 3 (claude+codex+gemini), got ${result.ingestedLocal}`);
      } else if (result.errors !== 0) {
        fail(`catch-up default adapters errors — expected 0, got ${result.errors}`);
      } else {
        log(`catch-up default adapters OK (archived claude+codex+gemini = 3)`);
      }
    } finally {
      await rm(cuRoot, { recursive: true, force: true });
      await rm(fakeHome, { recursive: true, force: true });
    }
  }

  // catch-up DEFAULT set is fail-soft when only one host is present: absent
  // Codex/Gemini contribute nothing and raise no error through the default path.
  {
    const cuRoot = await mkdtemp(join(tmpdir(), "vortex-catchup-1host-"));
    const fakeHome = await mkdtemp(join(tmpdir(), "vortex-catchup-1host-home-"));
    try {
      const cuCtx = makeContext(cuRoot);
      const cwd = "/proj/solo";
      const env = { home: fakeHome, platform: "linux", now: () => new Date("2030-01-01T00:00:00Z") };
      const ccDir = join(fakeHome, ".claude", "projects", "-proj-solo");
      await mkdir(ccDir, { recursive: true });
      await writeFile(
        join(ccDir, "cc-1.jsonl"),
        JSON.stringify({ type: "user", timestamp: "2026-05-20T10:00:00Z", message: { content: "solo" } }) + "\n",
        "utf8",
      );
      // No ~/.codex or ~/.gemini in this fake home — they must be skipped cleanly.
      const result = await catchUpSessions(cuCtx, { cwd, env });
      if (result.ingestedLocal !== 1) {
        fail(`catch-up one-host — expected 1 (claude only), got ${result.ingestedLocal}`);
      } else if (result.errors !== 0) {
        fail(`catch-up one-host errors — expected 0, got ${result.errors}`);
      } else {
        log(`catch-up one-host OK (absent codex/gemini skipped cleanly, 1 ingested)`);
      }
    } finally {
      await rm(cuRoot, { recursive: true, force: true });
      await rm(fakeHome, { recursive: true, force: true });
    }
  }

  // Auto-vectorization engine — embeds newly-archived sessions + memories so
  // recall stays current. A deterministic fake embedder keeps it model/network-free.
  {
    const vzRoot = await mkdtemp(join(tmpdir(), "vortex-vectorize-"));
    try {
      const vzCtx = makeContext(vzRoot);
      const { vectorizeIndex } = await import("../dist/vectorize.js");
      const { sessionArchive } = await import("@vortex-os/memory-extended");

      // Seed one memory…
      const memDir = join(vzCtx.dataDir, "_memory");
      await mkdir(memDir, { recursive: true });
      await writeFile(
        join(memDir, "m1.md"),
        "---\nname: m1\ntype: feedback\nprivacy: internal\ncreated: 2026-05-01\nupdated: 2026-05-01\ntags: [x]\n---\n\nvector recall sqlite memory body\n",
        "utf8",
      );
      // …and one archived session.
      const archive = new sessionArchive.SessionArchiveStore(vzCtx.dataDir);
      archive.writeSession(
        {
          host: "claude-code", sessionId: "vz-1", cwd: "/x",
          startedAt: "2026-05-20T10:00:00Z", endedAt: "2026-05-20T10:01:00Z", model: "m",
          events: [
            { kind: "user_message", turnId: "t0", at: "2026-05-20T10:00:00Z", text: "vector recall sqlite question about embeddings" },
            { kind: "assistant_message", turnId: "t0", at: "2026-05-20T10:00:05Z", text: "vector recall answer with cosine reranking" },
          ],
        },
        null,
        1000,
      );
      archive.close();

      const EMBED_DIM = 64;
      const fakeEmbed = (text) => {
        const v = new Float32Array(EMBED_DIM);
        for (const tok of String(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
          let h = 2166136261;
          for (let i = 0; i < tok.length; i++) { h ^= tok.charCodeAt(i); h = Math.imul(h, 16777619); }
          v[Math.abs(h) % EMBED_DIM] += 1;
        }
        return Promise.resolve(v);
      };

      const r = await vectorizeIndex(vzCtx, { embed: fakeEmbed });
      if (r.memories < 1) {
        fail(`vectorize memories — expected >=1, got ${r.memories}`);
      } else if (r.sessionChunks < 1) {
        fail(`vectorize sessionChunks — expected >=1, got ${r.sessionChunks}`);
      } else {
        // Re-run is incremental: both memories and sessions are already
        // vectorized → 0 new of each (onlyMissing skips them).
        const r2 = await vectorizeIndex(vzCtx, { embed: fakeEmbed });
        if (r2.sessionChunks !== 0) {
          fail(`vectorize incremental — expected 0 new session chunks on re-run, got ${r2.sessionChunks}`);
        } else if (r2.memories !== 0) {
          fail(`vectorize incremental — expected 0 re-embedded memories on re-run, got ${r2.memories}`);
        } else {
          log(`vectorize OK (memories=${r.memories}, sessionChunks=${r.sessionChunks}; re-run added 0+0 — incremental)`);
        }
      }
    } finally {
      await rm(vzRoot, { recursive: true, force: true });
    }
  }

  // /vortex init installs the agent-mediated slash commands into .claude/commands/.
  {
    const initTmp = await mkdtemp(join(tmpdir(), "vortex-init-cmds-"));
    try {
      const initCtx = makeContext(initTmp);
      const initReg = createRitualRegistry();
      await runSlash(
        "/vortex init --name Tester --role engineer --task migration",
        { registry: initReg, context: initCtx },
      );
      const recallCmd = join(initTmp, ".claude", "commands", "recall.md");
      const agendaCmd = join(initTmp, ".claude", "commands", "agenda.md");
      const curateCmd = join(initTmp, ".claude", "commands", "curate.md");
      if (!existsSync(recallCmd) || !existsSync(agendaCmd)) {
        fail("/vortex init should install .claude/commands/{recall,agenda}.md");
      } else if (!existsSync(curateCmd)) {
        fail("/vortex init should install .claude/commands/curate.md (the /curate value-loop template)");
      } else {
        log("/vortex init installs agent-mediated slash commands OK (recall + agenda + curate)");
        // GOLDEN/static check: the installed curate.md states the invariants.
        const curateText = (await readFile(curateCmd, "utf8")).toLowerCase();
        const invariants = [
          ["never auto-write", /never auto-write/],
          ["ask before accept", /ask before accept/],
          ["documents only", /documents only/],
          ["no hubs", /no hub/],
          ["use the CLI validate/write path", /go through the cli/],
        ];
        const missing = invariants.filter(([, re]) => !re.test(curateText)).map(([label]) => label);
        if (missing.length > 0) {
          fail(`curate.md is missing invariant statement(s): ${missing.join("; ")}`);
        } else {
          log("curate.md golden invariants OK (never auto-write / ask before accept / documents only / no hubs / CLI path)");
        }
      }
    } finally {
      await rm(initTmp, { recursive: true, force: true });
    }
  }

  // Curate value-loop CLI surface (deterministic, no LLM).
  await verifyCurateCli(log, fail);
} finally {
  await rm(tmp, { recursive: true, force: true });
  log("temp repo cleaned up");
}

// ─── ensure-hooks (/vortex init wires SessionStart/End non-destructively) ──
{
  // fresh settings → both hooks added
  const r1 = ensureVortexHooks(null);
  if (r1.added.length !== 2 || r1.alreadyWired) {
    fail(`ensureVortexHooks fresh — expected 2 added, got ${JSON.stringify(r1.added)}`);
  } else if (
    r1.settings.hooks.SessionStart?.[0]?.hooks?.[0]?.command !== SESSION_START_COMMAND ||
    r1.settings.hooks.SessionEnd?.[0]?.hooks?.[0]?.command !== SESSION_END_COMMAND
  ) {
    fail(`ensureVortexHooks fresh — hook commands not wired correctly`);
  } else {
    log(`ensureVortexHooks fresh OK (SessionStart + SessionEnd added)`);
  }

  // idempotent: running again on the result changes nothing
  const r2 = ensureVortexHooks(r1.settings);
  if (!r2.alreadyWired || r2.added.length !== 0) {
    fail(`ensureVortexHooks idempotent — expected no change, got ${JSON.stringify(r2.added)}`);
  } else {
    log(`ensureVortexHooks idempotent OK`);
  }

  // preserves other hooks + top-level fields
  const existing = {
    model: "sonnet",
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: "node other.mjs" }] }] },
  };
  const r3 = ensureVortexHooks(existing);
  const ss = r3.settings.hooks.SessionStart;
  if (r3.settings.model !== "sonnet") {
    fail(`ensureVortexHooks preserve — top-level "model" lost`);
  } else if (!ss.some((g) => g.hooks.some((h) => h.command === "node other.mjs"))) {
    fail(`ensureVortexHooks preserve — existing SessionStart hook lost`);
  } else if (!ss.some((g) => g.hooks.some((h) => h.command === SESSION_START_COMMAND))) {
    fail(`ensureVortexHooks preserve — VortEX SessionStart not appended`);
  } else if (JSON.stringify(existing.hooks.SessionStart).includes(SESSION_START_COMMAND)) {
    fail(`ensureVortexHooks preserve — input object was mutated`);
  } else {
    log(`ensureVortexHooks preserve OK (other hook + model kept, ours appended, input intact)`);
  }

  // parseSettings: empty → {}, malformed → throws, round-trip stable
  if (JSON.stringify(parseSettings("")) !== "{}" || JSON.stringify(parseSettings(null)) !== "{}") {
    fail(`parseSettings empty — expected {}`);
  } else {
    let threw = false;
    try { parseSettings("{ not json"); } catch { threw = true; }
    if (!threw) fail(`parseSettings malformed — expected throw`);
    else {
      const text = serializeSettings(r1.settings);
      if (!text.endsWith("\n")) fail(`serializeSettings — missing trailing newline`);
      else if (JSON.stringify(parseSettings(text)) !== JSON.stringify(r1.settings))
        fail(`ensure-hooks round-trip — parse(serialize(x)) !== x`);
      else log(`ensure-hooks parse/serialize OK (empty→{}, malformed→throw, round-trip stable)`);
    }
  }
}

// ─── agenda ("what should I do today?" — adapts to every data state) ──
{
  // extractNextUp: lift a hand-off section by cue heading; stop at next heading
  {
    const body =
      "# Day\n\nsome work\n\n## 다음 작업\n- first next\n- [ ] second next\n1. third next\n\n## Unrelated\n- not included\n";
    const nu = extractNextUp(body);
    if (nu.length !== 3) {
      fail(`extractNextUp — expected 3, got ${nu.length}: ${JSON.stringify(nu)}`);
    } else if (nu[0] !== "first next" || nu[1] !== "second next" || nu[2] !== "third next") {
      fail(`extractNextUp — wrong/undemarked lines: ${JSON.stringify(nu)}`);
    } else {
      log(`extractNextUp OK (cue heading, bullets de-marked, stops at next heading)`);
    }
    // English "Next" cue + no section → empty
    const en = extractNextUp("# D\n## Next up\n- a\n- b\n");
    if (en.length !== 2) fail(`extractNextUp English cue — expected 2, got ${en.length}`);
    const none = extractNextUp("# D\n## Summary\n- a\n");
    if (none.length !== 0) fail(`extractNextUp no-cue — expected 0, got ${none.length}`);
  }

  // extractOpenTasks: unchecked only, any indent/bullet; checked ignored
  const tasks = extractOpenTasks(
    "# Day\n- [ ] first task\n  * [ ] indented task\n- [x] done task\n- not a task\n* [ ]   spaced  \n",
  );
  if (tasks.length !== 3) {
    fail(`extractOpenTasks — expected 3 open, got ${tasks.length}: ${JSON.stringify(tasks)}`);
  } else if (tasks[0] !== "first task" || tasks[2] !== "spaced") {
    fail(`extractOpenTasks — wrong labels: ${JSON.stringify(tasks)}`);
  } else {
    log(`extractOpenTasks OK (3 open, checked/non-task ignored)`);
  }

  // (1) brand-new instance: no data dir at all → empty but well-formed report
  {
    const aTmp = await mkdtemp(join(tmpdir(), "vortex-agenda-empty-"));
    try {
      const ctx = makeContext(aTmp); // dataDir doesn't exist yet
      const rep = await collectAgenda(ctx);
      if (!rep.isEmpty || rep.lastWorklog !== null || rep.openTasks.length !== 0) {
        fail(`agenda empty — expected isEmpty with nothing, got ${JSON.stringify(rep)}`);
      } else {
        const md = renderAgenda(rep);
        if (!md.includes("fresh instance") || !md.includes("/vortex init")) {
          fail(`agenda empty render — missing getting-started nudge`);
        } else {
          log(`agenda empty OK (new instance → getting-started nudge)`);
        }
      }
    } finally {
      await rm(aTmp, { recursive: true, force: true });
    }
  }

  // (2) rich: worklog with open tasks + an active and an archived decision
  {
    const aTmp = await mkdtemp(join(tmpdir(), "vortex-agenda-rich-"));
    try {
      const dd = join(aTmp, "data");
      await mkdir(join(dd, "worklog", "2026", "05"), { recursive: true });
      await writeFile(
        join(dd, "worklog", "2026", "05", "2026-05-30-foo.md"),
        "---\ntype: worklog\ncreated: 2026-05-30\n---\n\n# Working on agenda\n\n- [ ] wire P2 surface\n- [x] done already\n- [ ] write verify\n\n## 다음 작업\n- ship nextUp extraction\n- review with operator\n",
        "utf8",
      );
      await mkdir(join(dd, "decision-log"), { recursive: true });
      await writeFile(
        join(dd, "decision-log", "2026-05-29-pick-approach.md"),
        "---\ntype: decision-log\nstatus: active\n---\n\n# Pick the synthesis approach\n",
        "utf8",
      );
      await writeFile(
        join(dd, "decision-log", "2026-05-20-old.md"),
        "---\ntype: decision-log\nstatus: archived\n---\n\n# Old archived decision\n",
        "utf8",
      );
      const ctx = makeContext(aTmp);
      const rep = await collectAgenda(ctx);
      if (rep.isEmpty) fail(`agenda rich — should not be empty`);
      else if (rep.openTasks.length !== 2) fail(`agenda rich — expected 2 open tasks, got ${rep.openTasks.length}`);
      else if (rep.openDecisions.length !== 1) fail(`agenda rich — expected 1 active decision (archived excluded), got ${rep.openDecisions.length}`);
      else if (!rep.lastWorklog || rep.lastWorklog.title !== "Working on agenda") fail(`agenda rich — wrong last worklog: ${JSON.stringify(rep.lastWorklog)}`);
      else if (rep.nextUp.length !== 2 || rep.nextUp[0] !== "ship nextUp extraction") fail(`agenda rich — expected 2 nextUp lines, got ${JSON.stringify(rep.nextUp)}`);
      else if (rep.nextUpFrom !== "2026-05-30") fail(`agenda rich — nextUpFrom expected 2026-05-30, got ${rep.nextUpFrom}`);
      else {
        const md = renderAgenda(rep);
        if (!md.includes("next up (planned, from 2026-05-30)") || !md.includes("ship nextUp extraction")) fail(`agenda rich render — missing next up section`);
        else if (!md.includes("open tasks (2)") || !md.includes("wire P2 surface")) fail(`agenda rich render — missing open tasks`);
        else if (!md.includes("open decisions (1)") || !md.includes("Pick the synthesis approach")) fail(`agenda rich render — missing open decision`);
        else if (md.includes("Old archived decision")) fail(`agenda rich render — archived decision should be excluded`);
        else log(`agenda rich OK (2 tasks + 1 active decision, archived excluded, last activity)`);
      }
    } finally {
      await rm(aTmp, { recursive: true, force: true });
    }
  }

  // (3) quiet: records exist but nothing open → "you're clear"
  {
    const aTmp = await mkdtemp(join(tmpdir(), "vortex-agenda-quiet-"));
    try {
      const dd = join(aTmp, "data");
      await mkdir(join(dd, "worklog", "2026", "05"), { recursive: true });
      await writeFile(
        join(dd, "worklog", "2026", "05", "2026-05-30-bar.md"),
        "---\ntype: worklog\ncreated: 2026-05-30\n---\n\n# Closed out everything\n\nAll done, no checkboxes.\n",
        "utf8",
      );
      const ctx = makeContext(aTmp);
      const rep = await collectAgenda(ctx);
      const md = renderAgenda(rep);
      if (rep.openTasks.length !== 0 || rep.openDecisions.length !== 0) {
        fail(`agenda quiet — expected nothing open, got tasks=${rep.openTasks.length} decisions=${rep.openDecisions.length}`);
      } else if (!md.includes("you're clear")) {
        fail(`agenda quiet render — missing "you're clear"`);
      } else if (!md.includes("Closed out everything")) {
        fail(`agenda quiet render — missing last activity`);
      } else {
        log(`agenda quiet OK (records but nothing open → you're clear + last activity)`);
      }
    } finally {
      await rm(aTmp, { recursive: true, force: true });
    }
  }
}

if (failed) {
  process.exit(1);
} else {
  log("ALL CHECKS PASSED");
}

function todayIso() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

async function verifyVortex(log, fail) {
  // Isolated temp tree so /vortex init runs against a clean slate.
  const vortexTmp = await mkdtemp(join(tmpdir(), "vortex-init-"));
  log(`vortex temp root: ${vortexTmp}`);

  // Isolate HOME/USERPROFILE so detectExternalFolders does not pick up real
  // notes folders on the developer machine during verify. The candidate paths
  // are joined against $HOME/$USERPROFILE — pointing them at an empty tmpdir
  // guarantees no matches.
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  const fakeHome = await mkdtemp(join(tmpdir(), "vortex-fake-home-"));
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;

  try {
    // Seed data/ skeleton so init's mkdir does not need to create everything
    // (mirrors what data/_templates ships).
    await mkdir(join(vortexTmp, "data"), { recursive: true });

    const registry = createRitualRegistry();
    const context = makeContext(vortexTmp);

    // 1) /vortex help — 6 subcommands + 4 sibling commands.
    const help = await runSlash("/vortex help", { registry, context });
    if (!help || help.subcommand !== "help") {
      fail(`/vortex help returned ${JSON.stringify(help)?.slice(0, 60)}`);
    } else if (!Array.isArray(help.subcommands) || help.subcommands.length !== 6) {
      fail(`/vortex help expected 6 subcommands, got ${help.subcommands?.length}`);
    } else if (!Array.isArray(help.siblingCommands) || help.siblingCommands.length !== 4) {
      fail(`/vortex help expected 4 siblingCommands (session-start/log/decision/reindex), got ${help.siblingCommands?.length}`);
    } else {
      const statusEntry = help.subcommands.find((s) => s.name === "status");
      const importEntry = help.subcommands.find((s) => s.name === "import");
      const doctorEntry = help.subcommands.find((s) => s.name === "doctor");
      const syncEntry = help.subcommands.find((s) => s.name === "sync");
      const expectedSiblings = ["session-start", "log", "decision", "reindex"];
      const siblingNames = help.siblingCommands.map((s) => s.name).sort();
      const expectedSorted = [...expectedSiblings].sort();
      const siblingsMatch = siblingNames.length === expectedSorted.length
        && siblingNames.every((n, i) => n === expectedSorted[i]);
      if (!statusEntry || statusEntry.state !== "active") {
        fail(`/vortex help: status entry expected state=active, got ${JSON.stringify(statusEntry)}`);
      } else if (!importEntry || importEntry.state !== "active") {
        fail(`/vortex help: import entry expected state=active, got ${JSON.stringify(importEntry)}`);
      } else if (!doctorEntry || doctorEntry.state !== "active") {
        fail(`/vortex help: doctor entry expected state=active, got ${JSON.stringify(doctorEntry)}`);
      } else if (!syncEntry || syncEntry.state !== "active") {
        fail(`/vortex help: sync entry expected state=active, got ${JSON.stringify(syncEntry)}`);
      } else if (!siblingsMatch) {
        fail(`/vortex help siblingCommands mismatch — expected ${expectedSorted.join(",")}, got ${siblingNames.join(",")}`);
      } else if (help.siblingCommands.some((s) => !s.description || s.description.length < 10)) {
        fail(`/vortex help siblingCommands should each carry a non-trivial description`);
      } else {
        log(`/vortex help OK (6 subcommands + 4 siblingCommands; status/import/doctor/sync=active)`);
      }
    }

    // 2) /vortex init (no args) — needs-input with 3 prompts.
    const needsInput = await runSlash("/vortex init", { registry, context });
    if (!needsInput || needsInput.status !== "needs-input") {
      fail(`/vortex init (no args) expected needs-input, got ${needsInput?.status}`);
    } else if (needsInput.missingInputs?.length !== 3) {
      fail(`needs-input expected 3 missing prompts, got ${needsInput.missingInputs?.length}`);
    } else {
      log(`/vortex init (no args) OK (3 missingInputs)`);
    }

    // 3) /vortex init --name "Alex" --role "engineer" --task "..."
    const full = await runSlash(
      '/vortex init --name "Alex" --role "engineer" --task "초기 셋업 검증"',
      { registry, context },
    );
    if (!full || full.status !== "completed") {
      fail(`/vortex init (full args) expected completed, got ${full?.status}`);
    } else if (!Array.isArray(full.created) || full.created.length !== 6) {
      fail(`/vortex init (full args) expected 6 created files (profile + worklog + settings + recall/agenda/curate commands), got ${full.created?.length}`);
    } else {
      // Verify files exist with expected content.
      const profile = await readFile(full.created[0], "utf8");
      if (!profile.includes("Alex") || !profile.includes("engineer")) {
        fail(`user_profile.md missing name/role: ${profile.slice(0, 80)}`);
      }
      const worklog = await readFile(full.created[1], "utf8");
      if (!worklog.includes("초기 셋업 검증")) {
        fail(`first worklog missing task seed`);
      }
      // init now also wires .claude/settings.json with the session hooks.
      const settingsFile = full.created.find((p) => p.endsWith("settings.json"));
      if (!settingsFile) {
        fail(`/vortex init — expected a .claude/settings.json among created files`);
      } else {
        const settings = JSON.parse(await readFile(settingsFile, "utf8"));
        const ssCmd = settings.hooks?.SessionStart?.[0]?.hooks?.[0]?.command ?? "";
        if (ssCmd !== SESSION_START_COMMAND) {
          fail(`/vortex init — settings.json missing SessionStart hook, got: ${ssCmd}`);
        }
      }
      if (full.externalFolders !== undefined) {
        fail(`/vortex init (full args) should have externalFolders=undefined in isolated fake-home, got: ${JSON.stringify(full.externalFolders)}`);
      } else {
        log(`/vortex init (full args) OK (6 files: profile+worklog+settings hooks+recall/agenda/curate commands — no hub seeding, no external folders in isolated env)`);
      }
    }

    // 4) /vortex init again — already-initialized.
    const again = await runSlash("/vortex init", { registry, context });
    if (!again || again.status !== "already-initialized") {
      fail(`/vortex init (re-run) expected already-initialized, got ${again?.status}`);
    } else {
      log(`/vortex init (re-run) OK (already-initialized)`);
    }

    // 5) /vortex init --force ... — overwrite.
    const forced = await runSlash(
      '/vortex init --name "Bob" --role "writer" --task "재초기화" --force',
      { registry, context },
    );
    if (!forced || forced.status !== "completed") {
      fail(`/vortex init --force expected completed, got ${forced?.status}`);
    } else {
      const profile = await readFile(forced.created[0], "utf8");
      if (!profile.includes("Bob") || !profile.includes("writer")) {
        fail(`--force did not overwrite profile (got: ${profile.slice(0, 80)})`);
      } else {
        log(`/vortex init --force OK (profile overwritten to Bob/writer)`);
      }
    }

    // 6a) /vortex status — uninitialized (fresh temp tree, no user_profile).
    const uninitTmp = await mkdtemp(join(tmpdir(), "vortex-status-uninit-"));
    try {
      await mkdir(join(uninitTmp, "data"), { recursive: true });
      const uninitContext = makeContext(uninitTmp);
      const uninit = await runSlash("/vortex status", {
        registry,
        context: uninitContext,
      });
      if (!uninit || uninit.subcommand !== "status" || uninit.status !== "uninitialized") {
        fail(`/vortex status (uninit) expected uninitialized, got ${JSON.stringify(uninit)?.slice(0, 80)}`);
      } else if (uninit.instance?.initialized !== false) {
        fail(`/vortex status (uninit) expected instance.initialized=false`);
      } else if (uninit.counts?.memory !== 0 || uninit.counts?.worklog !== 0) {
        fail(`/vortex status (uninit) expected zero counts, got ${JSON.stringify(uninit.counts)}`);
      } else if (!Array.isArray(uninit.missing) || uninit.missing.length === 0) {
        fail(`/vortex status (uninit) expected non-empty missing[]`);
      } else if (!uninit.missing.some((m) => m.includes("user_profile.md"))) {
        fail(`/vortex status (uninit) missing should flag user_profile.md, got ${JSON.stringify(uninit.missing)}`);
      } else {
        log(`/vortex status (uninit) OK (status=uninitialized, missing flagged user_profile)`);
      }
    } finally {
      await rm(uninitTmp, { recursive: true, force: true });
    }

    // 6b) /vortex status — initialized (current context after init --force ran with Bob/writer).
    const init = await runSlash("/vortex status", { registry, context });
    if (!init || init.subcommand !== "status" || init.status !== "ok") {
      fail(`/vortex status (init) expected ok, got ${JSON.stringify(init)?.slice(0, 80)}`);
    } else if (init.instance?.initialized !== true) {
      fail(`/vortex status (init) expected instance.initialized=true`);
    } else if (init.instance?.profile?.name !== "Bob" || init.instance?.profile?.role !== "writer") {
      fail(`/vortex status (init) expected profile Bob/writer, got ${JSON.stringify(init.instance?.profile)}`);
    } else if (init.counts?.memory !== 1 || init.counts?.worklog !== 1 || init.counts?.hubs !== 0) {
      // init seeds profile + worklog only; hubs grow organically (3+ topic accumulation).
      fail(`/vortex status (init) expected memory=1 worklog=1 hubs=0, got ${JSON.stringify(init.counts)}`);
    } else if (!init.latestWorklog || init.latestWorklog.keyword !== "vortex-init") {
      fail(`/vortex status (init) expected latestWorklog.keyword=vortex-init, got ${JSON.stringify(init.latestWorklog)}`);
    } else {
      log(`/vortex status (init) OK (profile=Bob/writer, counts memory=1 worklog=1 hubs=0, latest=vortex-init)`);
    }

    // 7) /vortex import (no args) — needs-input.
    const importNoArgs = await runSlash("/vortex import", { registry, context });
    if (!importNoArgs || importNoArgs.subcommand !== "import" || importNoArgs.status !== "needs-input") {
      fail(`/vortex import (no args) expected needs-input, got ${JSON.stringify(importNoArgs)?.slice(0, 80)}`);
    } else if (!importNoArgs.missingInputs?.some((m) => m.name === "from")) {
      fail(`/vortex import (no args) expected missingInputs with name=from`);
    } else {
      log(`/vortex import (no args) OK (needs-input, missing from)`);
    }

    // 8) /vortex import --from <nonexistent> — source-missing.
    const importMissing = await runSlash(
      '/vortex import --from "/nonexistent-import-source-xyz123"',
      { registry, context },
    );
    if (!importMissing || importMissing.status !== "source-missing") {
      fail(`/vortex import (source-missing) expected source-missing, got ${importMissing?.status}`);
    } else {
      log(`/vortex import (source-missing) OK`);
    }

    // 9·10) /vortex import — dry-run + actual against a mock source tree.
    const importSrc = await mkdtemp(join(tmpdir(), "vortex-import-src-"));
    const importDst = await mkdtemp(join(tmpdir(), "vortex-import-dst-"));
    try {
      await mkdir(join(importDst, "data"), { recursive: true });

      // Seed 7 mock source files exercising all 6 categories + a SKIP dir.
      await mkdir(join(importSrc, "Projects", "work"), { recursive: true });
      await writeFile(
        join(importSrc, "Projects", "work", "foo.md"),
        "# Foo project\n\nSee [[2026-05-01-bar]] for the daily log.\n",
        "utf8",
      ); // preserved (no frontmatter, no special folder) + 1 wiki link → worklog
      await mkdir(join(importSrc, "TIL", "2026", "05"), { recursive: true });
      await writeFile(
        join(importSrc, "TIL", "2026", "05", "2026-05-01-bar.md"),
        "---\ntype: til\ntags: [til, network]\n---\n\n# Bar log\n",
        "utf8",
      ); // worklog (type: til + folder TIL + filename date prefix)
      await mkdir(join(importSrc, "decision-log"), { recursive: true });
      await writeFile(
        join(importSrc, "decision-log", "2026-decision.md"),
        "---\ntype: decision\n---\n\n# Decision\n",
        "utf8",
      ); // decisionLog
      await mkdir(join(importSrc, "runbooks"), { recursive: true });
      await writeFile(
        join(importSrc, "runbooks", "incident-x.md"),
        "---\ntype: runbook\nlast_tested: 2026-04-01\n---\n\n# Incident X\n",
        "utf8",
      ); // runbooks
      await writeFile(
        join(importSrc, "_HUB-network.md"),
        "---\ntype: hub\n---\n\n# Network hub\n",
        "utf8",
      ); // hubs (filename _HUB- prefix at root)
      await mkdir(join(importSrc, "memory"), { recursive: true });
      await writeFile(
        join(importSrc, "memory", "key-fact.md"),
        "---\ntype: memory\n---\n\n# Key fact\n",
        "utf8",
      ); // memory
      await mkdir(join(importSrc, "notes"), { recursive: true });
      await writeFile(
        join(importSrc, "notes", "random.md"),
        "Just a note.\n",
        "utf8",
      ); // preserved (no frontmatter, no special folder)
      // SKIP_DIR — should be ignored entirely, neither copied nor counted.
      await mkdir(join(importSrc, ".git"), { recursive: true });
      await writeFile(join(importSrc, ".git", "config"), "[core]\n", "utf8");

      const importContext = makeContext(importDst);

      // 9) dry-run
      const dryRun = await runSlash(
        `/vortex import --from "${importSrc}" --dry-run`,
        { registry, context: importContext },
      );
      if (!dryRun || dryRun.status !== "dry-run") {
        fail(`/vortex import --dry-run expected dry-run, got ${dryRun?.status}`);
      } else if (dryRun.copied !== 0) {
        fail(`/vortex import --dry-run expected copied=0, got ${dryRun.copied}`);
      } else if (dryRun.totalFiles !== 7) {
        fail(`/vortex import --dry-run expected totalFiles=7, got ${dryRun.totalFiles}`);
      } else if (existsSync(join(importDst, "data", "worklog", "2026", "05", "2026-05-01-bar.md"))) {
        fail(`/vortex import --dry-run should not write any files`);
      } else {
        log(`/vortex import --dry-run OK (totalFiles=7, copied=0, no writes)`);
      }

      // 10) actual import
      const actual = await runSlash(`/vortex import --from "${importSrc}"`, {
        registry,
        context: importContext,
      });
      if (!actual || actual.status !== "completed") {
        fail(`/vortex import expected completed, got ${actual?.status}`);
      } else if (actual.totalFiles !== 7 || actual.copied !== 7) {
        fail(`/vortex import expected totalFiles=7 copied=7, got total=${actual.totalFiles} copied=${actual.copied}`);
      } else {
        const c = actual.classified;
        const expected = { worklog: 1, decisionLog: 1, runbooks: 1, hubs: 1, memory: 1, preserved: 2 };
        const mismatch = Object.entries(expected).find(([k, v]) => c[k] !== v);
        if (mismatch) {
          fail(`/vortex import classified mismatch — expected ${JSON.stringify(expected)}, got ${JSON.stringify(c)}`);
        } else {
          const worklogTarget = join(importDst, "data", "worklog", "2026", "05", "2026-05-01-bar.md");
          const decisionTarget = join(importDst, "data", "decision-log", "2026-decision.md");
          const hubTarget = join(importDst, "data", "hubs", "_HUB-network.md");
          const preservedTarget = join(importDst, "data", "Projects", "work", "foo.md");
          if (!existsSync(worklogTarget)) {
            fail(`worklog target missing: ${worklogTarget}`);
          } else if (!existsSync(decisionTarget)) {
            fail(`decision target missing: ${decisionTarget}`);
          } else if (!existsSync(hubTarget)) {
            fail(`hub target missing: ${hubTarget}`);
          } else if (!existsSync(preservedTarget)) {
            fail(`preserved target missing: ${preservedTarget}`);
          } else {
            const worklogContent = await readFile(worklogTarget, "utf8");
            const preservedContent = await readFile(preservedTarget, "utf8");
            if (!worklogContent.includes("type: worklog")) {
              fail(`worklog target should have type: worklog after til→worklog conversion, got: ${worklogContent.slice(0, 120)}`);
            } else if (!preservedContent.includes("type: note")) {
              fail(`preserved target should have type: note injected, got: ${preservedContent.slice(0, 120)}`);
            } else if (!preservedContent.includes("privacy: internal")) {
              fail(`preserved target should have privacy: internal injected, got: ${preservedContent.slice(0, 120)}`);
            } else if (!actual.links) {
              fail(`/vortex import expected links report after copy, got undefined`);
            } else if (actual.links.total !== 1 || actual.links.resolved !== 1) {
              fail(`/vortex import expected links {total:1, resolved:1}, got ${JSON.stringify(actual.links)}`);
            } else if (actual.links.broken !== 0 || actual.links.ambiguous !== 0) {
              fail(`/vortex import expected 0 broken + 0 ambiguous, got ${JSON.stringify(actual.links)}`);
            } else {
              log(`/vortex import OK (totalFiles=7 copied=7, classified=${JSON.stringify(c)}, til→worklog converted, frontmatter injected, links resolved=1/1)`);
            }
          }
        }
      }

      // 11) collision safety — re-import the SAME source into the SAME
      // destination. Every target now exists, so exclusive-create must skip
      // each file (copied=0), surface them as collisions, and NOT overwrite
      // what's already on disk.
      {
        const worklogTarget = join(importDst, "data", "worklog", "2026", "05", "2026-05-01-bar.md");
        const before = existsSync(worklogTarget) ? await readFile(worklogTarget, "utf8") : null;
        // Tamper with an existing target so an accidental overwrite would be detectable.
        if (before !== null) {
          await writeFile(worklogTarget, before + "\nSENTINEL-MUST-SURVIVE\n", "utf8");
        }
        const reimport = await runSlash(`/vortex import --from "${importSrc}"`, {
          registry,
          context: importContext,
        });
        const after = existsSync(worklogTarget) ? await readFile(worklogTarget, "utf8") : "";
        if (!reimport || reimport.status !== "completed") {
          fail(`/vortex import (re-import) expected completed, got ${reimport?.status}`);
        } else if (reimport.copied !== 0) {
          fail(`/vortex import (re-import) expected copied=0 (all targets exist), got ${reimport.copied}`);
        } else if (reimport.collisions !== 7 || reimport.collidedFiles.length !== 7) {
          fail(`/vortex import (re-import) expected 7 collisions surfaced, got collisions=${reimport.collisions} collidedFiles=${reimport.collidedFiles.length}`);
        } else if (!after.includes("SENTINEL-MUST-SURVIVE")) {
          fail(`/vortex import (re-import) OVERWROTE an existing file — sentinel lost (data loss)`);
        } else if (!reimport.nextActions.some((a) => a.includes("NOT imported") && a.includes("no overwrite"))) {
          fail(`/vortex import (re-import) nextActions should surface the skipped collisions to the user`);
        } else {
          log(`/vortex import collision-safety OK (copied=0, 7 collisions surfaced, existing file untouched, no overwrite)`);
        }
      }
    } finally {
      await rm(importSrc, { recursive: true, force: true });
      await rm(importDst, { recursive: true, force: true });
    }

    // 12) /vortex init — externalFolders detection (seed a mock obsidian-vault
    // in a separate fake-home and verify that init surfaces it in the hint).
    const detectTmp = await mkdtemp(join(tmpdir(), "vortex-init-detect-"));
    const detectFakeHome = await mkdtemp(join(tmpdir(), "vortex-init-detect-home-"));
    const savedHome = process.env.HOME;
    const savedUserProfile = process.env.USERPROFILE;
    process.env.HOME = detectFakeHome;
    process.env.USERPROFILE = detectFakeHome;
    try {
      const mockVault = join(detectFakeHome, "Documents", "obsidian-vault");
      await mkdir(mockVault, { recursive: true });
      await writeFile(join(mockVault, "note1.md"), "# Note 1\n", "utf8");
      await writeFile(join(mockVault, "note2.md"), "# Note 2\n", "utf8");

      await mkdir(join(detectTmp, "data"), { recursive: true });
      const detectContext = makeContext(detectTmp);
      const detect = await runSlash(
        '/vortex init --name "Carol" --role "researcher" --task "탐지 검증"',
        { registry, context: detectContext },
      );
      if (!detect || detect.status !== "completed") {
        fail(`/vortex init (detect) expected completed, got ${detect?.status}`);
      } else if (!Array.isArray(detect.externalFolders) || detect.externalFolders.length === 0) {
        fail(`/vortex init (detect) should have detected mock obsidian-vault, got externalFolders=${JSON.stringify(detect.externalFolders)}`);
      } else if (!detect.externalFolders.some((f) => f.basename === "obsidian-vault" && f.mdCount === 2)) {
        fail(`/vortex init (detect) expected obsidian-vault with mdCount=2, got: ${JSON.stringify(detect.externalFolders)}`);
      } else if (!detect.nextActions.some((a) => a.includes("/vortex import --from"))) {
        fail(`/vortex init (detect) nextActions should include /vortex import hint`);
      } else {
        log(`/vortex init (detect) OK (detected obsidian-vault with 2 .md files, import hint present)`);
      }
    } finally {
      await rm(detectTmp, { recursive: true, force: true });
      await rm(detectFakeHome, { recursive: true, force: true });
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedUserProfile;
    }

    // 13a) /vortex doctor — uninitialized fresh tree → status: errors
    // (system-dirs missing + user-profile missing).
    const doctorUninitTmp = await mkdtemp(join(tmpdir(), "vortex-doctor-uninit-"));
    try {
      await mkdir(join(doctorUninitTmp, "data"), { recursive: true });
      const doctorUninitContext = makeContext(doctorUninitTmp);
      const docUninit = await runSlash("/vortex doctor", {
        registry,
        context: doctorUninitContext,
      });
      if (!docUninit || docUninit.subcommand !== "doctor") {
        fail(`/vortex doctor (uninit) wrong shape: ${JSON.stringify(docUninit)?.slice(0, 80)}`);
      } else if (docUninit.status !== "errors") {
        fail(`/vortex doctor (uninit) expected status=errors, got ${docUninit.status}`);
      } else if (docUninit.summary.fail < 2) {
        fail(`/vortex doctor (uninit) expected fail >= 2 (system-dirs + user-profile), got summary=${JSON.stringify(docUninit.summary)}`);
      } else {
        const sysDirCheck = docUninit.checks.find((c) => c.id === "system-dirs");
        const profileCheck = docUninit.checks.find((c) => c.id === "user-profile");
        if (!sysDirCheck || sysDirCheck.status !== "fail") {
          fail(`/vortex doctor (uninit) system-dirs expected fail, got ${sysDirCheck?.status}`);
        } else if (!profileCheck || profileCheck.status !== "fail") {
          fail(`/vortex doctor (uninit) user-profile expected fail, got ${profileCheck?.status}`);
        } else {
          log(`/vortex doctor (uninit) OK (status=errors, fail=${docUninit.summary.fail}, system-dirs+user-profile flagged)`);
        }
      }
    } finally {
      await rm(doctorUninitTmp, { recursive: true, force: true });
    }

    // 13b) /vortex doctor — initialized (current context after init --force ran).
    // Expect status warnings (indexes missing — /reindex was not run) and fail=0.
    const docInit = await runSlash("/vortex doctor", { registry, context });
    if (!docInit || docInit.subcommand !== "doctor") {
      fail(`/vortex doctor (init) wrong shape: ${JSON.stringify(docInit)?.slice(0, 80)}`);
    } else if (docInit.status === "errors" || docInit.summary.fail > 0) {
      fail(`/vortex doctor (init) expected no fails, got summary=${JSON.stringify(docInit.summary)}`);
    } else if (docInit.checks.length !== 8) {
      fail(`/vortex doctor (init) expected 8 checks, got ${docInit.checks.length}`);
    } else {
      const sysDir = docInit.checks.find((c) => c.id === "system-dirs");
      const profile = docInit.checks.find((c) => c.id === "user-profile");
      const node = docInit.checks.find((c) => c.id === "node-version");
      const git = docInit.checks.find((c) => c.id === "git-remote");
      if (!sysDir || sysDir.status !== "pass") {
        fail(`/vortex doctor (init) system-dirs expected pass, got ${sysDir?.status}`);
      } else if (!profile || profile.status !== "pass") {
        fail(`/vortex doctor (init) user-profile expected pass, got ${profile?.status}`);
      } else if (!node || node.status !== "pass") {
        fail(`/vortex doctor (init) node-version expected pass (verify runs on node>=18), got ${node?.status}`);
      } else if (!git || git.status !== "info") {
        fail(`/vortex doctor (init) git-remote expected info (tmp dir is not a git repo), got ${git?.status}`);
      } else {
        log(`/vortex doctor (init) OK (status=${docInit.status}, summary=${JSON.stringify(docInit.summary)}, 8 checks present)`);
      }
    }

    // 14a) /vortex sync --dry-run — 4 planned steps, no commands executed.
    const syncDry = await runSlash("/vortex sync --dry-run", {
      registry,
      context,
    });
    if (!syncDry || syncDry.subcommand !== "sync" || syncDry.status !== "dry-run") {
      fail(`/vortex sync --dry-run expected status=dry-run, got ${syncDry?.status}`);
    } else if (!Array.isArray(syncDry.steps) || syncDry.steps.length !== 4) {
      fail(`/vortex sync --dry-run expected 4 steps, got ${syncDry.steps?.length}`);
    } else {
      const ids = syncDry.steps.map((s) => s.id);
      const expected = ["pull", "install", "build", "verify"];
      const idsMatch = ids.length === expected.length
        && ids.every((id, i) => id === expected[i]);
      if (!idsMatch) {
        fail(`/vortex sync --dry-run step ids mismatch — expected ${expected.join(",")}, got ${ids.join(",")}`);
      } else if (syncDry.steps.some((s) => s.exitCode !== undefined)) {
        fail(`/vortex sync --dry-run should not record exitCode (no commands executed)`);
      } else {
        log(`/vortex sync --dry-run OK (4 steps planned: ${ids.join(", ")})`);
      }
    }

    // 14b) /vortex sync --dry-run --skip-pull — skipped status surfaces in plan.
    const syncDrySkip = await runSlash(
      "/vortex sync --dry-run --skip-pull",
      { registry, context },
    );
    if (!syncDrySkip || syncDrySkip.status !== "dry-run") {
      fail(`/vortex sync --dry-run --skip-pull expected dry-run, got ${syncDrySkip?.status}`);
    } else {
      const pullStep = syncDrySkip.steps?.find((s) => s.id === "pull");
      const buildStep = syncDrySkip.steps?.find((s) => s.id === "build");
      if (!pullStep || pullStep.status !== "skipped") {
        fail(`/vortex sync --skip-pull pull step expected skipped, got ${pullStep?.status}`);
      } else if (!buildStep || buildStep.status !== "ok") {
        fail(`/vortex sync --skip-pull build step expected ok in dry-run, got ${buildStep?.status}`);
      } else {
        log(`/vortex sync --dry-run --skip-pull OK (pull=skipped, build=ok)`);
      }
    }

    // 14c) /vortex sync --skip-pull --skip-install --skip-build --skip-verify
    // — all skipped → completed without spawning any process.
    const syncAllSkip = await runSlash(
      "/vortex sync --skip-pull --skip-install --skip-build --skip-verify",
      { registry, context },
    );
    if (!syncAllSkip || syncAllSkip.status !== "completed") {
      fail(`/vortex sync (all skipped) expected completed, got ${syncAllSkip?.status}`);
    } else if (!syncAllSkip.steps.every((s) => s.status === "skipped")) {
      fail(`/vortex sync (all skipped) expected every step skipped, got ${JSON.stringify(syncAllSkip.steps.map((s) => s.status))}`);
    } else if (syncAllSkip.steps.some((s) => s.exitCode !== undefined)) {
      fail(`/vortex sync (all skipped) should not record exitCode on any step`);
    } else {
      log(`/vortex sync (all skipped) OK (4 skipped, no spawn, status=completed)`);
    }

    // 11) /vortex unknown-xyz — unknown stub.
    const unknown = await runSlash("/vortex unknown-xyz", { registry, context });
    if (!unknown || unknown.status !== "not-implemented" || unknown.subcommand !== "unknown") {
      fail(`/vortex unknown-xyz expected unknown stub, got ${JSON.stringify(unknown)?.slice(0, 80)}`);
    } else {
      log(`/vortex unknown-xyz OK (unknown stub)`);
    }
  } finally {
    await rm(vortexTmp, { recursive: true, force: true });
    await rm(fakeHome, { recursive: true, force: true });
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
    log("vortex temp cleaned up");
  }
}

async function verifyCurate(log, fail) {
  // 1) LLMJudge 미공급 — curate 명령 미등록 (graceful degradation).
  {
    const registry = createRitualRegistry();
    if (registry.has("curate")) {
      fail(`/curate should not be registered without an LLMJudge`);
    } else {
      log(`/curate gracefully absent without LLMJudge OK`);
    }
  }

  // 2) LLMJudge 공급 — curate 명령 등록 + reset-declined 동작.
  const curateTmp = await mkdtemp(join(tmpdir(), "curate-verify-"));
  try {
    await mkdir(join(curateTmp, "data", "_proactive-curator"), { recursive: true });
    // Pre-seed a decline entry so reset-declined has something to clear.
    const futureExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    await writeFile(
      join(curateTmp, "data", "_proactive-curator", "declined.json"),
      JSON.stringify({
        "capture-insight": {
          "fp-test": {
            declinedAt: new Date().toISOString(),
            topic: "test",
            expiresAt: futureExpiry,
            actionKind: "create-file",
            targetPath: "test/file.md",
          },
        },
        "create-hub": {},
      }),
      "utf8",
    );

    const mockLlm = {
      host: "mock-curate-verify",
      async ask() {
        // Default: capture says no, hub says no — nothing surfaces.
        return { verdict: "no" };
      },
    };

    const registry = createRitualRegistry({
      curate: { llm: mockLlm },
    });
    if (!registry.has("curate")) {
      fail(`/curate expected registered when LLMJudge supplied`);
      return;
    }
    log(`/curate registered when LLMJudge supplied OK`);

    const context = makeContext(curateTmp);

    // 2a) --reset-declined clears the store and returns reset-declined status.
    const reset = await runSlash("/curate --reset-declined", { registry, context });
    if (!reset || reset.subcommand !== "curate" || reset.status !== "reset-declined") {
      fail(`/curate --reset-declined expected status=reset-declined, got ${JSON.stringify(reset)?.slice(0, 80)}`);
    } else {
      // Verify the store is now empty.
      const after = await readFile(
        join(curateTmp, "data", "_proactive-curator", "declined.json"),
        "utf8",
      );
      const parsed = JSON.parse(after);
      if (Object.keys(parsed["capture-insight"]).length !== 0) {
        fail(`/curate --reset-declined did not clear capture-insight entries`);
      } else {
        log(`/curate --reset-declined cleared decline store OK`);
      }
    }

    // 2b) Default invocation (both proposers) with mock LLM saying no — empty proposals.
    const empty = await runSlash("/curate", { registry, context });
    if (!empty || empty.subcommand !== "curate" || empty.status !== "ok") {
      fail(`/curate default expected status=ok, got ${empty?.status}`);
    } else if (empty.proposals.length !== 0) {
      fail(`/curate default expected 0 proposals (mock said no), got ${empty.proposals.length}`);
    } else if (!empty.skipped.insight) {
      fail(`/curate default: insight should be skipped without insightInputProvider, got skipped.insight=${empty.skipped.insight}`);
    } else if (empty.skipped.hub) {
      fail(`/curate default: hub should NOT be skipped, got skipped.hub=${empty.skipped.hub}`);
    } else {
      log(`/curate default OK (insight skipped without provider, hub ran, 0 proposals)`);
    }

    // 2c) --hub flag — insight is skipped by request.
    const hubOnly = await runSlash("/curate --hub", { registry, context });
    if (!hubOnly || !hubOnly.skipped.insight || hubOnly.skipped.hub) {
      fail(`/curate --hub skip flags wrong: ${JSON.stringify(hubOnly?.skipped)}`);
    } else {
      log(`/curate --hub flag respected OK`);
    }

    // 2d) --insight flag — hub is skipped; insight skipped too because no provider.
    const insightOnly = await runSlash("/curate --insight", { registry, context });
    if (!insightOnly || !insightOnly.skipped.hub) {
      fail(`/curate --insight: hub should be skipped, got skipped.hub=${insightOnly?.skipped?.hub}`);
    } else {
      log(`/curate --insight flag respected OK (insight provider absent so insight also skipped)`);
    }
  } finally {
    await rm(curateTmp, { recursive: true, force: true });
  }

  // 3) curate with insightInputProvider supplying enough tokens — InsightProposer runs.
  const provTmp = await mkdtemp(join(tmpdir(), "curate-provider-"));
  try {
    await mkdir(join(provTmp, "data"), { recursive: true });
    const mockLlm = {
      host: "mock-provider-verify",
      async ask() {
        return { verdict: "no" };
      },
    };
    const turns = Array.from({ length: 6 }, (_, i) => ({
      turnId: `prov-t${i + 1}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: "x".repeat(2000), // ensure token estimate > 2000
    }));
    const registry = createRitualRegistry({
      curate: {
        llm: mockLlm,
        insightInputProvider: () => ({
          recentTurns: turns,
          accumulatedTokens: 3000,
        }),
      },
    });
    const context = makeContext(provTmp);
    const result = await runSlash("/curate --insight", { registry, context });
    if (!result || result.skipped.insight) {
      fail(`/curate --insight with provider — insight should NOT be skipped, got skipped.insight=${result?.skipped?.insight}`);
    } else if (result.proposals.length !== 0) {
      fail(`/curate --insight with provider + LLM-no — expected 0 proposals, got ${result.proposals.length}`);
    } else {
      log(`/curate --insight runs when insightInputProvider supplied OK`);
    }
  } finally {
    await rm(provTmp, { recursive: true, force: true });
  }
}

async function verifyCurateCli(log, fail) {
  // ── Coarse fingerprint: body/sectionHeader do NOT change it; topic/action/
  //    target do. Identical across what accept/decline/preview will compute. ──
  {
    const fpA = computeCurateFingerprint("VortEX Design", "create-file", "projects/vortex/notes.md");
    const fpB = computeCurateFingerprint("  vortex design  ", "create-file", "projects\\vortex\\notes.md");
    if (fpA !== fpB) {
      fail(`curate fingerprint — case/whitespace/separator normalize mismatch: ${fpA} vs ${fpB}`);
    } else {
      log(`curate fingerprint stable across case/whitespace/separator OK (${fpA})`);
    }
    // Action change → different fingerprint.
    const fpAppend = computeCurateFingerprint("vortex design", "append-section", "projects/vortex/notes.md");
    if (fpAppend === fpA) fail(`curate fingerprint — action change should change the hash`);
    else log(`curate fingerprint action-sensitive OK`);
  }

  // ── validateCuratePayload: shape + system-meta rejection + fingerprint match ─
  {
    const okCreate = validateCuratePayload({
      action: "create-file",
      topic: "topic",
      targetRelPath: "projects/vortex",
      filename: "notes.md",
      body: "x",
    });
    if (!okCreate.ok || okCreate.effectiveRelPath !== "projects/vortex/notes.md") {
      fail(`validateCuratePayload create-file — expected ok with effective path, got ${JSON.stringify(okCreate)}`);
    } else {
      log(`validateCuratePayload create-file OK (effective=${okCreate.effectiveRelPath})`);
    }
    const metaReject = validateCuratePayload({
      action: "append-section",
      topic: "t",
      targetRelPath: "worklog/2026/05/x.md",
      sectionHeader: "h",
      body: "x",
    });
    if (metaReject.ok) fail(`validateCuratePayload should reject system-meta targetRelPath`);
    else log(`validateCuratePayload rejects system-meta target OK`);

    // Mismatched supplied fingerprint → invalid.
    const mismatch = validateCuratePayload({
      action: "create-file",
      topic: "t",
      targetRelPath: "projects",
      filename: "a.md",
      body: "x",
      fingerprint: "deadbeefdeadbeef",
    });
    if (mismatch.ok) fail(`validateCuratePayload should reject a wrong supplied fingerprint`);
    else log(`validateCuratePayload rejects mismatched fingerprint OK`);
  }

  // ── curate-candidates: lists existing docs (relpath + topic + tags), skips
  //    system-meta dirs. ──
  {
    const tmp = await mkdtemp(join(tmpdir(), "curate-cli-cand-"));
    try {
      const dd = join(tmp, "data");
      await mkdir(join(dd, "projects", "vortex"), { recursive: true });
      await writeFile(
        join(dd, "projects", "vortex", "design.md"),
        "---\ntopic: Vortex-Design\ntags: [Design, Curate]\n---\n\n# Design\n",
        "utf8",
      );
      // A system-meta doc that must NOT appear among candidates.
      await mkdir(join(dd, "worklog", "2026", "05"), { recursive: true });
      await writeFile(join(dd, "worklog", "2026", "05", "2026-05-31-x.md"), "---\ntype: worklog\n---\n\n# x\n", "utf8");
      await mkdir(join(dd, "_memory"), { recursive: true });
      await writeFile(join(dd, "_memory", "m.md"), "---\nname: m\n---\n\nbody\n", "utf8");

      const res = await runCurateCandidates(tmp);
      if (res.status !== "ok") fail(`curate-candidates status — expected ok, got ${res.status}`);
      else if (res.candidates.length !== 1) fail(`curate-candidates — expected 1 candidate (system-meta excluded), got ${res.candidates.length}: ${JSON.stringify(res.candidates)}`);
      else {
        const c = res.candidates[0];
        if (c.relpath !== "projects/vortex/design.md") fail(`curate-candidates relpath wrong: ${c.relpath}`);
        else if (c.topic !== "vortex-design") fail(`curate-candidates topic should be case-folded, got ${c.topic}`);
        else if (!c.tags.includes("design") || !c.tags.includes("curate")) fail(`curate-candidates tags should be case-folded, got ${JSON.stringify(c.tags)}`);
        else log(`curate-candidates OK (1 doc, case-folded topic+tags, system-meta excluded)`);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  // ── curate-accept create-file: writes a NEW doc, then REFUSES overwrite. ──
  {
    const tmp = await mkdtemp(join(tmpdir(), "curate-cli-accept-"));
    try {
      await mkdir(join(tmp, "data"), { recursive: true });
      const payload = {
        action: "create-file",
        topic: "capture-loop",
        targetRelPath: "projects/curate",
        filename: "capture.md",
        body: "---\ntype: note\n---\n\n# Capture loop\n\nFirst body.\n",
      };
      const accept = await runCurateAccept(tmp, payload, new Date("2026-05-31T10:00:00Z"));
      if (accept.status !== "written") {
        fail(`curate-accept create-file — expected written, got ${accept.status} (${accept.errors?.join("; ")})`);
      } else if (!existsSync(accept.writtenPath)) {
        fail(`curate-accept create-file — file not written at ${accept.writtenPath}`);
      } else {
        const body = await readFile(accept.writtenPath, "utf8");
        if (!body.includes("# Capture loop")) fail(`curate-accept create-file — wrong content`);
        else {
          // accepted.log records the same coarse fingerprint.
          const acceptedLog = await readFile(join(tmp, "data", "_proactive-curator", "accepted.log"), "utf8");
          const line = JSON.parse(acceptedLog.trim().split("\n").pop());
          const expectedFp = computeCurateFingerprint("capture-loop", "create-file", "projects/curate/capture.md");
          if (line.fingerprint !== expectedFp) fail(`curate-accept — accepted.log fingerprint ${line.fingerprint} != coarse ${expectedFp}`);
          else log(`curate-accept create-file writes new doc + records coarse fingerprint OK`);
        }
      }

      // Re-accept the SAME create-file → refused (no overwrite). Tamper first.
      const before = await readFile(accept.writtenPath, "utf8");
      await writeFile(accept.writtenPath, before + "\nSENTINEL-MUST-SURVIVE\n", "utf8");
      const reAccept = await runCurateAccept(tmp, payload, new Date("2026-05-31T10:05:00Z"));
      const after = await readFile(accept.writtenPath, "utf8");
      if (reAccept.status !== "refused") fail(`curate-accept create-file re-accept — expected refused, got ${reAccept.status}`);
      else if (!after.includes("SENTINEL-MUST-SURVIVE")) fail(`curate-accept create-file re-accept OVERWROTE the file (data loss)`);
      else log(`curate-accept create-file refuses to overwrite existing doc OK`);

      // A path-safety refusal (traversal/absolute/system-dir) is NOT the
      // overwrite mismatch — its hint must point at the path, never steer the
      // agent to "append-section instead". Guards the catch-block hint routing.
      const travPayload = {
        action: "create-file",
        topic: "escape",
        targetRelPath: "../../..",
        filename: "escaped.md",
        body: "must never be written\n",
      };
      const trav = await runCurateAccept(tmp, travPayload, new Date("2026-05-31T10:10:00Z"));
      if (trav.status !== "refused") fail(`curate-accept traversal — expected refused, got ${trav.status}`);
      else if (!trav.errors.some((e) => e.startsWith("Invalid data-relative path:"))) fail(`curate-accept traversal — expected path-safety error, got ${trav.errors?.join("; ")}`);
      else if (trav.nextActions.some((a) => a.includes("append-section instead"))) fail(`curate-accept traversal — hint misdirects to append-section (should point at the path)`);
      else if (!trav.nextActions.some((a) => a.includes("safe-fs gate"))) fail(`curate-accept traversal — hint should reference the safe-fs gate`);
      else log(`curate-accept path-safety refusal carries path-fix hint (not overwrite advice) OK`);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  // ── curate-accept append-section: only appends to an EXISTING file. ──
  {
    const tmp = await mkdtemp(join(tmpdir(), "curate-cli-append-"));
    try {
      const dd = join(tmp, "data");
      await mkdir(join(dd, "projects"), { recursive: true });
      const target = join(dd, "projects", "ongoing.md");
      await writeFile(target, "---\ntype: note\n---\n\n# Ongoing\n\nIntro.\n", "utf8");

      const appendPayload = {
        action: "append-section",
        topic: "ongoing-topic",
        targetRelPath: "projects/ongoing.md",
        sectionHeader: "Update 2026-05-31",
        body: "new section content\n",
      };
      const ok = await runCurateAccept(tmp, appendPayload, new Date("2026-05-31T11:00:00Z"));
      if (ok.status !== "written") fail(`curate-accept append-section — expected written, got ${ok.status} (${ok.errors?.join("; ")})`);
      else {
        const body = await readFile(target, "utf8");
        if (!body.includes("## Update 2026-05-31")) fail(`curate-accept append-section — header not appended`);
        else if (!body.includes("# Ongoing")) fail(`curate-accept append-section — clobbered prior content`);
        else log(`curate-accept append-section appends to existing file OK`);
      }

      // append-section to a NON-existent file → does NOT create, status refused.
      const missingPayload = {
        action: "append-section",
        topic: "nope",
        targetRelPath: "projects/missing.md",
        sectionHeader: "X",
        body: "y\n",
      };
      const missRes = await runCurateAccept(tmp, missingPayload, new Date("2026-05-31T11:05:00Z"));
      if (missRes.status !== "refused") fail(`curate-accept append-section missing target — expected refused, got ${missRes.status}`);
      else if (existsSync(join(dd, "projects", "missing.md"))) fail(`curate-accept append-section — created a file (should not)`);
      else log(`curate-accept append-section refuses non-existent target (no create) OK`);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  // ── decline → preview reports previouslyDeclined=true; coarse fingerprint
  //    matches across decline and check even when body/sectionHeader differ. ──
  {
    const tmp = await mkdtemp(join(tmpdir(), "curate-cli-decline-"));
    try {
      await mkdir(join(tmp, "data"), { recursive: true });
      const now = new Date("2026-05-31T12:00:00Z");
      const declinePayload = {
        action: "create-file",
        topic: "suppressed-topic",
        targetRelPath: "projects/sup",
        filename: "note.md",
        body: "body version one\n",
      };
      const dec = await runCurateDecline(tmp, declinePayload, now);
      if (dec.status !== "recorded") fail(`curate-decline — expected recorded, got ${dec.status}`);
      else log(`curate-decline records OK (fp=${dec.fingerprint})`);

      // Preview the SAME topic/action/target but DIFFERENT body → still
      // recognized as previously declined (coarse fingerprint).
      const previewPayload = {
        action: "create-file",
        topic: "suppressed-topic",
        targetRelPath: "projects/sup",
        filename: "note.md",
        body: "completely different body wording\n",
      };
      const prev = await runCuratePreview(tmp, previewPayload, new Date("2026-05-31T12:30:00Z"));
      if (prev.status !== "ok") fail(`curate-preview — expected ok, got ${prev.status} (${prev.errors?.join("; ")})`);
      else if (prev.fingerprint !== dec.fingerprint) fail(`curate-preview — fingerprint ${prev.fingerprint} != decline ${dec.fingerprint} (should be body-invariant)`);
      else if (!prev.previouslyDeclined) fail(`curate-preview — expected previouslyDeclined=true after decline`);
      else log(`decline → preview previouslyDeclined=true OK (coarse fp matches across differing body)`);

      // A DIFFERENT target → not suppressed.
      const otherPayload = {
        action: "create-file",
        topic: "suppressed-topic",
        targetRelPath: "projects/other",
        filename: "note.md",
        body: "x\n",
      };
      const other = await runCuratePreview(tmp, otherPayload, new Date("2026-05-31T12:31:00Z"));
      if (other.previouslyDeclined) fail(`curate-preview — different target should NOT be previouslyDeclined`);
      else log(`curate-preview different target not suppressed OK`);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  // ── curate-preview LAYER 2: the authoritative path-safety gate runs at
  //    preview time, so a traversal/system path is reported invalid HERE — not
  //    a deceptively-OK preview that accept would then refuse. ──
  {
    const tmp = await mkdtemp(join(tmpdir(), "curate-cli-preview-safety-"));
    try {
      await mkdir(join(tmp, "data"), { recursive: true });
      const travPreview = await runCuratePreview(tmp, {
        action: "create-file",
        topic: "escape",
        targetRelPath: "../../..",
        filename: "escaped.md",
        body: "nope\n",
      }, new Date("2026-05-31T13:00:00Z"));
      if (travPreview.status !== "invalid") fail(`curate-preview traversal — expected invalid, got ${travPreview.status}`);
      else if (!travPreview.errors.some((e) => e.startsWith("Invalid data-relative path:"))) fail(`curate-preview traversal — expected path-safety error, got ${travPreview.errors?.join("; ")}`);
      else if (travPreview.previouslyDeclined) fail(`curate-preview traversal — should not report previouslyDeclined`);
      else log(`curate-preview path-safety gate rejects traversal at preview time OK`);

      // A clean path still previews OK — layer 2 must not over-reject.
      const okPreview = await runCuratePreview(tmp, {
        action: "create-file",
        topic: "fine",
        targetRelPath: "notes",
        filename: "ok.md",
        body: "fine\n",
      }, new Date("2026-05-31T13:01:00Z"));
      if (okPreview.status !== "ok") fail(`curate-preview clean path — expected ok, got ${okPreview.status} (${okPreview.errors?.join("; ")})`);
      else log(`curate-preview clean path still previews OK (layer 2 not over-rejecting) OK`);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
}
