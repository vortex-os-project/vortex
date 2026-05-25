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
  // 1 TIL for today, 1 decision-log entry.
  const dataDir = join(tmp, "data");
  const today = todayIso();
  const [year, month] = today.split("-");

  await mkdir(join(dataDir, "_memory"), { recursive: true });
  await writeFile(
    join(dataDir, "_memory", "test-memory.md"),
    "---\nname: test\ndescription: test memory\nmetadata:\n  type: feedback\n---\n\nbody\n",
    "utf8",
  );
  await writeFile(
    join(dataDir, "_memory", "MEMORY.md"),
    "# Memory Index\n- test\n",
    "utf8",
  );

  await mkdir(join(dataDir, "til", year, month), { recursive: true });
  await writeFile(
    join(dataDir, "til", year, month, `${today}-verify-test.md`),
    "---\ntype: til\ncreated: " +
      today +
      "\n---\n\n# Today's TIL\n\nbody\n",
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

  // Assert all 4 commands are registered.
  const expected = ["session-start", "reindex", "decision", "til"];
  for (const name of expected) {
    if (!registry.has(name)) fail(`command "${name}" not registered`);
  }
  log(`registry size: ${registry.list().length} (expected 4)`);

  // /session-start
  const startReport = await runSlash("/session-start", { registry, context });
  if (!startReport || typeof startReport !== "object") {
    fail("session-start did not return a report object");
  } else {
    log(
      `session-start counts: _memory=${startReport.counts._memory} til=${startReport.counts.til} decision-log=${startReport.counts["decision-log"]}`,
    );
    if (startReport.counts._memory !== 1) fail(`_memory count expected 1, got ${startReport.counts._memory}`);
    if (startReport.counts.til !== 1) fail(`til count expected 1, got ${startReport.counts.til}`);
    if (startReport.counts["decision-log"] !== 1) {
      fail(`decision-log count expected 1, got ${startReport.counts["decision-log"]}`);
    }
  }

  // /reindex (all) — 5 seeded + 5 missing (projects/reference/reports/inbox/templates).
  const reindexResults = await runSlash("/reindex", { registry, context });
  if (!Array.isArray(reindexResults) || reindexResults.length !== 10) {
    fail(`reindex expected 10 results, got ${reindexResults?.length}`);
  } else {
    const seeded = new Set(["_memory", "til", "decision-log", "runbooks", "hubs"]);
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

  // /til — append a section to today's entry.
  const tilResult = await runSlash("/til Appended by verify", { registry, context });
  if (!tilResult || !tilResult.path) {
    fail("til did not return a path");
  } else {
    const updated = await readFile(tilResult.path, "utf8");
    if (!updated.includes("## Appended by verify")) {
      fail("til file missing appended section header");
    } else {
      log(`til appended section to ${tilResult.date}-${tilResult.keyword}`);
    }
  }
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
