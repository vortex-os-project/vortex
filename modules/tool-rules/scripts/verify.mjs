// Verify tool-rules: seed a temp catalog dir, load via ToolRuleCatalog, assert
// list / get / filterByScope / filterBySeverity behave as the README documents.

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRuleCatalog } from "@vortex-os/tool-rules";

let failed = false;
const log = (...a) => console.log("[verify-tool-rules]", ...a);
const fail = (...a) => {
  console.error("[verify-tool-rules] FAIL —", ...a);
  failed = true;
};

const tmp = await mkdtemp(join(tmpdir(), "vortex-tool-rules-"));
log("temp catalog dir:", tmp);

try {
  await writeFile(
    join(tmp, "no-rm-rf.md"),
    "---\nid: no-rm-rf\ntitle: Avoid rm -rf\nscope: bash\nseverity: high\ncondition: command contains rm -rf with broad paths\naction: pause for user confirmation\n---\n\nBody.\n",
    "utf8",
  );
  await writeFile(
    join(tmp, "no-force-push.md"),
    "---\nid: no-force-push\ntitle: Avoid force push\nscope: git\nseverity: high\ncondition: git push includes --force\naction: confirm scope first\n---\n\nBody.\n",
    "utf8",
  );
  await writeFile(
    join(tmp, "stage-specific.md"),
    "---\nid: stage-specific\ntitle: Stage specific files\nscope: git\nseverity: low\ncondition: git add . or -A\naction: prefer explicit file paths\n---\n\nBody.\n",
    "utf8",
  );

  const catalog = new ToolRuleCatalog(tmp);

  const all = await catalog.list();
  if (all.length !== 3) {
    fail(`list() expected 3, got ${all.length}`);
  } else {
    log(`list() OK (3 rules, sorted)`);
  }

  const hit = await catalog.get("no-rm-rf");
  if (!hit || hit.scope !== "bash" || hit.severity !== "high") {
    fail(`get(no-rm-rf) shape unexpected: ${JSON.stringify(hit)?.slice(0, 80)}`);
  } else {
    log(`get(no-rm-rf) OK (scope=bash, severity=high)`);
  }

  const git = await catalog.filterByScope("git");
  const bash = await catalog.filterByScope("bash");
  if (git.length !== 2 || bash.length !== 1) {
    fail(`filterByScope mismatch — git=${git.length} bash=${bash.length}`);
  } else {
    log(`filterByScope OK (git=2, bash=1)`);
  }

  const highs = await catalog.filterBySeverity("high");
  const lows = await catalog.filterBySeverity("low");
  if (highs.length !== 2 || lows.length !== 1) {
    fail(`filterBySeverity mismatch — high=${highs.length} low=${lows.length}`);
  } else {
    log(`filterBySeverity OK (high=2, low=1)`);
  }

  const empty = new ToolRuleCatalog(join(tmp, "does-not-exist"));
  if ((await empty.list()).length !== 0) {
    fail(`missing dir should return empty list`);
  } else {
    log(`missing dir OK (returns empty list)`);
  }
} finally {
  await rm(tmp, { recursive: true, force: true });
  log("temp catalog cleaned up");
}

if (failed) {
  console.error("[verify-tool-rules] FAILED");
  process.exit(1);
}
log("ALL CHECKS PASSED");
