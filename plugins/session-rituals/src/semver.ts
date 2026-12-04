// Minimal semver comparison shared by the session-start update check and the
// status bar. Kept in its own dependency-free module so the status bar (which
// renders on every repaint) never loads the heavier update-check module.

// Whole-string semver match (the SOLE validator): optional leading `v`,
// exactly three numeric core fields, an optional WELL-FORMED prerelease
// (dot-separated non-empty `[0-9A-Za-z-]` identifiers), an optional well-formed
// `+build` tag — and nothing else. Surrounding whitespace, a 4th field, junk
// (`1e1`, `0x10`, `1.2.3junk`), or a malformed/empty prerelease (`1.0.0-`,
// `1.0.0-@@`), and numeric parts with a leading zero (`01.2.3`, `1.2.3-01`, invalid
// per SemVer §2/§9) all fail to match → null, so an unparseable value is never
// compared as a version.
const SEMVER_FULL =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function parseCore(v: string): { nums: [number, number, number]; pre: boolean } | null {
  if (typeof v !== "string") return null;
  const m = SEMVER_FULL.exec(v);
  if (!m) return null;
  const nums: [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (nums.some((n) => !Number.isSafeInteger(n))) return null; // reject absurdly long cores
  return { nums, pre: m[4] !== undefined };
}

/**
 * Compare two versions: -1 (a<b), 0 (a==b), 1 (a>b), or null if either is
 * unparseable. Numeric core left-to-right; on an equal core a RELEASE outranks
 * a PRERELEASE of the same core. We deliberately do NOT implement full SemVer
 * §11 prerelease-vs-prerelease ordering — two prereleases of the same core
 * compare EQUAL here. That is fine because the surfacing policy
 * ({@link isStableUpdate}) only ever offers a STABLE `latest`, so a
 * prerelease→prerelease "upgrade" is never surfaced regardless; the §11
 * tag-ordering is the most bug-prone part, so omitting it removes risk.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseCore(a);
  const pb = parseCore(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i]! !== pb.nums[i]!) return pa.nums[i]! > pb.nums[i]! ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  return pa.pre ? -1 : 1; // same core: release (no prerelease) is newer
}

/** True only when `latest` is a strictly-greater version than `installed`. Null-safe → false. */
export function isNewer(latest: string | null, installed: string | null): boolean {
  if (!latest || !installed) return false;
  return compareSemver(latest, installed) === 1;
}

/**
 * The SURFACING policy: only offer a STABLE newer release. A prerelease
 * `latest` (e.g. `2.0.0-beta.1`) is never surfaced — VortEX never nudges users
 * onto a beta — even when its core is higher. Upgrading FROM a prerelease TO a
 * stable release of the same-or-higher core IS surfaced (because `latest` is
 * then stable). Null/unparseable → false. This is what `checkBaseUpdate` uses
 * to decide `newer`.
 */
export function isStableUpdate(latest: string | null, installed: string | null): boolean {
  if (!latest || !installed) return false;
  const p = parseCore(latest);
  if (!p || p.pre) return false; // unparseable or prerelease latest → don't surface
  return compareSemver(latest, installed) === 1;
}
