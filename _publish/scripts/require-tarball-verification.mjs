// Publish gate (backstop): refuse a plain `npm publish` unless the tree that
// is about to be packed is byte-identical to a tarball that was clean-installed
// and smoke-run (see verify-tarball.mjs).
//
// The PREFERRED release path is `npm run release` (publish-verified.mjs),
// which uploads the verified .tgz itself — that path has no repack window at
// all. This gate protects the habitual `npm publish` route: positioned AFTER
// `npm run build` in prepublishOnly, it re-packs (dry-run) and compares pack
// integrity against the stamp, and refuses if any lifecycle script exists
// that could mutate the tree AFTER this gate runs (npm runs prepack/prepare
// later, at pack time). npm normalizes tarball mtimes, so identical content
// ⇒ identical integrity; the tsup build is content-deterministic (verified:
// repeated builds reproduce the same chunk hashes).
//
// The stamp and kept tarball can never leak into the artifact: package.json
// `files` is a whitelist (dist/bin/templates/README/LICENSE).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runNpm } from "./npm-exec.mjs";

const publishRoot = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(publishRoot, "package.json"), "utf8"));
const version = pkg.version;
const stampPath = join(publishRoot, ".tarball-verified");

const refuse = (why) => {
  console.error(
    `\n[tarball-gate] REFUSING to publish ${version}: ${why}\n` +
      `[tarball-gate] Verify the real artifact first — from _publish/ run:\n` +
      `[tarball-gate]   node scripts/verify-tarball.mjs\n` +
      `[tarball-gate] (builds, packs, clean-installs and smoke-runs the tarball, then stamps it)\n` +
      `[tarball-gate] Preferred release path: npm run release  (publishes the verified tgz itself)\n`,
  );
  process.exit(1);
};

// Default-deny the folder-publish route outright (Codex round-2): a folder
// publish re-packs AFTER every gate, so even an integrity-matched tree keeps
// a repack window. `npm run release` uploads the verified bytes with no
// window at all. The env override exists for a conscious, explicit exception.
if (process.env.VORTEX_ALLOW_FOLDER_PUBLISH !== "1") {
  refuse(
    "folder publishes re-pack after the gates (a repack window the verified-tgz path does not have) — " +
      "release with `npm run release`, or set VORTEX_ALLOW_FOLDER_PUBLISH=1 to force this route",
  );
}

// A lifecycle script that runs AFTER this gate (prepack/prepare/postpack)
// could mutate the tree npm then packs — the exact hole this gate closes.
for (const s of ["prepack", "prepare", "postpack"]) {
  if (pkg.scripts && Object.prototype.hasOwnProperty.call(pkg.scripts, s)) {
    refuse(`package.json defines a \`${s}\` script — it would run after this gate and could change the packed bytes; remove it or release via \`npm run release\``);
  }
}

if (!existsSync(stampPath)) refuse("no .tarball-verified stamp");

let stamp;
try {
  stamp = JSON.parse(readFileSync(stampPath, "utf8"));
} catch {
  refuse("the stamp is not JSON — re-run verify-tarball.mjs");
}
if (typeof stamp !== "object" || stamp === null || Array.isArray(stamp)) {
  refuse("the stamp is not a verification object — re-run verify-tarball.mjs");
}
if (stamp.schema !== "vortex-tarball-verification/1") {
  refuse(`unknown stamp schema "${stamp.schema}" — re-run verify-tarball.mjs`);
}
if (stamp.version !== version) {
  refuse(`stamp says "${stamp.version}" but package.json says "${version}"`);
}
if (typeof stamp.tarballSha256 !== "string" || !/^[0-9a-f]{64}$/.test(stamp.tarballSha256)) {
  refuse("the stamp carries no valid tarball hash — re-run verify-tarball.mjs");
}
if (typeof stamp.integrity !== "string" || stamp.integrity.length === 0) {
  refuse("the stamp carries no pack integrity — re-run verify-tarball.mjs");
}
if (!Array.isArray(stamp.checks) || stamp.checks.length === 0 || !stamp.checks.every((c) => typeof c === "string" && c.trim() !== "")) {
  refuse("the stamp carries no smoke-check records — re-run verify-tarball.mjs");
}

// Re-pack the tree as it stands NOW (post-build) and require byte-identity
// with what was verified (npm via the shared no-shell helper).
const dry = runNpm(["pack", "--dry-run", "--json"], { cwd: publishRoot });
if (!dry || dry.status !== 0) refuse(`could not dry-run \`npm pack\` (${dry?.status})\n${dry?.stderr ?? ""}`);
let dryInfo;
try {
  const arr = JSON.parse(dry.stdout);
  dryInfo = Array.isArray(arr) ? arr[0] : null;
} catch {
  dryInfo = null;
}
if (!dryInfo || typeof dryInfo.integrity !== "string") {
  refuse("`npm pack --dry-run --json` output missing integrity — cannot compare the artifact");
}
if (dryInfo.integrity !== stamp.integrity) {
  refuse(
    "the tree changed since the tarball was verified (pack integrity differs) — " +
      "whatever you edited is UNVERIFIED; re-run verify-tarball.mjs",
  );
}

console.log(`[tarball-gate] verified-artifact identity OK (${version}) — the tree packs to the exact bytes that were smoke-run`);
console.log(`[tarball-gate]   verified on ${stamp.host}${stamp.platform ? ` (${stamp.platform})` : ""} at ${stamp.at}, node ${stamp.node ?? "?"}`);
for (const c of stamp.checks) console.log(`[tarball-gate]   ✓ ${c}`);
