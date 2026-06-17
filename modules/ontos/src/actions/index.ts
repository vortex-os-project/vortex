import type { OntosStore } from "../sqlite/index.js";
import type { WalkStep } from "../types.js";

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
