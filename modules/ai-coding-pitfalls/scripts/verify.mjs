// Verify ai-coding-pitfalls: seed a temp catalog dir, load via PitfallCatalog,
// assert list / get / filterByCategory behave as the README documents.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PitfallCatalog } from "@vortex-os/ai-coding-pitfalls";

let failed = false;
const log = (...a) => console.log("[verify-ai-coding-pitfalls]", ...a);
const fail = (...a) => {
  console.error("[verify-ai-coding-pitfalls] FAIL —", ...a);
  failed = true;
};

const tmp = await mkdtemp(join(tmpdir(), "vortex-pitfalls-"));
log("temp catalog dir:", tmp);

try {
  // Seed 3 pitfall entries spanning 2 categories.
  await writeFile(
    join(tmp, "naive-prompt.md"),
    "---\nid: naive-prompt\ntitle: Naive prompt\ncategory: prompting\nseverity: medium\nsignal: vague output\ncause: unspecific instructions\nmitigation: add concrete examples\n---\n\nBody for naive-prompt.\n",
    "utf8",
  );
  await writeFile(
    join(tmp, "context-overflow.md"),
    "---\nid: context-overflow\ntitle: Context overflow\ncategory: prompting\nseverity: high\nsignal: truncation\ncause: too much context loaded\nmitigation: scope down\n---\n\nBody for context-overflow.\n",
    "utf8",
  );
  await writeFile(
    join(tmp, "silent-failure.md"),
    "---\nid: silent-failure\ntitle: Silent failure\ncategory: error-handling\nseverity: high\nsignal: no error reported\ncause: swallowed exception\nmitigation: log + rethrow\n---\n\nBody for silent-failure.\n",
    "utf8",
  );

  const catalog = new PitfallCatalog(tmp);

  // list() — should return 3, sorted by id.
  const all = await catalog.list();
  if (all.length !== 3) {
    fail(`list() expected 3 entries, got ${all.length}`);
  } else if (all[0].id !== "context-overflow") {
    fail(`list() expected first id=context-overflow (alpha sort), got ${all[0].id}`);
  } else {
    log(`list() OK (3 entries, sorted by id)`);
  }

  // get(id) — hit + miss.
  const hit = await catalog.get("silent-failure");
  const miss = await catalog.get("does-not-exist");
  if (!hit || hit.title !== "Silent failure") {
    fail(`get(silent-failure) expected title=Silent failure, got ${JSON.stringify(hit)?.slice(0, 80)}`);
  } else if (miss !== undefined) {
    fail(`get(does-not-exist) expected undefined, got ${JSON.stringify(miss)?.slice(0, 80)}`);
  } else {
    log(`get(id) OK (hit + undefined miss)`);
  }

  // filterByCategory — 2 prompting + 1 error-handling.
  const prompting = await catalog.filterByCategory("prompting");
  const errors = await catalog.filterByCategory("error-handling");
  const unknown = await catalog.filterByCategory("not-a-category");
  if (prompting.length !== 2 || errors.length !== 1 || unknown.length !== 0) {
    fail(`filterByCategory counts mismatch — prompting=${prompting.length} errors=${errors.length} unknown=${unknown.length}`);
  } else {
    log(`filterByCategory OK (prompting=2, error-handling=1, unknown=0)`);
  }

  // Missing dir tolerated.
  const empty = new PitfallCatalog(join(tmp, "does-not-exist"));
  const emptyList = await empty.list();
  if (emptyList.length !== 0) {
    fail(`missing dir should return empty list, got ${emptyList.length}`);
  } else {
    log(`missing dir OK (returns empty list, no throw)`);
  }
} finally {
  await rm(tmp, { recursive: true, force: true });
  log("temp catalog cleaned up");
}

if (failed) {
  console.error("[verify-ai-coding-pitfalls] FAILED");
  process.exit(1);
}
log("ALL CHECKS PASSED");
