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

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeContext } from "@vortex-os/core";
import { runSlash } from "@vortex-os/slash-commands";
import { createRitualRegistry } from "@vortex-os/session-rituals";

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
  const expected = ["session-start", "reindex", "decision", "log", "vortex"];
  for (const name of expected) {
    if (!registry.has(name)) fail(`command "${name}" not registered`);
  }
  log(`registry size: ${registry.list().length} (expected 5)`);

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
} finally {
  await rm(tmp, { recursive: true, force: true });
  log("temp repo cleaned up");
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
  try {
    // Seed data/ skeleton so init's mkdir does not need to create everything
    // (mirrors what data/_templates ships).
    await mkdir(join(vortexTmp, "data"), { recursive: true });

    const registry = createRitualRegistry();
    const context = makeContext(vortexTmp);

    // 1) /vortex help — should list 5 subcommands.
    const help = await runSlash("/vortex help", { registry, context });
    if (!help || help.subcommand !== "help") {
      fail(`/vortex help returned ${JSON.stringify(help)?.slice(0, 60)}`);
    } else if (!Array.isArray(help.subcommands) || help.subcommands.length !== 5) {
      fail(`/vortex help expected 5 subcommands, got ${help.subcommands?.length}`);
    } else {
      const statusEntry = help.subcommands.find((s) => s.name === "status");
      if (!statusEntry || statusEntry.state !== "active") {
        fail(`/vortex help: status entry expected state=active, got ${JSON.stringify(statusEntry)}`);
      } else {
        log(`/vortex help OK (${help.subcommands.length} subcommands listed, status=active)`);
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
    } else if (!Array.isArray(full.created) || full.created.length !== 3) {
      fail(`/vortex init (full args) expected 3 created files, got ${full.created?.length}`);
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
      const hub = await readFile(full.created[2], "utf8");
      if (!hub.includes("engineer Hub")) {
        fail(`first hub missing role-based H1`);
      }
      log(`/vortex init (full args) OK (3 files written + content verified)`);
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
    } else if (init.counts?.memory !== 1 || init.counts?.worklog !== 1 || init.counts?.hubs !== 2) {
      // init ran twice above (engineer + writer --force) — profile/worklog overwritten,
      // but hubs are per-role so we accumulate _HUB-engineer.md + _HUB-writer.md.
      fail(`/vortex status (init) expected memory=1 worklog=1 hubs=2, got ${JSON.stringify(init.counts)}`);
    } else if (!init.latestWorklog || init.latestWorklog.keyword !== "vortex-init") {
      fail(`/vortex status (init) expected latestWorklog.keyword=vortex-init, got ${JSON.stringify(init.latestWorklog)}`);
    } else {
      log(`/vortex status (init) OK (profile=Bob/writer, counts memory=1 worklog=1 hubs=2, latest=vortex-init)`);
    }

    // 7) /vortex unknown-xyz — unknown stub.
    const unknown = await runSlash("/vortex unknown-xyz", { registry, context });
    if (!unknown || unknown.status !== "not-implemented" || unknown.subcommand !== "unknown") {
      fail(`/vortex unknown-xyz expected unknown stub, got ${JSON.stringify(unknown)?.slice(0, 80)}`);
    } else {
      log(`/vortex unknown-xyz OK (unknown stub)`);
    }
  } finally {
    await rm(vortexTmp, { recursive: true, force: true });
    log("vortex temp cleaned up");
  }
}
