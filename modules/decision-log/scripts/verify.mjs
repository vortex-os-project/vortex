// Verify the Decision-Log store: parse every entry, check frontmatter,
// demonstrate filter + getLatest + template rendering.
//
// Safe to run on an empty store — exits cleanly with an informational message.
//
// Run from the repository root:
//   npm run verify --workspace=@vortex-os/decision-log
// Or directly:
//   node modules/decision-log/scripts/verify.mjs

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DecisionStore, renderTemplate } from "@vortex-os/decision-log";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const dir = join(repoRoot, "data", "decision-log");

let failed = false;
const log = (...a) => console.log("[verify-decision-log]", ...a);
const fail = (...a) => {
  console.error("[verify-decision-log] FAIL —", ...a);
  failed = true;
};

log("decision-log dir:", dir);

const store = new DecisionStore(dir);

// Path-traversal hardening — runs regardless of whether the store has entries.
// A slug that tries to escape the store directory must throw; a normal slug
// still resolves under the store dir.
{
  const traversalSlugs = [
    "../../../../evil",
    "..\\..\\evil",
    "/etc/passwd",
    "C:\\Windows\\evil",
    "foo/bar",
  ];
  for (const bad of traversalSlugs) {
    let threw = false;
    try {
      store.pathFor("2099-01-01", bad);
    } catch {
      threw = true;
    }
    if (!threw) fail(`pathFor traversal slug "${bad}" should have thrown`);
  }
  const ok = store.pathFor("2099-01-01", "normal-slug");
  if (!ok.endsWith("2099-01-01-normal-slug.md")) {
    fail(`pathFor normal slug should resolve under store dir, got ${ok}`);
  } else {
    log(`pathFor traversal rejection OK (5 escapes thrown, normal slug resolves)`);
  }
}

const all = await store.list();
log(`total entries: ${all.length}`);
if (all.length === 0) {
  log("no entries — nothing to verify (normal in a fresh template clone).");
  if (failed) process.exit(1);
  process.exit(0);
}

const missingType = [];
const byStatus = new Map();
for (const e of all) {
  const t = String(e.frontmatter.type ?? "").toLowerCase();
  if (t !== "decision-log") {
    missingType.push(`${e.date}-${e.slug}`);
  }
  const s = e.frontmatter.status ?? "(no-status)";
  byStatus.set(s, (byStatus.get(s) ?? 0) + 1);
}
if (missingType.length > 0) {
  log(
    `WARNING ${missingType.length} entries without type:decision-log — ${missingType.slice(0, 5).join(", ")}${missingType.length > 5 ? " …" : ""}`,
  );
} else {
  log("all entries have frontmatter type:decision-log");
}
for (const [s, count] of [...byStatus.entries()].sort()) {
  log(`  status=${s}: ${count}`);
}

const latest = await store.getLatest();
if (!latest) {
  fail("getLatest returned nothing");
} else {
  log(`latest entry: ${latest.date} | slug=${latest.slug}`);
  log(`latest body length: ${latest.body.length} chars`);
}

const sample = all[Math.floor(all.length / 2)];
const fetched = await store.get(sample.date, sample.slug);
if (!fetched || fetched.date !== sample.date || fetched.slug !== sample.slug) {
  fail(`get('${sample.date}', '${sample.slug}') round-trip failed`);
} else {
  log(`get('${sample.date}', '${sample.slug}') OK`);
}

const active = await store.filter({ status: "active" });
log(`filter status=active: ${active.length}`);

if (all.length > 0) {
  const earliest = all[0].date;
  const subset = await store.filter({ fromDate: earliest, toDate: earliest });
  if (subset.length === 0) {
    fail(`filter fromDate=toDate=${earliest} returned nothing`);
  } else {
    log(`filter date-range single-day(${earliest}): ${subset.length}`);
  }
}

const rendered = renderTemplate({
  date: "2099-01-01",
  slug: "test-decision",
  title: "Test decision",
  area: "테스트",
  tags: ["test"],
});
if (!rendered.includes("type: decision-log") || !rendered.includes("# Test decision")) {
  fail("renderTemplate output missing expected sections");
} else {
  log(`renderTemplate sample length: ${rendered.length} chars`);
}

const newPath = store.pathFor("2099-01-01", "test-slug");
log(`pathFor sample: ...${newPath.slice(-50)}`);

if (failed) {
  process.exit(1);
} else {
  log("ALL CHECKS PASSED");
}
