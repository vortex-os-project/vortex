# @vortex-os/ontos

A lightweight **ontology of your operational world** — objects, typed relations,
and multi-hop traversal — built from your VortEX records, layered on
`@vortex-os/base`. It is a distinct add-on from `@vortex-os/memory-extended`:
memory-extended *recalls* what was said; ontos *models* what is and how it
connects, and acts on recurring situations.

> Sibling add-ons, one line: **remember** (`memory-extended`) · **perceive**
> (`computer-use`) · **model** (`ontos`).

## Status — Phase 1 skeleton

Phase 1 is **text-first**: the ontology is built only from existing markdown
records (decision-log, the failure ledger, memories, worklogs, `[[wikilinks]]`),
with **no screen perception and no background daemon** (those are Phase 2, only
if Phase 1 proves its value). Storage is **sqlite** (reusing better-sqlite3) with
recursive-CTE traversal — no graph DB (TypeDB/Neo4j) and no formal OWL/RDF
reasoner at this scale.

What is implemented in the skeleton:

- `sqlite/` — `OntosStore`: schema, idempotent object/relation upsert
  (relId = `hash(source|relation|target)`), alias-based identity resolution,
  hop-capped (≤ 3) cycle-guarded multi-hop traversal, recurrence count.
- `types.ts` — the 6 object types and 8 relation types.
- `extract/`, `actions/` — interfaces + entry points (`why` decision archaeology,
  `recurringFailureGuard`); the deterministic/LLM extraction bodies are
  `TODO(phase1)`.
- `scripts/verify.mjs` — proves the store end-to-end.

Design: see the instance docs
`온톨로지-동반자-애드온-컨셉설계` and `…-Phase1-빌드설계` (Codex-reviewed, 2 rounds).

## Develop

```
npm run typecheck --workspace=@vortex-os/ontos
npm run build     --workspace=@vortex-os/ontos
npm run verify    --workspace=@vortex-os/ontos
```
