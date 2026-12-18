import { assertNoEntryAt } from "../internal/fs-guard.js";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
// Type-only — these were the proactive-curator judge/proposal types. They are
// now inlined in `internal/proactive-curator-helpers.ts` (structural copies)
// so this add-on stays self-contained and does not depend on a separately
// published `@vortex-os/proactive-curator`.
import type {
  ExpectedShape,
  LLMJudge,
  ProposalAction,
} from "../internal/proactive-curator-helpers.js";
import { assertSafeBasename } from "../internal/proactive-curator-helpers.js";
import {
  collectRecentSessions,
  renderSessionForPrompt,
  type ArchivedSession,
} from "./query.js";
import {
  loadRejectedFingerprints,
  recordAcceptance,
  recordRejection,
} from "./store.js";
import type { SessionArchiveStore } from "../sessionArchive/index.js";
import type {
  ConsolidateAcceptResult,
  ConsolidateProposal,
  ConsolidatorOptions,
  MemoryCandidate,
  SourceExcerptId,
} from "./types.js";

/**
 * Post-session consolidator. Reads recently-ingested sessions from the
 * archive, asks the LLM to extract memory candidates from them, and
 * returns a list of proposals that the host can surface to the user.
 *
 * The proposer is pure — it does not write to `_memory/` during `propose()`.
 * Each returned proposal carries an `onAccept` thunk that writes the
 * memory file (and records the acceptance) and an `onDecline` thunk that
 * records the rejection. This matches the proactive-curator lifecycle so
 * a single host UX can render both surfaces.
 *
 * Construction order (sub-phase 11d in `docs/memory-extended-design.md`):
 *   propose()
 *     -> query.collectRecentSessions(sinceMs, limit)
 *     -> renderSessionForPrompt
 *     -> LLMJudge.ask(extract-candidates prompt)
 *     -> validate candidates + compute fingerprint
 *     -> drop ones already on the rejected list
 *     -> return ConsolidateProposal[]
 *
 * Fingerprint shape is `hash(candidate.name + body excerpt + sorted source IDs)`
 * so the same memory can re-surface if the LLM's body shifts but stays
 * suppressed if it lands on the same content again.
 */
export class Consolidator {
  private readonly defaultLookbackDays: number;
  private readonly maxSessionsPerRun: number;
  private readonly maxCandidatesPerRun: number;
  private readonly rejectionExpiryDays?: number;

  constructor(
    private readonly store: SessionArchiveStore,
    private readonly cwd: string,
    options?: ConsolidatorOptions,
  ) {
    this.defaultLookbackDays = options?.defaultLookbackDays ?? 7;
    this.maxSessionsPerRun = options?.maxSessionsPerRun ?? 20;
    this.maxCandidatesPerRun = options?.maxCandidatesPerRun ?? 5;
    if (options?.rejectionExpiryDays !== undefined) {
      this.rejectionExpiryDays = options.rejectionExpiryDays;
    }
  }

  async propose(
    input: { readonly sinceMs?: number },
    ctx: { readonly llm: LLMJudge; readonly now: Date },
  ): Promise<readonly ConsolidateProposal[]> {
    const sinceMs = input.sinceMs ?? ctx.now.getTime() - this.defaultLookbackDays * 24 * 60 * 60 * 1000;
    const sessions = collectRecentSessions(this.store, {
      sinceMs,
      limit: this.maxSessionsPerRun,
    });
    if (sessions.length === 0) return [];

    const transcript = sessions.map(renderSessionForPrompt).join("\n\n---\n\n");
    const prompt = buildExtractPrompt(transcript, this.maxCandidatesPerRun);
    const expected: ExpectedShape = {
      shape: "json",
      schema: {
        candidates: "MemoryCandidate[]",
      },
    };
    const raw = await ctx.llm.ask(prompt, expected);
    const candidates = normalizeCandidates(raw, sessions);
    if (candidates.length === 0) return [];

    const rejected = await loadRejectedFingerprints(this.cwd, ctx.now);
    const proposals: ConsolidateProposal[] = [];
    for (const c of candidates) {
      const fingerprint = computeCandidateFingerprint(c);
      if (rejected.has(fingerprint)) continue;
      const filename = `${c.name}.md`;
      const action: Extract<ProposalAction, { kind: "create-file" }> = {
        kind: "create-file",
        folderPath: "_memory",
        filename,
        body: renderMemoryBody(c, ctx.now),
      };
      const cwd = this.cwd;
      const rejectionExpiryDays = this.rejectionExpiryDays;
      proposals.push({
        kind: "consolidate-memory",
        fingerprint,
        action,
        candidate: c,
        preview: renderPreview(c),
        rationale: `Extracted from ${c.sourceExcerptIds.length} session excerpt(s); ${describeType(c.type)}.`,
        sourceRefs: c.sourceExcerptIds.map(formatSourceRef),
        onAccept: async () => {
          const writtenPath = await applyAction(cwd, action);
          await recordAcceptance(cwd, {
            fingerprint,
            candidateName: c.name,
            writtenPath,
            now: ctx.now,
          });
          return {
            writtenPath,
            actionApplied: "create-file",
            nextActionHint: `Memory written to _memory/${filename}. Edit freely; the source archive entries were not modified.`,
          } satisfies ConsolidateAcceptResult;
        },
        onDecline: async () => {
          await recordRejection(cwd, {
            fingerprint,
            candidateName: c.name,
            now: ctx.now,
            ...(rejectionExpiryDays !== undefined ? { expiryDays: rejectionExpiryDays } : {}),
          });
        },
      });
    }
    return proposals;
  }
}

function buildExtractPrompt(transcript: string, maxCandidates: number): string {
  return [
    `You are reviewing past agent sessions to extract memory candidates worth remembering across future sessions.`,
    ``,
    `Read the transcripts and identify up to ${maxCandidates} concrete memory candidates. Each candidate should be either:`,
    `  - a rule the operator established ("when X, do Y"),`,
    `  - a stable fact about the operator or their setup ("operator's home network uses X"),`,
    `  - a decision with durable scope ("we chose A over B for reason R").`,
    ``,
    `Do NOT propose routine status updates, transient debugging context, or anything the operator would obviously not want pinned across sessions.`,
    ``,
    `Return JSON:`,
    `  { "candidates": [ { "name": "<slug-safe-id>", "description": "<one line>", "type": "user|feedback|project|reference", "body": "<markdown body, no frontmatter>", "sourceExcerptIds": [ { "host": "claude-code", "sessionId": "...", "eventIdx": 12 }, ... ] }, ... ] }`,
    ``,
    `If nothing is worth promoting, return { "candidates": [] }.`,
    ``,
    `Sessions:`,
    transcript,
  ].join("\n");
}

function normalizeCandidates(
  raw: unknown,
  sessions: readonly ArchivedSession[],
): readonly MemoryCandidate[] {
  if (typeof raw !== "object" || raw === null) return [];
  const obj = raw as { candidates?: unknown };
  if (!Array.isArray(obj.candidates)) return [];
  const validHostSession = new Set(
    sessions.map((s) => `${s.metadata.host}:${s.metadata.sessionId}`),
  );
  const out: MemoryCandidate[] = [];
  for (const c of obj.candidates) {
    if (typeof c !== "object" || c === null) continue;
    const rec = c as Record<string, unknown>;
    const name = slugify(String(rec.name ?? "").trim());
    const description = String(rec.description ?? "").trim();
    const type = String(rec.type ?? "").trim().toLowerCase();
    const body = String(rec.body ?? "").trim();
    if (!name || !description || !type || !body) continue;
    const sourceExcerptIds = extractSourceIds(rec.sourceExcerptIds, validHostSession);
    if (sourceExcerptIds.length === 0) continue;
    out.push({ name, description, type, body, sourceExcerptIds });
  }
  return out;
}

function extractSourceIds(
  raw: unknown,
  valid: ReadonlySet<string>,
): readonly SourceExcerptId[] {
  if (!Array.isArray(raw)) return [];
  const out: SourceExcerptId[] = [];
  for (const r of raw) {
    if (typeof r !== "object" || r === null) continue;
    const rec = r as Record<string, unknown>;
    const host = typeof rec.host === "string" ? rec.host : "";
    const sessionId = typeof rec.sessionId === "string" ? rec.sessionId : "";
    const eventIdx = typeof rec.eventIdx === "number" ? rec.eventIdx : NaN;
    if (!host || !sessionId || !Number.isInteger(eventIdx)) continue;
    if (!valid.has(`${host}:${sessionId}`)) continue;
    out.push({ host, sessionId, eventIdx });
  }
  return out;
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
}

function computeCandidateFingerprint(c: MemoryCandidate): string {
  const normalized = JSON.stringify({
    name: c.name,
    bodyHead: c.body.slice(0, 200),
    sourceIds: [...c.sourceExcerptIds]
      .map((s) => `${s.host}:${s.sessionId}:${s.eventIdx}`)
      .sort(),
  });
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

function renderMemoryBody(c: MemoryCandidate, now: Date): string {
  const ymd = formatYmd(now);
  return `---
name: ${c.name}
description: ${c.description}
type: ${c.type}
created: ${ymd}
updated: ${ymd}
tags: [consolidate, proactive-curator]
---

${c.body}

## Sources

${c.sourceExcerptIds.map((s) => `- ${formatSourceRef(s)}`).join("\n")}
`;
}

function renderPreview(c: MemoryCandidate): string {
  return [
    `name: ${c.name}`,
    `type: ${c.type}`,
    `description: ${c.description}`,
    "",
    c.body,
    "",
    `Sources: ${c.sourceExcerptIds.length} excerpt(s)`,
  ].join("\n");
}

function describeType(type: string): string {
  switch (type) {
    case "user":
      return "operator profile fact";
    case "feedback":
      return "rule / preference";
    case "project":
      return "project decision";
    case "reference":
      return "stable reference";
    default:
      return `type "${type}"`;
  }
}

function formatSourceRef(s: SourceExcerptId): string {
  return `${s.host}/${s.sessionId}#${s.eventIdx}`;
}

function formatYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

async function applyAction(
  cwd: string,
  action: Extract<ProposalAction, { kind: "create-file" }>,
): Promise<string> {
  // Structural containment: consolidate always targets the fixed `_memory`
  // system dir (which the canonical path gate rejects by design, so it cannot
  // govern this write), and the filename is a model-derived candidate slug.
  // Pin the folder and enforce a safe basename so a hostile name (separators,
  // traversal, or a Windows colon/ADS) cannot escape `_memory/`.
  if (action.folderPath !== "_memory") {
    throw new Error(`refusing to write consolidated memory outside _memory/: got "${action.folderPath}"`);
  }
  assertSafeBasename(action.filename);
  const folder = join(cwd, "data", action.folderPath);
  await mkdir(folder, { recursive: true });
  const file = join(folder, action.filename);
  // Exclusive create (`wx`): the candidate name is an LLM-derived slug, so it
  // can collide with an existing memory file. Never clobber — surface a clear
  // conflict so the host can rename instead of silently overwriting. `onAccept`
  // has no conflict field in `ConsolidateAcceptResult`, so a thrown Error is the
  // cleanest signal: the host already awaits the accept thunk and propagates it.
  try {
    assertNoEntryAt(file);
    await writeFile(file, action.body, { encoding: "utf8", flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        `refusing to overwrite existing memory: ${action.folderPath}/${action.filename}`,
      );
    }
    throw e;
  }
  return file;
}
