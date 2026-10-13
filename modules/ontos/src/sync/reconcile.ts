/**
 * Extraction sync — the projection (design §6, §7). Every reconcile is FULL:
 *
 *   deterministic rebuild (sync mode) → resetSyncProjection() → steps 1–7 + 5b
 *
 * all inside ONE sqlite transaction, reading current files only. The result is a pure
 * function of (records + transcripts + sync files + this machine's local files), so the
 * same file set yields the same shared projection on every machine, in any import order,
 * on an old index or a fresh one. Nothing here is called by the existing CLI paths yet.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { OntosStore } from "../sqlite/store.js";
import { makeRelId } from "../sqlite/store.js";
import type { ObjectType, RelationType } from "../types.js";
import { parseFrontmatter } from "../internal/frontmatter.js";
import { listRecords, rebuildDeterministic, type RebuildResult } from "../rebuild.js";
import { DOMAIN_RANGE, RELATION_TYPES, domainRangeViolated, typeFromId } from "../enrich/domain-range.js";
import { tierProposal } from "../enrich/tier.js";
import {
  anchorValid,
  chunkMessages,
  parseTranscript,
  quoteHash,
  tierObjectProposal,
  validateObjectProposal,
  type TranscriptMessage,
} from "../enrich/conversation.js";
import { candidateSensitivity } from "../enrich/sensitivity.js";
import { evidenceKindFromVerifiedBy, initialScore } from "../enrich/trust-policy.js";
import { listEnrichableRecords } from "../enrich/status.js";
import type { ObjectProposal, RelationProposal } from "../enrich/types.js";
import { bodyHash, parseStrictUtc, toDataKey } from "./canonical.js";
import { chunkSigOf, recordInputHashFor } from "./hashes.js";
import {
  hasSymlinkInChain,
  InputLedger,
  localRoot,
  readSyncInputs,
  resolveSourcePath,
  type LoadedArtifact,
  type LoadedVerdict,
} from "./io.js";
import {
  keyToPath,
  objectRowFromSnapshot,
  relationRowFromSnapshot,
  snapshotToObjectRow,
  snapshotToRelationRow,
} from "./snapshot.js";
import { validateSnapshot } from "./validate.js";
import { isDataKey } from "./canonical.js";
import type { ArtifactCandidate, ObjectSnapshot, RelationSnapshot, SyncDiagnostic, TargetKind, VerdictEvent } from "./types.js";

export interface ReconcileOptions {
  /** The extraction profile current extraction runs under (§3). */
  readonly activeProfile: string;
  /** model-policy `compatibleProfiles`; default = [activeProfile]. */
  readonly compatibleProfiles?: readonly string[];
  /** The policy chunking (`chunkSig`) — never CLI flags. Default 6000/1 (today's defaults). */
  readonly chunk?: { readonly maxChars: number; readonly overlap: number };
  /** Normalized transcript root; default `<dataDir>/_session-archive/normalized`. */
  readonly transcriptsDir?: string;
  /** §15.4 — attempts before aborting when inputs keep changing mid-run (default 3). */
  readonly maxAttempts?: number;
  /** Clock for the rebuild's link-candidate stale stamp. */
  readonly nowISO?: string;
  /** Test hook: runs inside the transaction right before the input re-verification. */
  readonly beforeCommit?: (attempt: number) => void;
}

export interface CandidateSkip {
  readonly artifactId: string;
  readonly index: number;
  readonly reason: string;
}

export interface ReconcileResult {
  /** false = inputs kept changing mid-run; nothing was committed (§15.4). */
  readonly committed: boolean;
  readonly attempts: number;
  readonly changedInputs: readonly string[];
  /** Files rejected by the reader (name/id/payload, schema, absolute paths…). */
  readonly diagnostics: readonly SyncDiagnostic[];
  /** Candidates that failed an importer re-check (skipped, never fatal). */
  readonly skipped: readonly CandidateSkip[];
  /** Later opposite verdicts on a settled target (kept, ignored, surfaced). */
  readonly conflicts: readonly { targetKind: TargetKind; targetId: string; winner: string; losers: string[] }[];
  /** Settled-confirmed relations with no trusted edge yet (retried every reconcile). */
  readonly deferred: readonly { relId: string; reason: string }[];
  /** Deterministic orphans after the §7 step 5b retry. */
  readonly orphans: readonly { relId: string; status: string; reason: string | null }[];
  /** Local verdicts ignored because the target now has shared support (ask to re-decide). */
  readonly ignoredLocalVerdicts: readonly { eventId: string; targetKind: TargetKind; targetId: string }[];
  /** §7 step 7 — the done-set the watermarks are rewritten from. */
  readonly watermarks: {
    readonly records: readonly { key: string; inputHash: string; via: "artifact" | "legacy" }[];
    readonly transcripts: readonly { transcriptId: string; key: string; bodyHash: string; chunks: number; via: "artifact" | "legacy" }[];
  };
  readonly legacyRetired: boolean;
  readonly rebuild: Omit<RebuildResult, "orphanList" | "diagnostics"> | null;
}

class InputsChanged extends Error {
  constructor(readonly paths: string[]) {
    super(`inputs changed mid-reconcile: ${paths.length} file(s)`);
  }
}

// ── source state ─────────────────────────────────────────────────────────────

interface RecordState {
  readonly kind: "record";
  readonly exists: boolean;
  readonly body: string;
  readonly bodyHash: string;
  readonly inputHash: string;
  readonly rawBodyHash16: string; // legacy extractionHash (16-hex of the RAW body)
}
interface TranscriptState {
  readonly kind: "conversation";
  readonly exists: boolean;
  readonly bodyHash: string;
  readonly rawSha256: string; // legacy watermark definition (raw .jsonl bytes)
  readonly transcriptId: string | null; // header id only (§3)
  readonly chunkIds: ReadonlySet<string>;
  readonly messagesById: ReadonlyMap<string, TranscriptMessage>;
}
type SourceState = RecordState | TranscriptState;

const RECORD_ROOTS: readonly [string, string][] = [
  ["worklog/", "worklog"],
  ["decision-log/", "decision"],
  ["_memory/", "memory"],
];

function categoryForKey(key: string): string | null {
  for (const [prefix, cat] of RECORD_ROOTS) if (key.startsWith(prefix)) return cat;
  return null;
}

// ── occurrences ──────────────────────────────────────────────────────────────

interface Occurrence {
  readonly targetKind: TargetKind;
  readonly targetId: string;
  readonly artifactId: string;
  readonly index: number;
  readonly local: boolean;
  readonly active: boolean;
  readonly sensitive: boolean;
  readonly conversation: boolean;
  readonly sourceKey: string;
  readonly bodyHash: string;
  readonly chunkId: string | null;
  /** Recomputed row (null for an inactive occurrence — it only carries taint). */
  readonly relation?: RelationProposal;
  readonly object?: ObjectProposal;
  readonly evidence?: {
    readonly transcriptId: string;
    readonly messageId: string;
    readonly quoteHash: string;
    readonly speaker: string | null;
    readonly messageAt: string | null;
    readonly spanStart: number | null;
    readonly spanEnd: number | null;
  };
}

const tkey = (kind: TargetKind, id: string): string => `${kind}\n${id}`;

function eventOrder(a: VerdictEvent, b: VerdictEvent): number {
  const d = parseStrictUtc(a.at) - parseStrictUtc(b.at);
  if (d !== 0) return d;
  return a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0;
}

function occOrder(a: Occurrence, b: Occurrence): number {
  const ra = (a.relation?.trustRank ?? a.object?.trustRank ?? 0) as number;
  const rb = (b.relation?.trustRank ?? b.object?.trustRank ?? 0) as number;
  if (ra !== rb) return rb - ra;
  const ca = a.relation?.confidence ?? a.object?.confidence ?? 0;
  const cb = b.relation?.confidence ?? b.object?.confidence ?? 0;
  if (ca !== cb) return cb - ca;
  if (a.artifactId !== b.artifactId) return a.artifactId < b.artifactId ? -1 : 1;
  return a.index - b.index;
}

const NUMERIC_SPAN = /^\s*\d+\s*[-–:]\s*\d+\s*$/;

/**
 * Full reconcile (§7). Retries up to `maxAttempts` when an input file changes mid-run
 * (§15.4); returns `committed: false` (nothing written) if they never settle.
 *
 * Serialisation: the whole retry loop runs inside ONE `BEGIN IMMEDIATE` transaction (the
 * database write lock, waited for up to the busy timeout), each attempt as a nested
 * savepoint that rolls back on a mid-run input change. Called inside an open transaction
 * (the verdict outbox), the loop is itself a savepoint of the caller's locked transaction.
 */
export function reconcileSynced(store: OntosStore, dataDir: string, opts: ReconcileOptions): ReconcileResult {
  return store.writeTransaction(() => reconcileLocked(store, dataDir, opts));
}

function reconcileLocked(store: OntosStore, dataDir: string, opts: ReconcileOptions): ReconcileResult {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
  let lastChanged: string[] = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let result: ReconcileResult | null = null;
    try {
      store.transaction(() => {
        result = reconcileOnce(store, dataDir, opts, attempt);
      });
    } catch (e) {
      if (e instanceof InputsChanged) {
        lastChanged = e.paths;
        continue;
      }
      throw e;
    }
    return result as unknown as ReconcileResult;
  }
  const rel = (p: string): string => toDataKey(dataDir, p) ?? p;
  return {
    committed: false,
    attempts: maxAttempts,
    changedInputs: lastChanged.map(rel),
    diagnostics: [],
    skipped: [],
    conflicts: [],
    deferred: [],
    orphans: [],
    ignoredLocalVerdicts: [],
    watermarks: { records: [], transcripts: [] },
    legacyRetired: false,
    rebuild: null,
  };
}

function reconcileOnce(store: OntosStore, dataDir: string, opts: ReconcileOptions, attempt: number): ReconcileResult {
  const ledger = new InputLedger();
  const compatible = new Set(opts.compatibleProfiles ?? [opts.activeProfile]);
  const chunkPolicy = opts.chunk ?? { maxChars: 6000, overlap: 1 };
  const transcriptsDir = opts.transcriptsDir ?? join(dataDir, "_session-archive", "normalized");

  // Step 1 — every artifact / verdict file, verified name ↔ id ↔ payload.
  const inputs = readSyncInputs(dataDir, ledger);

  // Deterministic rebuild (sync mode: legacy confirmed-knowledge inputs skipped, §8).
  const rb = rebuildDeterministic(store, dataDir, {
    syncMode: true,
    readText: (p) => ledger.readText(p),
    listRecords: (root) => ledger.listing(`rebuild:${root}`, () => listRecords(root)),
    nowISO: opts.nowISO,
  });
  // §7.1 reset — the previous projection is discarded, never undone in place.
  store.resetSyncProjection();

  // Step 2 — rehash every known source (no cache across reconciles).
  const sources = new Map<string, SourceState>();
  const recordState = (key: string, categoryHint: string): RecordState => {
    const ck = `record\n${key}`;
    const hit = sources.get(ck);
    if (hit) return hit as RecordState;
    const path = keyToPath(dataDir, key);
    // §17: resolved only when no component is a symlink/junction and realpath stays inside.
    const safe = resolveSourcePath(dataDir, key);
    const text = safe === null ? null : ledger.readText(safe);
    let st: RecordState;
    if (text === null) {
      st = { kind: "record", exists: false, body: "", bodyHash: "", inputHash: "", rawBodyHash16: "" };
    } else {
      const { frontmatter, body } = parseFrontmatter(text);
      const category = (categoryForKey(key) ?? categoryHint) as never;
      st = {
        kind: "record",
        exists: true,
        body,
        bodyHash: bodyHash(body),
        inputHash: recordInputHashFor({ path, category, frontmatter, body }),
        rawBodyHash16: createHash("sha256").update(body).digest("hex").slice(0, 16),
      };
    }
    sources.set(ck, st);
    return st;
  };
  const transcriptState = (key: string): TranscriptState => {
    const ck = `conversation\n${key}`;
    const hit = sources.get(ck);
    if (hit) return hit as TranscriptState;
    const safe = resolveSourcePath(dataDir, key);
    const buf = safe === null ? null : ledger.read(safe);
    let st: TranscriptState;
    if (buf === null) {
      st = {
        kind: "conversation",
        exists: false,
        bodyHash: "",
        rawSha256: "",
        transcriptId: null,
        chunkIds: new Set(),
        messagesById: new Map(),
      };
    } else {
      const text = buf.toString("utf8");
      const parsed = parseTranscript(text.split(/\r?\n/), "");
      const chunks = chunkMessages(parsed.messages, chunkPolicy);
      st = {
        kind: "conversation",
        exists: true,
        bodyHash: bodyHash(text),
        rawSha256: createHash("sha256").update(buf).digest("hex"),
        transcriptId: parsed.transcriptId || null,
        chunkIds: new Set(chunks.map((c) => c.chunkId)),
        messagesById: new Map(parsed.messages.map((m) => [m.id, m])),
      };
    }
    sources.set(ck, st);
    return st;
  };
  const knownRecords = ledger
    .listing(`records:${dataDir}`, () => listEnrichableRecords(dataDir))
    .map((r) => ({ key: toDataKey(dataDir, r.path), category: r.category }))
    .filter((r): r is { key: string; category: typeof r.category } => r.key !== null)
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const r of knownRecords) recordState(r.key, r.category);
  const knownTranscripts: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".jsonl")) {
        const k = toDataKey(dataDir, p);
        if (k) knownTranscripts.push(k);
      }
    }
  };
  // The walk never follows a symlinked entry and skips a symlinked root (§17) — the same rule
  // resolveSourcePath applies to keys, so listing and key resolution always agree.
  // Registered with the ledger: a transcript that appears/vanishes mid-run forces a retry.
  ledger.listing(`transcripts:${transcriptsDir}`, () => {
    knownTranscripts.length = 0;
    if (!hasSymlinkInChain(dataDir, transcriptsDir)) walk(transcriptsDir);
    return [...knownTranscripts];
  });
  for (const k of knownTranscripts) transcriptState(k);

  // Step 3 — occurrences (shared + local), each candidate re-checked; tier RECOMPUTED (§0).
  const hasDeterministic = (relId: string): boolean => store.relationProvenance(relId) === "deterministic";
  const skipped: CandidateSkip[] = [];
  const occurrences: Occurrence[] = [];
  const artifactActive = new Map<string, boolean>();
  const sortedArtifacts = [...inputs.artifacts].sort((a, b) =>
    a.local !== b.local ? (a.local ? 1 : -1) : a.artifact.artifactId < b.artifact.artifactId ? -1 : 1,
  );
  for (const la of sortedArtifacts) {
    const a = la.artifact;
    const profileOk = compatible.has(a.extractionProfile);
    let active = false;
    let st: SourceState;
    if (a.source.kind === "record") {
      const rs = recordState(a.source.key, a.source.category);
      st = rs;
      active = profileOk && rs.exists && rs.inputHash === a.source.inputHash;
    } else {
      const ts = transcriptState(a.source.key);
      st = ts;
      active =
        profileOk &&
        ts.exists &&
        ts.bodyHash === a.source.bodyHash &&
        ts.transcriptId !== null &&
        ts.transcriptId === a.source.transcriptId &&
        a.chunk !== null &&
        ts.chunkIds.has(a.chunk.id);
    }
    artifactActive.set(a.artifactId, active);
    a.candidates.forEach((c, index) => {
      const occ = buildOccurrence(la, c, index, active, st, dataDir, hasDeterministic);
      if ("reason" in occ) skipped.push({ artifactId: a.artifactId, index, reason: occ.reason });
      else occurrences.push(occ);
    });
  }

  // Legacy (§11.2): unsettled legacy proposals become LOCAL-ONLY occurrences, active while
  // their source still matches its legacy hash — REGARDLESS of profile. Only the legacy
  // WATERMARKS retire on a profile change (§15.5, `legacyLive` below).
  const legacyDiagnostics: SyncDiagnostic[] = [];
  const legacy = readLegacy(dataDir, ledger, legacyDiagnostics);
  const markerPath = join(localRoot(dataDir), "legacy-retired");
  const retiredMarker = existsSync(markerPath);
  const legacyRetired = retiredMarker || (!!legacy && legacy.legacyProfile !== opts.activeProfile);
  const legacyLive = !!legacy && !legacyRetired; // watermarks only
  if (legacy) {
    legacy!.occurrences.forEach((lo, index) => {
      let active: boolean;
      if (lo.sourceKind === "record") {
        const rs = recordState(lo.sourceKey, categoryForKey(lo.sourceKey) ?? "worklog");
        active = rs.exists && rs.rawBodyHash16 === lo.legacyHash;
      } else {
        const ts = transcriptState(lo.sourceKey);
        active = ts.exists && ts.rawSha256 === lo.legacyHash;
      }
      const flags = { localOnly: true, sensitiveLocal: lo.sensitive };
      const base = {
        targetKind: lo.target.kind,
        targetId: lo.target.id,
        artifactId: "legacy",
        index,
        local: true,
        active,
        sensitive: lo.sensitive,
        conversation: lo.sourceKind === "conversation" || lo.row.sourceKind === "conversation" || lo.row.conversationTouched,
        sourceKey: lo.sourceKey,
        bodyHash: lo.legacyHash,
        chunkId: null,
      };
      if (lo.target.kind === "relation") {
        occurrences.push({ ...base, relation: active ? relationRowFromSnapshot(lo.row as RelationSnapshot, dataDir, null, flags) : undefined });
      } else {
        occurrences.push({ ...base, object: active ? objectRowFromSnapshot(lo.row as ObjectSnapshot, dataDir, null, flags) : undefined });
      }
    });
  }

  // Index occurrences by target.
  const byTarget = new Map<string, Occurrence[]>();
  for (const o of occurrences) {
    const k = tkey(o.targetKind, o.targetId);
    (byTarget.get(k) ?? byTarget.set(k, []).get(k)!).push(o);
  }
  const sharedActive = (k: string): Occurrence[] => (byTarget.get(k) ?? []).filter((o) => !o.local && o.active);
  const localActive = (k: string): Occurrence[] => (byTarget.get(k) ?? []).filter((o) => o.local && o.active);

  // Verdicts by target.
  const verdictsBy = new Map<string, { shared: VerdictEvent[]; local: VerdictEvent[] }>();
  for (const lv of inputs.verdicts) {
    const k = tkey(lv.event.target.kind, lv.event.target.id);
    const slot = verdictsBy.get(k) ?? verdictsBy.set(k, { shared: [], local: [] }).get(k)!;
    (lv.local ? slot.local : slot.shared).push(lv.event);
  }
  for (const slot of verdictsBy.values()) {
    slot.shared.sort(eventOrder);
    slot.local.sort(eventOrder);
  }

  // §6 settlement — first confirm/reject by (epoch ms, eventId). Local verdicts settle only a
  // target with NO active shared occurrence and NO shared verdict (§10).
  const settled = new Map<string, { event: VerdictEvent; local: boolean }>();
  const conflicts: { targetKind: TargetKind; targetId: string; winner: string; losers: string[] }[] = [];
  const ignoredLocal: { eventId: string; targetKind: TargetKind; targetId: string }[] = [];
  const localScope = (k: string): boolean => {
    const slot = verdictsBy.get(k);
    return sharedActive(k).length === 0 && (slot?.shared.length ?? 0) === 0;
  };
  for (const [k, slot] of [...verdictsBy.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const pick = (evs: VerdictEvent[]): VerdictEvent | null =>
      evs.find((e) => e.kind === "confirm" || e.kind === "reject") ?? null;
    let win = pick(slot.shared);
    let local = false;
    let pool = slot.shared;
    if (!win && localScope(k)) {
      win = pick(slot.local);
      local = true;
      pool = slot.local;
    } else if (slot.local.length > 0 && !localScope(k)) {
      for (const e of slot.local) ignoredLocal.push({ eventId: e.eventId, targetKind: e.target.kind, targetId: e.target.id });
    }
    if (!win) continue;
    settled.set(k, { event: win, local });
    const losers = pool
      .filter((e) => e !== win && (e.kind === "confirm" || e.kind === "reject") && e.kind !== win!.kind)
      .map((e) => e.eventId);
    if (losers.length) conflicts.push({ targetKind: win.target.kind, targetId: win.target.id, winner: win.eventId, losers });
  }

  // Occurrence rows (all of them — the per-object evidence the proposal tables lack).
  for (const o of occurrences) {
    store.insertOccurrence({
      occurrenceId: `${o.artifactId}#${o.index}`,
      artifactId: o.artifactId,
      targetKind: o.targetKind,
      targetId: o.targetId,
      sourceKey: o.sourceKey,
      bodyHash: o.bodyHash,
      chunkId: o.chunkId,
      active: o.active,
      localOnly: o.local,
    });
  }

  const insertEvidence = (occs: Occurrence[]): void => {
    for (const o of occs) {
      if (o.targetKind !== "relation" || !o.evidence) continue;
      store.insertProjectedEvidence({
        relId: o.targetId,
        transcriptId: o.evidence.transcriptId,
        messageId: o.evidence.messageId,
        spanStart: o.evidence.spanStart,
        spanEnd: o.evidence.spanEnd,
        quoteHash: o.evidence.quoteHash,
        speaker: o.evidence.speaker,
        runId: o.artifactId,
        messageAt: o.evidence.messageAt,
      });
    }
  };

  // Step 4 — aggregates for every UNSETTLED id with >= 1 active occurrence, shared first.
  const targetKeys = [...byTarget.keys()].sort();
  for (const k of targetKeys) {
    if (settled.has(k)) continue;
    const shared = sharedActive(k);
    const localOnly = shared.length === 0;
    const feeding = localOnly ? localActive(k) : shared;
    if (feeding.length === 0) continue; // §7 step 6: purge is implicit
    const all = byTarget.get(k)!;
    // conversation_touched = OR over the occurrences that fed this row: shared ids — every
    // shared occurrence, active or not (sticky); local-only ids — their local occurrences.
    const taintPool = localOnly ? all.filter((o) => o.local) : all.filter((o) => !o.local);
    const touched = taintPool.some((o) => o.conversation);
    const sensitiveLocal = localOnly && all.some((o) => o.local && o.sensitive);
    const base = [...feeding].sort(occOrder)[0];
    if (base.targetKind === "relation") {
      const r = base.relation!;
      store.insertProjectedProposal({ ...r, conversationTouched: touched, localOnly, sensitiveLocal });
    } else {
      const ob = base.object!;
      store.insertProjectedObjectProposal({ ...ob, conversationTouched: touched, localOnly, sensitiveLocal });
    }
    store.recomputeProposalDerived(base.targetKind, base.targetId);
    insertEvidence(feeding);
    // §6 unsettled trust: replay ALL acquiesce/correct events with today's arithmetic, via
    // the store's own functions (same SCORE constants + sameUtcDay rule + recomputeDerived).
    const slot = verdictsBy.get(k);
    const evs = [...(slot?.shared ?? []), ...(localOnly ? (slot?.local ?? []) : [])].sort(eventOrder);
    for (const e of evs) {
      if (e.kind === "acquiesce") {
        const strength = e.strong ? "strong" : "weak";
        if (base.targetKind === "relation") store.recordAcquiescence(base.targetId, strength, e.at);
        else store.recordObjectAcquiescence(base.targetId, strength, e.at);
      } else if (e.kind === "correct") {
        if (base.targetKind === "relation") store.recordCorrection(base.targetId, e.at);
        else store.recordObjectCorrection(base.targetId, e.at);
      }
    }
  }

  // Step 5 — settled targets: the winning snapshot verbatim, then promotions (objects first).
  const settledKeys = [...settled.keys()].sort();
  for (const k of settledKeys) {
    const { event, local } = settled.get(k)!;
    const all = byTarget.get(k) ?? [];
    const flags = { localOnly: local, sensitiveLocal: local && all.some((o) => o.local && o.sensitive) };
    if (event.target.kind === "relation") store.insertProjectedProposal(snapshotToRelationRow(event, dataDir, flags));
    else store.insertProjectedObjectProposal(snapshotToObjectRow(event, dataDir, flags));
    insertEvidence(local ? localActive(k) : sharedActive(k));
  }
  for (const k of settledKeys) {
    const { event, local } = settled.get(k)!;
    if (event.kind !== "confirm" || event.target.kind !== "object") continue;
    const s = event.snapshot as ObjectSnapshot;
    store.insertProjectedObject(
      {
        id: s.id,
        type: s.type as ObjectType,
        subtype: (s.subtype as never) ?? null,
        label: s.label,
        source: s.evidenceKey ? keyToPath(dataDir, s.evidenceKey) : "conversation",
        privacy: null,
      },
      local ? "local" : "projection",
    );
  }
  const deferred: { relId: string; reason: string }[] = [];
  const SHARED_ORIGINS = new Set(["deterministic", "projection"]);
  for (const k of settledKeys) {
    const { event, local } = settled.get(k)!;
    if (event.kind !== "confirm" || event.target.kind !== "relation") continue;
    const s = event.snapshot as RelationSnapshot;
    if (store.relationProvenance(s.relId) !== null) continue; // never overwrite a deterministic triple
    const src = store.objectOrigin(s.sourceId);
    const tgt = store.objectOrigin(s.targetId);
    const allowed = (o: { origin: string } | null): boolean => !!o && (local || SHARED_ORIGINS.has(o.origin));
    if (!allowed(src) || !allowed(tgt)) {
      deferred.push({ relId: s.relId, reason: "endpoint missing in the " + (local ? "local" : "shared") + " projection" });
      continue;
    }
    if (domainRangeViolated(s.rel as RelationType, src!.type as ObjectType, tgt!.type as ObjectType)) {
      deferred.push({ relId: s.relId, reason: `domain/range: ${src!.type} ${s.rel} ${tgt!.type}` });
      continue;
    }
    store.insertProjectedRelation({
      relId: s.relId,
      rel: s.rel as RelationType,
      sourceId: s.sourceId,
      targetId: s.targetId,
      provenance: local ? "llm-local" : "llm",
      confidence: s.confidence,
      confirmed: event.at.slice(0, 10),
      evidence: s.evidenceKey ? keyToPath(dataDir, s.evidenceKey) : null,
    });
  }

  // Step 5b — retry deterministic orphans against SHARED-projection endpoints only.
  const orphans: { relId: string; status: string; reason: string | null }[] = [];
  for (const o of store.deterministicOrphans()) {
    const src = store.objectOrigin(o.sourceId);
    const tgt = store.objectOrigin(o.targetId);
    let status: string;
    let reason: string | null = null;
    if (!src || !tgt || !SHARED_ORIGINS.has(src.origin) || !SHARED_ORIGINS.has(tgt.origin)) {
      status = "missing-endpoint";
      reason = `endpoint not in the shared projection (${!src || !SHARED_ORIGINS.has(src.origin) ? o.sourceId : o.targetId})`;
    } else if (domainRangeViolated(o.rel, src.type as ObjectType, tgt.type as ObjectType)) {
      status = "type-mismatch";
      reason = `domain/range: ${src.type} ${o.rel} ${tgt.type}`;
    } else {
      store.upsertRelation({
        relId: o.relId,
        rel: o.rel,
        sourceId: o.sourceId,
        targetId: o.targetId,
        provenance: o.provenance,
        confidence: o.confidence,
        confirmed: o.confirmed,
        evidence: o.evidence,
      });
      status = "inserted";
    }
    store.setOrphanStatus(o.relId, status, reason);
    orphans.push({ relId: o.relId, status, reason });
  }

  // Local cooldowns survive every reset (§10).
  store.applyAskedCooldowns();

  // Step 7 — watermarks: active shared artifacts ∪ legacy local watermarks.
  const doneRecords: { key: string; inputHash: string; via: "artifact" | "legacy" }[] = [];
  const doneTranscripts: { transcriptId: string; key: string; bodyHash: string; chunks: number; via: "artifact" | "legacy" }[] = [];
  const activeShared = inputs.artifacts.filter((la) => !la.local && artifactActive.get(la.artifact.artifactId));
  for (const r of knownRecords) {
    const st = recordState(r.key, r.category);
    if (!st.exists) continue;
    if (activeShared.some((la) => la.artifact.source.kind === "record" && la.artifact.source.key === r.key)) {
      doneRecords.push({ key: r.key, inputHash: st.inputHash, via: "artifact" });
    } else if (legacyLive && legacy!.records.some((l) => l.key === r.key && l.extractionHash === st.rawBodyHash16)) {
      doneRecords.push({ key: r.key, inputHash: st.inputHash, via: "legacy" });
    }
  }
  for (const k of knownTranscripts) {
    const st = transcriptState(k);
    if (!st.exists || st.transcriptId === null) continue; // header-less: never eligible for sync
    const doneChunks = new Set(
      activeShared
        .filter((la) => la.artifact.source.kind === "conversation" && la.artifact.source.key === k && la.artifact.chunk)
        .map((la) => la.artifact.chunk!.id),
    );
    const all = [...st.chunkIds];
    if (all.length > 0 && all.every((c) => doneChunks.has(c))) {
      doneTranscripts.push({ transcriptId: st.transcriptId, key: k, bodyHash: st.bodyHash, chunks: all.length, via: "artifact" });
    } else if (legacyLive && legacy!.transcripts.some((l) => l.key === k && l.contentHash === st.rawSha256)) {
      doneTranscripts.push({ transcriptId: st.transcriptId, key: k, bodyHash: st.bodyHash, chunks: all.length, via: "legacy" });
    }
  }

  // Persist the done-set into the local watermark tables, in THIS transaction (§7 step 7):
  // the tables are rewritten from scratch, so a stale row can never outlive its source.
  const latestCompleted = (pred: (la: LoadedArtifact) => boolean): string | null =>
    activeShared.filter(pred).reduce<string | null>((m, la) => (m === null || la.artifact.completedAt > m ? la.artifact.completedAt : m), null);
  store.clearSyncWatermarks();
  for (const w of doneRecords) {
    const st = recordState(w.key, "worklog");
    const byKey = (la: LoadedArtifact): boolean => la.artifact.source.kind === "record" && la.artifact.source.key === w.key;
    store.setExtractionState(
      keyToPath(dataDir, w.key),
      w.via === "artifact" ? w.inputHash : st.rawBodyHash16,
      w.via === "artifact" ? latestCompleted(byKey) : null,
    );
  }
  for (const w of doneTranscripts) {
    const st = transcriptState(w.key);
    const byKey = (la: LoadedArtifact): boolean => la.artifact.source.kind === "conversation" && la.artifact.source.key === w.key;
    const legacyEntry = legacy?.transcripts.find((l) => l.key === w.key);
    store.markTranscriptExtracted({
      transcriptId: w.transcriptId,
      contentHash: w.via === "artifact" ? w.bodyHash : st.rawSha256,
      proposalCount: activeShared.filter((la) => byKey(la) && la.artifact.outcome === "proposals").length,
      extractorVersion: null,
      extractedAt:
        w.via === "artifact" ? latestCompleted(byKey) : (legacyEntry?.extractedAt ?? "1970-01-01T00:00:00.000Z"),
      chunkSig: chunkSigOf(chunkPolicy),
    });
  }

  // §15.5: retire legacy watermarks BEFORE commit (retiring early is the safe direction —
  // a rolled-back attempt that already retired them only costs a re-extraction).
  if (legacyRetired && legacy && !retiredMarker) {
    mkdirSync(localRoot(dataDir), { recursive: true });
    writeFileSync(markerPath, `${opts.activeProfile}\n`);
  }

  // §15.4 — every input this attempt read must be unchanged at commit time.
  opts.beforeCommit?.(attempt);
  const changed = ledger.changed();
  if (changed.length > 0) throw new InputsChanged(changed);

  const { orphanList: _o, diagnostics: _d, ...rebuildSummary } = rb;
  void _o;
  void _d;
  return {
    committed: true,
    attempts: attempt,
    changedInputs: [],
    diagnostics: [...inputs.diagnostics, ...legacyDiagnostics],
    skipped,
    conflicts,
    deferred,
    orphans,
    ignoredLocalVerdicts: ignoredLocal,
    watermarks: { records: doneRecords, transcripts: doneTranscripts },
    legacyRetired,
    rebuild: rebuildSummary,
  };
}

/**
 * Re-check one candidate (§4 "complete and self-validating") and recompute its row with
 * today's pure tiering functions (§0). Inactive occurrences skip the anchor check (the
 * source revision they cite is gone) — they only ever contribute the sticky taint.
 */
function buildOccurrence(
  la: LoadedArtifact,
  c: ArtifactCandidate,
  index: number,
  active: boolean,
  st: SourceState,
  dataDir: string,
  hasDeterministic: (relId: string) => boolean,
): Occurrence | { reason: string } {
  const a = la.artifact;
  const raw = c.raw as Record<string, unknown>;
  const conversation = a.source.kind === "conversation";
  const verifier = c.gate.verifier; // a fact of the run — validated (cross-model ⇒ egress opt-in)
  if (raw.agreed !== true) return { reason: "candidate not agreed by its verifier" };
  const quote = typeof raw.quote === "string" && raw.quote.trim() !== "" ? raw.quote : null; // "" = absent
  const evidencePath = keyToPath(dataDir, a.source.key);
  const common = {
    artifactId: a.artifactId,
    index,
    local: la.local,
    active,
    conversation,
    sourceKey: a.source.key,
    bodyHash: a.source.kind === "record" ? (a.source.inputHash as string) : a.source.bodyHash,
    chunkId: a.chunk ? a.chunk.id : null,
  };
  // Anchor (active only): quote must occur in the cited message / the record body.
  let msg: TranscriptMessage | undefined;
  if (active) {
    if (conversation) {
      const ts = st as TranscriptState;
      msg = typeof raw.messageId === "string" ? ts.messagesById.get(raw.messageId) : undefined;
      if (!msg || !anchorValid(quote ?? "", msg.text)) return { reason: "bad-anchor" };
    } else {
      // §17: the anchor is raw.quote, else a TEXT evidenceSpan (a numeric range is not anchor
      // text). A PRESENT anchor must occur in the CURRENT record body (a fabricated quote is
      // refused). An ABSENT anchor is allowed, exactly as today's `enrich-ontos --ingest`
      // accepts it (the record itself is the evidence; 72% of the author instance's record
      // proposals carry no span, measured 2026-10-14) — so sync never escalates beyond the CLI.
      const body = (st as RecordState).body;
      // An empty / whitespace-only value is ABSENT; EVERY present anchor (quote and text span)
      // must occur in the body — a valid quote cannot cover for a fabricated span.
      const span =
        typeof raw.evidenceSpan === "string" && raw.evidenceSpan.trim() !== "" && !NUMERIC_SPAN.test(raw.evidenceSpan)
          ? raw.evidenceSpan
          : null;
      for (const anchor of [quote, span]) {
        if (anchor !== null && !anchorValid(anchor, body)) return { reason: "bad-anchor" };
      }
    }
  }

  if (c.kind === "relation") {
    const rel = raw.rel;
    if (typeof rel !== "string" || !(RELATION_TYPES as readonly string[]).includes(rel)) return { reason: "unknown-relation" };
    const conf = raw.confidence;
    if (typeof conf !== "number" || !(conf >= 0 && conf <= 1)) return { reason: "bad-confidence" };
    const { relId, sourceId, targetId, sourceResolved, targetResolved } = c.resolved;
    if (typeof sourceId !== "string" || !sourceId || typeof targetId !== "string" || !targetId) return { reason: "resolution missing" };
    if (typeof sourceResolved !== "boolean" || typeof targetResolved !== "boolean") return { reason: "resolution flags missing" };
    if (relId !== makeRelId(sourceId, rel as RelationType, targetId)) return { reason: "relId does not derive from the resolved triple" };
    if (DOMAIN_RANGE[rel as RelationType].symmetric && targetId < sourceId) return { reason: "symmetric relation not canonicalised" };
    if (domainRangeViolated(rel as RelationType, typeFromId(sourceId), typeFromId(targetId))) return { reason: "domain-range" };
    let relation: RelationProposal | undefined;
    if (active) {
      const t = tierProposal(
        {
          relId,
          rel: rel as RelationType,
          sourceId,
          targetId,
          sourceResolved,
          targetResolved,
          confidence: conf,
          evidencePath,
          evidenceSpan: conversation ? quote : typeof raw.evidenceSpan === "string" ? raw.evidenceSpan : null,
        },
        { verifier, agreed: true },
        hasDeterministic,
        {
          sourceRecordHash: a.source.kind === "record" ? (a.source.inputHash ?? null) : null,
          proposedAt: a.completedAt,
          sourceKind: a.source.kind,
          sourceFamily: conversation ? (a.source.transcriptId ?? null) : null,
          extractionRunId: a.artifactId,
        },
      );
      if (!t.ok) return { reason: t.reason };
      const evidenceKind = evidenceKindFromVerifiedBy(t.value.verifiedBy);
      relation = { ...t.value, evidenceKind, score: initialScore(evidenceKind), factType: null, derivedFrom: null };
    }
    const sens =
      la.local &&
      (raw.sensitive === true ||
        candidateSensitivity({
          quote: quote ?? (typeof raw.evidenceSpan === "string" ? raw.evidenceSpan : null),
          sourceRef: typeof raw.sourceRef === "string" ? raw.sourceRef : null,
          rel,
          targetRef: typeof raw.targetRef === "string" ? raw.targetRef : null,
        }).sensitive);
    return {
      ...common,
      targetKind: "relation",
      targetId: relId,
      sensitive: sens,
      relation,
      evidence:
        active && conversation && msg
          ? {
              transcriptId: a.source.transcriptId as string,
              messageId: msg.id,
              quoteHash: quoteHash(quote ?? ""),
              speaker: (typeof raw.speaker === "string" ? raw.speaker : null) ?? msg.speaker,
              messageAt: msg.at ?? null,
              spanStart: null,
              spanEnd: null,
            }
          : undefined,
    };
  }

  // object candidate
  const v = validateObjectProposal(raw as never);
  if (!v.ok) return { reason: v.reason };
  if (c.resolved.objId !== v.value.objId) return { reason: "objId does not derive from the candidate" };
  let object: ObjectProposal | undefined;
  if (active) {
    const t = tierObjectProposal(v.value, { verifier, agreed: true }, {
      proposedAt: a.completedAt,
      sourceFamily: conversation ? (a.source.transcriptId ?? null) : null,
      extractionRunId: a.artifactId,
    });
    if (!t.ok) return { reason: t.reason };
    const evidenceKind = evidenceKindFromVerifiedBy(t.value.verifiedBy);
    object = {
      ...t.value,
      sourceKind: a.source.kind,
      evidencePath,
      evidenceSpan: quote,
      evidenceKind,
      score: initialScore(evidenceKind),
      factType: null,
      derivedFrom: null,
    };
  }
  const sens =
    la.local &&
    (raw.sensitive === true || candidateSensitivity({ quote, labels: [v.value.type, v.value.label] }).sensitive);
  return { ...common, targetKind: "object", targetId: v.value.objId, sensitive: sens, object };
}

// ── legacy.json (§7 step 7, §11 steps 2–3) ───────────────────────────────────

/**
 * One UNSETTLED legacy proposal, machine-local (§11.2). `legacyHash` uses the LEGACY
 * definition of the source hash: records — 16-hex `extractionHash` of the raw body;
 * transcripts — sha256 of the raw `.jsonl` bytes. `row` is a full snapshot-shaped row whose
 * trust fields ARE the frozen `legacy_trust` (the starting trust; new events replay on top).
 * `sensitive` defaults to TRUE for conversation-sourced entries (R11: unrecoverable).
 */
export interface LegacyOccurrence {
  readonly target: { readonly kind: TargetKind; readonly id: string };
  readonly sourceKind: "record" | "conversation";
  readonly sourceKey: string;
  readonly legacyHash: string;
  readonly sensitive: boolean;
  readonly row: RelationSnapshot | ObjectSnapshot;
}

/**
 * `data/ontos/local/legacy.json` (written by the migration, a later task):
 * `{ legacyProfile, records: [{key, extractionHash}], transcripts: [{key, contentHash,
 * extractedAt?}], occurrences: [{ target: {kind, id}, sourceKind, sourceKey, legacyHash,
 * sensitive?, row }] }`. Malformed entries are skipped with a diagnostic; an unreadable or
 * non-object file counts as absent.
 */
export interface LegacyFile {
  readonly legacyProfile: string;
  readonly records: readonly { key: string; extractionHash: string }[];
  readonly transcripts: readonly { key: string; contentHash: string; extractedAt: string | null }[];
  readonly occurrences: readonly LegacyOccurrence[];
}

function readLegacy(dataDir: string, ledger: InputLedger, diagnostics: SyncDiagnostic[]): LegacyFile | null {
  const text = ledger.readText(join(localRoot(dataDir), "legacy.json"));
  if (text === null) return null;
  const file = "ontos/local/legacy.json";
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(text) as Record<string, unknown>;
  } catch {
    diagnostics.push({ file, reason: "not valid JSON" });
    return null;
  }
  if (!j || typeof j !== "object" || typeof j.legacyProfile !== "string") {
    diagnostics.push({ file, reason: "legacyProfile missing" });
    return null;
  }
  const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);
  const occurrences: LegacyOccurrence[] = [];
  arr(j.occurrences).forEach((o, i) => {
    const t = o?.target as Record<string, unknown> | undefined;
    const kind = t?.kind;
    const id = t?.id;
    let err: string | null = null;
    if ((kind !== "relation" && kind !== "object") || typeof id !== "string" || !id) err = "target malformed";
    else if (o.sourceKind !== "record" && o.sourceKind !== "conversation") err = "sourceKind";
    else if (!isDataKey(o.sourceKey)) err = "sourceKey is not a data key";
    else if (typeof o.legacyHash !== "string" || !o.legacyHash) err = "legacyHash";
    else if (o.sensitive !== undefined && typeof o.sensitive !== "boolean") err = "sensitive";
    else err = validateSnapshot(kind, id, o.row);
    if (err) {
      diagnostics.push({ file: `${file}#occurrences[${i}]`, reason: err });
      return;
    }
    occurrences.push({
      target: { kind: kind as TargetKind, id: id as string },
      sourceKind: o.sourceKind as "record" | "conversation",
      sourceKey: o.sourceKey as string,
      legacyHash: o.legacyHash as string,
      sensitive: typeof o.sensitive === "boolean" ? o.sensitive : o.sourceKind === "conversation",
      row: o.row as RelationSnapshot | ObjectSnapshot,
    });
  });
  return {
    legacyProfile: j.legacyProfile,
    records: arr(j.records)
      .filter((r) => !!r && typeof r === "object" && typeof r.key === "string" && typeof r.extractionHash === "string")
      .map((r) => ({ key: r.key as string, extractionHash: r.extractionHash as string })),
    transcripts: arr(j.transcripts)
      .filter((r) => !!r && typeof r === "object" && typeof r.key === "string" && typeof r.contentHash === "string")
      .map((r) => ({
        key: r.key as string,
        contentHash: r.contentHash as string,
        extractedAt: typeof r.extractedAt === "string" ? r.extractedAt : null,
      })),
    occurrences,
  };
}

export type { LoadedVerdict };
