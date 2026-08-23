/**
 * Privacy classification for extracted records (0.4.0).
 *
 * Why this exists: the cross-vendor egress gate only ever sees a triple plus a short quote,
 * never the record's frontmatter — so unless the source's privacy travels WITH the object,
 * "never send personal records" is a promise nothing enforces. Storing it on the object (the
 * single source of truth) lets the gate resolve any triple back to a verdict.
 *
 * The classification deliberately separates two different unknowns, because collapsing them
 * would either leak or block everything (measured on the maintainer instance 2026-08-23):
 *
 *   * an UNRECOGNISED value (`private`, `confidential`, a typo) → treated as PRIVATE.
 *     Fail-closed: the author clearly meant to say something about privacy and we could not
 *     read it. One real `privacy: private` exists in the corpus and lands here correctly.
 *   * an ABSENT field → the SOURCE ROOT's declared default. Fail-closed here would block the
 *     whole failure ledger (227 of 227 entries carry no privacy field) and with it the
 *     cross-model verification that ledger benefits from most. A per-root default is an
 *     explicit, auditable decision instead of a guess.
 */

/** How a record may leave the host. `private` never does. */
export type PrivacyClass = "public" | "internal" | "private";

/** Frontmatter values understood verbatim. Anything else present is treated as private. */
const KNOWN: Readonly<Record<string, PrivacyClass>> = {
  public: "public",
  internal: "internal",
  work: "internal",
  personal: "private",
  home: "private",
};

/**
 * Default for a record whose frontmatter says nothing. Keyed by the extraction category, so
 * adding a source root forces a deliberate choice rather than inheriting a permissive one.
 */
export const CATEGORY_PRIVACY_DEFAULT: Readonly<Record<string, PrivacyClass>> = {
  // The agent's own mistakes and the rules/procedures written for it: no third-party data.
  failure: "internal",
  decision: "internal",
  memory: "internal",
  runbook: "internal",
  ontos: "internal",
  // New roots (0.4.0). A worklog narrates whatever the day contained — health, family,
  // client names — so it defaults to private even though most entries are mundane.
  worklog: "private",
  "personal-record": "private",
  project: "internal",
  reference: "internal",
  report: "internal",
};

/** Raw frontmatter privacy value → class, or null when the field is absent/blank. */
export function classifyPrivacyValue(raw: unknown): PrivacyClass | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (!v) return null;
  return KNOWN[v] ?? "private"; // present but unrecognised ⇒ fail closed
}

/** The class to store on every object extracted from this record. */
export function privacyForRecord(
  frontmatter: Readonly<Record<string, unknown>> | undefined,
  category: string,
): PrivacyClass {
  const explicit = classifyPrivacyValue(frontmatter?.privacy);
  if (explicit) return explicit;
  return CATEGORY_PRIVACY_DEFAULT[category] ?? "private";
}

/** May a record of this class be sent to a second vendor at all? */
export function mayEgress(cls: PrivacyClass | null | undefined): boolean {
  return cls === "public" || cls === "internal";
}
