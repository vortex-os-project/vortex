// Release gate: refuse to publish unless README.md carries a docs-version stamp
// matching THIS package version. Born from a real recurring miss — 0.3.0 shipped
// with a README still saying "Phase 1 (0.2.0) / beta / cross-model not wired",
// because the version was bumped but the README was never touched. Judging
// free-text prose "fresh" is brittle (legitimate prose mentions the beta history);
// a stamp is unambiguous and FORCES a deliberate README edit per release — you
// cannot bump the stamp without opening the README, which is where the content
// gets fixed. Mechanical, not a checklist item.
//
// Contract: README.md must contain, anywhere, the exact line/marker:
//   <!-- docs-version: <version> -->
// for the version in package.json. Mismatch or absence → the publish fails.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8"));
const { name, version } = pkg;
const readmePath = join(process.cwd(), "README.md");

const fail = (why) => {
  console.error(
    `\n[docs-gate] REFUSING to publish ${name}@${version}: ${why}\n` +
      `[docs-gate] Update README.md for this release, then set its stamp to:\n` +
      `[docs-gate]   <!-- docs-version: ${version} -->\n` +
      `[docs-gate] The stamp can't be bumped without opening the README — that's the point (2026-06-21).\n`,
  );
  process.exit(1);
};

if (!existsSync(readmePath)) fail("no README.md in the package");
const readme = readFileSync(readmePath, "utf8");
const stamp = new RegExp(`<!--\\s*docs-version:\\s*${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*-->`);
if (!stamp.test(readme)) fail(`README.md has no \`<!-- docs-version: ${version} -->\` stamp`);

console.log(`[docs-gate] README docs-version stamp matches ${name}@${version}.`);
