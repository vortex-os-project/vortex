// Verify data-lint: seed a temp content dir with intentional rule violations,
// run lintDirectory with the 3 built-in rules, assert findings shape + counts.

import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  lintDirectory,
  memoryFrontmatter,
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

  // ── P2: non-markdown attachments as wiki-link targets ──────────────────
  // The index used to strip EVERY extension, so listing a non-md extension
  // was a no-op (`[[x.pdf]]` never matched the key `x`). It now keeps non-md
  // extensions (mirrors link-rewriter): `[[x.pdf]]` resolves, bare `[[x]]`
  // never silently matches an attachment. Files are created AFTER the first
  // lint above so they don't perturb its counts.
  const p2 = join(tmp, "p2");
  await mkdir(p2, { recursive: true });
  await writeFile(join(p2, "report.pdf"), "%PDF-1.4 not-real-pdf\n", "utf8");
  await writeFile(join(p2, "diagram.png"), "PNG-ish bytes\n", "utf8");
  await writeFile(
    join(p2, "doc.md"),
    "---\ntype: note\n---\n\nSee [[report.pdf]] and embed ![[diagram.png]].\n",
    "utf8",
  );
  await writeFile(
    join(p2, "bare.md"),
    "---\ntype: note\n---\n\nBare [[report]] must stay unresolved.\n",
    "utf8",
  );

  // Case 1: default (.md only) — attachment links are all unresolved
  // (report.pdf, diagram.png) plus the bare report = 3 findings. Proves the
  // problem the fix addresses.
  const p2Default = await lintDirectory({
    dir: p2,
    rules: [wikiLinkResolves({ searchRoot: p2 })],
  });
  const defWiki = p2Default.findings.filter((f) => f.rule === "wiki-link-resolves");
  if (defWiki.length !== 3) {
    fail(
      `P2 default(md-only): expected 3 unresolved (report.pdf, diagram.png, report), got ${defWiki.length}: ${JSON.stringify(defWiki.map((f) => f.message))}`,
    );
  } else {
    log(`P2 case1 OK — without extensions, attachment links stay unresolved (3 findings)`);
  }

  // Cases 2-4: with .pdf/.png listed — [[report.pdf]] resolves (case 2),
  // ![[diagram.png]] embed resolves (case 3), and bare [[report]] does NOT
  // resolve to report.pdf (case 4). So exactly 1 finding remains, and it is
  // the bare link.
  const p2Ext = await lintDirectory({
    dir: p2,
    rules: [wikiLinkResolves({ searchRoot: p2, extensions: [".md", ".pdf", ".png"] })],
  });
  const extWiki = p2Ext.findings.filter((f) => f.rule === "wiki-link-resolves");
  if (extWiki.length !== 1) {
    fail(
      `P2 with-extensions: expected exactly 1 unresolved (bare [[report]]), got ${extWiki.length}: ${JSON.stringify(extWiki.map((f) => f.message))}`,
    );
  } else if (!extWiki[0].message.includes("[[report]]")) {
    fail(`P2 with-extensions: remaining unresolved should be bare [[report]], got ${extWiki[0].message}`);
  } else {
    log(`P2 cases2-4 OK — [[report.pdf]] + ![[diagram.png]] resolve, bare [[report]] correctly unresolved`);
  }

  // ── memory-frontmatter: data/_memory entries need a top-level memory `type` ──
  // (not nested under `metadata`, not the generic `note`). Scoped to _memory/;
  // generated index files and _TEMPLATE skeletons are skipped.
  const memDir = join(tmp, "_memory");
  await mkdir(memDir, { recursive: true });
  await writeFile(join(memDir, "ok.md"), "---\nname: ok\ndescription: clean\ntype: feedback\nprivacy: internal\n---\n\nClean.\n", "utf8");
  await writeFile(join(memDir, "bad-note.md"), "---\nname: n\ndescription: d\ntype: note\nprivacy: internal\n---\n\nNote default leaked.\n", "utf8");
  await writeFile(join(memDir, "bad-metadata.md"), "---\nname: m\ndescription: d\nmetadata:\n  type: feedback\ntype: feedback\nprivacy: internal\n---\n\nType nested under metadata.\n", "utf8");
  await writeFile(join(memDir, "bad-both.md"), "---\nname: b\ndescription: d\nmetadata:\n  type: feedback\ntype: note\nprivacy: internal\n---\n\nBoth drift modes.\n", "utf8");
  await writeFile(join(memDir, "_INDEX.md"), "---\ntype: note\n---\n\nGenerated index — must be skipped.\n", "utf8");
  await writeFile(join(memDir, "_TEMPLATE.md"), "---\ntype: note\n---\n\nSkeleton — must be skipped.\n", "utf8");

  const memReport = await lintDirectory({ dir: memDir, rules: [memoryFrontmatter()] });
  const memFindings = memReport.findings.filter((f) => f.rule === "memory-frontmatter");
  // bad-note → 1 (note); bad-metadata → 1 (metadata.type); bad-both → 2; ok/_INDEX/_TEMPLATE → 0. Total 4.
  if (memFindings.length !== 4) {
    fail(`memory-frontmatter expected 4 findings (note + metadata + both×2), got ${memFindings.length}: ${JSON.stringify(memFindings.map((f) => f.message.slice(0, 40)))}`);
  } else if (memFindings.some((f) => /(_INDEX|_TEMPLATE|ok)\.md$/.test(f.file.replace(/\\/g, "/")))) {
    fail(`memory-frontmatter flagged a file it must skip (_INDEX/_TEMPLATE/clean): ${JSON.stringify(memFindings.map((f) => f.file))}`);
  } else {
    log(`memory-frontmatter OK (flags type:note + metadata.type; skips _INDEX/_TEMPLATE/clean) — 4 findings`);
  }

  // g) IGNORE_DIRS: node_modules / .git / .vortex / _indexes are never scanned (third-party deps,
  //    framework backups and generated files would otherwise flood the report with type-less files
  //    that are not the user's records).
  const igDir = join(tmp, "ignore-test");
  for (const sub of ["node_modules/dep", ".git/objects", ".vortex/backups/2026-01-01", "_indexes"]) {
    await mkdir(join(igDir, sub), { recursive: true });
    await writeFile(join(igDir, sub, "x.md"), "# no frontmatter — would be a require-frontmatter error if scanned\n", "utf8");
  }
  await writeFile(join(igDir, "real.md"), "---\ntype: note\n---\n\nThe only file that should be scanned.\n", "utf8");
  const igReport = await lintDirectory({ dir: igDir, rules: [requireFrontmatter({ required: ["type"] })] });
  const leaked = igReport.findings.filter((f) => /[\\/](node_modules|_indexes|\.git|\.vortex)[\\/]/.test(f.file));
  if (leaked.length > 0) {
    fail(`IGNORE_DIRS: scanned files under an ignored dir: ${JSON.stringify(leaked.map((f) => f.file))}`);
  } else if (igReport.filesScanned !== 1) {
    fail(`IGNORE_DIRS: expected to scan only real.md (1), scanned ${igReport.filesScanned}`);
  } else {
    log("IGNORE_DIRS OK (node_modules / .git / .vortex / _indexes skipped; only real.md scanned)");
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
