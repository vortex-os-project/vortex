// Verify link-rewriter: scan data/, report wiki-link statistics, exercise
// extractWikiLinks on a hand-crafted input. Read-only — no files modified.
//
// On the framework side, `data/` is typically empty and the run exits with
// an informational message. On the instance side, real numbers are reported.
//
// Run from the repository root:
//   npm run verify --workspace=@vortex-os/link-rewriter
// Or directly:
//   node modules/link-rewriter/scripts/verify.mjs

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import {
  checkDirectory,
  extractWikiLinks,
  topBrokenTargets,
} from "@vortex-os/link-rewriter";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const dataDir = join(repoRoot, "data");

let failed = false;
const log = (...a) => console.log("[verify-link-rewriter]", ...a);
const fail = (...a) => {
  console.error("[verify-link-rewriter] FAIL —", ...a);
  failed = true;
};

// 1. Unit-style sanity checks on extractWikiLinks.
const sample =
  "Plain text with [[Foo]] and [[Bar|alias]] and [[Baz#Section]] and [[Qux#Sec|alt]]. Trailing.";
const parsed = extractWikiLinks(sample);
const expected = [
  { name: "Foo", alias: undefined, anchor: undefined },
  { name: "Bar", alias: "alias", anchor: undefined },
  { name: "Baz", alias: undefined, anchor: "Section" },
  { name: "Qux", alias: "alt", anchor: "Sec" },
];
if (parsed.length !== expected.length) {
  fail(`extractWikiLinks count: expected ${expected.length}, got ${parsed.length}`);
} else {
  for (let i = 0; i < expected.length; i++) {
    const p = parsed[i];
    const e = expected[i];
    if (p.name !== e.name || p.alias !== e.alias || p.anchor !== e.anchor) {
      fail(`extractWikiLinks[${i}] mismatch: got ${JSON.stringify(p)}, expected ${JSON.stringify(e)}`);
    }
  }
  log(`extract sanity: 4/4 forms parsed (plain, alias, anchor, anchor+alias)`);
}

// 2. checkDirectory on the real data/ if present.
if (!existsSync(dataDir)) {
  log(`data dir missing (${dataDir}) — nothing to scan; that is normal in a fresh template clone`);
  if (failed) process.exit(1);
  log("ALL CHECKS PASSED");
  process.exit(0);
}

log(`scanning: ${dataDir}`);
const result = await checkDirectory(dataDir);
log(`files scanned: ${result.filesScanned}`);
log(`total wiki links: ${result.totalLinks}`);
if (result.totalLinks === 0) {
  log("no wiki links found — nothing more to report");
  if (failed) process.exit(1);
  log("ALL CHECKS PASSED");
  process.exit(0);
}

const resolvedPct = ((result.resolved / result.totalLinks) * 100).toFixed(1);
const brokenPct = ((result.broken.length / result.totalLinks) * 100).toFixed(1);
const ambigPct = ((result.ambiguous.length / result.totalLinks) * 100).toFixed(1);

log(`resolved: ${result.resolved} (${resolvedPct}%)`);
log(`broken:   ${result.broken.length} (${brokenPct}%)`);
log(`ambiguous: ${result.ambiguous.length} (${ambigPct}%)`);

if (result.broken.length > 0) {
  const top = topBrokenTargets(result.broken, 15);
  log("top broken targets:");
  for (const { name, count } of top) {
    log(`  ${String(count).padStart(4)}  ${name}`);
  }
}

if (result.ambiguous.length > 0) {
  const top = topBrokenTargets(result.ambiguous, 10);
  log("top ambiguous targets:");
  for (const { name, count } of top) {
    log(`  ${String(count).padStart(4)}  ${name}`);
  }
}

if (failed) {
  process.exit(1);
} else {
  log("ALL CHECKS PASSED");
}
