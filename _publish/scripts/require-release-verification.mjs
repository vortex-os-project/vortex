// Release gate: refuse to publish a version whose host-killed runtime paths
// (session hooks, exit-time finalize, statusline children) have not been
// verified on a REAL host. Three shipped regressions (0.14.0 statusline,
// 0.14.2 finalizer, 0.14.4 cross-machine overclaim) all passed review and
// broke only in the field — so the gate is mechanical, not a checklist item:
// `npm publish` fails here unless a stamp file names EXACTLY this version.
//
// The stamp is deliberately NOT committed (gitignored) and version-exact, so
// every release requires a fresh act of verification:
//
//   1. run the real-host checks for the paths this release touches
//      (e.g. a `claude -p` run + an interactive exit in a live instance;
//      watch the archive commit/push land);
//   2. then, from _publish/:  node -e "require('fs').writeFileSync('.release-verified', require('./package.json').version)"
//
// Bumping the version after stamping invalidates the stamp — re-verify.

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
const stampPath = fileURLToPath(new URL("../.release-verified", import.meta.url));
const version = JSON.parse(readFileSync(pkgPath, "utf8")).version;

const refuse = (why) => {
  console.error(
    `\n[release-gate] REFUSING to publish ${version}: ${why}\n` +
      `[release-gate] Verify the host-killed runtime paths on a real host first\n` +
      `[release-gate] (session hooks / exit finalize / statusline — whatever this release touches),\n` +
      `[release-gate] then stamp it from _publish/:\n` +
      `[release-gate]   node -e "require('fs').writeFileSync('.release-verified', require('./package.json').version)"\n`,
  );
  process.exit(1);
};

if (!existsSync(stampPath)) refuse("no .release-verified stamp for this version");
const stamped = readFileSync(stampPath, "utf8").trim();
if (stamped !== version) refuse(`stamp says "${stamped}" but package.json says "${version}"`);
console.log(`[release-gate] real-host verification stamp OK (${version})`);
