import type { Privacy } from "./types.js";

const ORDER: Record<Privacy, number> = {
  public: 0,
  internal: 1,
  personal: 2,
};

/**
 * Returns true if a document with `docPrivacy` is visible to a viewer authorized
 * at `viewerPrivacy`. Viewers see content at or below their own level.
 *
 * - `public`   viewer sees → public only
 * - `internal` viewer sees → public + internal
 * - `personal` viewer sees → all three
 */
export function isVisibleAt(docPrivacy: Privacy, viewerPrivacy: Privacy): boolean {
  return ORDER[docPrivacy] <= ORDER[viewerPrivacy];
}

/**
 * Returns the more-restrictive of two privacy levels.
 * Useful when combining content from multiple sources for sharing.
 */
export function maxPrivacy(a: Privacy, b: Privacy): Privacy {
  return ORDER[a] >= ORDER[b] ? a : b;
}

/**
 * Coerce an unknown value (e.g. user input or untyped frontmatter) into a
 * valid `Privacy`. Falls back to `internal` by default — the safest default
 * for unclassified content.
 */
export function normalizePrivacy(value: unknown, fallback: Privacy = "internal"): Privacy {
  if (value === "public" || value === "internal" || value === "personal") {
    return value;
  }
  return fallback;
}
