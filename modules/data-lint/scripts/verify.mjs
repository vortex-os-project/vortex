// Verify data-lint: seed a temp content dir with intentional rule violations,
// run lintDirectory with the 3 built-in rules, assert findings shape + counts.

import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  lintDirectory,
  privacyValid,
  requireFrontmatter,
  wikiLinkResolves,
} from "@vortex-os/data-lint";

let failed = false;
const log = (...a) => console.log("[verify-data-lint]", ...a);
const fail = (...a) => {
  console.error("[verify-data-lint] FAIL —", ...a);
  failed = true;
};

const tmp = await mkdtemp(join(tmpdir(), "vortex-data-lint-"));
log("temp content dir:", tmp);

try {
  // a) Valid file — all 3 rules pass.
  await writeFile(
    join(tmp, "good.md"),
    "---\ntype: note\nprivacy: internal\n---\n\nClean body with [[partner]] link.\n",
    "utf8",
  );
  // b) Resolution target for the wiki link above.
  await writeFile(join(tmp, "partner.md"), "---\ntype: note\n---\n\nPartner.\n", "utf8");
  // c) Missing required frontmatter (type).
  await writeFile(
    join(tmp, "missing-type.md"),
    "---\nprivacy: internal\n---\n\nNo type.\n",
    "utf8",
  );
  // d) Invalid privacy value.
  await writeFile(
    join(tmp, "bad-privacy.md"),
    "---\ntype: note\nprivacy: confidential\n---\n\nWrong privacy.\n",
    "utf8",
  );
  // e) Broken wiki link.
  await writeFile(
    join(tmp, "broken-link.md"),
    "---\ntype: note\n---\n\nReferences [[ghost]] which does not exist.\n",
    "utf8",
  );

  const report = await lintDirectory({
    dir: tmp,
    rules: [
      requireFrontmatter({ required: ["type"] }),
      privacyValid(),
      wikiLinkResolves({ searchRoot: tmp }),
    ],
  });

  if (report.filesScanned !== 5) {
    fail(`filesScanned expected 5, got ${report.filesScanned}`);
  } else if (report.rulesRun !== 3) {
    fail(`rulesRun expected 3, got ${report.rulesRun}`);
  } else {
    log(`run shape OK (filesScanned=5, rulesRun=3, durationMs=${report.durationMs})`);
  }

  // Findings — count per rule.
  const byRule = {};
  for (const f of report.findings) {
    byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
  }
  // Expectations: 1 require-frontmatter (missing-type), 1 privacy-valid
  // (bad-privacy), 1 wiki-link-resolves (broken-link → ghost).
  if ((byRule["require-frontmatter"] ?? 0) < 1) {
    fail(`require-frontmatter expected >= 1 finding, got ${byRule["require-frontmatter"] ?? 0}`);
  } else if ((byRule["privacy-valid"] ?? 0) < 1) {
    fail(`privacy-valid expected >= 1 finding, got ${byRule["privacy-valid"] ?? 0}`);
  } else if ((byRule["wiki-link-resolves"] ?? 0) < 1) {
    fail(`wiki-link-resolves expected >= 1 finding, got ${byRule["wiki-link-resolves"] ?? 0}`);
  } else {
    log(`findings by rule OK: ${JSON.stringify(byRule)}`);
  }

  // Finding shape — rule/severity/file/message all present.
  const sample = report.findings[0];
  if (!sample || !sample.rule || !sample.severity || !sample.file || !sample.message) {
    fail(`finding shape incomplete: ${JSON.stringify(sample)?.slice(0, 120)}`);
  } else {
    log(`finding shape OK (rule + severity + file + message present)`);
  }
} finally {
  await rm(tmp, { recursive: true, force: true });
  log("temp dir cleaned up");
}

if (failed) {
  console.error("[verify-data-lint] FAILED");
  process.exit(1);
}
log("ALL CHECKS PASSED");
