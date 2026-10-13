# ontos — extraction sync across machines (design)

Status: **draft v0.2 (2026-10-14)** — not implemented. **R3 = REFUTED (bounded review loop cap reached) — see §15 for the open BLOCKERs before any implementation.**
Review history: R1 (direction) SOUND-WITH-CHANGES → v0.1. R2 (v0.1) **REFUTED**, 9 BLOCKER + 4 SHOULD-FIX → this v0.2 rewrites §3–§12. Pre-req defects fixed in `71ddb32`.

## 1. Problem

One user, one instance, two machines (home, office). `data/` syncs through git; `data/_indexes/*` is gitignored. All extraction state — "already extracted" watermarks, candidate proposals, trust signals, rejections — lives only in `data/_indexes/ontos.sqlite`. Each machine therefore re-extracts the same worklogs and transcripts with LLM calls, the graphs diverge, and a reject/correct given on one machine is unknown on the other.

**Goal.** An extraction or a verdict done on either machine counts on both: no second LLM call for the same source revision, no git conflicts, identical projections from identical files, and no weakening of today's invariants (settled rows frozen; egress/sensitivity gates).

**Non-goals (v1).** Cross-machine locking (§9); syncing sqlite; compaction; a faithful export of today's local state (§12 — explicitly not possible).

## 2. Shape (unchanged from R1, refined by R2)

Immutable, uniquely named files under `data/ontos/sync/`, git-synced; sqlite is a **projection** recomputed from them. Rejected alternatives (commit sqlite, sync watermarks only, proposals in frontmatter, union-merge driver) — see R1; reasons unchanged.

The unit of a file follows the existing workflow (R2 check): **one artifact per completed record, one per completed transcript CHUNK**, plus **one file per verdict**. Transcript completion is *derived* (all required chunks present), never a separate mutable state.

## 3. Files

### 3.1 Identities
- `sourceKey`: data-root-relative, `/`-separated path (case-sensitive). Renamed = new source.
- `bodyHash`: backlog/staleness key. Records: today's body-only `extractionHash` with CRLF→LF normalization. Transcripts: sha256 of CRLF→LF-normalized bytes.
- `requestHash` (R2 #13): sha256 of the exact request emitted to the worker (record body + the deterministic context `enrich-ontos` puts in the request; for a chunk, the chunk text + its message ids). Ingest refuses a reply whose re-derived `requestHash` differs from the one recorded at emit.
- `chunkSig` + `chunkId`: as today (positional ids are only comparable under one `chunkSig`).

### 3.2 Extraction artifact — `sync/extract/<YYYY>/<MM>/<artifactId>.json`
`artifactId = <sha12(sourceKey)>-<bodyHash12>-<chunkId|rec>-<machineId>-<utcCompact>-<rand4>`.

Fields: `schema`, `artifactId`, `source{kind, category, key, bodyHash}`, `requestHash`, `chunk{id, sig, messageIds[]} | null`, `extractor{extractorVersion, promptVersion, model}`, `outcome: proposals | reviewed-empty`, `verification{verifier, gatePassed, egressOptIn}` (§6), `completedAt`, `machineId`, `occurrences[]`.

Each occurrence is **complete and self-validating** (R2 #4, #5): relation `{sourceRef, rel, targetRef, confidence}` or object `{type, label, proposedId, confidence}`, plus evidence `{messageId, messageAt, speaker, spanStart, spanEnd, quote}` for conversations, or `{span}` for records. The `quote` is always stored (no quote-less variant — R2 #5): an occurrence that trips the sensitivity filter is **not written to any artifact**; it stays a local-only proposal on the producing machine (§10), and the artifact records `withheld: <count>`.

Written **when the chunk/record is validated, before its local state is marked processed** (R2 #4): artifact file atomically (tmp+rename) → then import it locally (§5). A crash between the two is repaired by the next reconcile.

### 3.3 Verdict event — `sync/verdict/<YYYY>/<MM>/<eventId>.json`
`eventId = <utcCompact>-<machineId>-<rand6>` (lexically time-ordered). Fields: `kind (confirm|reject|acquiesce|correct)`, `target{kind, id}`, `strong`, `at`, `machineId`, `sessionId` (informational), `basis` (for confirm: the relation triple + endpoint ids it was confirmed against).

**Write protocol (R2 #6).** The guarded store operation runs FIRST inside a transaction that also inserts the event into a local `verdict_outbox`; only a SUCCESSFUL operation produces an outbox row. The outbox is flushed to files (atomic) right after commit and on every reconcile until written. So: a refused confirm never produces a file; a crash after commit still produces the file.

## 4. Durable promotion — one source of truth (R2 #7, #8)

Today confirmed knowledge is persisted in TWO mutable shared places: `data/ontos/conversation-confirmed.md` and `ontos:` blocks written into the user's records. Both can conflict in git when the machines confirm concurrently.

With sync enabled: **confirm events ARE the durable record.** `rebuild-ontos` reads `sync/verdict/**` (after deterministic sources) and re-promotes every settled-confirm whose endpoints resolve, exactly like it reads `conversation-confirmed.md` today. Consequences:
- New confirmations no longer write `ontos:` blocks into user records and no longer rewrite `conversation-confirmed.md`. Existing blocks/file stay readable (legacy, read-only, still honoured by rebuild) — no data migration of confirmed facts is needed.
- Import of a confirm event promotes in sqlite; nothing else to keep in step, so a crash after import loses nothing: the next rebuild re-derives it from the file.
- A confirm whose endpoints do not resolve on the importing machine yet is kept in local `deferred_verdicts` and retried every reconcile (it is still settled — see §7 — so it is not re-proposed meanwhile).

## 5. Reconcile (projection)

One function `reconcileSynced(store, dataDir)`, run after the deterministic rebuild and before anything reads the backlog or review queue (session start, enrich CLIs, dashboard items, extraction runner).

1. **Index new files** (incremental via local `synced_files(path, sha256)`; a known path whose bytes changed is reported as corrupt and ignored — files are write-once).
2. **Recheck every known source's current `bodyHash`** (R2 #1), not just sources touched by new files. Cost control: a local `(path, size, mtime) → bodyHash` cache; a vanished source has no current hash.
3. **Select active occurrences**: an occurrence is active iff its artifact's `source.key` exists with `bodyHash` equal to the artifact's, its extractor version is in the compatible set (§8), and (for a chunk) that chunk belongs to the current `chunkSig`.
4. **Replace aggregates deterministically** (R2 #3): for every UNSETTLED relation/object id, compute the row from scratch — base trust/confidence = max over active occurrences (ties broken by `artifactId` order, so file arrival order cannot matter), evidence list = all active occurrences, `source_kind` = `record` if any active occurrence is record-sourced else `conversation`, `conversation_touched` = OR over ALL occurrences ever seen (sticky, as today) — then apply the verdict reduction (§7). This uses a NEW store operation `replaceProposalAggregate` (one transaction; refuses settled rows), not the monotonic `upsertProposal`.
5. **Purge**: an unsettled id with no active occurrence and no local-only occurrence (§10) is deleted. Settled ids are never deleted. This single rule **replaces** `deleteUnconfirmedConversationProposals` and `dropPendingProposalsByEvidence` / `--gc` in sync mode (R2 #2) — those paths delete by one source and cannot see other support.
6. **Watermarks** (§8) are rewritten from the active artifact set.

All of 3–6 in one sqlite transaction. Deterministic: the same set of files yields the same projection on every machine regardless of import order or repetition.

## 6. Verification is a fact about the run (R2 #12)

A cross-model verdict is decided ONCE, on the producing machine, by today's ingest gate (opt-in + sensitivity + privacy). The artifact records `verification{verifier, gatePassed: true, egressOptIn: true}`; the egress already happened there with that machine's consent. Importers take it as recorded — no re-gating, no local downgrade — so both machines project the same trust. An artifact with `verifier: cross-model` but `gatePassed` absent/false is imported as `self`.

## 7. Verdict reduction (R2 #10, #11)

Per target, events ordered by (`at`, `eventId`):
- **Settlement**: the first `confirm` or `reject` settles; terminal. A later opposite verdict is a *conflict* — kept on disk, ignored, surfaced once in the session-start report. Events after the settling event do not affect the target at all (R2 #10 — the freeze is total).
- **Trust before settlement**: replay `acquiesce`/`correct` events in order with **today's exact arithmetic** (`recordAcquiescence` / `recordCorrection` using `SCORE` in `src/enrich/trust-policy.ts`: strong +1.5 / weak +0.5 / correction −5 — values read from code 2026-10-14; earlier draft text said +3/+1, which was wrong; at most once per UTC day, correction −5 + contested + acquiescence count reset; earlier credit is NOT voided). No policy change (R2 #11). The settled row keeps the score it had at its settling event.
- Day-dedupe uses UTC day of `at`, as today; `sessionId` is informational only (today's store has no session rule — R2 #11 note).

## 8. Watermark and version policy

A record, or a transcript chunk, is DONE iff an active artifact exists for (`sourceKey`, current `bodyHash`, chunk under current `chunkSig`) with an extractor version in `model-policy.json → compatibleExtractorVersions`. A transcript is DONE iff all its current chunks are DONE. A version outside the compatible set means "re-extract" by design. The existing local tables become caches rebuilt in §5 step 6. (Also fixes today's "chunk with all candidates rejected is marked processed": only a clean, validated reply produces an artifact — all-rejected-by-validation produces none and stays retryable.)

## 9. Concurrency

Two machines extracting the same revision before syncing both pay the LLM cost; both artifacts land (unique names), §5 dedupes deterministically. No shared mutable file is written by sync, so no git conflict is possible from it (R2 #8 is closed by §4 removing the two shared mutable files from the confirm path).

## 10. Local-only state

- Legacy state from before sync (§12), sensitive withheld occurrences, `asked_at`, run markers, `failed_retryable` chunks, `synced_files`, caches, `verdict_outbox`, `deferred_verdicts`.
- Local-only occurrences live in a `local_occurrence` table and participate in §5 step 4–5 on their own machine only. That machine's projection can therefore have *more* proposals than the other's — the one intended asymmetry, and it is always a superset of the shared projection.

## 11. Privacy

Artifacts add a curated list of candidate facts with ≤240-char quotes to the private repo; raw sources are already there. Sensitive occurrences are never written (§3.2). `ontos.sync.enabled: false` keeps 0.4.x behaviour exactly (no files, no reconcile, legacy confirm/writeback paths).

## 12. Migration — honest, not faithful (R2 #9, #11)

A faithful export is impossible: aggregate rows hold one evidence path, transcript evidence lacks quotes, object proposals have one anchor. So:
1. **Settled verdicts** are exported faithfully: each local `confirmed` / `rejected_at` becomes a confirm/reject event (`at` = that date at 00:00Z, `migrated: true`). Both machines export; duplicates of the same verdict are no-ops; a cross-machine contradiction surfaces as a conflict.
2. **Unsettled proposals and their trust stay local** as legacy (`local_occurrence` with a `legacy` marker; scores kept as-is). They are NOT exported.
3. **Watermarks**: a source that was extracted locally before sync stays "done" on THAT machine (legacy watermark honoured locally). The other machine extracts it once if it never had. One-time duplicate cost is bounded by what is already divergent today; it is documented in the release note, with the estimate printed by `vortex ontos sync-status` before enabling.
4. Transcript hash normalization: a legacy local watermark row whose raw-bytes hash matches the current file is accepted once and rewritten to the LF-normalized hash. Instance template adds `.gitattributes`: `data/_session-archive/normalized/** text eol=lf`.

## 13. Acceptance criteria

1. Extract W on A, sync, open B: B shows W done, same proposals for W, no LLM call on B.
2. Edit W's body and sync **without extracting**: both machines show W pending; W-only unsettled proposals disappear on both; confirmed/rejected stay.
3. Relation R supported by worklog W and transcript T: change T → R survives (W still supports it); change W too → R purged on both unless settled.
4. Same file set imported in two different orders, and imported twice: byte-identical projections (dump compare).
5. Reject on A, correct on B, both before sync: after sync both show "rejected", score frozen at A's settling point; nothing else changes.
6. Confirm on A and reject on B before sync: first verdict wins on both; conflict surfaced once.
7. Confirm refused on A (unresolved endpoint): no event file exists.
8. Crash after a confirm commit before the file write: next reconcile writes it. Crash after importing a confirm on B, then rebuild: still confirmed.
9. Concurrent confirms on A and B, then git sync: no conflict.
10. Worker reply after the source changed (body or deterministic context): nothing written.
11. Sensitive occurrence: present locally on A, absent from every artifact; B never sees its quote.
12. Partial transcript (2 of 3 chunks) then completion across a restart: three chunk artifacts, transcript DONE on both.
13. Migration on both machines: settled verdicts identical on both; legacy unsettled proposals remain on their own machine; `sync-status` shows the one-time re-extraction estimate.
14. `ontos.sync.enabled: false`: no files written; behaviour identical to 0.4.x.

## 14. Open questions (owner)

1. Conflict surfacing (§7): one-line notice in the session-start report, or silent "first verdict wins"?
2. Default for existing instances: enable on update, or opt-in for one release?

## 15. R3 review — open items (2026-10-14, loop cap reached)

CLOSED from R2: #2 single-source purge, #3 monotonic upserts, #5 quote-less anchors, #6 verdict-before-guard, #8 shared confirm files (except `--write-record`), #9 migration scope, #10 reduction rule.

NOT CLOSED / NEW BLOCKERs:
1. **Late earlier verdict cannot converge** — A confirms offline, B rejects with an earlier `at`; A's frozen settled row and trusted relation cannot be undone, so machines diverge. Implies settlement must itself be a *derived* projection of the event set (event-sourced trusted promotions), not a frozen local fact.
2. **Settled facts lack a payload** — a confirm event must carry the full promoted object/relation (type, label, endpoints, confidence, evidence summary) so a fresh index can restore it with no active occurrence.
3. **Rebuild needs an explicit, idempotent re-promotion pass over ALL verdict files** every rebuild (today's confirm methods refuse already-settled rows).
4. **Outbox lives in the disposable index** — commit-then-flush can lose a verdict if the index is deleted before the flush. Write the event file first (with the guard check done read-only before), or keep the outbox outside `_indexes`.
5. **Local-only occurrences need the same source-revision activity test** as shared ones, else a stale legacy/withheld proposal survives a source edit.
6. **Watermark rewrite vs legacy exemption** contradict (§5 step 6 vs §12.3) — legacy watermarks must be an explicit input to the rewrite.

SHOULD-FIX: per-candidate fields (`agreed`, `verifier`, policy fields) missing from occurrences; verification is per candidate, not per artifact; `requestHash` must cover the full emitted conversation request (timestamps, prior summary, vocabulary, rules) and be persisted at emit; source-recheck cache must not trust (size, mtime) alone and must use the same hash definition as `extractionHash` (raw body today); schema mapping for multi-source aggregates (scalar columns, object evidence table); `--write-record` must be disabled or made non-conflicting in sync mode.
