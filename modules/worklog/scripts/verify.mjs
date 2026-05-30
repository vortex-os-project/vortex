// Verify the worklog store: parse every entry, check frontmatter, demonstrate the
// session-bridge API. General-purpose validator — does not assume any specific
// year/month range.
//
// Safe to run on an empty store — exits cleanly with an informational message.
//
// Run from the repository root:
//   npm run verify --workspace=@vortex-os/worklog
// Or directly:
//   node modules/worklog/scripts/verify.mjs

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WorklogStore } from "@vortex-os/worklog";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const worklogDir = join(repoRoot, "data", "worklog");

let failed = false;
const log = (...a) => console.log("[verify-worklog]", ...a);
const fail = (...a) => {
  console.error("[verify-worklog] FAIL —", ...a);
  failed = true;
};

log("worklog dir:", worklogDir);

const store = new WorklogStore(worklogDir);

// Path-traversal hardening — runs regardless of whether the store has entries.
// A keyword that tries to escape the store directory must throw; a normal
// keyword still resolves under the store dir.
{
  const traversalKeywords = [
    "../../../evil",
    "..\\..\\evil",
    "/etc/passwd",
    "C:\\Windows\\evil",
    "foo/bar",
  ];
  for (const bad of traversalKeywords) {
    let threw = false;
    try {
      store.pathFor("2099-01-01", bad);
    } catch {
      threw = true;
    }
    if (!threw) fail(`pathFor traversal keyword "${bad}" should have thrown`);
  }
  const ok = store.pathFor("2099-01-01", "normal-keyword");
  if (!ok.endsWith("2099-01-01-normal-keyword.md")) {
    fail(`pathFor normal keyword should resolve under store dir, got ${ok}`);
  } else {
    log(`pathFor traversal rejection OK (5 escapes thrown, normal keyword resolves)`);
  }
}

const all = await store.list();
log(`total entries: ${all.length}`);
if (all.length === 0) {
  log("no entries — nothing to verify (normal in a fresh template clone).");
  if (failed) process.exit(1);
  process.exit(0);
}

const byMonth = new Map();
for (const e of all) {
  const ym = e.date.slice(0, 7);
  byMonth.set(ym, (byMonth.get(ym) ?? 0) + 1);
}
for (const [ym, count] of [...byMonth.entries()].sort()) {
  log(`  ${ym}: ${count}`);
}

const missingType = [];
for (const e of all) {
  const t = String(e.frontmatter.type ?? "").toLowerCase();
  if (t !== "worklog") {
    missingType.push(`${e.date}-${e.keyword}`);
  }
}
if (missingType.length > 0) {
  log(
    `WARNING ${missingType.length} entries without type:worklog (case-insensitive) — ${missingType.slice(0, 5).join(", ")}${missingType.length > 5 ? " …" : ""}`,
  );
} else {
  log("all entries have frontmatter type:worklog (case-insensitive)");
}

const latest = await store.getLatest();
if (!latest) {
  fail("getLatest returned nothing");
} else {
  log(`latest entry: ${latest.date} | keyword=${latest.keyword}`);
  log(`latest body length: ${latest.body.length} chars`);
}

if (all.length > 0) {
  const sample = all[Math.floor(all.length / 2)];
  const fetched = await store.get(sample.date);
  if (!fetched || fetched.date !== sample.date) {
    fail(`get('${sample.date}') round-trip failed`);
  } else {
    log(`get('${sample.date}') OK — keyword=${fetched.keyword}`);
  }
}

const newPath = store.pathFor("2099-01-01", "test-keyword");
log(`pathFor sample: ...${newPath.slice(-50)}`);

if (failed) {
  process.exit(1);
} else {
  log("ALL CHECKS PASSED");
}
