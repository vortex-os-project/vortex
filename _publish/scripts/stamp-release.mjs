// Stamp the current _publish/package.json version as real-host VERIFIED, for
// the release gate (require-release-verification.mjs) to check at `npm publish`.
//
// The stamp must say WHAT was verified and WHERE — a bare "trust me" stamp is
// exactly the self-report that let a one-machine verification ship as if it
// covered every machine (ledger: unverified-runtime-path-shipped, 3rd
// occurrence). So this script refuses to run without at least one check
// description, and records the machine/conditions on its own:
//
//   node scripts/stamp-release.mjs "claude -p run + interactive exit on live instance" \
//                                  "watched the archive commit+push land"
//
// Re-running for the SAME version appends another verification record (e.g.
// verify at home, then again at work — multi-host coverage accumulates).
// A version bump invalidates the stamp: the gate matches the version exactly,
// and this script starts a fresh stamp when the version changed.
//
// The stamp file (.release-verified) is deliberately gitignored and ephemeral:
// every release requires a fresh act of verification.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, platform, release, arch } from "node:os";
import { fileURLToPath } from "node:url";

const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
const stampPath = fileURLToPath(new URL("../.release-verified", import.meta.url));
const version = JSON.parse(readFileSync(pkgPath, "utf8")).version;

const checks = process.argv.slice(2).map((s) => s.trim()).filter(Boolean);
if (checks.length === 0) {
  console.error(
    "[stamp-release] REFUSING to stamp: no check description given.\n" +
      "[stamp-release] Say what you actually verified on this machine, e.g.:\n" +
      '[stamp-release]   node scripts/stamp-release.mjs "claude -p run + interactive exit on live instance" "archive push observed"\n',
  );
  process.exit(1);
}

const record = {
  host: hostname(),
  platform: `${platform()} ${release()} ${arch()}`,
  node: process.version,
  at: new Date().toISOString(),
  checks,
};

// Rebuild the stamp EXPLICITLY (no spread of the prior object): only the
// prior verification records are carried over, and only when the prior stamp
// is for this exact version — anything else (different version, legacy bare
// string, malformed, junk fields) starts fresh. The gate refuses stamps with
// unexpected shapes, so nothing unknown may survive here either.
let priorVerifications = [];
if (existsSync(stampPath)) {
  try {
    const prior = JSON.parse(readFileSync(stampPath, "utf8"));
    if (
      prior &&
      typeof prior === "object" &&
      prior.version === version &&
      Array.isArray(prior.verifications)
    ) {
      priorVerifications = prior.verifications;
    }
  } catch {
    // unreadable prior stamp → start fresh
  }
}
const stamp = {
  schema: "vortex-release-verification/1",
  version,
  verifications: [...priorVerifications, record],
};

writeFileSync(stampPath, JSON.stringify(stamp, null, 2) + "\n", "utf8");
console.log(
  `[stamp-release] stamped ${version} — verification #${stamp.verifications.length} on ${record.host} (${record.platform})`,
);
for (const c of checks) console.log(`[stamp-release]   ✓ ${c}`);
