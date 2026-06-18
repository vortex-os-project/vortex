import type { OntosStore } from "../sqlite/index.js";
import type { RelationType, WalkStep } from "../types.js";
import type { Trust } from "../enrich/types.js";

/**
 * §5B — decision archaeology. Walks the reasoning relations (supersedes /
 * contradicts / causes) from an object, returning short, evidence-first chains
 * capped at ≤ 3 hops (cycle-guarded by the store).
 *
 * TODO(phase1): shape the raw walk into chains with the backing evidence
 * snippets (the store already carries `evidence` on each relation).
 */
export function why(store: OntosStore, objectId: string, maxHops = 3): WalkStep[] {
  return store.traverse(objectId, {
    maxHops,
    rels: ["supersedes", "contradicts", "causes"],
  });
}

/**
 * A "possible (unverified)" connection touching an object — an LLM proposal that
 * is NOT in the trusted graph. SEPARATE from `why()`/the guard on purpose: those
 * read only confirmed relations, so this never silently colours an action. The
 * agent fetches hints alongside a firm answer and may weave the strongest in,
 * hedged ("a possible link, not confirmed — treat it as real?").
 *
 * Demand-driven usage (the asking heuristic lives in the agent, not here): only
 * surface a hint when it would change the answer the user is already getting;
 * skip HIGH/already-corroborated noise; respect a re-ask cooldown via `askedAt`
 * (and stamp `store.markAsked` when you do ask); on "yes" call
 * `store.confirmProposal`, on "no" `store.rejectProposal`; a non-answer leaves it
 * as a hint (safe default). Highest trust first.
 */
export interface ProposalHint {
  readonly relId: string;
  readonly rel: RelationType;
  readonly sourceId: string;
  readonly targetId: string;
  readonly trust: Trust;
  readonly confidence: number;
  readonly evidencePath: string;
  /** ISO date last surfaced as a question (null = never) — for the agent's cooldown. */
  readonly askedAt: string | null;
}

export function proposalHints(store: OntosStore, objectId: string): ProposalHint[] {
  return store.proposalsFor(objectId).map((p) => ({
    relId: p.relId,
    rel: p.rel,
    sourceId: p.sourceId,
    targetId: p.targetId,
    trust: p.trust,
    confidence: p.confidence,
    evidencePath: p.evidencePath,
    askedAt: p.askedAt ?? null,
  }));
}

export interface GuardHit {
  readonly failureId: string;
  readonly recurrence: number;
}

/**
 * §5A — recurring-failure guard. Given a situation already resolved to a failure
 * object id (the §6 trigger surface does that resolution), report whether it
 * recurs at/over the threshold, so the caller can surface the covering rule /
 * guard.
 *
 * TODO(phase1): join `covered-by` (→Rule) and `resolved-by` (→Action/Guard) to
 * return the remedy alongside the recurrence signal.
 */
export function recurringFailureGuard(
  store: OntosStore,
  failureId: string,
  threshold = 2,
): GuardHit | null {
  // Recurrence is counted on the canonical CLASS id. Resolve an occurrence to
  // its class STRUCTURALLY — follow its recurs-as edge — rather than by string
  // surgery on "@" (a recurrence_key could itself contain "@"). A class id has
  // no outgoing recurs-as edge, so it resolves to itself.
  const viaEdge = store.neighbors(failureId, ["recurs-as"]).find((r) => r.sourceId === failureId);
  const classId = viaEdge ? viaEdge.targetId : failureId;
  const recurrence = store.recurrenceCount(classId);
  return recurrence >= threshold ? { failureId: classId, recurrence } : null;
}
