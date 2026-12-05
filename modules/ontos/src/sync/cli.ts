/**
 * Extraction sync — the command layer the CLIs delegate to when `ontos.sync.enabled === true`
 * (design §3–§8, §10, §15, §17). The scripts keep their legacy path byte-for-byte when sync is
 * off; when it is on they call these functions instead.
 *
 * Every decision is made from a FRESH projection (reconcile first). Replies are accepted only
 * for a known request whose re-derived request (from the CURRENT source) still hashes the
 * same (checkReply). Extraction results are written as content-addressed artifacts — the
 * sensitive LOCAL artifact first, then the shared one (§10/R10) — and the projection is
 * reconciled afterwards; nothing extraction-related is written to sqlite directly.
 */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import type { OntosStore } from "../sqlite/store.js";
import { extractDeterministic } from "../extract/deterministic.js";
import type { RecordCategory, RecordInput } from "../extract/types.js";
import { parseFrontmatter } from "../internal/frontmatter.js";
import { buildEnrichmentRequest, validateProposal } from "../enrich/validate.js";
import { tierProposal } from "../enrich/tier.js";
import { createLocalResolver } from "../enrich/resolve.js";
import { gatedVerifier } from "../enrich/sensitivity.js";
import {
  anchorValid,
  buildConversationRequest,
  chunkMessages,
  parseTranscript,
  tierObjectProposal,
  validateObjectProposal,
  type TranscriptMessage,
} from "../enrich/conversation.js";
import { listEnrichableRecords, localToday, recordDate, type EnrichableCategory } from "../enrich/status.js";
import { bodyHash, sha256Hex, toDataKey } from "./canonical.js";
import { recordInputHashFor, requestHash } from "./hashes.js";
import { writeExtractionArtifact } from "./io.js";
import { checkReply, writeVerdictChecked } from "./protocol.js";
import { headerlessTranscriptId, reconcileSynced, type ReconcileResult } from "./reconcile.js";
import { keyToPath } from "./snapshot.js";
import {
  CONVERSATION_EXTRACTOR_VERSION,
  CONVERSATION_PROMPT_VERSION,
  RECORD_EXTRACTOR_VERSION,
  RECORD_PROMPT_VERSION,
  reconcileOptionsFor,
  type SyncPolicy,
} from "./policy.js";
import { ARTIFACT_SCHEMA, type ArtifactCandidate, type ArtifactOutcome, type TargetKind, type VerdictKind } from "./types.js";
import { sensitiveCandidateIndex } from "./validate.js";

export interface SyncContext {
  readonly store: OntosStore;
  readonly dataDir: string;
  readonly policy: SyncPolicy;
  readonly machineId: string;
  readonly crossVendorEgress: boolean;
  /** Clock (strict UTC). Default: now. */
  readonly now?: () => string;
}

const nowOf = (ctx: SyncContext): string => (ctx.now ? ctx.now() : new Date().toISOString());

/** Thrown when a decision would rest on a projection that did not commit (Codex D/E review #4). */
export class SyncNotCommittedError extends Error {
  constructor(readonly result: ReconcileResult) {
    super(
      result.idCollisions?.length
        ? `two records resolve to one id (${result.idCollisions.slice(0, 3).map((c) => `${c.key}: ${c.first} | ${c.second}`).join("; ")}) — nothing was written; rename or move one of them and re-run`
        : result.migrationError
        ? `the first sync reconcile could not export this machine's legacy state (${result.migrationError}) — NOTHING was reset or written; fix the cause and re-run`
        : `the reconcile did not commit (inputs kept changing: ${result.changedInputs.slice(0, 5).join(", ")}) — nothing was written; re-run`,
    );
  }
}

/** Reconcile without judging the outcome (read-ish callers that report it themselves). */
export function syncReconcileRaw(ctx: SyncContext): ReconcileResult {
  return reconcileSynced(ctx.store, ctx.dataDir, reconcileOptionsFor(ctx.policy, { machineId: ctx.machineId }));
}

/** Reconcile before a DECISION: a projection that did not commit aborts the command. */
export function syncReconcile(ctx: SyncContext): ReconcileResult {
  const r = syncReconcileRaw(ctx);
  if (!r.committed) throw new SyncNotCommittedError(r);
  return r;
}

function newRequestId(key: string): string {
  return `${sha256Hex(key).slice(0, 12)}-${randomBytes(6).toString("hex")}`;
}

const RECORD_ROOTS: readonly [string, EnrichableCategory][] = [
  ["worklog/", "worklog"],
  ["decision-log/", "decision"],
  ["_memory/", "memory"],
];
function categoryForKey(key: string): EnrichableCategory | null {
  for (const [prefix, cat] of RECORD_ROOTS) if (key.startsWith(prefix)) return cat;
  return null;
}

/** The record request EXACTLY as --emit builds it, with the source key in place of the path (§3). */
function recordRequestFromText(dataDir: string, key: string, text: string): { request: ReturnType<typeof buildEnrichmentRequest>; keyed: unknown; record: RecordInput } {
  const { frontmatter, body } = parseFrontmatter(text);
  const record: RecordInput = {
    path: keyToPath(dataDir, key),
    category: (categoryForKey(key) ?? "worklog") as RecordCategory,
    frontmatter,
    body,
  };
  const request = buildEnrichmentRequest(record, extractDeterministic(record));
  return { request, keyed: { ...request, path: key }, record };
}

// ── records ──────────────────────────────────────────────────────────────────

export interface RecordEmitOptions {
  readonly categories?: readonly EnrichableCategory[];
  readonly days?: number | null;
  readonly limit?: number | null;
  readonly targetRecords?: readonly string[];
}

/**
 * `enrich-ontos --emit` in sync mode: records not done in the CURRENT projection (an active
 * shared artifact for their current `recordInputHash`, or a live legacy watermark), scoped and
 * ordered exactly like the legacy emit. Each emitted request is recorded in `issued_requests`
 * and carries its `request_id`.
 */
export function syncEmitRecords(
  ctx: SyncContext,
  opts: RecordEmitOptions,
): { requests: unknown[]; scanned: number; pending: number; scoped: number } {
  const r = syncReconcile(ctx);
  const done = new Set(r.watermarks.records.map((w) => w.key));
  const want = opts.targetRecords && opts.targetRecords.length > 0 ? new Set(opts.targetRecords.map((p) => resolvePath(p))) : null;
  const pending: { key: string; text: string; date: string | null; path: string }[] = [];
  let scanned = 0;
  for (const { path } of listEnrichableRecords(ctx.dataDir, opts.categories)) {
    scanned++;
    if (want && !want.has(resolvePath(path))) continue;
    const key = toDataKey(ctx.dataDir, path);
    if (!key || done.has(key)) continue;
    const text = readFileSync(path, "utf8");
    pending.push({ key, text, path, date: recordDate(path, parseFrontmatter(text).frontmatter) });
  }
  let scoped = pending;
  if (opts.days != null) {
    const cutoff = localToday(new Date(Date.now() - (opts.days - 1) * 86400000));
    scoped = scoped.filter((p) => p.date != null && p.date >= cutoff);
  }
  scoped.sort((a, b) => {
    if (a.date !== b.date) return a.date == null ? 1 : b.date == null ? -1 : a.date < b.date ? 1 : -1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
  const capped = opts.limit != null ? scoped.slice(0, opts.limit) : scoped;
  const requests: unknown[] = [];
  for (const p of capped) {
    const { request, keyed, record } = recordRequestFromText(ctx.dataDir, p.key, p.text);
    const requestId = newRequestId(p.key);
    ctx.store.recordIssuedRequest({
      requestId,
      requestHash: requestHash(keyed),
      sourceKey: p.key,
      bodyHash: recordInputHashFor(record),
      chunkId: null,
      chunkSig: null,
      issuedAt: nowOf(ctx),
    });
    // The emitted item keeps the absolute path (workers echo it back as recordPath).
    requests.push({ ...request, path: p.path, request_id: requestId });
  }
  return { requests, scanned, pending: pending.length, scoped: scoped.length };
}

export interface IngestSummary {
  accepted: number;
  rejected: number;
  withheld: number;
  skipped: number;
  refused: { requestId: string | null; reason: string }[];
  artifacts: { path: string; local: boolean; outcome: ArtifactOutcome }[];
  completed: number;
  reconcile: ReconcileResult | null;
}

function emptySummary(): IngestSummary {
  return { accepted: 0, rejected: 0, withheld: 0, skipped: 0, refused: [], artifacts: [], completed: 0, reconcile: null };
}

const NUMERIC_SPAN = /^\s*\d+\s*[-–:]\s*\d+\s*$/;
const presentText = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);

/**
 * Write the artifacts for one completed unit (record / chunk): the LOCAL artifact with the
 * withheld (sensitive) candidates FIRST, then the shared one (§10, R10) — a crash between the
 * two leaves the unit retryable, never done-but-lost. Returns false when no artifact is due
 * (nothing accepted and not an explicit clean review — the unit stays retryable, §4).
 */
function writeUnitArtifacts(
  ctx: SyncContext,
  sum: IngestSummary,
  base: {
    source: Record<string, unknown> & { kind: "record" | "conversation"; key: string };
    chunk: { id: string } | null;
    profile: string;
    requestHash: string;
    extractor: { extractorVersion: string; promptVersion: string; model: string };
  },
  candidates: ArtifactCandidate[],
  reviewedEmpty: boolean,
  allLocal: boolean,
): boolean {
  const withheld = allLocal ? [] : candidates.filter((c) => sensitiveCandidateIndex([c]) >= 0);
  const shared = allLocal ? [] : candidates.filter((c) => sensitiveCandidateIndex([c]) < 0);
  const localCands = allLocal ? candidates : withheld;
  const write = (cands: ArtifactCandidate[], outcome: ArtifactOutcome, withheldCount: number, local: boolean): void => {
    const w = writeExtractionArtifact(
      ctx.dataDir,
      {
        schema: ARTIFACT_SCHEMA,
        completedAt: nowOf(ctx),
        machineId: ctx.machineId,
        source: base.source as never,
        chunk: base.chunk,
        extractionProfile: base.profile,
        requestHash: base.requestHash,
        extractor: base.extractor,
        outcome,
        withheld: withheldCount,
        candidates: cands,
      },
      { local },
    );
    sum.artifacts.push({ path: w.path, local, outcome });
  };
  if (allLocal) {
    // header-less transcript (§3/§10): never shared — a LOCAL artifact marks it done here.
    if (localCands.length > 0) write(localCands, "proposals", 0, true);
    else if (reviewedEmpty) write([], "reviewed-empty", 0, true);
    else return false;
    sum.accepted += localCands.length;
    return true;
  }
  if (shared.length === 0 && withheld.length === 0 && !reviewedEmpty) return false;
  if (withheld.length > 0) write(withheld, "proposals", 0, true); // local FIRST
  if (shared.length > 0) write(shared, "proposals", withheld.length, false);
  else if (withheld.length > 0) write([], "withheld-only", withheld.length, false);
  else write([], "reviewed-empty", 0, false);
  sum.accepted += shared.length + withheld.length;
  sum.withheld += withheld.length;
  return true;
}

/**
 * `enrich-ontos --ingest` in sync mode. Items: `{ request_id, recordPath, proposals, reviewedEmpty?,
 * model? }`. A reply is refused (nothing written) when its request is unknown on this machine,
 * its source is gone, or the request re-derived from the CURRENT source differs (§3, §13.8).
 */
export function syncIngestRecords(ctx: SyncContext, items: readonly unknown[]): IngestSummary {
  const sum = emptySummary();
  syncReconcile(ctx);
  const resolver = createLocalResolver(ctx.store).resolveRef;
  const hasDeterministic = (relId: string): boolean => ctx.store.relationProvenance(relId) === "deterministic";
  for (const raw of items) {
    const item = raw as Record<string, unknown>;
    const requestId = typeof item?.request_id === "string" ? item.request_id : null;
    if (!requestId || !Array.isArray(item.proposals)) {
      sum.skipped++;
      if (!requestId) sum.refused.push({ requestId: null, reason: "missing request_id" });
      continue;
    }
    let keyed: unknown = null;
    let current: { record: RecordInput; text: string } | null = null;
    const check = checkReply(ctx.store, ctx.dataDir, requestId, (text, issued) => {
      const r = recordRequestFromText(ctx.dataDir, issued.sourceKey, text);
      keyed = r.keyed;
      current = { record: r.record, text };
      return { request: r.keyed, bodyHash: recordInputHashFor(r.record) };
    });
    if (!check.ok || !current || !keyed) {
      sum.refused.push({ requestId, reason: check.ok ? "unreadable" : check.reason });
      continue;
    }
    const issued = check.request;
    const { record } = current as { record: RecordInput; text: string };
    const candidates: ArtifactCandidate[] = [];
    for (const p of item.proposals as Record<string, unknown>[]) {
      const rawP = { ...p, evidencePath: record.path } as Record<string, unknown>;
      const v = validateProposal(rawP as never, resolver);
      if (!v.ok) {
        sum.rejected++;
        continue;
      }
      // §17: a PRESENT anchor (quote / text span) must occur in the record body.
      const quote = presentText(rawP.quote);
      const span = presentText(rawP.evidenceSpan) && !NUMERIC_SPAN.test(rawP.evidenceSpan as string) ? (rawP.evidenceSpan as string) : null;
      if ([quote, span].some((a) => a !== null && !anchorValid(a, record.body))) {
        sum.rejected++;
        continue;
      }
      const privateEnds = ctx.store.egressBlockedFor([
        resolver(String(rawP.sourceRef ?? "")) ?? "",
        resolver(String(rawP.targetRef ?? "")) ?? "",
      ]);
      const egress = ctx.crossVendorEgress && !privateEnds;
      const verifier = gatedVerifier(rawP.verifier as never, rawP.sensitive as never, egress, {
        quote: (rawP.evidenceSpan as string) ?? null,
        sourceRef: rawP.sourceRef as string,
        rel: rawP.rel as string,
        targetRef: rawP.targetRef as string,
      });
      const t = tierProposal(v.value, { verifier, agreed: rawP.agreed as boolean }, hasDeterministic, {
        sourceKind: "record",
        proposedAt: nowOf(ctx),
      });
      if (!t.ok) {
        sum.rejected++;
        continue;
      }
      candidates.push({
        kind: "relation",
        raw: p,
        resolved: {
          relId: v.value.relId,
          sourceId: v.value.sourceId,
          targetId: v.value.targetId,
          sourceResolved: v.value.sourceResolved,
          targetResolved: v.value.targetResolved,
        },
        gate: { verifier, egressOptIn: egress },
        tier: { trust: t.value.trust, trustRank: t.value.trustRank, verifiedBy: t.value.verifiedBy },
        evidence: { span: span ?? quote },
      });
    }
    const reviewedEmpty = item.reviewedEmpty === true && (item.proposals as unknown[]).length === 0;
    const wrote = writeUnitArtifacts(
      ctx,
      sum,
      {
        source: {
          kind: "record",
          category: categoryForKey(issued.sourceKey) ?? "worklog",
          key: issued.sourceKey,
          bodyHash: bodyHash(record.body),
          inputHash: issued.bodyHash, // the ISSUED revision (checkReply proved the current one equals it)
        },
        chunk: null,
        profile: ctx.policy.recordProfile,
        requestHash: issued.requestHash,
        extractor: {
          extractorVersion: RECORD_EXTRACTOR_VERSION,
          promptVersion: RECORD_PROMPT_VERSION,
          model: typeof item.model === "string" ? item.model : "",
        },
      },
      candidates,
      reviewedEmpty,
      false,
    );
    if (wrote) {
      sum.completed++;
      ctx.store.deleteIssuedRequest(requestId); // spent: a replayed reply reads as unknown
    }
  }
  sum.reconcile = syncReconcileRaw(ctx); // artifacts are durable files; the CLI reports a non-commit
  return sum;
}

// ── transcript chunks ────────────────────────────────────────────────────────

function parseText(text: string): ReturnType<typeof parseTranscript> {
  return parseTranscript(text.split(/\r?\n/), "");
}

export interface ChunkEmitOptions {
  /** "emit": limit caps CHUNKS; "scan": limit caps TRANSCRIPTS. */
  readonly mode: "emit" | "scan";
  readonly files: readonly string[];
  readonly limit: number;
  /** The CLI's self-feed guard (worker transcripts are never targets). */
  readonly isWorker?: (messages: readonly TranscriptMessage[]) => boolean;
}

/**
 * `enrich-conversation --emit/--scan` in sync mode: chunks under the POLICY chunking (never
 * CLI flags) not covered by an active artifact, skipping transcripts done in the projection.
 * Header-less transcripts are emitted with a machine-local id; their results stay local.
 */
export function syncEmitChunks(
  ctx: SyncContext,
  opts: ChunkEmitOptions,
): { requests: unknown[]; transcripts: number; emittedChunks: number; included: number; deferred: number; upToDate: number; outside: number } {
  const r = syncReconcile(ctx);
  const doneT = new Set(r.watermarks.transcripts.map((w) => w.key));
  const activeChunks = new Set(r.activeChunks);
  const requests: unknown[] = [];
  let transcripts = 0;
  let emittedChunks = 0;
  let included = 0;
  let pendingT = 0;
  let upToDate = 0;
  let outside = 0;
  outer: for (const path of opts.files) {
    const key = toDataKey(ctx.dataDir, path);
    if (!key) {
      outside++; // an archive outside the data dir cannot be synced
      continue;
    }
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    const parsed = parseText(text);
    if (parsed.messages.length === 0) continue;
    if (opts.isWorker && opts.isWorker(parsed.messages)) continue;
    transcripts++;
    if (doneT.has(key)) {
      upToDate++;
      continue;
    }
    const tid = parsed.transcriptId || headerlessTranscriptId(key);
    const chunks = chunkMessages(parsed.messages, ctx.policy.chunk).filter((c) => !activeChunks.has(`${key}\n${c.chunkId}`));
    if (chunks.length === 0) {
      upToDate++;
      continue;
    }
    pendingT++;
    if (opts.mode === "scan" && included >= opts.limit) continue;
    included++;
    for (const chunk of chunks) {
      const request = buildConversationRequest(tid, chunk, "");
      const keyed = { ...request, transcriptPath: key };
      const requestId = newRequestId(`${key}\n${chunk.chunkId}`);
      ctx.store.recordIssuedRequest({
        requestId,
        requestHash: requestHash(keyed),
        sourceKey: key,
        bodyHash: bodyHash(text),
        chunkId: chunk.chunkId,
        chunkSig: ctx.policy.chunkSig,
        issuedAt: nowOf(ctx),
      });
      requests.push({ ...request, transcriptPath: path, request_id: requestId });
      emittedChunks++;
      if (opts.mode === "emit" && emittedChunks >= opts.limit) break outer;
    }
  }
  return { requests, transcripts, emittedChunks, included, deferred: Math.max(0, pendingT - included), upToDate, outside };
}

/**
 * `enrich-conversation --ingest` in sync mode. Items: `{ request_id, transcriptPath, chunkId,
 * proposals, objects, model? }`. Anchors are validated against the CURRENT transcript; an
 * explicitly empty reply (both arrays present and empty) is a clean review; all-rejected
 * writes nothing (retryable). Header-less transcripts → LOCAL artifacts only.
 */
export function syncIngestChunks(ctx: SyncContext, items: readonly unknown[]): IngestSummary {
  const sum = emptySummary();
  syncReconcile(ctx);
  const local = createLocalResolver(ctx.store);
  const hasDeterministic = (relId: string): boolean => ctx.store.relationProvenance(relId) === "deterministic";
  for (const raw of items) {
    const item = raw as Record<string, unknown>;
    const requestId = typeof item?.request_id === "string" ? item.request_id : null;
    const proposals = Array.isArray(item?.proposals) ? (item.proposals as Record<string, unknown>[]) : [];
    const objects = Array.isArray(item?.objects) ? (item.objects as Record<string, unknown>[]) : [];
    if (!requestId || typeof item.chunkId !== "string") {
      sum.skipped++;
      if (!requestId) sum.refused.push({ requestId: null, reason: "missing request_id" });
      continue;
    }
    // A COMPLETED chunk reply carries BOTH arrays (possibly empty); anything less is an
    // incomplete reply — never mark the chunk done from it (Codex D/E review #2).
    if (!Array.isArray(item.proposals) || !Array.isArray(item.objects)) {
      sum.skipped++;
      sum.refused.push({ requestId, reason: "incomplete reply (needs both proposals and objects arrays)" });
      continue;
    }
    let state: { parsed: ReturnType<typeof parseText>; text: string; tid: string } | null = null;
    const check = checkReply(ctx.store, ctx.dataDir, requestId, (text, issued) => {
      const parsed = parseText(text);
      const tid = parsed.transcriptId || headerlessTranscriptId(issued.sourceKey);
      state = { parsed, text, tid };
      const chunk = chunkMessages(parsed.messages, ctx.policy.chunk).find((c) => c.chunkId === issued.chunkId);
      if (!chunk) return { request: { missingChunk: issued.chunkId }, bodyHash: bodyHash(text) };
      return { request: { ...buildConversationRequest(tid, chunk, ""), transcriptPath: issued.sourceKey }, bodyHash: bodyHash(text) };
    });
    if (!check.ok || !state) {
      sum.refused.push({ requestId, reason: check.ok ? "unreadable" : check.reason });
      continue;
    }
    const issued = check.request;
    if (issued.chunkId !== item.chunkId) {
      sum.refused.push({ requestId, reason: "chunk-mismatch" });
      continue;
    }
    const { parsed, tid } = state as { parsed: ReturnType<typeof parseText>; text: string; tid: string };
    const header = !!parsed.transcriptId;
    const abs = keyToPath(ctx.dataDir, issued.sourceKey);
    const byId = new Map(parsed.messages.map((m) => [m.id, m]));
    const candidates: ArtifactCandidate[] = [];
    const evidenceOf = (msg: TranscriptMessage, quote: string, speaker: unknown): Record<string, unknown> => ({
      messageId: msg.id,
      messageAt: msg.at ?? null,
      speaker: typeof speaker === "string" ? speaker : msg.speaker,
      spanStart: null,
      spanEnd: null,
      quote,
    });
    for (const o of objects) {
      const msg = typeof o.messageId === "string" ? byId.get(o.messageId) : undefined;
      const quote = presentText(o.quote);
      if (!msg || !quote || !anchorValid(quote, msg.text)) {
        sum.rejected++;
        continue;
      }
      const v = validateObjectProposal(o as never);
      if (!v.ok) {
        sum.rejected++;
        continue;
      }
      if (local.resolveObject(v.value.type, v.value.label, (o.proposedId as string) ?? null)) continue; // merged
      const verifier = gatedVerifier(o.verifier as never, o.sensitive as never, ctx.crossVendorEgress, {
        quote,
        labels: [v.value.type, v.value.label],
      });
      const t = tierObjectProposal(v.value, { verifier, agreed: o.agreed as boolean }, { sourceFamily: tid });
      if (!t.ok) {
        sum.rejected++;
        continue;
      }
      candidates.push({
        kind: "object",
        raw: o,
        resolved: { objId: v.value.objId },
        gate: { verifier, egressOptIn: ctx.crossVendorEgress },
        tier: { trust: t.value.trust, trustRank: t.value.trustRank, verifiedBy: t.value.verifiedBy },
        evidence: evidenceOf(msg, quote, o.speaker),
      });
    }
    for (const p of proposals) {
      const msg = typeof p.messageId === "string" ? byId.get(p.messageId) : undefined;
      const quote = presentText(p.quote);
      if (!msg || !quote || !anchorValid(quote, msg.text)) {
        sum.rejected++;
        continue;
      }
      const v = validateProposal({ ...(p as object), evidencePath: abs, evidenceSpan: quote } as never, local.resolveRef);
      if (!v.ok) {
        sum.rejected++;
        continue;
      }
      const verifier = gatedVerifier(p.verifier as never, p.sensitive as never, ctx.crossVendorEgress, {
        quote,
        sourceRef: p.sourceRef as string,
        rel: p.rel as string,
        targetRef: p.targetRef as string,
      });
      const t = tierProposal(v.value, { verifier, agreed: p.agreed as boolean }, hasDeterministic, {
        sourceKind: "conversation",
        sourceFamily: tid,
      });
      if (!t.ok) {
        sum.rejected++;
        continue;
      }
      candidates.push({
        kind: "relation",
        raw: p,
        resolved: {
          relId: v.value.relId,
          sourceId: v.value.sourceId,
          targetId: v.value.targetId,
          sourceResolved: v.value.sourceResolved,
          targetResolved: v.value.targetResolved,
        },
        gate: { verifier, egressOptIn: ctx.crossVendorEgress },
        tier: { trust: t.value.trust, trustRank: t.value.trustRank, verifiedBy: t.value.verifiedBy },
        evidence: evidenceOf(msg, quote, p.speaker),
      });
    }
    const reviewedEmpty = proposals.length === 0 && objects.length === 0;
    const wrote = writeUnitArtifacts(
      ctx,
      sum,
      {
        source: { kind: "conversation", category: "conversation", key: issued.sourceKey, bodyHash: issued.bodyHash, transcriptId: tid },
        chunk: { id: issued.chunkId as string },
        profile: ctx.policy.conversationProfile,
        requestHash: issued.requestHash,
        extractor: {
          extractorVersion: CONVERSATION_EXTRACTOR_VERSION,
          promptVersion: CONVERSATION_PROMPT_VERSION,
          model: typeof item.model === "string" ? item.model : "",
        },
      },
      candidates,
      reviewedEmpty,
      !header,
    );
    if (wrote) {
      sum.completed++;
      ctx.store.deleteIssuedRequest(requestId);
    }
  }
  sum.reconcile = syncReconcileRaw(ctx); // artifacts are durable files; the CLI reports a non-commit
  return sum;
}

// ── verdicts ─────────────────────────────────────────────────────────────────

/**
 * `--confirm/--reject/--acquiesce/--correct` in sync mode: reconcile → resolve the target kind
 * → the verdict outbox (lock → reconcile → precheck → exclusive event write → reconcile).
 * Never touches the legacy writeback files.
 */
export function syncVerdict(
  ctx: SyncContext,
  kind: VerdictKind,
  id: string,
  opts: { strong?: boolean; sessionId?: string | null } = {},
): { found: false } | { found: true; targetKind: TargetKind; result: ReturnType<typeof writeVerdictChecked> } {
  syncReconcile(ctx);
  const targetKind: TargetKind | null = ctx.store.getObjectProposal(id)
    ? "object"
    : ctx.store.getProposal(id)
      ? "relation"
      : null;
  if (!targetKind) return { found: false };
  const result = writeVerdictChecked(
    ctx.store,
    ctx.dataDir,
    {
      kind,
      target: { kind: targetKind, id },
      at: nowOf(ctx),
      machineId: ctx.machineId,
      ...(kind === "acquiesce" ? { strong: !!opts.strong } : {}),
      ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
    },
    reconcileOptionsFor(ctx.policy, { machineId: ctx.machineId }),
  );
  return { found: true, targetKind, result };
}

/** One printable line per conflict (§16: surfaced, never silently resolved). */
export function conflictLines(r: Pick<ReconcileResult, "conflicts"> | null): string[] {
  if (!r) return [];
  return r.conflicts.map(
    (c) => `conflict: ${c.targetKind} ${c.targetId} — earliest verdict ${c.winner} stands; later opposite verdict(s) ignored: ${c.losers.join(", ")}`,
  );
}
