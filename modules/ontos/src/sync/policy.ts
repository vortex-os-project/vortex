/**
 * Extraction sync — the request-shaping POLICY (design §3): extractor/prompt versions, rules,
 * vocabulary and chunking that every request is built from, the resulting `extractionProfile`s,
 * the `compatibleProfiles` list from `model-policy.json`, and this machine's id.
 *
 * Two request kinds exist (records, transcript chunks), so there are two current profiles; the
 * single `activeProfile` the reconcile compares legacy watermarks against (§7 step 7, §15.5) is
 * the hash of BOTH, so changing either retires legacy watermarks.
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONVERSATION_RULES } from "../enrich/conversation.js";
import { DOMAIN_RANGE, OBJECT_TYPES, RELATION_TYPES } from "../enrich/domain-range.js";
import { buildEnrichmentRequest } from "../enrich/validate.js";
import { canonicalJson, sha256Hex } from "./canonical.js";
import { chunkSigOf, extractionProfile } from "./hashes.js";
import { assertNoEntryAt, ensureLocalRoot } from "./io.js";
import type { ReconcileOptions } from "./reconcile.js";

/** Versions of the record (enrich-ontos) request shape. Bump to re-open the record backlog. */
export const RECORD_EXTRACTOR_VERSION = "rec-0.1";
export const RECORD_PROMPT_VERSION = "rec-rules-0.1";
/** Versions of the transcript-chunk request shape — the same values enrich-conversation stamps. */
export const CONVERSATION_EXTRACTOR_VERSION = "p2-0.1";
export const CONVERSATION_PROMPT_VERSION = "conv-rules-0.1";

export interface SyncPolicy {
  readonly chunk: { readonly maxChars: number; readonly overlap: number };
  readonly chunkSig: string;
  readonly recordProfile: string;
  readonly conversationProfile: string;
  /** hash of both current profiles — the legacy-retirement key. */
  readonly activeProfile: string;
  /** model-policy `compatibleProfiles` ∪ the two current profiles. */
  readonly compatibleProfiles: readonly string[];
}

const DEFAULT_CHUNK = { maxChars: 6000, overlap: 1 } as const;

/** The record request's non-content inputs (rules + vocabulary), taken from the real builder. */
function recordRequestShape(): { rules: readonly string[]; vocabulary: unknown } {
  const req = buildEnrichmentRequest(
    { path: "", category: "decision", frontmatter: {}, body: "" },
    { objects: [], relations: [], links: [] },
  );
  return { rules: req.rules, vocabulary: req.vocabulary };
}

export function currentRecordProfile(): string {
  const { rules, vocabulary } = recordRequestShape();
  return extractionProfile({
    extractorVersion: RECORD_EXTRACTOR_VERSION,
    promptVersion: RECORD_PROMPT_VERSION,
    rules,
    vocabulary,
    chunkSig: null,
  });
}

export function currentConversationProfile(chunk: { maxChars: number; overlap: number }): string {
  return extractionProfile({
    extractorVersion: CONVERSATION_EXTRACTOR_VERSION,
    promptVersion: CONVERSATION_PROMPT_VERSION,
    rules: CONVERSATION_RULES,
    vocabulary: { objectTypes: OBJECT_TYPES, relationTypes: RELATION_TYPES, domainRange: DOMAIN_RANGE },
    chunkSig: chunkSigOf(chunk),
  });
}

/** The package's own `model-policy.json` (dist/sync/policy.js → ../../model-policy.json). */
export function defaultModelPolicyPath(): string {
  return fileURLToPath(new URL("../../model-policy.json", import.meta.url));
}

/**
 * Load the sync policy. `model-policy.json → sync: { compatibleProfiles: string[], chunk:
 * { maxChars, overlap } }`; a missing/malformed block falls back to today's chunking and an
 * empty compatible list (the CURRENT profiles are always compatible).
 */
export function loadSyncPolicy(policyPath: string = defaultModelPolicyPath()): SyncPolicy {
  let compatible: string[] = [];
  let chunk: { maxChars: number; overlap: number } = { ...DEFAULT_CHUNK };
  // The package always ships model-policy.json: an ABSENT, unreadable or malformed policy fails
  // LOUDLY — two machines must never silently chunk/profile differently.
  if (!existsSync(policyPath)) throw new Error(`ontos sync policy missing: ${policyPath}`);
  {
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(readFileSync(policyPath, "utf8")) as Record<string, unknown>;
    } catch (e) {
      throw new Error(`ontos sync policy unreadable (${policyPath}): ${(e as Error).message}`);
    }
    const s = j.sync as Record<string, unknown> | undefined;
    if (s === undefined) throw new Error(`ontos sync policy malformed (${policyPath}): no sync block`);
    for (const k of ["compatibleProfiles", "chunk", "chunkSig"]) {
      if ((s as Record<string, unknown>)?.[k] === undefined) throw new Error(`ontos sync policy malformed (${policyPath}): sync.${k} missing`);
    }
    {
      const bad = (why: string): never => {
        throw new Error(`ontos sync policy malformed (${policyPath}): ${why}`);
      };
      if (typeof s !== "object" || s === null) bad("sync must be an object");
      if (s.compatibleProfiles !== undefined) {
        if (!Array.isArray(s.compatibleProfiles) || !s.compatibleProfiles.every((p) => typeof p === "string" && /^[0-9a-f]{64}$/.test(p))) {
          bad("compatibleProfiles must be an array of 64-hex profiles");
        }
        compatible = s.compatibleProfiles as string[];
      }
      if (s.chunk !== undefined) {
        const c = s.chunk as Record<string, unknown>;
        if (!c || !Number.isInteger(c.maxChars) || !Number.isInteger(c.overlap) || (c.maxChars as number) < 500 || (c.overlap as number) < 0) {
          bad("chunk must be { maxChars: integer >= 500, overlap: integer >= 0 }");
        }
        chunk = { maxChars: c.maxChars as number, overlap: c.overlap as number };
      }
      if (s.chunkSig !== undefined && s.chunkSig !== chunkSigOf(chunk)) bad(`chunkSig ${String(s.chunkSig)} does not match chunk ${chunkSigOf(chunk)}`);
    }
  }
  const recordProfile = currentRecordProfile();
  const conversationProfile = currentConversationProfile(chunk);
  return {
    chunk,
    chunkSig: chunkSigOf(chunk),
    recordProfile,
    conversationProfile,
    activeProfile: sha256Hex(canonicalJson({ record: recordProfile, conversation: conversationProfile })),
    compatibleProfiles: [...new Set([...compatible, recordProfile, conversationProfile])].sort(),
  };
}

/** Reconcile options derived from the policy (callers may add test hooks). */
export function reconcileOptionsFor(policy: SyncPolicy, extra: Partial<ReconcileOptions> = {}): ReconcileOptions {
  return {
    activeProfile: policy.activeProfile,
    compatibleProfiles: policy.compatibleProfiles,
    chunk: policy.chunk,
    ...extra,
  };
}

/**
 * This machine's sync id (artifact/event `machineId`), durable under `data/ontos/local/
 * machine-id`: `m-` + 12 random hex chars, created once. Deliberately carries NO hostname — the
 * id appears in shared file names, and a machine name is personal data the repo does not need.
 */
/** The only machine-id shape this module creates or accepts (never the reserved `legacy`). */
export const MACHINE_ID_RE = /^m-[0-9a-f]{12}$/;

export function machineIdFor(dataDir: string): string {
  const path = join(dataDir, "ontos", "local", "machine-id");
  try {
    const v = readFileSync(path, "utf8").trim();
    if (MACHINE_ID_RE.test(v)) return v;
    if (v !== "") {
      // an invalid id (hand-edited, an old hostname-based id, or the reserved "legacy") is replaced
      const id = `m-${randomBytes(6).toString("hex")}`;
      writeFileSync(path, `${id}\n`);
      return id;
    }
  } catch {
    /* create below */
  }
  ensureLocalRoot(dataDir);
  const id = `m-${randomBytes(6).toString("hex")}`;
  try {
    assertNoEntryAt(path);
    writeFileSync(path, `${id}\n`, { flag: "wx" }); // a concurrent first run keeps the winner's id
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const v = readFileSync(path, "utf8").trim();
  return MACHINE_ID_RE.test(v) ? v : id;
}
