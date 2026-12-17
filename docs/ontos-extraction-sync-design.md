# ontos — extraction sync across machines (design)

> **Design record.** Written before implementation (shipped in `@vortex-os/ontos` 0.4.2) and not kept current. The shipped behavior is described in the package README and `CHANGELOG.md`.

Status: **v0.12 + §15 requirements (2026-10-14) — R13 SOUND-WITH-CHANGES (BLOCKER 0); ready to implement.**
Review history: R1 direction SOUND-WITH-CHANGES → v0.1 · R2 REFUTED (9 BLOCKER) → v0.2 · R3 REFUTED (6 BLOCKER, loop cap) → owner approved continuing → v0.3 (event-sourced verdicts) · R4 REFUTED (rollback path, trust boundary, settlement base, request identity, legacy files, endpoint payloads, local-only vs identical projection) → **v0.4: §0 threat model, full-reset projection, settlement snapshots, extraction profile, legacy files absorbed into events, shared/local projection split · R5 REFUTED (self-referential ids, partial replay, legacy snapshots, legacy watermark vs profile, replay domain/range, object ownership, absolute paths) → v0.5 · R6 REFUTED (ownership transfer, local-only taint, rebuild orphan ordering) → v0.6 · R7 REFUTED (partial reset scope, stale deterministic endpoints) → v0.7 · R8 REFUTED (policy change vs partial, sensitive verdict leak, orphan type check) → v0.8 · R9 REFUTED (sensitive legacy export, local verdict scope, withheld durability) → v0.9 · R10 REFUTED (unrecoverable legacy sensitivity, local promotions in shared graph, partial misses pulled files) → v0.10 · R11 REFUTED (unsettled legacy conversation proposals) → v0.11 · R12 REFUTED (transcript edit vs partial) → **v0.12: partial reconcile removed — every reconcile is full (measured ≈3 s)**. Pre-req defects fixed in `71ddb32`.

Facts this design relies on (read from code / measured 2026-10-14): `extractionHash` = first 16 hex of sha256(raw body) (`src/enrich/index.ts`); the legacy transcript watermark `conversation_extraction_state.content_hash` = sha256 of the **raw** `.jsonl` bytes (`enrich-conversation.mjs sha256File`); `parseTranscript` falls back to a path-derived transcript id when the file has no session header (`conversation.ts`); `deriveGuardEligible` never allows `sourceKind: conversation` or self/cross_model/acquiescence evidence into a guard (`trust-policy.ts`); acquiescence `SCORE` strong +1.5 / weak +0.5 / correction −5, day-dedupe = `sameUtcDay(at, last_acquiesced_at)`, correction resets count and `last_acquiesced_at` (`src/enrich/trust-policy.ts`, `store.ts applyAcquiescence/applyCorrection`); `rebuild-ontos` runs `clear()` (trusted graph wiped, proposal rows kept) then re-derives; the instance `.gitattributes` is `* text=auto eol=lf`; the author instance holds 409 normalized transcripts = 1.1 GB, sha256 over all of them ≈ 2.5 s.

## 0. Threat model (R4 trust boundary)

`data/` is the user's own private repo, written only by the user's machines. Anyone who can write a file there can **already** forge a decision-log entry, a failure-ledger entry (deterministic, guard-eligible), an `ontos:` block or `conversation-confirmed.md` — all of which rebuild trusts today. Sync files therefore sit **inside** the existing trust boundary; this design does not add authentication, and does not claim to defend against a repo writer.

What it does guarantee is **no trust beyond what the source kind allows**: the importer treats the recorded *resolution* and *gate* result as facts of the producing run (inside the trust boundary above — they are not re-derived), but it **recomputes** tier/evidence kind/guard eligibility from the raw candidate + recorded gate + the artifact's source kind with today's pure functions (`tierProposal`, `tierObjectProposal`, `deriveGuardEligible`) instead of copying the recorded `tier` (R5 §0 qualification). A conversation-sourced artifact therefore stays capped at MEDIUM and never guard-eligible; a record-sourced one gets exactly what `enrich-ontos --ingest` would give it. A confirm event yields what `--confirm` yields (an `llm`-provenance trusted fact), which is guard-relevant only through today's existing confirm semantics.

## 1. Problem

One user, two machines, one git-synced `data/`. All extraction state (watermarks, candidate proposals, trust signals, rejections) lives in the gitignored `data/_indexes/ontos.sqlite`. Each machine re-extracts the same sources with LLM calls; graphs diverge; verdicts given on one machine are unknown on the other.

**Goal.** Identical shared files ⇒ identical **shared projection** on every machine (§7.1 defines it; local-only inputs only ever add proposals for ids with no shared support); no second LLM call for a source revision already extracted anywhere; no git conflicts; today's safety gates kept.

**Non-goals (v1).** Cross-machine locking; syncing sqlite; compaction; a faithful export of today's unsettled local state.

## 2. Principle: everything shared is an immutable file; everything in sqlite is derived

Two kinds of write-once, uniquely named files under `data/ontos/sync/` (git-synced):
- **extraction artifacts** — one per completed record, one per completed transcript chunk;
- **verdict events** — one per human signal (confirm / reject / acquiesce / correct).

sqlite holds a **projection** of (deterministic sources + artifacts + events + explicitly local-only inputs). The projection, *including which proposals are confirmed or rejected and which LLM facts are in the trusted graph*, is recomputed from those inputs and never treated as a source of truth (R3 BLOCKER 1–3). Today's "settled rows are frozen" invariant is preserved *within* a projection (no acquiescence/correction/extraction can move a settled row), but settlement itself is a function of the event set.

## 3. Identities

- `sourceKey`: data-root-relative `/` path, case-sensitive. Rename = new source.
- `bodyHash` (shared, R3 #1): sha256 of the body with CRLF→LF normalized (full hex). Used for every sync decision. Today's local `extractionHash` (16-hex raw body) is only consulted for **legacy** rows (§11).
- `transcriptId`: ONLY from the transcript's session header. A transcript without a header is not eligible for sync (stays local-only), so no path-derived id ever reaches a shared file (R4 canonical contract).
- `extractionProfile` (R4 request identity): sha256 over canonical JSON of `{extractorVersion, promptVersion, rules, vocabulary, chunkSig}` — every request input that is NOT the source content. Machine-independent (no paths). In sync mode `chunkSig` comes from `model-policy.json`, never from CLI flags. An artifact is active only if its profile ∈ `model-policy.json → compatibleProfiles`; changing rules/vocabulary/chunking without listing the old profile as compatible deactivates old artifacts and re-opens the backlog by design.
- Canonical forms: JSON = keys sorted, UTF-8, no insignificant whitespace; timestamps = `YYYY-MM-DDTHH:MM:SS(.sss)Z` only (a file with any other form is rejected as malformed); ordering always by parsed epoch ms, then `eventId`.
- `requestHash` (R3 SHOULD-FIX): sha256 over the canonical JSON of the **entire** request emitted to the worker, with `sourceKey` in place of any absolute path — for chunks the whole `ConversationExtractionRequest` (messages incl. `at`, `priorSummary`, `vocabulary`, `rules`), for records the whole `enrich-ontos` request item. Persisted at emit in local `issued_requests(request_id PK, request_hash, source_key, body_hash, chunk_id, chunk_sig, issued_at)`; the ingest item carries `request_id`. Ingest re-derives the request from the *current* source and refuses (writes nothing) if `request_hash` differs or the `request_id` is unknown (index lost ⇒ safe re-extract).

## 4. Extraction artifact — `sync/extract/<YYYY>/<MM>/<artifactId>.json`

File name = `<sha12(sourceKey)>-<bodyHash[:12]>-<chunkId|rec>-<contentSha16>.json`, where `contentSha16` = first 16 hex of sha256 over the canonical JSON of the file's object **with the `artifactId` field removed** (R5 #1 — no fixed point needed: hash the payload, derive the id, insert it). Every machine verifies name ↔ id ↔ payload hash on every index pass; a mismatch is rejected identically everywhere, with no dependence on index history (R4 mutation SHOULD-FIX). `artifactId` = the file name without `.json`. Verdict files use the same rule with `eventId` removed before hashing.

```
{ schema: "ontos-extraction/2", artifactId, completedAt, machineId,
  source: { kind: record|conversation, category, key, bodyHash, transcriptId? },
  chunk: { id } | null, extractionProfile, requestHash,
  extractor: { extractorVersion, promptVersion, model },
  outcome: proposals | reviewed-empty, withheld: <int>,
  candidates: [ {
     kind: relation|object,
     raw: <the worker's candidate EXACTLY as ingest received it — RawProposal /
           RawConversationProposal / RawObjectProposal incl. agreed, verifier, sensitive,
           confidence, messageId, quote, speaker>,
     resolved: { relId | objId, sourceId, targetId, sourceResolved, targetResolved },
     gate: { verifier: cross-model|self, egressOptIn: bool },   // per candidate (R3 SHOULD-FIX)
     tier: <the tierProposal / tierObjectProposal output: trust, trustRank, verifiedBy,
            evidenceKind, factType, sourceFamily, …>,
     evidence: { messageId, messageAt, speaker, spanStart, spanEnd, quote } | { span }
  } ] }
```

**No absolute paths anywhere in a shared file (R5 request/paths; R6 extends it to verdicts).** One writer-side normalizer runs on every shared file (artifacts, verdict snapshots, migrated legacy entries): a path under `dataDir` is replaced by its data-relative key; any other absolute path (or a path it cannot classify) is dropped from the field. The validator rejects a shared file containing a drive-letter or leading-`/` path. The writer replaces every evidence path in `raw` (`evidencePath`, which `enrich-ontos --ingest` sets to an absolute path today) with the artifact's `source.key`; evidence carries no path at all. The importer maps `source.key` → `join(dataDir, key)` when it fills `evidence_path` in projected rows and the `evidence` of trusted `llm` relations, so each machine stores its own absolute path.

- **Complete and self-validating (R3 #4):** each candidate carries the raw input, the producing machine's *resolution* (aliases are a fact about the run, so projections don't diverge on alias drift), and the per-candidate *gate* result. `tier` is stored for diagnostics only. An importer re-runs the pure, local-state-free checks — anchor (`quote` occurs in the cited message of the synced transcript, or in the record body), `relId == makeRelId(sourceId, rel, targetId)` / `objId` derivation, vocabulary + domain-range on the recorded types — and then **recomputes** the tier from `raw` + `gate.verifier` with today's pure tiering functions (§0). A candidate failing any re-check is skipped and reported, never fatal.
- **Verification is a fact about the run (R3 #12):** `gate` is per candidate; importers never re-gate or downgrade.
- **Only accepted candidates are written.** Candidates the producing ingest rejected are not in the artifact. `reviewed-empty` only from an explicit clean NONE; "all rejected by validation" writes no artifact and the chunk stays retryable (also fixes today's mark-processed-on-all-rejected).
- **Sensitive candidates** (sensitivity filter or `sensitive: true`) are never written; they become local-only occurrences (§10); `withheld` counts them. A clean completion whose candidates were ALL withheld writes an artifact with `outcome: withheld-only`, no candidates, and the count — it marks the chunk/record done on every machine (R6 SHOULD-FIX: no endless retry). The other machine deliberately never sees those candidates.
- **Write order:** artifact file (tmp+rename) → reconcile the touched source. The chunk/record local state is marked processed only by reconcile, from the artifact. A crash at any point is repaired by the next reconcile.

## 5. Verdict event — `sync/verdict/<YYYY>/<MM>/<eventId>.json`

`eventId` = `<utcCompact>-<machineId>-<contentSha16>` (name ↔ content verified as in §4); fields `schema: "ontos-verdict/2"`, `kind`, `target{kind, id}`, `strong` (acquiesce), `at`, `machineId`, `sessionId` (informational), and for **confirm and reject** a **settlement snapshot** (R3 #2, R4 settlement base):
- object: `{ id, type, subtype, label }` + the proposal's trust fields at that moment (`trust, trustRank, verifiedBy, confidence, evidenceKind, score, contested, conversationUse, guardEligible, sourceKind, conversationTouched, factType, derivedFrom, acquiescenceCount, lastAcquiescedAt`) — every column a proposal reader or read-time decay/parent clamp consults (R12 SHOULD-FIX);
- relation: `{ relId, rel, sourceId, targetId, confidence, evidenceSummary }` + the same trust fields. Endpoints are NOT embedded (R4 endpoint bypass): a relation confirm promotes only if both endpoints exist in the shared projection on their own terms (deterministic objects, or objects whose OWN winning settlement is confirm).
A reject snapshot is the tombstone: it re-creates the rejected proposal row even when no occurrence of it survives (R4 R3#2 note).

**Write protocol (R3 #4 outbox):** (1) read-only precheck against the current projection with the same rules the guarded store APIs use (target exists and is unsettled; for a relation confirm: endpoints resolve, domain/range ok); (2) write the event file atomically — the file IS the commit, nothing durable lives only in sqlite; (3) reconcile the target. A refused precheck writes nothing (R2 #6 stays closed). A crash after (2) is applied by the next reconcile.

## 6. Settlement and trust reduction (event-sourced)

Per target, events ordered by (`at`, `eventId`):
- **Settlement** = the first `confirm` or `reject`. Deterministic over the set, so a late-arriving earlier verdict **changes the projection on every machine to the same result** (R3 BLOCKER 1). A later opposite verdict is a *conflict*: kept, ignored, surfaced once.
- **Unsettled trust** = the aggregate base (§7.1 step 4) followed by a sequential replay of ALL `acquiesce`/`correct` events with today's arithmetic: acquiesce counted iff not `sameUtcDay(at, lastCounted)`, adding `SCORE.acq_strong` / `SCORE.acq_weak`, `lastCounted = at`; correct adds `SCORE.correction`, sets contested, resets count and `lastCounted`. Then today's `recomputeDerived` rules.
- **Settled state = the winning event's snapshot**, verbatim (R4 settlement base). Nothing extracted or signalled later moves it. A settled target therefore needs no occurrence at all.
- **Effect of settlement** on the projection:
  - confirm (object) → object inserted into `objects` from the snapshot **only if no object with that id exists** (a deterministic object always wins; R4 collision); proposal row = snapshot with `confirmed = date(at)`;
  - confirm (relation) → relation in `relations` with provenance `llm` iff both endpoints exist per §5 **and** domain/range holds against the endpoints' *stored* types at replay time (the same check `confirmProposal` does — R5 #5); else **settled-deferred** (row present and settled, no trusted edge, retried every reconcile); an existing `deterministic` triple is never overwritten;
  - reject → proposal row = snapshot with `rejected_at = date(at)`, guard eligibility false.

## 7. Reconcile — the projection

`reconcileSynced(store, dataDir, scope)` with `scope = full | sources[] | targets[]`.

### 7.1 Reset, then replay (R4 rollback path)

In sync mode the proposal tables, `proposal_occurrence`, every `llm`-provenance row in `relations`, and every object whose new column `objects.origin = 'projection'` are **owned by the projection** (R5 #6). `origin` defaults to `'deterministic'`; promotion inserts an object with `origin = 'projection'` only if the id is absent; **`upsertObject` from deterministic extraction always sets `origin = 'deterministic'`**, so when a record starts defining an id that a confirm had promoted, ownership transfers to the deterministic source and reset never deletes it (R6 ownership BLOCKER). A full reconcile starts with `store.resetSyncProjection()`: in one transaction, delete all proposal rows, occurrences, `llm` relations, and `origin = 'projection'` objects; deterministic rows untouched. Nothing is "undone" in place — the previous projection is discarded, which is what makes a late earlier verdict flip a confirm to a reject: the replay never re-creates the losing promotion.

`proposal_evidence` (the table `corroborationCount` reads) is projection-owned too: reset clears it and step 4 re-inserts one evidence row per active shared conversation occurrence (local-only ids: their local occurrences), so evidence counts never outlive their source revision (R7 SHOULD-FIX).

**Every reconcile is a FULL reconcile: deterministic rebuild + reset + replay (R7 #2, R12).** There is no partial mode. Rounds R7–R12 each found a new way for a scoped ("partial") reconcile to diverge from a fresh one (unrelated rows dropped, policy changes, pulled files, mutated files, transcript edits); the cost that justified it does not exist. Measured on the author instance 2026-10-14: deterministic rebuild ≈ 0.9 s; sha256 of every extraction source (1.1 GB transcripts + worklogs) ≈ 2.1 s; the replay touches a few thousand rows. A reconcile therefore costs a few seconds and is, by construction, identical to a fresh one. Consequently every source edit, policy change, pulled file, mutated file or deleted record is picked up by the next reconcile with no fingerprint logic at all.

Each reconcile: run the deterministic rebuild (`rebuild-ontos` logic, same process) → reset → steps 1–7 below, all reading current files. Today's guarded `confirmProposal`/`rejectProposal` are not used by reconcile; they remain the CLI precheck semantics (§5).

**Steps:**
1. Read all artifact/verdict files under `sync/` and `data/ontos/local/` (including `legacy.json`, re-read in full each time — R12 SHOULD-FIX); each file is checked name ↔ id ↔ payload hash (§4); a failing file is rejected and reported, identically on every machine and every run.
2. **Rehash every known source** (records + transcripts) with `bodyHash` — no cache. *(Revised 2026-10-14 — see §17 "Source-hash cache": hashes are cached behind a stat check, with a full re-hash at least every 24 h.)*
3. **Active occurrences**: shared candidates whose artifact `(key, bodyHash)` matches the current hash, `extractionProfile` ∈ `compatibleProfiles`, and chunk id within the transcript's current chunking under the policy `chunkSig`; plus local-only occurrences under the **same activity test** (R3 BLOCKER 5; legacy rows per §11).
4. **Aggregates** for every UNSETTLED proposal id with ≥1 active occurrence. **Shared ids first:** an id with ≥1 active *shared* occurrence is computed from shared occurrences ONLY — local-only occurrences of that id are ignored (R4 identical projection). An id with only local-only occurrences becomes a local-only proposal (flag `local_only = 1`, excluded from the shared projection dump). Rows written via a new `store.insertProjectedProposal(row)` (the table is empty after §7.1 reset): base = the occurrence with the highest recomputed `trustRank`, then highest `confidence`, then lowest `artifactId` (lexical) — its `evidence_path/span`, `source_record_hash`, `source_family`, `extraction_run_id (= artifactId)`, `source_kind` populate today's scalar columns, so existing readers keep working (R3 SHOULD-FIX schema mapping). `conversation_touched` = OR over the occurrences **that fed this row** — for a shared id, shared occurrences only (active or not, ever indexed: sticky); for a local-only id, its local occurrences (R6 taint BLOCKER — local evidence never changes a shared row's guard behaviour). The full occurrence list lives in a new `proposal_occurrence(occurrence_id PK, artifact_id, target_kind, target_id, source_key, body_hash, chunk_id, active, local_only)` table — the per-object evidence the current schema lacks.
5. **Verdicts**: apply §6 to every target with events: settled targets get their snapshot row (replacing any aggregate) and, for confirms, their trusted promotion — objects first, then relations, so endpoint checks see every confirmed object (this is the rebuild re-promotion; it runs on every reconcile).
5b. **Retry deterministic orphans (R6 rebuild-ordering BLOCKER).** `rebuild-ontos` already collects deterministic relations it skipped because an endpoint object did not exist (its orphan list). In sync mode it persists that list in local `deterministic_orphans`; after step 5 promotes confirmed objects, every orphan whose endpoints now exist **and whose domain/range holds against the endpoints' stored types** (the same check as step 5 and `confirmProposal` — R8 #3) is inserted (provenance `deterministic`, exactly as rebuild would have); one that fails the type check stays orphaned with a diagnostic. Orphans are recomputed on every rebuild, so they never go stale.
6. **Purge** is implicit: after the reset, an unsettled id with no active occurrence is simply never re-created.
7. **Watermarks** rewritten from: active shared artifacts **∪ legacy local watermarks**, each legacy row compared with **its own legacy definition** (R4 R3#6): records — 16-hex `extractionHash` of the current raw body; transcripts — sha256 of the current raw `.jsonl` bytes. Legacy watermarks count **only while the active `extractionProfile` equals `legacyProfile`** (the profile recorded locally at migration); the first profile change retires them for good (R5 #4), so a deliberate re-extraction reopens the backlog identically on both machines. A transcript is done iff all its current chunks are done.

The rebuild, reset and steps 3–7 run in one sqlite transaction. Deterministic in the file set; independent of import order and repetition.

**Who calls it:** session start; before any *decision* is made from the projection — `enrich-ontos --emit/--status/--ingest`, `enrich-conversation --scan/--emit/--ingest/--review/--confirm/--reject/--acquiesce/--correct` (for verdict CLIs: reconcile → precheck → write event → reconcile), the extraction runner before each batch. Read-only displays (dashboard `/api/extraction/items`, ambient recall hints) read the last projection and show its time; the dashboard triggers a background reconcile at most once per minute while open. A process lock (`_indexes/ontos-reconcile.lock`, stale-reclaimed like the run marker) serializes reconciles on one machine. Old single-source purge paths (`deleteUnconfirmedConversationProposals`, `--gc`) are not called in sync mode.

## 8. Durable confirmed knowledge

Verdict files are the ONLY durable record of LLM confirmations in sync mode. At migration (§11) every row of `conversation-confirmed.md` and every `ontos:` block entry is exported as a confirm event; from then on, **in sync mode `rebuild-ontos` skips those legacy inputs** (the category `ontos` file and the `ontos:` frontmatter block reader), so a winning reject can never be undone by a legacy file (R4 legacy-files BLOCKER). Deterministic relations with the same triple are untouched by either path. Sync mode never writes the legacy files; `--write-record` prints that it is disabled (R3 SHOULD-FIX). With sync disabled, both legacy readers work exactly as in 0.4.x.

## 9. Concurrency

Duplicate extraction of one revision by both machines before sync: both artifacts land, aggregates dedupe deterministically, cost is the only loss. No file is ever modified after creation and no shared file is rewritten, so sync cannot produce git conflicts.

## 10. Local-only state

Withheld sensitive occurrences, header-less transcripts, and legacy occurrences (`local_occurrence`, with `source_key`, `body_hash` or legacy hash, payload — durable copies under `data/ontos/local/`); `issued_requests`; source-hash cache; run markers; `failed_retryable` chunks; and the question cooldown, which moves out of the projection-owned proposal rows into its own local table `proposal_asked(target_kind, target_id, asked_at)` that reset never touches (R9 SHOULD-FIX). Local-only occurrences pass the same activity test as shared ones, so they disappear with their source revision. They contribute ONLY to ids that have no active shared occurrence (§7 step 4), so the shared projection is identical on all machines and the local one is a strict superset of it (extra `local_only` proposals), never a contradiction.

**Durable local store (R9 #2).** Everything local-only that must survive deleting `ontos.sqlite` lives under `data/ontos/local/` — a directory the instance `.gitignore` excludes (durable, never synced): withheld sensitive occurrences are written there as **local artifacts** (same format as §4, `outcome: proposals`, only the withheld candidates), **committed (tmp+rename) BEFORE** the shared artifact that marks the chunk/record done (R10 SHOULD-FIX: a crash between the two leaves the chunk retryable, never done-but-lost); the legacy export of §11 step 2 goes to `data/ontos/local/legacy.json`; local verdicts go to `data/ontos/local/verdict/`. Reconcile reads this directory as additional, machine-local inputs. Deleting the index therefore loses nothing; deleting `data/ontos/local/` loses only this machine's private extras (documented).

**Verdicts on local-only proposals (R8 #2, R9 #1).** A local-only proposal is marked `sensitive_local = 1` if ANY of its occurrences was withheld as sensitive (§4). A verdict on such a proposal is **never** written to `sync/`; it is a local verdict. Local verdicts are **scoped to the local projection only**:
- they settle a target only while that target has **no shared occurrence and no shared verdict**; once either exists, the local verdict is ignored and the target is projected from shared inputs exactly as on every other machine (the session-start report then asks once whether to re-decide it — the answer becomes a normal shared verdict, whose snapshot is built from shared occurrences only);
- an object confirmed only by a local verdict is promoted with `origin = 'local'`, a relation confirmed only by a local verdict is promoted with provenance `llm-local`; both are owned by the projection (reset deletes them) and are **excluded from the shared dump**. Neither can make anything appear in the shared graph: shared relation confirms (§6) **and deterministic orphan retry (§7 step 5b)** check endpoints against `origin ∈ {deterministic, projection}` only (R10 #2). Local-confirmed objects can serve local-only relations.
- **Legacy conversation-sourced local proposals are `sensitive_local = 1` by default** (R11 BLOCKER — their extraction-time sensitivity is unrecoverable, §11), unless the same fact already appears in a shared legacy file; legacy record-sourced ones are classified by the §4 sensitivity filter at migration. A verdict on them is therefore local unless the user explicitly re-decides it as shared after shared support exists.
- `sensitive_local` is evaluated only for ids with **no shared occurrence**; once a shared occurrence exists the id is a shared target, its re-decision verdict is a normal shared event, and its snapshot is built from the shared row only (R10 SHOULD-FIX).
A verdict on a non-sensitive local-only proposal (e.g. a legacy one) is a normal shared event with its snapshot; the other machine materialises the settled row from the snapshot alone.

## 11. Migration (honest)

1. **Settled verdicts → events** (both machines): each local `confirmed`/`rejected_at` becomes an event with `at = <date>T00:00:00.000Z`, `migrated: true`. **Conservative sensitivity rule (R9 R8#2, R10 #1).** Today's proposal tables do not store the extraction-time `sensitive` flag (verified: no such column), so historical sensitivity cannot be recovered. Therefore:
   - a legacy verdict whose fact **already appears in a shared legacy file** (`conversation-confirmed.md`, an `ontos:` block) adds no new exposure → shared event;
   - a legacy verdict on a **record-sourced** row → passes the §4 sensitivity filter → shared event, else local;
   - **every other legacy verdict on a conversation-sourced row → local verdict** under `data/ontos/local/verdict/`, never `sync/`, regardless of how innocuous its label looks. `npx enrich-ontos --sync-status` lists their count; the user can promote any of them later by re-deciding it, which writes a normal shared event. Same verdict exported twice = same settlement; contradictions surface as conflicts. Legacy `conversation-confirmed.md` rows and `ontos:` block entries are exported the same way.
   **Canonical legacy snapshot (R5 #3).** A migrated event's snapshot is built deterministically: if the local proposal row exists, copy its trust fields; otherwise (a legacy file entry with no row — the common case on the other machine) use the fixed legacy snapshot `{ legacy: true, trust: "low", trustRank: 1, verifiedBy: "self", confidence: <entry.confidence ?? 0.5>, evidenceKind: "self", score: 0, contested: false, conversationUse: "low", guardEligible: false, sourceKind: <"conversation" for conversation-confirmed.md, "record" for an ontos: block> }` plus the entry's triple/object fields (object type/label come from the legacy file's `ontos_objects`; a relation entry needs only its triple). The validator accepts exactly these two shapes. These fields only shape the settled *proposal* row; the trusted `llm` relation/object is what legacy confirms actually provided, and it is restored in full.
2. **Unsettled legacy proposals** → `data/ontos/local/legacy.json` (durable) and from it `local_occurrence` rows marked `legacy`, carrying the source path and the legacy hash they were extracted from (`source_record_hash` for records; the `conversation_extraction_state.content_hash` for transcripts). Their acquiescence/correction state is frozen into a `legacy_trust` snapshot and used as that proposal's starting trust; new events replay on top.
3. **Legacy watermarks** stay valid on their own machine while the legacy hash matches (§7 step 7). The other machine extracts such a source once. `npx enrich-ontos --sync-status` prints the expected one-time re-extraction count before sync is enabled.
4. **Cooldowns**: every non-null `asked_at` in the proposal tables is copied into `proposal_asked` before the first reset (R10 SHOULD-FIX).
5. No transcript hash migration is needed for sync (sync uses `bodyHash` only); legacy watermarks are compared with their own legacy definition.

## 12. Privacy

Artifacts add a curated list of candidate facts and ≤240-char quotes from sources already in the private repo. Sensitive candidates are never written (§4). `ontos.sync.enabled: false` keeps 0.4.x behaviour exactly.

## 13. Acceptance criteria

1. Extract W on A, sync, B: W done on B, same proposals for W (dump compare), no LLM call.
2. Edit W's body, sync without extracting: W pending on both; W-only unsettled proposals gone on both; settled ones stay.
3. R supported by W and T: change T → R survives; change W too → R purged on both unless settled.
4. Same file set imported in two orders and twice, and on a fresh index: byte-identical **shared projection** dumps (rows with `local_only = 0`, trusted `llm` rows), where the dump converts every `evidence_path` / evidence field to its data-relative key (R8 #4 — machines may have different data roots).
4b. A machine with an extra local-only occurrence of a shared id: shared dump still identical.
4c. A tampered sync file (name ≠ content hash): rejected identically on both machines, fresh or not.
4d. A forged artifact claiming `evidenceKind: explicit` for a conversation candidate: recomputed tier ≤ MEDIUM, not guard-eligible.
4e. Rules/vocabulary change without listing the old profile as compatible: old artifacts inactive, sources back in the backlog on both machines.
5. A confirms R offline; B rejects R with an earlier `at`; sync both: both show R rejected and absent from the trusted graph; the conflict is surfaced once. Same with R's legacy confirm in `conversation-confirmed.md`: still rejected after rebuild.
5b. Endpoint object E rejected (earlier) while relation R(E→X) confirmed: R settled-deferred on both, E absent. Then E's reject loses to an earlier confirm arriving later: after the next reconcile R is promoted, same as on a fresh index.
5d. An earlier object confirm gives an endpoint a type that violates R's domain/range: R settled-deferred.
5e. Migration on a machine that has only the legacy file (no local proposal rows): events carry the canonical legacy snapshot; trusted relations restored on a fresh index.
5f. Artifact written on A, imported on B: no A-machine absolute path in any B row or any shared file.
5g. A deterministic record starts defining object id E that a confirm had promoted: after rebuild + reconcile, E (deterministic) still exists and keeps its relations.
5h. A record's `relations:` entry targets an object that exists only through a confirm event: present after a fresh rebuild + reconcile.
5i. A has a local-only conversation occurrence for a shared record-sourced R: R's shared row (incl. `conversation_touched`, guard eligibility) identical on A and B.
5j. A chunk whose candidates were all withheld: done on both machines, no further LLM call.
5k. Artifacts for W and T; write a new artifact for W: T's unsettled proposal unchanged; dump equals a fresh index.
5l. Delete the record defining object E, sync; machine with an old index runs session start: a confirmed relation to E is deferred there exactly as on a fresh index.
5m. Change transcript T: `corroborationCount` for T-only evidence drops identically on an old and a fresh index.
5n. Drop profile P from `compatibleProfiles`, then write an unrelated artifact: P-only proposals gone, as on a fresh index.
5o. Confirm/reject a sensitive local-only proposal: no file under `sync/`; a file under `data/ontos/local/`; the verdict survives deleting `ontos.sqlite`.
5q. A local verdict exists for X; B later publishes a shared occurrence of X: A's shared dump equals B's; A is asked once to re-decide.
5r. A chunk yields only a sensitive candidate: after deleting `ontos.sqlite` on A, the candidate is back on A; never present on B.
5s. Migration of a rejected legacy row whose label trips the sensitivity filter: local verdict only.
5t. Ask about a proposal, run a full reconcile: the cooldown is still in force; same for a cooldown set before migration.
5u. Legacy rejected conversation-sourced row with an innocuous label: local verdict only. Confirming an UNSETTLED legacy conversation proposal after migration: local verdict only.
5z. Edit transcript T in place, then an unrelated CLI write: T's old proposals, evidence and watermark gone, as on a fresh index.
5y. An existing sync file's bytes change, then an unrelated CLI write: the changed file is rejected as on a fresh index.
5v. A locally confirmed sensitive object E is the endpoint of a deterministic orphan: orphan stays orphaned in the shared projection on A, as on B.
5w. B pulls A's artifact for T mid-session, then writes an artifact for W: T aggregated as on A.
5x. Crash between the local withheld artifact and the shared `withheld-only` artifact: chunk retried, candidate not lost.
5p. A deterministic orphan whose endpoint is later confirmed with an incompatible type: stays orphaned.
5c. A confirm snapshot for object id that a deterministic record also defines: deterministic object kept.
6. Confirm refused by precheck: no file. Crash after the event file, before reconcile: next reconcile applies it.
7. Fresh index (delete `ontos.sqlite`), rebuild + full reconcile: every settled confirm is back in the trusted graph, including a confirmed conversation object whose transcript no longer exists.
8. Reply after the source or any part of the request changed: nothing written.
9. Sensitive candidate: local-only on A, absent from every file; disappears on A when its source changes.
10. 2 of 3 chunks then completion across a restart: three chunk artifacts; transcript done on both.
11. Migration on both machines: identical settlements; legacy unsettled stay local and obey source edits; legacy watermarks honoured locally; `sync-status` estimate printed.
12. Concurrent confirms on A and B, git sync: no conflict.
13. `ontos.sync.enabled: false`: no files written, 0.4.x behaviour.

## 14. Open questions (owner)

1. Conflict surfacing: one-line session-start notice, or silent "first verdict wins"?
2. Default on update: enable sync, or opt-in for one release?

## 15. Implementation requirements from R13 (SOUND-WITH-CHANGES, BLOCKER 0)

R13 closed every remaining BLOCKER. These SHOULD-FIX items are binding for the implementation:

1. **Complete settlement snapshot.** Add `proposedAt`, `sourceResolved`, `targetResolved`, `sourceFamily`, `sourceRecordHash`, `evidenceKey` (data-relative) and `evidenceSpan` to the §5 snapshot; replay writes every proposal column from the snapshot (evidence path = `join(dataDir, evidenceKey)`), so a settled row recreated on a fresh index is column-for-column what the reader saw (decay uses `proposedAt` when `lastAcquiescedAt` is null).
2. **Request-affecting record inputs.** For records, the activity/watermark key is `recordInputHash` = sha256 over (LF-normalized body + canonical JSON of the deterministic-extraction output that `enrich-ontos` puts in the request), not the body alone. A frontmatter edit that changes the request therefore re-opens the record on both machines. Transcripts keep `bodyHash` (their request is fully determined by content + profile).
3. **Verdict CLI atomicity.** The reconcile lock is held across reconcile → precheck → event write → reconcile. Event and artifact files are created with exclusive create (`wx`); an existing name is never replaced.
4. **Stable inputs per reconcile.** Every source read by the rebuild and the hash pass records its content hash; before commit the reconcile re-verifies them and retries (max 3) if any changed mid-run, else aborts without committing and reports.
5. **Durable legacy retirement.** The first profile change writes `data/ontos/local/legacy-retired` (durable, local); legacy watermarks never count again even if the profile is switched back.
6. **Freshness of reads.** Read-only views show the projection time; every action launched from them (extract, confirm, reject) runs the fresh reconcile + recheck path. Verdict CLIs in sync mode never use legacy writeback.

## 16. Owner decisions taken as defaults (changeable)

- Conflicting verdicts across machines: surfaced once in the session-start report (safer than silent).
- Rollout: `ontos.sync.enabled` defaults to **false** for the first release (opt-in, with `npx enrich-ontos --sync-status` to preview migration effects); default-on is a later decision after real two-machine use.

## 17. Clarifications from the implementation review (2026-10-14)

- **Path rule scope.** "No absolute paths in shared files" applies to **path-typed fields** (`source.key`, evidence keys/paths, `raw.evidencePath`, `transcriptPath`, snapshot `evidenceKey`, and any field whose name ends in `Path`/`path`/`Key`). Those are normalized to data-relative keys or dropped, and the validator rejects an absolute value there. **Free text** (`quote`, `label`, message text, rule text) is a verbatim excerpt of a source that is already in the repo and must stay byte-exact for anchor validation; it is NOT path-scrubbed (Codex impl-review #2 resolved by scoping, not by scrubbing quotes).
- **Data keys** additionally reject `:`, control characters (incl. NUL), Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`, `CONIN$`, `CONOUT$`) as any segment, `.git` as any segment, and length > 1024 — so a key resolves the same way on every OS.
- **Symlinks/junctions.** Writers refuse to write if any component from `dataDir` down to the target directory is a symlink/junction (lstat walk). Readers never follow a symlinked directory entry. A source key is resolved only if its `realpath` stays inside `realpath(dataDir)`; otherwise the source is treated as absent.
- **Sensitive candidates** are refused by the shared writer and by the shared-file validator (`raw.sensitive === true` or the sensitivity filter flags it); they can only be written via the local writer.
- **Duplicate files.** Files with the same id (e.g. a copy in another `YYYY/MM` directory) are de-duplicated by id after validation (identical payloads by construction); a file whose directory does not match the date derived from its own timestamp is rejected.
- **Record anchors**: anchor text (`raw.quote`, else a text `raw.evidenceSpan`) that is PRESENT must occur in the current record body, else the candidate is skipped (a fabricated quote is refused). An ABSENT anchor is allowed, exactly as `enrich-ontos --ingest` accepts it today — the record itself is the evidence, and 1246 of 1730 (72%) record proposals on the author instance carry no span (measured 2026-10-14); failing closed would silently drop them in sync mode. Conversation candidates still require an anchor.
- **Source-hash cache (REVISES §7 step 2 "rehash every source, no cache", 2026-10-14).** Reason: measured on the real instance, the sync session start took ≈10.5 s vs 1.1 s with the flag off (`rebuild-ontos` alone 7.2 s); the CPU profile was 36.5 % sha256, 17.2 % `parseTranscript`, ≈17 % lstat/read — i.e. re-hashing and re-parsing ≈1 GB of unchanged transcripts on every start. Rule now:
  - A machine-local table `source_hash_cache(kind, source_key, size, mtime_ns, ctime_ns, body_hash, input_hash, raw16, raw_sha256, header_id)` (sqlite, never shared). A cached hash is reused only if **size + mtimeNs + ctimeNs (bigint stat) all match**; otherwise the source is re-read and re-hashed and the row replaced. Rows of vanished sources are pruned at commit. The stat is taken BEFORE the read, so a write racing the read can only cause a miss later, never a stale hit. Within one attempt the input ledger keeps the FIRST observation of every path (stat signature, or content hash in full mode); any later stat/read that differs — e.g. a lazy read after a cache hit — marks the input changed (§15.4 retry), it never replaces the first one. A known source that is ABSENT when resolved is tracked as absent; its reappearance before commit is a change too.
  - **Full verification** (cache ignored, every source re-read and re-hashed, §15.4 commit check by content hash) runs on the **first sync reconcile**, whenever the last one is **older than 24 h** (or stamped more than 5 min in the FUTURE — a corrected clock must not stretch the interval), and on **`rebuild-ontos --full`**. Its completion is stamped in `sync_state.last_full_verify_at`. Otherwise the §15.4 re-verify compares stat signatures (no re-read).
  - **Lazy transcript parsing.** A transcript is parsed/chunked only when an ACTIVE occurrence needs an anchor check or when a chunk listing is needed for a transcript that HAS artifacts (watermark completeness); other transcripts need only their (cached) hash. A record body is likewise read only for an anchor check. `watermarks.transcripts[].chunks` is `null` when the listing was never needed.
  - Known limit (accepted): an edit that leaves size, mtime AND ctime unchanged (only possible by tampering with timestamps below userland, or a filesystem with coarse timestamps and a same-size edit within one tick) is missed until the next full verification — at most 24 h. Restoring mtime alone is still detected, because ctime moves.
  - **Backups:** at most the 3 newest `ontos.pre-sync-*.sqlite` are kept, newest by FILE mtime (tie → name), not by the timestamp in the name; older ones are deleted only after a new backup succeeded.
  - Measured on a scratch copy of the full real data (records + 1.1 GB normalized transcripts; 1218 objects, 513 relations, 3441 pending proposals), `rebuild-ontos` in sync mode, wall time: **first sync reconcile (backup + legacy export + full verify) 12.8 s; second run, cache warm 1.6 s (repeat 1.5 s); `--full` 6.1 s.** The shared projection dump was byte-identical after a warm run and after `--full`.
