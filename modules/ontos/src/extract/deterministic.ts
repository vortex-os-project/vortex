import { makeRelId } from "../sqlite/store.js";
import type { OntObject, OntRelation, RelationType } from "../types.js";
import type { ExtractResult, LinkCandidate, RecordInput } from "./types.js";

const WIKILINK = /\[\[([^\]]+)\]\]/g;

function basenameSlug(path: string): string {
  const base = path.replace(/\\/g, "/").split("/").pop() ?? path;
  return base.replace(/\.md$/i, "");
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function rel(sourceId: string, r: RelationType, targetId: string, evidence: string): OntRelation {
  return {
    relId: makeRelId(sourceId, r, targetId),
    rel: r,
    sourceId,
    targetId,
    provenance: "deterministic",
    confidence: 1,
    confirmed: null,
    evidence,
  };
}

function wikilinks(sourceId: string, body: string, evidence: string): LinkCandidate[] {
  const out: LinkCandidate[] = [];
  for (const m of body.matchAll(WIKILINK)) {
    const parts = (m[1] ?? "").split("|");
    const targetRef = (parts[0] ?? "").trim();
    if (targetRef) out.push({ sourceId, targetRef, evidence });
  }
  return out;
}

function empty(): ExtractResult {
  return { objects: [], relations: [], links: [] };
}

/**
 * Failure ledger -> the recurring-failure subgraph (powers the §5A guard,
 * fully deterministic). One canonical `problem:failure:<key>` class object;
 * each occurrence file becomes its own object with a `recurs-as` edge to the
 * class (so the store's recurrence count = number of occurrences). The optional
 * `rule` field becomes a `covered-by` edge to a `rule:<slug>` object.
 */
function fromFailure(record: RecordInput): ExtractResult {
  const key = str(record.frontmatter["recurrence_key"]);
  if (!key) return empty();
  const classId = `problem:failure:${key}`;
  // Occurrence id uses the file basename. The extracted categories (_failures,
  // decision-log, _memory) are FLAT directories, so basenames are unique there;
  // nested categories (worklog) are not extracted. If a category ever nests,
  // switch this to a full-relative-path discriminator.
  const occId = `${classId}@${basenameSlug(record.path)}`;
  const objects: OntObject[] = [
    { id: classId, type: "problem", subtype: "failure", label: key, source: null },
    { id: occId, type: "problem", subtype: "failure", label: key, source: record.path },
  ];
  const relations: OntRelation[] = [rel(occId, "recurs-as", classId, record.path)];
  const ruleSlug = str(record.frontmatter["rule"]);
  if (ruleSlug) {
    objects.push({ id: `rule:${ruleSlug}`, type: "rule", label: ruleSlug, source: null });
    relations.push(rel(classId, "covered-by", `rule:${ruleSlug}`, record.path));
  }
  return { objects, relations, links: [] };
}

/**
 * Decision log -> a `decision:<slug>` object (label = the H1 title). Typed
 * relations like `supersedes` are not structured in the records yet, so they
 * surface as wikilink candidates for human typing (§4).
 */
function fromDecision(record: RecordInput): ExtractResult {
  const slug = basenameSlug(record.path);
  const id = `decision:${slug}`;
  const title = (record.body.match(/^#\s+(.+)$/m)?.[1] ?? slug).trim();
  return {
    objects: [{ id, type: "decision", label: title, source: record.path }],
    relations: [],
    links: wikilinks(id, record.body, record.path),
  };
}

/**
 * Runbook -> an `action:<slug>` object (label = the H1 title). A runbook is an
 * executable/checkable remedy (§1 Action/Guard), so it becomes a `resolved-by`
 * TARGET that LLM enrichment (or a future structured field) can link a failure to.
 * Body wikilinks are candidates for human typing.
 */
function fromRunbook(record: RecordInput): ExtractResult {
  const slug = basenameSlug(record.path);
  if (slug === "_INDEX" || slug.startsWith("_")) return empty();
  const id = `action:${slug}`;
  const title = (record.body.match(/^#\s+(.+)$/m)?.[1] ?? slug).trim();
  return {
    objects: [{ id, type: "action", label: title, source: record.path }],
    relations: [],
    links: wikilinks(id, record.body, record.path),
  };
}

/** Memory -> a `rule:<slug>` object (label = frontmatter `name`); body wikilinks as candidates. */
function fromMemory(record: RecordInput): ExtractResult {
  const slug = basenameSlug(record.path);
  if (slug === "_INDEX" || slug === "MEMORY") return empty();
  const id = `rule:${slug}`;
  const label = str(record.frontmatter["name"]) ?? slug;
  return {
    objects: [{ id, type: "rule", label, source: record.path }],
    relations: [],
    links: wikilinks(id, record.body, record.path),
  };
}

/**
 * Deterministic extraction (Phase 1 §4 step 2) — the fast-proof core, no LLM.
 * Dispatches by record category. Confidently extracts the failure-recurrence +
 * coverage subgraph and the object set; supersedes/causes chains arrive as
 * wikilink candidates until an `ontos:` block or LLM enrichment types them.
 */
export function extractDeterministic(record: RecordInput): ExtractResult {
  switch (record.category) {
    case "failure":
      return fromFailure(record);
    case "decision":
      return fromDecision(record);
    case "memory":
      return fromMemory(record);
    case "runbook":
      return fromRunbook(record);
    default:
      return empty();
  }
}
