/**
 * Trust tiering — the safety core (2026-06-18 decision, refined this session).
 * Pure: takes a `hasDeterministic` predicate instead of the store, so the rule is
 * unit-testable in isolation. The actual cross-model (Codex) / self re-check is
 * agent-mediated and arrives as a verdict on each RawProposal.
 *
 *   deterministic core already has the same triple  -> HIGH (corroborated)
 *   genuinely new + a DIFFERENT model agreed         -> MEDIUM
 *   genuinely new + same model self-recheck agreed   -> LOW
 *   verifier disagreed                               -> rejected
 *
 * HIGH is EXACT canonical-triple equality with a deterministic relation — never
 * "a wikilink/prose suggests it". A HIGH (corroborated) proposal does NOT modify
 * the deterministic row in `relations`; it is recorded only as a proposal.
 */

import { TRUST_RANK } from "./types.js";
import type { RawProposal, RelationProposal, ValidatedProposal } from "./types.js";

export function tierProposal(
  v: ValidatedProposal,
  raw: Pick<RawProposal, "verifier" | "agreed">,
  hasDeterministic: (relId: string) => boolean,
  opts?: { readonly sourceRecordHash?: string | null; readonly proposedAt?: string | null },
): { ok: true; value: RelationProposal } | { ok: false; reason: "verifier-disagreed" } {
  const base = {
    ...v,
    sourceRecordHash: opts?.sourceRecordHash ?? null,
    proposedAt: opts?.proposedAt ?? null,
    confirmed: null,
  };

  // A verifier-disagreed proposal is rejected FIRST — even if a deterministic
  // triple matches. If the relation is genuinely deterministic it is already in the
  // trusted graph; recording a doubted proposal as "HIGH corroborated" would only
  // muddy provenance and contradict the "disagreed → rejected" rule (Codex round 2).
  if (!raw.agreed) return { ok: false, reason: "verifier-disagreed" };
  if (hasDeterministic(v.relId)) {
    return { ok: true, value: { ...base, trust: "high", trustRank: TRUST_RANK.high, verifiedBy: "deterministic" } };
  }
  if (raw.verifier === "cross-model") {
    return { ok: true, value: { ...base, trust: "medium", trustRank: TRUST_RANK.medium, verifiedBy: "cross-model" } };
  }
  return { ok: true, value: { ...base, trust: "low", trustRank: TRUST_RANK.low, verifiedBy: "self" } };
}
