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
//   2. then, from _publish/, record WHAT you verified (the machine is
//      recorded automatically; repeat per machine to accumulate coverage):
//        node scripts/stamp-release.mjs "<what you actually checked>" [...]
//
// Bumping the version after stamping invalidates the stamp — re-verify.
//
// At publish time the gate PRINTS the verification scope (which machine(s),
// when, which checks), so "verified on one machine only" is a conscious,
// visible claim — not an assumption. The stamp stays self-reported by design;
// what this gate guarantees is that the claim is explicit and scoped.

import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";

const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
const stampPath = fileURLToPath(new URL("../.release-verified", import.meta.url));
const version = JSON.parse(readFileSync(pkgPath, "utf8")).version;

const refuse = (why) => {
  console.error(
    `\n[release-gate] REFUSING to publish ${version}: ${why}\n` +
      `[release-gate] Verify the host-killed runtime paths on a real host first\n` +
      `[release-gate] (session hooks / exit finalize / statusline — whatever this release touches),\n` +
      `[release-gate] then stamp it from _publish/ with what you actually checked:\n` +
      `[release-gate]   node scripts/stamp-release.mjs "<check description>" [...]\n`,
  );
  process.exit(1);
};

if (!existsSync(stampPath)) refuse("no .release-verified stamp for this version");

let stamp;
try {
  stamp = JSON.parse(readFileSync(stampPath, "utf8"));
} catch {
  refuse(
    "the stamp is not JSON (a legacy bare-version stamp, or corrupt) — re-stamp with stamp-release.mjs",
  );
}
if (typeof stamp !== "object" || stamp === null || Array.isArray(stamp)) {
  refuse("the stamp is not a verification object — re-stamp with stamp-release.mjs");
}
if (stamp.schema !== "vortex-release-verification/1") {
  refuse(`unknown stamp schema "${stamp.schema}" — re-stamp with stamp-release.mjs`);
}
if (stamp.version !== version) {
  refuse(`stamp says "${stamp.version}" but package.json says "${version}"`);
}
// Strict: EVERY record must be well-formed, not just one — a stamp that is
// half junk is not a verification claim, it is a sign something tampered or
// drifted, and the only safe answer is a fresh stamp.
const verifications = Array.isArray(stamp.verifications) ? stamp.verifications : [];
const wellFormed = (v) =>
  v &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  typeof v.host === "string" &&
  v.host.trim() !== "" &&
  (v.platform === undefined || typeof v.platform === "string") &&
  (v.node === undefined || typeof v.node === "string") &&
  typeof v.at === "string" &&
  !Number.isNaN(Date.parse(v.at)) &&
  Array.isArray(v.checks) &&
  v.checks.length > 0 &&
  v.checks.every((c) => typeof c === "string" && c.trim() !== "");
if (verifications.length === 0 || !verifications.every(wellFormed)) {
  refuse("the stamp carries a missing or malformed verification record — re-stamp with stamp-release.mjs");
}
const valid = verifications;

console.log(`[release-gate] real-host verification stamp OK (${version})`);
console.log(`[release-gate] verification scope — read it and mean it:`);
for (const v of valid) {
  console.log(`[release-gate]   on ${v.host}${v.platform ? ` (${v.platform})` : ""} at ${v.at}:`);
  for (const c of v.checks) console.log(`[release-gate]     ✓ ${c}`);
}
const hosts = [...new Set(valid.map((v) => v.host))];
if (!hosts.includes(hostname())) {
  console.log(
    `[release-gate] ⚠️  publishing from "${hostname()}" but the verification ran on ${hosts.join(", ")} —\n` +
      `[release-gate] ⚠️  make sure that coverage really speaks for what this release touches.`,
  );
}
if (hosts.length === 1) {
  console.log(
    `[release-gate] note: verified on ONE machine (${hosts[0]}). If this release touches cross-machine paths, verify on the other machine too (stamp-release.mjs appends).`,
  );
}
