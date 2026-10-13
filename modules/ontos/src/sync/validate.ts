/**
 * Extraction sync — content-addressed naming (§4/§5) and structural validators.
 *
 * Naming: the hash is computed over the canonical JSON of the payload WITH THE ID FIELD
 * REMOVED, the id is derived from it and inserted (no fixed point). Every reader verifies
 * name ↔ id ↔ payload, so a tampered or renamed file is rejected identically everywhere.
 */

import { makeRelId } from "../sqlite/store.js";
import { OBJECT_TYPES, RELATION_TYPES } from "../enrich/domain-range.js";
import { candidateSensitivity } from "../enrich/sensitivity.js";
import {
  canonicalJson,
  findBadPathField,
  isDataKey,
  isStrictUtc,
  sha256Hex,
  utcCompact,
} from "./canonical.js";
import {
  ARTIFACT_SCHEMA,
  VERDICT_SCHEMA,
  type ArtifactCandidate,
  type ExtractionArtifact,
  type VerdictEvent,
} from "./types.js";

const HEX64 = /^[0-9a-f]{64}$/;
const MACHINE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const CHUNK_ID = /^[A-Za-z0-9_]{1,64}$/;

/** First 16 hex of sha256(canonical JSON of `obj` without `idField`). */
export function contentSha16(obj: Record<string, unknown>, idField: string): string {
  const { [idField]: _drop, ...rest } = obj;
  void _drop;
  return sha256Hex(canonicalJson(rest)).slice(0, 16);
}

/** §4 artifact id: `<sha12(sourceKey)>-<bodyHash[:12]>-<chunkId|rec>-<contentSha16>`. */
export function artifactIdFor(a: Omit<ExtractionArtifact, "artifactId"> | ExtractionArtifact): string {
  const obj = a as unknown as Record<string, unknown>;
  const src = a.source;
  return [
    sha256Hex(src.key).slice(0, 12),
    src.bodyHash.slice(0, 12),
    a.chunk ? a.chunk.id : "rec",
    contentSha16(obj, "artifactId"),
  ].join("-");
}

/** §5 event id: `<utcCompact>-<machineId>-<contentSha16>`. */
export function eventIdFor(e: Omit<VerdictEvent, "eventId"> | VerdictEvent): string {
  return [utcCompact(e.at), e.machineId, contentSha16(e as unknown as Record<string, unknown>, "eventId")].join("-");
}

// ── validators (return the first problem, or null) ───────────────────────────

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const nullOr = (v: unknown, ok: (x: unknown) => boolean): boolean => v === null || ok(v);
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isInt = (v: unknown, min = 0): boolean => Number.isInteger(v) && (v as number) >= min;

/** `shared: true` = the file is (to be) under `sync/`: sensitive candidates are refused (§17). */
export function validateArtifact(a: unknown, opts: { readonly shared?: boolean } = {}): string | null {
  if (!isObj(a)) return "not an object";
  if (a.schema !== ARTIFACT_SCHEMA) return `schema must be ${ARTIFACT_SCHEMA}`;
  if (!isStr(a.artifactId)) return "artifactId missing";
  if (!isStrictUtc(a.completedAt)) return "completedAt is not a strict UTC timestamp";
  if (!isStr(a.machineId) || !MACHINE_ID.test(a.machineId)) return "machineId malformed";
  const s = a.source;
  if (!isObj(s)) return "source missing";
  if (s.kind !== "record" && s.kind !== "conversation") return "source.kind must be record|conversation";
  if (!isStr(s.category)) return "source.category missing";
  if (!isDataKey(s.key)) return "source.key is not a data-relative key";
  if (!isStr(s.bodyHash) || !HEX64.test(s.bodyHash)) return "source.bodyHash malformed";
  if (s.kind === "record") {
    if (!isStr(s.inputHash) || !HEX64.test(s.inputHash)) return "record source needs inputHash (§15.2)";
    if (a.chunk !== null) return "record artifact must have chunk: null";
  } else {
    if (!isStr(s.transcriptId)) return "conversation source needs a header transcriptId";
    if (!isObj(a.chunk) || !isStr(a.chunk.id) || !CHUNK_ID.test(a.chunk.id)) return "conversation artifact needs chunk.id";
  }
  if (!isStr(a.extractionProfile) || !HEX64.test(a.extractionProfile)) return "extractionProfile malformed";
  if (!isStr(a.requestHash) || !HEX64.test(a.requestHash)) return "requestHash malformed";
  const x = a.extractor;
  if (!isObj(x) || !isStr(x.extractorVersion) || !isStr(x.promptVersion) || typeof x.model !== "string") {
    return "extractor malformed";
  }
  if (!isInt(a.withheld)) return "withheld must be a non-negative integer";
  if (!Array.isArray(a.candidates)) return "candidates must be an array";
  const n = a.candidates.length;
  switch (a.outcome) {
    case "proposals":
      if (n < 1) return "outcome proposals needs >= 1 candidate";
      break;
    case "reviewed-empty":
      if (n !== 0 || a.withheld !== 0) return "reviewed-empty carries no candidates and withheld 0";
      break;
    case "withheld-only":
      if (n !== 0 || (a.withheld as number) < 1) return "withheld-only carries no candidates and withheld >= 1";
      break;
    default:
      return "outcome must be proposals|reviewed-empty|withheld-only";
  }
  for (let i = 0; i < n; i++) {
    const c = a.candidates[i] as unknown;
    if (!isObj(c)) return `candidate ${i}: not an object`;
    if (c.kind !== "relation" && c.kind !== "object") return `candidate ${i}: kind`;
    if (!isObj(c.raw)) return `candidate ${i}: raw missing`;
    if (!isObj(c.resolved)) return `candidate ${i}: resolved missing`;
    const g = c.gate;
    if (!isObj(g) || (g.verifier !== "cross-model" && g.verifier !== "self") || !isBool(g.egressOptIn)) {
      return `candidate ${i}: gate malformed`;
    }
    if (g.verifier === "cross-model" && g.egressOptIn !== true) return `candidate ${i}: cross-model gate without egress opt-in`;
  }
  const bad = findBadPathField(a);
  if (bad !== null) return `path field ${bad} is not a data-relative key`;
  if (opts.shared) {
    const i = sensitiveCandidateIndex(a.candidates as ArtifactCandidate[]);
    if (i >= 0) return `candidate ${i}: sensitive candidates never go to a shared file (§17)`;
  }
  return null;
}

/**
 * §4/§17: index of the first SENSITIVE candidate (the extractor said `sensitive: true`, or
 * the deterministic sensitivity filter flags its quote/refs/labels), else -1. Such a
 * candidate may only be written by the LOCAL writer.
 */
export function sensitiveCandidateIndex(cands: readonly ArtifactCandidate[]): number {
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  for (let i = 0; i < cands.length; i++) {
    const raw = (cands[i]?.raw ?? {}) as Record<string, unknown>;
    if (raw.sensitive === true) return i;
    const verdict =
      cands[i].kind === "object"
        ? candidateSensitivity({ quote: str(raw.quote), labels: [str(raw.type) ?? "", str(raw.label) ?? ""] })
        : candidateSensitivity({
            quote: str(raw.quote) ?? str(raw.evidenceSpan),
            sourceRef: str(raw.sourceRef),
            rel: str(raw.rel),
            targetRef: str(raw.targetRef),
          });
    if (verdict.sensitive) return i;
  }
  return -1;
}

const TRUSTS = new Set(["high", "medium", "low"]);
const VERIFIED = new Set(["deterministic", "cross-model", "self"]);
const EVIDENCE_KINDS = new Set(["deterministic", "explicit", "cross_model", "self", "acquiescence"]);
const USES = new Set(["low", "medium", "high"]);
const FACT_TYPES = new Set(["objective", "preference", "habit", "project_context", "state", "plan", "relationship", "environment"]);

export function validateSnapshot(kind: "relation" | "object", targetId: string, s: unknown): string | null {
  if (!isObj(s)) return "snapshot missing";
  if (!TRUSTS.has(s.trust as string)) return "snapshot.trust";
  if (!isInt(s.trustRank, 1) || (s.trustRank as number) > 3) return "snapshot.trustRank";
  if (!VERIFIED.has(s.verifiedBy as string)) return "snapshot.verifiedBy";
  if (!isNum(s.confidence) || s.confidence < 0 || s.confidence > 1) return "snapshot.confidence";
  if (!EVIDENCE_KINDS.has(s.evidenceKind as string)) return "snapshot.evidenceKind";
  if (!isNum(s.score)) return "snapshot.score";
  if (!isBool(s.contested)) return "snapshot.contested";
  if (!USES.has(s.conversationUse as string)) return "snapshot.conversationUse";
  if (!isBool(s.guardEligible)) return "snapshot.guardEligible";
  if (s.sourceKind !== "record" && s.sourceKind !== "conversation") return "snapshot.sourceKind";
  if (!isBool(s.conversationTouched)) return "snapshot.conversationTouched";
  if (!nullOr(s.factType, (v) => FACT_TYPES.has(v as string))) return "snapshot.factType";
  if (!nullOr(s.derivedFrom, isStr)) return "snapshot.derivedFrom";
  if (!isInt(s.acquiescenceCount)) return "snapshot.acquiescenceCount";
  if (!nullOr(s.lastAcquiescedAt, isStrictUtc)) return "snapshot.lastAcquiescedAt (strict UTC or null)";
  if (!nullOr(s.proposedAt, isStrictUtc)) return "snapshot.proposedAt (strict UTC or null)";
  if (!nullOr(s.sourceFamily, isStr)) return "snapshot.sourceFamily";
  if (!nullOr(s.sourceRecordHash, isStr)) return "snapshot.sourceRecordHash";
  if (!nullOr(s.evidenceKey, isDataKey)) return "snapshot.evidenceKey";
  if (!nullOr(s.evidenceSpan, (v) => typeof v === "string")) return "snapshot.evidenceSpan";
  if (!nullOr(s.extractionRunId, isStr)) return "snapshot.extractionRunId";
  if (kind === "relation") {
    if (!isStr(s.relId) || s.relId !== targetId) return "snapshot.relId must equal target.id";
    if (!(RELATION_TYPES as readonly string[]).includes(s.rel as string)) return "snapshot.rel";
    if (!isStr(s.sourceId) || !isStr(s.targetId)) return "snapshot endpoints";
    if (makeRelId(s.sourceId, s.rel as never, s.targetId) !== s.relId) return "snapshot.relId does not derive from its triple";
    if (!isBool(s.sourceResolved) || !isBool(s.targetResolved)) return "snapshot resolution flags";
    if (!nullOr(s.evidenceSummary, (v) => typeof v === "string")) return "snapshot.evidenceSummary";
  } else {
    if (!isStr(s.id) || s.id !== targetId) return "snapshot.id must equal target.id";
    if (!(OBJECT_TYPES as readonly string[]).includes(s.type as string)) return "snapshot.type";
    if (!nullOr(s.subtype, isStr)) return "snapshot.subtype";
    if (!isStr(s.label)) return "snapshot.label";
  }
  return null;
}

export function validateVerdict(e: unknown): string | null {
  if (!isObj(e)) return "not an object";
  if (e.schema !== VERDICT_SCHEMA) return `schema must be ${VERDICT_SCHEMA}`;
  if (!isStr(e.eventId)) return "eventId missing";
  const kind = e.kind;
  if (kind !== "confirm" && kind !== "reject" && kind !== "acquiesce" && kind !== "correct") return "kind";
  const t = e.target;
  if (!isObj(t) || (t.kind !== "relation" && t.kind !== "object") || !isStr(t.id)) return "target malformed";
  if (!isStrictUtc(e.at)) return "at is not a strict UTC timestamp";
  if (!isStr(e.machineId) || !MACHINE_ID.test(e.machineId)) return "machineId malformed";
  if (kind === "acquiesce") {
    if (!isBool(e.strong)) return "acquiesce needs strong: boolean";
  } else if (e.strong !== undefined) return "strong only on acquiesce";
  if (e.sessionId !== undefined && !nullOr(e.sessionId, (v) => typeof v === "string")) return "sessionId";
  if (e.migrated !== undefined && !isBool(e.migrated)) return "migrated";
  if (kind === "confirm" || kind === "reject") {
    const err = validateSnapshot(t.kind, t.id, e.snapshot);
    if (err) return err;
  } else if (e.snapshot !== undefined) return "snapshot only on confirm/reject";
  const bad = findBadPathField(e);
  if (bad !== null) return `path field ${bad} is not a data-relative key`;
  return null;
}
