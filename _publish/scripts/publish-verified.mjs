// The preferred release path: publish the EXACT tarball that verify-tarball.mjs
// clean-installed and smoke-ran — zero repack window between verification and
// upload (Codex round-1 must-fix: `npm publish` on a folder re-packs after
// prepublishOnly, so a folder publish can never fully bind the uploaded bytes).
//
// Usage (from _publish/):   npm run release
//
// Publishing a .tgz runs NO lifecycle scripts, so this wrapper runs the same
// gates the prepublishOnly chain would, explicitly, in order:
//   require-changelog → require-docs-current → require-dashboard-docs-current
//   → require-release-verification
//   → scan-leaks → (stamp + tarball byte check) → npm publish <tgz>

import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runNpm } from "./npm-exec.mjs";

const publishRoot = fileURLToPath(new URL("..", import.meta.url));
const scriptsDir = fileURLToPath(new URL(".", import.meta.url));
const version = JSON.parse(readFileSync(join(publishRoot, "package.json"), "utf8")).version;
const stampPath = join(publishRoot, ".tarball-verified");

const abort = (why) => {
  console.error(`\n[publish-verified] ABORTED: ${why}`);
  process.exit(1);
};

// 1) The same gates a folder publish would run — explicit, because a tarball
//    publish triggers no lifecycle scripts.
for (const gate of ["require-changelog.mjs", "require-docs-current.mjs", "require-dashboard-docs-current.mjs", "require-release-verification.mjs", "scan-leaks.mjs"]) {
  const r = spawnSync(process.execPath, [join(scriptsDir, gate)], { cwd: publishRoot, stdio: "inherit" });
  if (r.status !== 0) abort(`gate ${gate} refused (exit ${r.status})`);
}

// 2) The verified-tarball stamp, and the tarball itself, byte-checked.
if (!existsSync(stampPath)) abort("no .tarball-verified stamp — run: node scripts/verify-tarball.mjs");
let stamp;
try {
  stamp = JSON.parse(readFileSync(stampPath, "utf8"));
} catch {
  abort("stamp unreadable — re-run verify-tarball.mjs");
}
if (stamp.schema !== "vortex-tarball-verification/1") abort("unknown stamp schema — re-run verify-tarball.mjs");
if (stamp.version !== version) abort(`stamp is for ${stamp.version}, package.json says ${version} — re-run verify-tarball.mjs`);
if (typeof stamp.tgzName !== "string" || !/^[A-Za-z0-9@._-]+\.tgz$/.test(stamp.tgzName)) {
  abort("stamp carries no valid tgz filename — re-run verify-tarball.mjs");
}
const tgzPath = join(publishRoot, stamp.tgzName);
if (!existsSync(tgzPath)) abort(`verified tarball ${stamp.tgzName} not found — re-run verify-tarball.mjs`);
const sha = createHash("sha256").update(readFileSync(tgzPath)).digest("hex");
if (sha !== stamp.tarballSha256) abort("tarball bytes differ from the verified stamp — re-run verify-tarball.mjs");

console.log(`[publish-verified] all gates green — publishing the verified bytes: ${stamp.tgzName} (sha256 ${sha.slice(0, 16)}…)`);
for (const c of stamp.checks ?? []) console.log(`[publish-verified]   ✓ ${c}`);

// 3) Publish the tarball itself (npm via the shared no-shell helper). Note:
//    scan-leaks also ran inside verify-tarball.mjs immediately before packing,
//    so the byte-checked tgz IS the leak-scanned content; the tree-based run
//    above is a belt on top of that.
const pub = runNpm(["publish", tgzPath], { cwd: publishRoot, stdio: "inherit", encoding: undefined });
if (pub.status !== 0) abort(`npm publish exited ${pub.status}`);
console.log(`[publish-verified] published ${version} — confirm with: npm view @vortex-os/base version`);
