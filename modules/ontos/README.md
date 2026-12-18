# @vortex-os/ontos

<!-- docs-version: 0.4.6 -->

A lightweight **ontology of your operational world** — objects, typed relations,
and multi-hop traversal — built from your VortEX records, layered on
`@vortex-os/base`. It is a distinct add-on from `@vortex-os/memory-extended`:
memory-extended *recalls* what was said; ontos *models* what is and how it
connects, and acts on recurring situations.

> Sibling add-ons, one line: **remember** (`memory-extended`) · **perceive**
> (`computer-use`) · **model** (`ontos`).

## Install

Run this inside a VortEX instance (the folder where `@vortex-os/base` is installed):

```sh
npm install @vortex-os/ontos better-sqlite3
```

Peer dependencies: `@vortex-os/base` (`>=0.3.0 <1.0.0`) and `better-sqlite3` (`^12`). Build the
graph once with `npx rebuild-ontos` (on a fresh install the session-start report also
prompts your agent to do it); after that, session start rebuilds it when your records change.

## Status — Phase 1 and Phase 2 shipped

Phase 1 is **text-first**: the ontology is built from existing markdown records (the
failure ledger, decision-log, memories, runbooks, documents, `[[wikilinks]]`). Phase 2
adds *conversation extraction* with cross-model verification (see below). Session start
shows a `🧠 ontos:` status line, and an optional prompt hook looks the graph up
automatically (see *Automatic lookup*). There is **no screen perception and no
background daemon**. Storage is **sqlite** (better-sqlite3) with recursive-CTE traversal
— no graph DB (TypeDB/Neo4j) and no formal OWL/RDF reasoner.

Phase 1 (text-first graph) is the foundation below; Phase 2 (conversation
extraction + cross-model verification) is the section after it.

- **`sqlite/OntosStore`** — schema; idempotent object/relation upsert
  (relId = `sha256(source⏎relation⏎target)`); alias-based identity resolution;
  hop-capped (≤ 3) cycle-guarded recursive-CTE traversal; recurrence count;
  `clear()` + a transaction wrapper for a true rebuild. Plus the
  `relation_proposals` table (kept SEPARATE from the trusted graph), additive
  migration, and `confirmProposal` / `rejectProposal` / `proposalsFor`.
- **`extract/`** — the deterministic extractor (§4): failure ledger →
  recurring-failure subgraph (`recurs-as` occurrence→class, `covered-by` →rule);
  decision-log → `decision:` objects (+ wikilink candidates, now STORED as a typing
  worklist with their anchor sentence rather than counted and dropped); memory → `rule:`
  objects; runbooks → `action:` objects (`resolved-by` targets). A record's
  `relations:` frontmatter field is read into TYPED, durable relations
  (`applies` →rule, `builds-on` lineage, `sibling-of` rule↔rule family/boundary,
  `enforced-by` →the guard or runbook that carries a rule or decision out,
  `relates-to` generic) — validated for
  domain/range at extraction, with rejected entries and orphaned targets surfaced
  by the rebuild — so the decision graph carries the cross-references records
  actually make, not just wikilink candidates.
- **`enrich/`** — agent-mediated LLM enrichment: build an extraction
  request, validate the agent's proposals (vocab + domain/range), tier them
  (deterministic HIGH / cross-model MEDIUM / self LOW / disagreed rejected), and
  store them as PROPOSALS only. A proposal never reaches the trusted graph until
  human-confirmed. Economy workers use a role policy rather than pinned model IDs:
  `resolve-ontos-model --backend claude|codex` resolves the current low-cost model
  from the shipped policy and the active Codex account's model catalog, and fails
  closed instead of falling through to an unknown expensive default.
- **`writeback`** (§5-bis) — on confirm, persist the relation to the source record's
  `ontos:` frontmatter block via a format-preserving `parseDocument` round-trip
  (idempotent; malformed/colliding/ambiguous frontmatter untouched), so confirmed
  knowledge syncs across machines via git. The entry is self-contained (source+target
  node ids), so a deterministic `rebuild-ontos` re-derives it — confirmed
  record-sourced relations survive a rebuild. This is the durable path with extraction
  sync **off**; with sync on, verdict files take its place (see *Extraction sync across
  machines* below).
- **`actions/`** — `recurringFailureGuard` (the §5A fast-proof; a hit carries the
  remedy too — `coveredBy` rules / `resolvedBy` actions joined from the trusted
  graph), `why` (§5B decision archaeology, evidence-first ≤ 3 hops), and
  `proposalHints` (surface unconfirmed links, hedged — actions read the trusted
  graph only). Hook-latency readers open the index with
  `OntosStore.openReadonly` (never creates the db, never waits on a writer).
- **`scripts/`** — `rebuild-ontos` (read-only deterministic rebuild from
  `_failures`/`decision-log`/`_memory`/`runbooks`); `enrich-ontos --emit|--ingest`
  (the agent I/O wrapper) and `--gc` (reconcile orphans after rename/delete).
  All three resolve their data dir the same way: `--data-dir` wins, then
  `VORTEX_REPO_ROOT`, then the **nearest enclosing instance** — the closest ancestor
  of the cwd carrying `.agent/vortex.json` — and only then the old `<cwd>/data`.
  Run from a project folder *inside* an instance they used to point at that folder
  instead of the instance, finding nothing.
- **CLI** — `vortex ontos check | why <target>` via `@vortex-os/base` (optional;
  base works without ontos installed).

**Not yet built:** identity embedding-candidates (optional reuse of
`@vortex-os/memory-extended`'s embedder when present), broader object coverage
(Component extraction beyond runbooks), and screen perception or a background daemon.

Design: the extraction-sync design is in the framework repository
([`docs/ontos-extraction-sync-design.md`](https://github.com/vortex-os-project/vortex/blob/main/docs/ontos-extraction-sync-design.md)).

## Phase 2 — conversation extraction + cross-model verification

Phase 2 mines **closed session transcripts** (not just curated records) for ontology
candidates, and proposes **new objects** so a conversation's substance is captured —
not only relations between pre-existing objects. Everything stays a **human-confirmed
proposal**, kept separate from the trusted graph.

- **Safe by construction.** Conversation candidates go to `relation_proposals` /
  `object_proposals`, never the trusted graph, until you confirm. Conversation trust is
  capped at **MEDIUM** (a matching record may be derived from the same conversation —
  circular corroboration), so HIGH stays human-only.
- **Anchored.** Each candidate cites a verbatim quote from a named message, validated
  against the transcript (forged/paraphrased quotes are dropped). Corroboration =
  `COUNT(DISTINCT transcript)` over append-only evidence.
- **Durable.** With extraction sync off, confirmed conversation knowledge is written to an
  ontos-owned record (`data/ontos/conversation-confirmed.md`) that the rebuild reads back, so
  it survives a rebuild and syncs via git. With sync on, the shared verdict files are the
  durable record instead and `--write-record` is disabled.
- **CLI** (`enrich-conversation`): `--scan` (auto pass: emit only transcripts not yet
  extracted; `--limit` caps transcripts/run) · `--emit` (→ agent) · `--ingest` (agent →) ·
  `--review` · `--confirm <id>` · `--reject <id>` · `--write-record`. Extraction is
  agent-mediated (ontos has no LLM of its own); the transcript is treated as inert data.
- **No re-extraction.** A transcript-level **extraction watermark** (keyed by the
  transcript's content hash) records which closed sessions are already mined, so
  `--scan` skips them. It is machine-local with sync off; with sync on it is derived from the
  shared result files, so a session mined on one machine is skipped on the other too. It survives re-chunking (hash, not the positional chunk id); an
  edited transcript re-extracts, and its stale *unconfirmed conversation* candidates are
  purged (confirmed knowledge and record-sourced proposals are never touched).
- **Visible skip + date anchors.** With mining opt-in OFF (the default), `--scan/--emit`
  record a `curated-skip` status (so "off by design" is distinguishable from "the scan
  broke" — surfaced on the session-start 🧠 line), and every extracted fact carries the
  cited message's own timestamp (`message_at`), taken from the transcript, as its date
  anchor. A deterministic `npm run eval` (dev-only) scores curated-vs-mining coverage,
  merge precision, and source-pointer dereference with no LLM.

- **Cross-model verification.** A self-checked candidate is LOW; an independent
  second model (e.g. Codex) agreeing raises it to **cross-model / MEDIUM**. It is OPT-IN
  and privacy-gated: only with `.agent/vortex.json → ontos.verify.crossVendorEgress` (or
  `--cross-vendor-egress`) does ingest honor a `cross-model` verdict, and every candidate
  must clear a **fail-closed gate** — config on · deterministic secret/PII filter · the
  extractor's affirmative `sensitive:false` · only the triple + a ≤ 240-char quote ever
  leaves the host · ingest re-checks the whole gate and downgrades anything that fails.
- **Used by default, hedged.** Extracted knowledge is used immediately, scaled by
  `conversationUse` (high/medium/low — never asserted as fact); the user **corrects rather
  than approves**. It earns confidence from salient un-objected use and loses it from a
  correction. A re-ingest can **demote** a stale verdict (same conversation source only;
  a different transcript's corroboration, and confirmed/rejected rows, are protected).
- **Surfacing.** Session start shows a `🧠 ontos:` line; a fresh install shows a one-time
  `rebuild-ontos` bootstrap cue instead of sitting dormant.

**Still a follow-up:** sensitive-transcript handling (local model / redaction) is not done
— pilot on **non-sensitive** transcripts only. Cross-model verification and the privacy gate
have been tested end to end on real conversations.

## Extraction sync across machines (opt-in)

One person, two machines, one git-synced `data/`. Without sync, extraction state — which
records and transcripts are already mined, the candidate proposals, and the confirm / reject
verdicts — lives only in each machine's git-ignored `data/_indexes/ontos.sqlite`. Each
machine pays for the same LLM extraction again, and a verdict given on one machine is unknown
on the other.

Turn it on with `.agent/vortex.json → ontos.sync.enabled: true`. It is off by default, and
with it off nothing changes.

- **What is shared.** Every completed extraction (one record, or one transcript chunk) writes a
  write-once, content-addressed result file under `data/ontos/sync/`; every confirm / reject /
  acquiesce / correct writes a verdict file there too. Git carries them. Files are never edited
  in place, so they never conflict, and a machine that receives the result for a source
  revision it holds does not extract that revision again. Never edit these files by hand.
- **What stays local.** Candidates the privacy filter withholds as sensitive, verdicts on
  them, transcripts without a session header, and pre-sync state whose sensitivity cannot be
  proven live in `data/ontos/local/`. That folder carries its own `.gitignore` and never leaves
  the machine. Local inputs only ever add local-only proposals; they never change the shared
  graph.
- **One projection.** The index becomes a projection of those files: `rebuild-ontos` runs a
  full reconcile — the deterministic rebuild, then a replay of every shared and local file — so
  identical shared files give an identical shared graph on every machine. When two machines
  decide the same item differently, the earlier decision wins and the conflict is reported once
  at session start. In sync mode `conversation-confirmed.md` and `ontos:` frontmatter blocks
  are neither read nor written; the verdict files replace them.
- **Automatic, guarded migration.** The first reconcile with sync on backs the index up to
  `data/_indexes/ontos.pre-sync-<UTC>.sqlite` (the three newest backups are kept), exports this
  machine's existing state (settled verdicts become verdict files; unsettled proposals go to
  `data/ontos/local/legacy.json`), and only then rebuilds. If the export fails, nothing is
  reset. Concurrent starts are serialized by a lock, so the migration runs once.
- **Commands.** `enrich-ontos --sync-status` is read-only: shared and local-only counts, the
  migration preview with its one-time re-extraction estimate, and every conflict.
  `enrich-ontos --sync-export-local` runs the migration export explicitly.
  `rebuild-ontos --full` re-hashes every source, ignoring the cache below.
- **Speed, and its limit.** To keep session start fast, a source's hash is reused while its
  size, mtime and ctime are unchanged. A full re-check of every source runs on the first
  reconcile, whenever the last one is more than 24 hours old, and on `--full`. An edit that
  leaves all three unchanged is therefore noticed at the next full check at the latest.
- **Session start and dashboard.** With sync on, session start runs the reconcile on every
  start, because pulled files change the graph, not only local edits; the `🧠 ontos:` line adds
  shared and local-only counts, and a failed reconcile, rejected sync files or new conflicts
  appear as warnings. The dashboard's extraction page shows when the projection was last built
  and refreshes it in the background at most once a minute.
- **Backlog counts.** The worklog-mining backlog — the session report's `⛏️` line and the
  dashboard's per-item list — counts a record as already extracted when its stamp matches
  either the shared result's input hash or the older local watermark, the same test
  `enrich-ontos --emit` uses to pick work. A record extracted on the other machine therefore
  does not show up as pending here. With sync off, only the local watermark counts.

The full design, including the threat model and the reconcile algorithm, is in
`docs/ontos-extraction-sync-design.md` in the source repository.

## Automatic lookup — the graph reads itself into the conversation

A graph nobody opens is worth nothing, and "remember to check the graph" is an instruction that
loses against whatever the agent is busy with. So the lookup is wired to the prompt instead of to
the agent's discipline: `scripts/prompt-context.mjs` is a `UserPromptSubmit` hook that takes the
terms out of what the user just wrote, looks them up, and injects the FACTS — matched objects with
their typed relations, a failure class's recurrence count and the rules covering it, and proposals
labelled as proposals so they are hedged rather than asserted. When the recall add-on is installed
it also reaches memory bodies and past-conversation chunks, because the graph knows typed relations
while recall knows what was actually said.

```json
{ "hooks": { "UserPromptSubmit": [ { "hooks": [
  { "type": "command", "command": "node \"${CLAUDE_PROJECT_DIR}/node_modules/@vortex-os/ontos/scripts/prompt-context.mjs\" || node \"node_modules/@vortex-os/ontos/scripts/prompt-context.mjs\" || $(exit 0)", "timeout": 10 }
] } ] } }
```

The first leg uses `CLAUDE_PROJECT_DIR` (the folder the session started in) so the hook still finds this instance after the session moves into another folder; the second is the plain relative path, used where that variable is not expanded (PowerShell). It is quiet when nothing matches, capped (2 objects · 3 relations · 2 proposals), ranked by how many
distinct prompt terms pointed at the same object, and silent on every failure path — a lookup helper
must never block a turn.

## Documents, and the privacy line that lets them in

`doc` objects come from the instance's own document roots (projects, reference, reports, personal
records). They exist because references the author had already written — `[[docs-to-write]]`,
"see the tax summary" — had nothing to point at. Collection is a sorted recursive walk that never
follows symlinks, and an object's id is its path relative to the source root, so a file at a root's
top level keeps the id it always had while nested files stop colliding on their basename.

Letting personal documents into the graph requires the egress line to be real rather than assumed.
Every object carries the privacy class of the record it came from; the cross-vendor gate resolves a
triple back to those classes and keeps a cross-model verdict off anything private, before the content
scan runs. An unrecognised `privacy:` value is treated as private (fail closed); an ABSENT field falls
back to the source root's declared default, because failing closed there would mute the entire
failure ledger, which carries no privacy field at all. Worklogs and personal records default to
private.

## Wikilink candidates — the pile the extractor used to throw away

Prose wikilinks are found, stored with the sentence they sit on, and offered as a typing worklist
(`pendingLinkCandidates`), instead of being counted and dropped. A human verdict on a candidate is
keyed to that sentence: editing elsewhere in the file keeps the verdict, rewriting the sentence brings
the candidate back for another look. The worklist hides candidates whose target does not resolve and
those already connected in the trusted graph.

## Dashboard integration

`@vortex-os/base`'s status dashboard drives this add-on's mining and graph pages
with assets that ship **in this package**: `scripts/ontos-extract-runner.ps1`
(+ `ontos-model-resolver.psm1`) — the bounded per-item worklog/conversation
extraction batch behind the dashboard's per-item extract buttons — and
`scripts/graph-viewer/` (a fully offline 2D canvas generator and a 3D WebGPU
generator) behind the dashboard's `/graph` page. The dashboard resolves them
from the installed package (an instance-local `data/Tools` copy, if present,
is used as a fallback). Without this add-on installed, those dashboard features
show an install notice instead of erroring.

## Develop

```
npm run typecheck --workspace=@vortex-os/ontos
npm run build     --workspace=@vortex-os/ontos
npm run verify    --workspace=@vortex-os/ontos
```
