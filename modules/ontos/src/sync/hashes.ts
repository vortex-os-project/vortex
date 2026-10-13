/**
 * Extraction sync — source/request identities (§3, §15.2). Pure.
 */

import { extractDeterministic } from "../extract/deterministic.js";
import type { RecordInput } from "../extract/types.js";
import { buildEnrichmentRequest } from "../enrich/validate.js";
import { canonicalJson, normalizeLf, sha256Hex } from "./canonical.js";

export { bodyHash } from "./canonical.js";

/** Every request input that is NOT the source content (§3). Machine-independent. */
export interface ExtractionProfileInput {
  readonly extractorVersion: string;
  readonly promptVersion: string;
  readonly rules: readonly string[];
  readonly vocabulary: unknown;
  /** Chunking signature from the sync policy (never from CLI flags); null for records. */
  readonly chunkSig: string | null;
}

/** §3 extractionProfile = sha256 over canonical JSON of the request-shaping inputs. */
export function extractionProfile(p: ExtractionProfileInput): string {
  return sha256Hex(
    canonicalJson({
      extractorVersion: p.extractorVersion,
      promptVersion: p.promptVersion,
      rules: [...p.rules],
      vocabulary: p.vocabulary,
      chunkSig: p.chunkSig,
    }),
  );
}

/** "maxChars/overlap" — the same signature string the legacy watermark stores. */
export function chunkSigOf(chunk: { readonly maxChars: number; readonly overlap: number }): string {
  return `${chunk.maxChars}/${chunk.overlap}`;
}

/**
 * §15.2 recordInputHash: sha256 over the LF-normalised body + NUL + the canonical JSON of
 * the deterministic-extraction output the enrichment request carries (`alreadyFound`).
 * A frontmatter edit that changes the request therefore changes this hash.
 */
export function recordInputHash(body: string, alreadyFound: unknown): string {
  return sha256Hex(normalizeLf(body) + "\u0000" + canonicalJson(alreadyFound));
}

/** recordInputHash for a parsed record, computing `alreadyFound` exactly as enrich-ontos does. */
export function recordInputHashFor(record: RecordInput): string {
  const req = buildEnrichmentRequest(record, extractDeterministic(record));
  return recordInputHash(record.body, {
    objectIds: [...req.alreadyFound.objectIds],
    relations: [...req.alreadyFound.relations],
  });
}

/** §3 requestHash: sha256 over the canonical JSON of the whole request (paths already keys). */
export function requestHash(request: unknown): string {
  return sha256Hex(canonicalJson(request));
}
