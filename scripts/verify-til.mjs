// Verify the TIL store: parse every entry, check frontmatter, demonstrate the
// session-bridge API. General-purpose validator — does not assume any specific
// year/month range, so it stays useful as the store grows.
//
// Safe to run on an empty store (e.g. a fresh template clone with no data
// yet) — exits cleanly with an informational message.
//
// Run from repo root:  node scripts/verify-til.mjs

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TilStore } from "vortex-til";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const tilDir = join(repoRoot, "data", "til");

let failed = false;
const log = (...a) => console.log("[verify-til]", ...a);
const fail = (...a) => {
  console.error("[verify-til] FAIL —", ...a);
  failed = true;
};

log("til dir:", tilDir);

const store = new TilStore(tilDir);

const all = await store.list();
log(`total entries: ${all.length}`);
if (all.length === 0) {
  log("no entries — nothing to verify (normal in a fresh template clone).");
  process.exit(0);
}

// Per-month breakdown — informational, no hardcoded range.
const byMonth = new Map();
for (const e of all) {
  const ym = e.date.slice(0, 7); // YYYY-MM
  byMonth.set(ym, (byMonth.get(ym) ?? 0) + 1);
}
for (const [ym, count] of [...byMonth.entries()].sort()) {
  log(`  ${ym}: ${count}`);
}

// Verify every entry has type:til in frontmatter.
const missingType = [];
for (const e of all) {
  if (e.frontmatter.type !== "til") {
    missingType.push(`${e.date}-${e.keyword}`);
  }
}
if (missingType.length > 0) {
  log(
    `WARNING ${missingType.length} entries without type:til — ${missingType.slice(0, 5).join(", ")}${missingType.length > 5 ? " …" : ""}`,
  );
} else {
  log("all entries have frontmatter type:til");
}

// Session-bridge demonstration: most recent entry.
const latest = await store.getLatest();
if (!latest) {
  fail("getLatest returned nothing");
} else {
  log(`latest entry: ${latest.date} | keyword=${latest.keyword}`);
  log(`latest body length: ${latest.body.length} chars`);
}

// Spot-check get(date) round-trip on the middle entry.
if (all.length > 0) {
  const sample = all[Math.floor(all.length / 2)];
  const fetched = await store.get(sample.date);
  if (!fetched || fetched.date !== sample.date) {
    fail(`get('${sample.date}') round-trip failed`);
  } else {
    log(`get('${sample.date}') OK — keyword=${fetched.keyword}`);
  }
}

// pathFor sanity (future date so it never collides with real entries).
const newPath = store.pathFor("2099-01-01", "test-keyword");
log(`pathFor sample: ...${newPath.slice(-50)}`);

if (failed) {
  process.exit(1);
} else {
  log("ALL CHECKS PASSED");
}
