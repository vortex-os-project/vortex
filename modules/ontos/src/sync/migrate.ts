/**
 * Extraction sync — migration of this machine's legacy state (design §11, as amended by §15.1
 * and §17) and the status views (`--sync-status`, session start).
 *
 *   1. settled verdicts → verdict events (`migrated: true`, at = <date>T00:00:00.000Z), shared
 *      only under the conservative sensitivity rule (§11.1): fact already in a shared legacy
 *      file → shared; record-sourced row passing the sensitivity filter → shared; everything
 *      else (conversation-sourced) → LOCAL verdict;
 *      legacy-file entries with no settled row → confirm events with the canonical legacy
 *      snapshot (full §15.1 shape, `legacy: true`);
 *   2. unsettled legacy proposals → `data/ontos/local/legacy.json` occurrences (snapshot-shaped
 *      row = the frozen legacy_trust, the legacy source hash);
 *   3. legacy watermarks → legacy.json;
 *   4. cooldowns → proposal_asked.
 * Idempotent: events are content-addressed (same content ⇒ same file), legacy.json is a
 * union that is rewritten only when it grows, cooldowns are insert-or-ignore.
 */

import { createHash, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import type { OntosStore } from "../sqlite/store.js";
import { makeRelId } from "../sqlite/store.js";
import type { RelationType } from "../types.js";
import { parseFrontmatter } from "../internal/frontmatter.js";
import { listRecords, rebuildSources } from "../rebuild.js";
import { candidateSensitivity } from "../enrich/sensitivity.js";
import { chunkMessages, parseTranscript } from "../enrich/conversation.js";
import { bodyHash, canonicalJson, isDataKey, isStrictUtc, toDataKey } from "./canonical.js";
import { recordInputHashFor } from "./hashes.js";
import { ensureLocalRoot, legacyPathResolution, legacyPathToKey, localRoot, readSyncInputs, resolveSourcePath, writeVerdictEvent } from "./io.js";
import { createLocalResolver } from "../enrich/resolve.js";
import { DOMAIN_RANGE } from "../enrich/domain-range.js";
import type { LegacyOccurrence } from "./reconcile.js";
import { buildSettlementSnapshot } from "./snapshot.js";
import type { SyncPolicy } from "./policy.js";
import { VERDICT_SCHEMA, type ObjectSnapshot, type RelationSnapshot, type TargetKind } from "./types.js";
import { validateSnapshot } from "./validate.js";

/** machineId of events derived ONLY from shared legacy files — byte-identical on every machine. */
export const LEGACY_MACHINE_ID = "legacy";
const EPOCH = "1970-01-01T00:00:00.000Z";

interface FileRelation {
  relId: string;
  rel: string;
  source: string;
  target: string;
  confirmed: string;
  confidence: number;
  sourceKind: "record" | "conversation";
  key: string;
}
interface FileObject {
  id: string;
  type: string;
  subtype: string | null;
  label: string;
  key: string;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const PROVENANCE_ENUM = new Set(["deterministic", "llm", "wikilink-promoted"]);

/** Facts the shared legacy files already carry (conversation-confirmed.md & co., `ontos:` blocks). */
function readLegacyFiles(dataDir: string): { relations: Map<string, FileRelation>; objects: Map<string, FileObject> } {
  const relations = new Map<string, FileRelation>();
  const objects = new Map<string, FileObject>();
  for (const { dir, category } of rebuildSources(dataDir)) {
    for (const { path } of listRecords(dir)) {
      let fm: Record<string, unknown>;
      try {
        fm = parseFrontmatter(readFileSync(path, "utf8")).frontmatter as Record<string, unknown>;
      } catch {
        continue;
      }
      const key = toDataKey(dataDir, path);
      if (!key) continue;
      if (category === "ontos") {
        for (const o of (Array.isArray(fm.ontos_objects) ? fm.ontos_objects : []) as Record<string, unknown>[]) {
          const id = str(o?.id);
          const type = str(o?.type);
          if (id && type && !objects.has(id)) objects.set(id, { id, type, subtype: str(o?.subtype), label: str(o?.label) ?? id, key });
        }
        for (const r of (Array.isArray(fm.ontos_relations) ? fm.ontos_relations : []) as Record<string, unknown>[]) {
          const e = relationEntry(r, "conversation", key);
          if (e && !relations.has(e.relId)) relations.set(e.relId, e);
        }
      }
      for (const r of (Array.isArray(fm.ontos) ? fm.ontos : []) as Record<string, unknown>[]) {
        if (!r || typeof r !== "object") continue;
        if (!str(r.provenance) && PROVENANCE_ENUM.has(String(r.source))) continue; // legacy 0.3.2 shape
        const e = relationEntry(r, "record", key);
        if (e && !relations.has(e.relId)) relations.set(e.relId, e);
      }
    }
  }
  return { relations, objects };
}

function relationEntry(r: Record<string, unknown>, sourceKind: "record" | "conversation", key: string): FileRelation | null {
  const relId = str(r?.relId);
  const rel = str(r?.rel);
  const source = str(r?.source);
  const target = str(r?.target);
  const confirmed = str(r?.confirmed);
  if (!relId || !rel || !source || !target || !confirmed) return null;
  return {
    relId,
    rel,
    source,
    target,
    confirmed: confirmed.slice(0, 10),
    confidence: typeof r.confidence === "number" ? r.confidence : 0.5,
    sourceKind,
    key,
  };
}

/** The canonical legacy snapshot (§11.1 + §15.1 full shape) for a file entry with no row. */
function legacyTrust(sourceKind: "record" | "conversation", confidence: number, evidenceKey: string | null) {
  return {
    legacy: true,
    trust: "low" as const,
    trustRank: 1,
    verifiedBy: "self" as const,
    confidence,
    evidenceKind: "self" as const,
    score: 0,
    contested: false,
    conversationUse: "low" as const,
    guardEligible: false,
    sourceKind,
    conversationTouched: sourceKind === "conversation",
    factType: null,
    derivedFrom: null,
    acquiescenceCount: 0,
    lastAcquiescedAt: null,
    proposedAt: null,
    sourceFamily: null,
    sourceRecordHash: null,
    evidenceKey,
    evidenceSpan: null,
    extractionRunId: null,
  };
}

/** Transcript id → data key, from the normalized archive (session header, else file name). */
function transcriptKeys(dataDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of [...entries].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".jsonl")) {
        const key = toDataKey(dataDir, p);
        if (!key) continue;
        let id: string | null = null;
        try {
          for (const line of readFileSync(p, "utf8").split(/\r?\n/, 8)) {
            try {
              const j = JSON.parse(line) as Record<string, unknown>;
              if (j.kind === "session_header" && typeof j.sessionId === "string") {
                id = j.sessionId;
                break;
              }
            } catch {
              /* not JSON */
            }
          }
        } catch {
          continue;
        }
        if (id && !out.has(id)) out.set(id, key);
        const base = basename(p, ".jsonl");
        if (!out.has(base)) out.set(base, key);
      }
    }
  };
  walk(join(dataDir, "_session-archive", "normalized"));
  return out;
}

export interface ExportResult {
  readonly refused: string | null;
  readonly sharedEvents: number;
  readonly localEvents: number;
  readonly alreadyPresent: number;
  readonly legacyOccurrences: number;
  readonly legacyRecordWatermarks: number;
  readonly legacyTranscriptWatermarks: number;
  readonly legacyFileWritten: boolean;
  readonly skipped: readonly string[];
  /** skip totals grouped by reason (the full list is in data/ontos/local/migration-skipped.json). */
  readonly skippedByReason: Readonly<Record<string, number>>;
}

/**
 * `enrich-ontos --sync-export-local`. Refuses on an index that is already a sync projection
 * (its proposal rows were derived from files, not legacy state) — re-running after sync was
 * enabled therefore changes nothing.
 */
/** Legacy extractionHash (16-hex sha256 of the RAW body) of the record at `key`, or null. */
function currentRecordHash16(dataDir: string, key: string): string | null {
  const abs = resolveSourcePath(dataDir, key);
  if (!abs) return null;
  try {
    const body = parseFrontmatter(readFileSync(abs, "utf8")).body;
    return createHash("sha256").update(body).digest("hex").slice(0, 16);
  } catch {
    return null;
  }
}

export function exportLocalForSync(
  store: OntosStore,
  dataDir: string,
  policy: Pick<SyncPolicy, "activeProfile">,
  machineId: string,
): ExportResult {
  const res = {
    refused: null as string | null,
    sharedEvents: 0,
    localEvents: 0,
    alreadyPresent: 0,
    legacyOccurrences: 0,
    legacyRecordWatermarks: 0,
    legacyTranscriptWatermarks: 0,
    legacyFileWritten: false,
    skipped: [] as string[],
    skippedByReason: {} as Record<string, number>,
  };
  if (store.getSyncProjectedAt() !== null) {
    res.refused = "this index is already a sync projection (a sync reconcile ran on it) — nothing legacy left to export";
    return res;
  }
  const skip = (item: string, reason: string): void => {
    res.skipped.push(`${item}: ${reason}`);
    res.skippedByReason[reason] = (res.skippedByReason[reason] ?? 0) + 1;
  };
  const files = readLegacyFiles(dataDir);
  // A WRITE failure is never a skip: it throws, so the caller (explicit export or the first sync
  // reconcile) aborts with nothing reset (Codex D/E r2 #1). Only an invalid SNAPSHOT is skipped,
  // and it is validated BEFORE the write.
  const write = (
    kind: "confirm" | "reject",
    tkind: TargetKind,
    id: string,
    at: string,
    snapshot: RelationSnapshot | ObjectSnapshot,
    local: boolean,
    mid: string,
  ): void => {
    const err = validateSnapshot(tkind, id, snapshot);
    if (err) {
      skip(`${tkind} ${id}`, `invalid snapshot (${err})`);
      return;
    }
    const w = writeVerdictEvent(
      dataDir,
      { schema: VERDICT_SCHEMA, kind, target: { kind: tkind, id }, at, machineId: mid, migrated: true, snapshot },
      { local },
    );
    if (!w.created) res.alreadyPresent++;
    else if (local) res.localEvents++;
    else res.sharedEvents++;
  };
  const dayAt = (d: string | null | undefined): string | null => {
    const at = d ? `${String(d).slice(0, 10)}T00:00:00.000Z` : null;
    return at && isStrictUtc(at) ? at : null;
  };
  /** The canonical legacy snapshot built from the shared FILE ENTRY ONLY (§11): no DB field leaks. */
  const fileRelSnap = (f: FileRelation): RelationSnapshot =>
    ({
      relId: f.relId,
      rel: f.rel,
      sourceId: f.source,
      targetId: f.target,
      sourceResolved: true,
      targetResolved: true,
      evidenceSummary: null,
      ...legacyTrust(f.sourceKind, f.confidence, f.key),
    }) as unknown as RelationSnapshot;
  const fileObjSnap = (f: FileObject): ObjectSnapshot =>
    ({ id: f.id, type: f.type, subtype: f.subtype, label: f.label, ...legacyTrust("conversation", 0.5, f.key) }) as unknown as ObjectSnapshot;

  // 1. settled rows → events (§11.1 conservative scope)
  for (const p of store.listProposals(0)) {
    if (!p.confirmed && !p.rejectedAt) continue;
    const kind = p.confirmed ? "confirm" : "reject";
    const at = dayAt(p.confirmed ?? p.rejectedAt);
    if (!at) {
      skip(`relation ${p.relId}`, "unusable settlement date");
      continue;
    }
    const f = files.relations.get(p.relId);
    if (f) {
      // In a shared legacy file: shared, but ONLY with the file's canonical snapshot. A confirm is
      // the file entry's own canonical event (written below, machine "legacy", identical on every
      // machine); a reject is this machine's decision on that fact, still with the file snapshot.
      if (kind === "reject") write("reject", "relation", p.relId, at, fileRelSnap(f), false, machineId);
      continue;
    }
    const snap = buildSettlementSnapshot(store, "relation", p.relId, dataDir);
    if (!snap) continue;
    // §11.1 conservative: only an EXPLICIT record source kind may be shared (NULL/unknown ⇒ local).
    const record = store.rawSourceKind("relation", p.relId) === "record";
    const sensitive = candidateSensitivity({ quote: p.evidenceSpan, sourceRef: p.sourceId, rel: p.rel, targetRef: p.targetId }).sensitive;
    write(kind, "relation", p.relId, at, snap as RelationSnapshot, !(record && !sensitive), machineId);
  }
  for (const o of store.allObjectProposals()) {
    if (!o.confirmed && !o.rejectedAt) continue;
    const kind = o.confirmed ? "confirm" : "reject";
    const at = dayAt(o.confirmed ?? o.rejectedAt);
    if (!at) {
      skip(`object ${o.objId}`, "unusable settlement date");
      continue;
    }
    const f = files.objects.get(o.objId);
    if (f) {
      if (kind === "reject") write("reject", "object", o.objId, at, fileObjSnap(f), false, machineId);
      continue;
    }
    const snap = buildSettlementSnapshot(store, "object", o.objId, dataDir);
    if (!snap) continue;
    const record = store.rawSourceKind("object", o.objId) === "record";
    const sensitive = candidateSensitivity({ quote: o.evidenceSpan, labels: [o.type, o.label] }).sensitive;
    write(kind, "object", o.objId, at, snap as ObjectSnapshot, !(record && !sensitive), machineId);
  }
  // every legacy-file entry → its canonical confirm (byte-identical on every machine ⇒ one file)
  for (const f of [...files.objects.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    write("confirm", "object", f.id, EPOCH, fileObjSnap(f), false, LEGACY_MACHINE_ID);
  }
  for (const f of [...files.relations.values()].sort((a, b) => (a.relId < b.relId ? -1 : 1))) {
    const at = dayAt(f.confirmed);
    if (!at || makeRelId(f.source, f.rel as RelationType, f.target) !== f.relId) {
      skip(`legacy relation ${f.relId}`, "malformed legacy-file entry");
      continue;
    }
    write("confirm", "relation", f.relId, at, fileRelSnap(f), false, LEGACY_MACHINE_ID);
  }

  // 2. unsettled rows → legacy occurrences
  const tkeys = transcriptKeys(dataDir);
  // Typed wikilink candidates: which record CONTAINS the link a typed proposal came from.
  const typedLinks = store.typedLinkCandidates();
  const resolveRef = typedLinks.length > 0 ? createLocalResolver(store).resolveRef : (_: string): string | null => null;
  /**
   * The record(s) CONTAINING a typed link. A candidate counts only if it is LIVE (`stale_at` null)
   * AND the wikilink still occurs in the container's CURRENT body (parsed exactly like the
   * extractor: `[[target]]` / `[[target|alias]]`) — an old index must never resurrect a link the
   * author has since removed (Codex D/E r4 #2). `matched` = some candidate matched at all.
   */
  const wikilinkContainers = (rel: string, sourceId: string, targetId: string): { keys: string[]; matched: boolean; unmappable: boolean } => {
    const symmetric = !!DOMAIN_RANGE[rel as RelationType]?.symmetric; // stored with sorted endpoints
    const keys = new Set<string>();
    let matched = false;
    for (const t of typedLinks) {
      if (t.rel !== rel) continue;
      const hit =
        (t.sourceId === sourceId && resolveRef(t.targetRef) === targetId) ||
        (symmetric && t.sourceId === targetId && resolveRef(t.targetRef) === sourceId);
      if (!hit) continue;
      matched = true;
      if (t.staleAt !== null) continue; // the link vanished at the last rebuild
      const k = legacyPathToKey(dataDir, t.evidencePath);
      if (!k) return { keys: [], matched, unmappable: true }; // never a partial guess
      if (linkPresent(k, t.targetRef)) keys.add(k);
    }
    return { keys: [...keys], matched, unmappable: false };
  };
  const bodyLinks = new Map<string, Set<string>>();
  const linkPresent = (key: string, targetRef: string): boolean => {
    let set = bodyLinks.get(key);
    if (!set) {
      set = new Set<string>();
      const abs = resolveSourcePath(dataDir, key);
      if (abs) {
        try {
          const body = parseFrontmatter(readFileSync(abs, "utf8")).body;
          for (const m of body.matchAll(/\[\[([^\]]+)\]\]/g)) {
            const target = (m[1] ?? "").split("|")[0].trim();
            if (target) set.add(target);
          }
        } catch {
          /* unreadable ⇒ no links */
        }
      }
      bodyLinks.set(key, set);
    }
    return set.has(targetRef);
  };
  const occurrences: LegacyOccurrence[] = [];
  const addOcc = (
    tkind: TargetKind,
    id: string,
    sourceKind: "record" | "conversation",
    evidencePath: string | null | undefined,
    sourceRecordHash: string | null | undefined,
    sourceFamily: string | null | undefined,
    wikilink: { rel: string; sourceId: string; targetId: string } | null,
    recordSensitive: boolean,
    inFile: boolean,
  ): void => {
    let sourceKey: string | null = null;
    let legacyHash: string | null = null;
    let skipReason: string | null = null;
    if (sourceKind === "record") {
      const ev = legacyPathResolution(dataDir, evidencePath);
      if (ev.key) {
        sourceKey = ev.key;
        // a row without a stored hash exists against the CURRENT revision of its record
        legacyHash = sourceRecordHash ?? currentRecordHash16(dataDir, ev.key);
      } else if (ev.ambiguous) {
        skipReason = "ambiguous legacy path (several data/ suffixes exist)";
      } else if (wikilink) {
        // Not a real file (typed-wikilink rows carry the pseudo-path "data/(위키링크 앵커)"): anchor
        // to the record CONTAINING the link — the link candidate this proposal was typed from
        // (link_adjudications typed rel + candidate source/target). Exactly one container, else
        // skip: never guess.
        const c = wikilinkContainers(wikilink.rel, wikilink.sourceId, wikilink.targetId);
        if (c.keys.length === 1) {
          sourceKey = c.keys[0];
          legacyHash = currentRecordHash16(dataDir, c.keys[0]);
        } else if (c.matched && !c.unmappable && c.keys.length === 0) {
          skipReason = "wikilink no longer present";
        } else {
          skipReason = "wikilink container unknown";
        }
      }
    } else if (sourceFamily) {
      sourceKey = tkeys.get(sourceFamily) ?? null;
      legacyHash = store.getTranscriptExtraction(sourceFamily)?.contentHash ?? null;
    }
    if (!sourceKey || !isDataKey(sourceKey)) {
      skip(`${tkind} ${id}`, skipReason ?? (sourceKind === "record" ? "record source not found" : "transcript not found / no session id"));
      return;
    }
    if (!legacyHash) {
      skip(`${tkind} ${id}`, sourceKind === "record" ? "record unreadable" : "transcript never fully extracted (no legacy watermark hash)");
      return;
    }
    const row = buildSettlementSnapshot(store, tkind, id, dataDir);
    const err = row ? validateSnapshot(tkind, id, row) : "row missing";
    if (err || !row) {
      skip(`${tkind} ${id}`, `invalid snapshot (${err})`);
      return;
    }
    occurrences.push({
      target: { kind: tkind, id },
      sourceKind,
      sourceKey,
      legacyHash,
      // §10/R11: conversation-sourced legacy → sensitive unless a shared legacy file has the fact
      sensitive: sourceKind === "conversation" ? !inFile : recordSensitive,
      row,
    });
  };
  // NULL/unknown source kind ⇒ conversation (sensitive, local) — the conservative reading (Codex r2 #3)
  for (const p of store.listProposals(0)) {
    if (p.confirmed || p.rejectedAt) continue;
    const sk = store.rawSourceKind("relation", p.relId) === "record" ? "record" : "conversation";
    addOcc("relation", p.relId, sk, p.evidencePath, p.sourceRecordHash, p.sourceFamily, { rel: p.rel, sourceId: p.sourceId, targetId: p.targetId },
      candidateSensitivity({ quote: p.evidenceSpan, sourceRef: p.sourceId, rel: p.rel, targetRef: p.targetId }).sensitive,
      files.relations.has(p.relId));
  }
  for (const o of store.allObjectProposals()) {
    if (o.confirmed || o.rejectedAt) continue;
    const sk = store.rawSourceKind("object", o.objId) === "record" ? "record" : "conversation";
    addOcc("object", o.objId, sk, o.evidencePath, null, o.sourceFamily, null,
      candidateSensitivity({ quote: o.evidenceSpan, labels: [o.type, o.label] }).sensitive, files.objects.has(o.objId));
  }

  // 3. legacy watermarks
  const wm = store.legacyWatermarkRows();
  const records = wm.records
    .map((r) => ({ key: legacyPathToKey(dataDir, r.path), extractionHash: r.hash }))
    .filter((r): r is { key: string; extractionHash: string } => !!r.key && isDataKey(r.key));
  const transcripts = wm.transcripts
    .map((t) => ({ key: tkeys.get(t.transcriptId) ?? null, contentHash: t.contentHash, extractedAt: t.extractedAt }))
    .filter((t): t is { key: string; contentHash: string; extractedAt: string | null } => !!t.key);

  // merge (union) into legacy.json — never loses an entry, rewritten only when it changes
  const path = join(localRoot(dataDir), "legacy.json");
  let prev: Record<string, unknown> = {};
  let before: string | null = null;
  try {
    before = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; // unreadable ≠ absent: never overwrite blind
  }
  if (before !== null) {
    try {
      prev = JSON.parse(before) as Record<string, unknown>;
    } catch {
      throw new Error(`data/ontos/local/legacy.json exists but is not valid JSON — fix or move it, then re-run`);
    }
  }
  const union = <T>(a: unknown, b: T[], keyOf: (x: T) => string): T[] => {
    const m = new Map<string, T>();
    // a malformed previous entry is kept verbatim (never a reason to abort the export)
    const safeKey = (x: T): string => {
      try {
        return keyOf(x);
      } catch {
        return `raw:${canonicalJson(x ?? null)}`;
      }
    };
    for (const x of (Array.isArray(a) ? a : []) as T[]) m.set(safeKey(x), x);
    for (const x of b) if (!m.has(keyOf(x))) m.set(keyOf(x), x);
    return [...m.entries()].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)).map(([, v]) => v);
  };
  const next = {
    legacyProfile: typeof prev.legacyProfile === "string" ? prev.legacyProfile : policy.activeProfile,
    records: union(prev.records, records, (r) => `${r.key}\n${r.extractionHash}`),
    transcripts: union(prev.transcripts, transcripts, (t) => `${t.key}\n${t.contentHash}`),
    occurrences: union(prev.occurrences, occurrences, (o) => `${o.target.kind}\n${o.target.id}\n${o.sourceKey}\n${o.legacyHash}`),
  };
  res.legacyOccurrences = next.occurrences.length;
  res.legacyRecordWatermarks = next.records.length;
  res.legacyTranscriptWatermarks = next.transcripts.length;
  const text = JSON.stringify(JSON.parse(canonicalJson(next)), null, 2) + "\n";
  const empty = next.records.length + next.transcripts.length + next.occurrences.length === 0;
  if (before !== text && !(before === null && empty)) {
    ensureLocalRoot(dataDir);
    writeFileAtomic(path, text); // throws on failure → the export (and the first reconcile) aborts
    res.legacyFileWritten = true;
  }
  // the full skip list (the CLI prints totals by reason)
  if (res.skipped.length > 0) {
    ensureLocalRoot(dataDir);
    writeFileSync(
      join(localRoot(dataDir), "migration-skipped.json"),
      JSON.stringify({ byReason: res.skippedByReason, items: res.skipped }, null, 2) + "\n",
    );
  }

  // 4. cooldowns
  store.preserveAskedCooldowns();
  return res;
}

/**
 * Replace a MUTABLE local file atomically: temp file in the same directory, fsync, rename over
 * the target (unlike the write-once sync files, replacing is correct here). A crash leaves the
 * old or the new content, never a partial one.
 */
function writeFileAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx");
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* gone */
    }
    throw e;
  }
}

// ── status ───────────────────────────────────────────────────────────────────

export interface SyncStatus {
  readonly sharedArtifacts: number;
  readonly localArtifacts: number;
  readonly sharedVerdicts: number;
  readonly localVerdicts: number;
  readonly rejectedFiles: number;
  readonly legacyLocalVerdicts: number;
  readonly reextractEstimate: number;
  readonly projectedAt: string | null;
  readonly sharedProposals: number;
  readonly localProposals: number;
  readonly conflicts: { targetKind: string; targetId: string; winner: string; losers: string[] }[];
}

/**
 * Counts for `--sync-status` and the session-start line. The one-time re-extraction estimate
 * (§11.3) is the number of sources done HERE only by a legacy watermark (no shared artifact
 * names them) — the other machine must extract each once; it is unknowable from here, so this
 * is the upper bound.
 */
export function syncStatusOf(
  store: OntosStore | null,
  dataDir: string,
  chunk: { readonly maxChars: number; readonly overlap: number } = { maxChars: 6000, overlap: 1 },
  compatibleProfiles?: readonly string[],
): SyncStatus {
  // READ-ONLY by contract: no reconcile, no writes; `store` may be null (no index yet) or an old
  // index lacking the sync tables — every store read degrades to "unknown/0".
  const safe = <T>(fn: () => T, fallback: T): T => {
    if (!store) return fallback;
    try {
      return fn();
    } catch {
      return fallback;
    }
  };
  const inputs = readSyncInputs(dataDir);
  const compatible = compatibleProfiles ? new Set(compatibleProfiles) : null;
  const shared = inputs.artifacts.filter((a) => !a.local).map((a) => a.artifact);
  // coverage counts only artifacts a reconcile would treat as active (compatible profile)
  const covering = compatible ? shared.filter((a) => compatible.has(a.extractionProfile)) : shared;
  let legacyKeys: string[] = [];
  try {
    const j = JSON.parse(readFileSync(join(localRoot(dataDir), "legacy.json"), "utf8")) as Record<string, unknown>;
    legacyKeys = [
      ...((Array.isArray(j.records) ? j.records : []) as { key?: unknown }[]).map((r) => String(r.key)),
      ...((Array.isArray(j.transcripts) ? j.transcripts : []) as { key?: unknown }[]).map((t) => String(t.key)),
    ];
  } catch {
    // not migrated yet: preview from the legacy watermark tables themselves
    const wm = safe(() => store!.legacyWatermarkRows(), { records: [], transcripts: [] });
    const tk = wm.transcripts.length > 0 ? transcriptKeys(dataDir) : new Map<string, string>();
    legacyKeys = [
      ...wm.records.map((r) => toDataKey(dataDir, r.path) ?? r.path),
      ...wm.transcripts.map((t) => tk.get(t.transcriptId) ?? t.transcriptId),
    ];
  }
  // A legacy-done source is covered for another machine only when a SHARED artifact exists for
  // its CURRENT revision (records: recordInputHash; transcripts: LF bodyHash).
  const coveredNow = (key: string): boolean => {
    if (!isDataKey(key)) return false;
    const abs = resolveSourcePath(dataDir, key);
    if (!abs) return false;
    let text: string;
    try {
      text = readFileSync(abs, "utf8");
    } catch {
      return false;
    }
    if (key.endsWith(".jsonl")) {
      // chunk-complete: EVERY current chunk (policy chunking) has a shared artifact for this revision
      const h = bodyHash(text);
      const ids = chunkMessages(parseTranscript(text.split(/\r?\n/), "").messages, chunk).map((c) => c.chunkId);
      const have = new Set(
        covering.filter((a) => a.source.kind === "conversation" && a.source.key === key && a.source.bodyHash === h && a.chunk).map((a) => a.chunk!.id),
      );
      return ids.length > 0 && ids.every((id) => have.has(id));
    }
    const { frontmatter, body } = parseFrontmatter(text);
    const category = key.startsWith("decision-log/") ? "decision" : key.startsWith("_memory/") ? "memory" : "worklog";
    const h = recordInputHashFor({ path: abs, category, frontmatter, body });
    return covering.some((a) => a.source.kind === "record" && a.source.key === key && a.source.inputHash === h);
  };
  const counts = safe(() => store!.syncProposalCounts(), { shared: 0, local: 0 });
  return {
    sharedArtifacts: shared.length,
    localArtifacts: inputs.artifacts.filter((a) => a.local).length,
    sharedVerdicts: inputs.verdicts.filter((v) => !v.local).length,
    localVerdicts: inputs.verdicts.filter((v) => v.local).length,
    rejectedFiles: inputs.diagnostics.length,
    legacyLocalVerdicts: inputs.verdicts.filter((v) => v.local && v.event.migrated === true).length,
    reextractEstimate: new Set(legacyKeys.filter((k) => !coveredNow(k))).size,
    projectedAt: safe(() => store!.getSyncProjectedAt(), null),
    sharedProposals: counts.shared,
    localProposals: counts.local,
    conflicts: safe(() => store!.syncConflicts(), []),
  };
}

/**
 * Conflicts of the last projection not yet shown on this machine (§16: surfaced ONCE). The
 * shown set lives in `data/ontos/local/conflicts-shown.json` (durable, machine-local); a
 * conflict whose losers change counts as new. `markShown` records the returned ones.
 */
export function takeNewConflicts(
  store: OntosStore,
  dataDir: string,
  opts: { markShown?: boolean } = {},
): { targetKind: string; targetId: string; winner: string; losers: string[] }[] {
  const path = join(localRoot(dataDir), "conflicts-shown.json");
  let shown: string[] = [];
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (Array.isArray(j)) shown = j.filter((x): x is string => typeof x === "string");
  } catch {
    /* none shown yet */
  }
  const seen = new Set(shown);
  const sig = (c: { targetKind: string; targetId: string; winner: string; losers: string[] }): string =>
    `${c.targetKind}\n${c.targetId}\n${c.winner}\n${[...c.losers].sort().join(",")}`;
  const fresh = store.syncConflicts().filter((c) => !seen.has(sig(c)));
  if (opts.markShown && fresh.length > 0) {
    ensureLocalRoot(dataDir);
    writeFileSync(path, JSON.stringify([...shown, ...fresh.map(sig)].sort(), null, 2) + "\n");
  }
  return fresh;
}

// ── last reconcile outcome (session start / dashboard one-line warnings) ──────

export interface LastReconcile {
  readonly at: string;
  readonly committed: boolean;
  /** Why it did not commit (migration failure / inputs kept changing), else null. */
  readonly error: string | null;
  /** Sync files the reader rejected (tampered, misplaced, sensitive in sync/, …). */
  readonly rejectedFiles: number;
  /** An automatic first-sync export ran (legacy state moved to files). */
  readonly migrated: boolean;
}

/** Record the outcome of a full reconcile under data/ontos/local/last-reconcile.json (machine-local). */
export function writeLastReconcile(
  dataDir: string,
  r: { committed: boolean; diagnostics: readonly unknown[]; migration?: unknown; migrationError?: string | null; changedInputs: readonly string[] },
): LastReconcile {
  const out: LastReconcile = {
    at: new Date().toISOString(),
    committed: r.committed,
    error: r.committed ? null : (r.migrationError ?? `inputs kept changing (${r.changedInputs.length} file(s))`),
    rejectedFiles: r.diagnostics.length,
    migrated: !!r.migration,
  };
  ensureLocalRoot(dataDir);
  writeFileSync(join(localRoot(dataDir), "last-reconcile.json"), JSON.stringify(out, null, 2) + "\n");
  return out;
}

/** The last recorded reconcile outcome, or null (never ran / unreadable). Read-only. */
export function readLastReconcile(dataDir: string): LastReconcile | null {
  try {
    const j = JSON.parse(readFileSync(join(localRoot(dataDir), "last-reconcile.json"), "utf8")) as Record<string, unknown>;
    if (typeof j.committed !== "boolean" || typeof j.at !== "string") return null;
    return {
      at: j.at,
      committed: j.committed,
      error: typeof j.error === "string" ? j.error : null,
      rejectedFiles: typeof j.rejectedFiles === "number" ? j.rejectedFiles : 0,
      migrated: j.migrated === true,
    };
  } catch {
    return null;
  }
}
