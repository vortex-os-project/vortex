// Verify the Runbook store: parse every entry, check frontmatter,
// demonstrate filter + getStaleByLastTested.
//
// Safe to run on an empty store — exits cleanly with an informational message.
//
// Run from the repository root:
//   npm run verify --workspace=@vortex-os/runbooks
// Or directly:
//   node modules/runbooks/scripts/verify.mjs

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RunbookStore } from "@vortex-os/runbooks";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const dir = join(repoRoot, "data", "runbooks");

let failed = false;
const log = (...a) => console.log("[verify-runbooks]", ...a);
const fail = (...a) => {
  console.error("[verify-runbooks] FAIL —", ...a);
  failed = true;
};

log("runbooks dir:", dir);

const store = new RunbookStore(dir);

const all = await store.list();
log(`total entries: ${all.length}`);
if (all.length === 0) {
  log("no entries — nothing to verify (normal in a fresh template clone).");
  process.exit(0);
}

const missingType = [];
const byStatus = new Map();
let withLastTested = 0;
for (const e of all) {
  const t = String(e.frontmatter.type ?? "").toLowerCase();
  if (t !== "runbook") {
    missingType.push(e.slug);
  }
  const s = e.frontmatter.status ?? "(no-status)";
  byStatus.set(s, (byStatus.get(s) ?? 0) + 1);
  if (e.frontmatter.last_tested) withLastTested++;
}
if (missingType.length > 0) {
  log(
    `WARNING ${missingType.length} entries without type:runbook — ${missingType.slice(0, 5).join(", ")}${missingType.length > 5 ? " …" : ""}`,
  );
} else {
  log("all entries have frontmatter type:runbook");
}
for (const [s, count] of [...byStatus.entries()].sort()) {
  log(`  status=${s}: ${count}`);
}
log(`with last_tested: ${withLastTested}/${all.length}`);

const sample = all[Math.floor(all.length / 2)];
const fetched = await store.get(sample.slug);
if (!fetched || fetched.slug !== sample.slug) {
  fail(`get('${sample.slug}') round-trip failed`);
} else {
  log(`get('${sample.slug}') OK`);
}

const active = await store.filter({ status: "active" });
log(`filter status=active: ${active.length}`);

const stale = await store.getStaleByLastTested(0);
if (stale.length !== all.length) {
  fail(
    `getStaleByLastTested(0) expected ${all.length} entries, got ${stale.length}`,
  );
} else {
  log(`getStaleByLastTested(0) returns all ${stale.length} (correct)`);
}

const fresh = await store.getStaleByLastTested(36500); // 100 years
const expectedFresh = all.filter((e) => !e.frontmatter.last_tested).length;
if (fresh.length !== expectedFresh) {
  fail(
    `getStaleByLastTested(36500) expected ${expectedFresh} (only never-tested), got ${fresh.length}`,
  );
} else {
  log(`getStaleByLastTested(36500y) returns ${fresh.length} never-tested entries (correct)`);
}

if (failed) {
  process.exit(1);
} else {
  log("ALL CHECKS PASSED");
}
