# @vortex-os/ontos

A lightweight **ontology of your operational world** — objects, typed relations,
and multi-hop traversal — built from your VortEX records, layered on
`@vortex-os/base`. It is a distinct add-on from `@vortex-os/memory-extended`:
memory-extended *recalls* what was said; ontos *models* what is and how it
connects, and acts on recurring situations.

> Sibling add-ons, one line: **remember** (`memory-extended`) · **perceive**
> (`computer-use`) · **model** (`ontos`).

## Status — Phase 1 (0.1.0)

Phase 1 is **text-first**: the ontology is built only from existing markdown
records (the failure ledger, decision-log, memories, `[[wikilinks]]`), with **no
screen perception and no background daemon** (those are Phase 2, only if Phase 1
proves its value). Storage is **sqlite** (better-sqlite3) with recursive-CTE
traversal — no graph DB (TypeDB/Neo4j) and no formal OWL/RDF reasoner.

Implemented and verified (typecheck/build/verify 15/15; confirmed on a real
instance — e.g. `literal-control-bytes` → 6 occurrences, guard fires):

- **`sqlite/OntosStore`** — schema; idempotent object/relation upsert
  (relId = `sha256(source⏎relation⏎target)`); alias-based identity resolution;
  hop-capped (≤ 3) cycle-guarded recursive-CTE traversal; recurrence count;
  `clear()` + a transaction wrapper for a true rebuild.
- **`extract/`** — the deterministic extractor (Phase 1 §4): failure ledger →
  recurring-failure subgraph (`recurs-as` occurrence→class, `covered-by` →rule);
  decision-log → `decision:` objects (+ wikilink candidates); memory → `rule:`
  objects. LLM enrichment is a documented `TODO`.
- **`actions/`** — `recurringFailureGuard` (the §5A fast-proof) and `why`
  (§5B decision archaeology, evidence-first ≤ 3 hops).
- **`scripts/rebuild-ontos.mjs`** — read-only walk of `data/_failures`,
  `data/decision-log`, `data/_memory` → extract → true-rebuild the index.

**Deferred** (Phase 1 follow-ups): frontmatter `ontos:` writeback, LLM
enrichment, confirmation UX, identity embedding-candidates (optional reuse of
`@vortex-os/memory-extended`'s embedder when present), and the `vortex ontos`
CLI / session-start trigger wiring.

Design: the concept and Phase 1 build spec live in the maintainer's VortEX
instance (Codex-reviewed, 2 rounds).

## Develop

```
npm run typecheck --workspace=@vortex-os/ontos
npm run build     --workspace=@vortex-os/ontos
npm run verify    --workspace=@vortex-os/ontos
```
