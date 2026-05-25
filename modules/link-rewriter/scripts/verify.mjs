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
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  buildFileIndex,
  checkDirectory,
  extractWikiLinks,
  resolveLink,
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

// 2. path-aware resolution sanity in a temporary tree.
{
  const tmp = await mkdtemp(join(tmpdir(), "vortex-link-rewriter-"));
  try {
    await mkdir(join(tmp, "a", "b"), { recursive: true });
    await mkdir(join(tmp, "c"), { recursive: true });
    await writeFile(join(tmp, "a", "shared.md"), "# a/shared\n", "utf8");
    await writeFile(join(tmp, "c", "shared.md"), "# c/shared\n", "utf8");
    await writeFile(join(tmp, "a", "b", "leaf.md"), "# leaf\n", "utf8");

    const idx = await buildFileIndex(tmp);

    const bare = resolveLink("leaf", idx);
    if (bare.kind !== "unique") fail(`bare 'leaf' expected unique, got ${bare.kind}`);
    else log(`path-aware: bare 'leaf' → unique OK`);

    const ambig = resolveLink("shared", idx);
    if (ambig.kind !== "ambiguous" || ambig.candidates.length !== 2) {
      fail(`bare 'shared' expected ambiguous(2), got ${JSON.stringify(ambig)}`);
    } else {
      log(`path-aware: bare 'shared' → ambiguous(2) OK`);
    }

    const root = resolveLink("a/shared", idx);
    if (root.kind !== "unique") fail(`'a/shared' expected unique, got ${root.kind}`);
    else log(`path-aware: 'a/shared' → unique OK (root-relative)`);

    const sourcePath = join(tmp, "a", "b", "leaf.md");
    const rel = resolveLink("../shared", idx, { sourcePath });
    if (rel.kind !== "unique") fail(`'../shared' expected unique, got ${rel.kind}`);
    else log(`path-aware: '../shared' from a/b/leaf → unique OK (source-relative)`);

    const climb = resolveLink("../../../outside", idx, { sourcePath });
    if (climb.kind !== "not-found")
      fail(`climbing out expected not-found, got ${climb.kind}`);
    else log(`path-aware: climbing above root → not-found OK`);

    const dot = resolveLink("./shared", idx, {
      sourcePath: join(tmp, "a", "leaf.md"),
    });
    if (dot.kind !== "unique") fail(`'./shared' expected unique, got ${dot.kind}`);
    else log(`path-aware: './shared' from a/ → unique OK`);

    const mdExt = resolveLink("a/shared.md", idx);
    if (mdExt.kind !== "unique") fail(`'a/shared.md' (with .md) expected unique, got ${mdExt.kind}`);
    else log(`path-aware: trailing .md stripped OK`);

    // Case-insensitive fallback: index without flag should NOT match
    // mismatched-case paths; with flag, it should.
    const exactCase = resolveLink("A/Shared", idx);
    if (exactCase.kind !== "not-found")
      fail(`case-sensitive 'A/Shared' expected not-found, got ${exactCase.kind}`);
    else log(`path-aware: case-sensitive 'A/Shared' → not-found OK (no fallback flag)`);

    const ciIdx = await buildFileIndex(tmp, { caseInsensitive: true });
    const ciHit = resolveLink("A/Shared", ciIdx);
    if (ciHit.kind !== "unique")
      fail(`case-insensitive 'A/Shared' expected unique, got ${ciHit.kind}`);
    else log(`path-aware: case-insensitive 'A/Shared' → unique OK (fallback active)`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// 3. checkDirectory on the real data/ if present.
if (!existsSync(dataDir)) {
  log(`data dir missing (${dataDir}) — nothing to scan; that is normal in a fresh template clone`);
  if (failed) process.exit(1);
  log("ALL CHECKS PASSED");
  process.exit(0);
}

log(`scanning: ${dataDir} (caseInsensitive=true)`);
const result = await checkDirectory(dataDir, { caseInsensitive: true });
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
