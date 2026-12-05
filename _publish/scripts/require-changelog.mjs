// Release gate: refuse to publish a version that has no CHANGELOG.md entry.
// Born from a real recurring miss — 7 publishes in one day (base 0.18.6-0.18.9 +
// ontos beta.1-beta.2) all shipped without a changelog entry, leaving the
// authoritative changelog behind npm. So it's mechanical, not a checklist item:
// `npm publish` fails here unless CHANGELOG.md has a heading for THIS exact
// (package, version). Wired into prepublishOnly alongside the release-verification
// and leak-scan gates.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8"));
const { name, version } = pkg;

// Walk up from the package dir to the repo root to find CHANGELOG.md.
// The repository-root CHANGELOG.md is the source of truth. `_publish/CHANGELOG.md` is a
// build-time COPY (prepare-assets) and can be stale before the next build, so a root found
// further up (a folder that holds `.git`) wins over a nearer copy; the nearest file is only
// the fallback outside a git checkout.
let dir = process.cwd();
let changelogPath = null;
let nearest = null;
for (let i = 0; i < 8; i++) {
  const p = join(dir, "CHANGELOG.md");
  if (existsSync(p)) {
    nearest ??= p;
    if (existsSync(join(dir, ".git"))) {
      changelogPath = p;
      break;
    }
  }
  const parent = dirname(dir);
  if (parent === dir) break;
  dir = parent;
}
changelogPath ??= nearest;

const fail = (why) => {
  console.error(
    `\n[changelog-gate] REFUSING to publish ${name}@${version}: ${why}\n` +
      `[changelog-gate] Add a heading containing "[${name} ${version}]" to CHANGELOG.md first.\n` +
      `[changelog-gate] Every release records what changed — no silent publishes (2026-06-20).\n`,
  );
  process.exit(1);
};

if (!changelogPath) fail(`no CHANGELOG.md found above ${process.cwd()}`);

const needle = `[${name} ${version}]`;
if (!readFileSync(changelogPath, "utf8").includes(needle)) fail("no CHANGELOG.md entry for this version");

console.log(`[changelog-gate] CHANGELOG entry for ${name}@${version} present.`);
