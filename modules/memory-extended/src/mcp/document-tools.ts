import { assertNoEntryAt } from "../internal/fs-guard.js";
import { mkdir, writeFile, access } from "node:fs/promises";
import { join, normalize, sep } from "node:path";
import { createHash } from "node:crypto";

/**
 * Slice 4 — document tools. A PROPOSE-then-write pair for saving content as a
 * formal knowledge document under `data/<topic>/<name>.md`. This is the only
 * write-ish MCP surface, and it is deliberately split in two so the boundary
 * "writes only happen on explicit acceptance" is enforced by tool separation,
 * not by a flag:
 *
 *   - suggest_document: pure. Builds the target path + rendered body + a
 *     fingerprint, writes NOTHING. Flags if this fingerprint was already
 *     declined (so the host can avoid re-proposing).
 *   - write_document: the explicit second step. Writes the file (create-file
 *     semantics, never overwrites) and records the acceptance.
 *   - decline_document: records a decline so the same suggestion can be
 *     suppressed for a while (30-day expiry, via the shared decline store).
 *
 * Unlike consolidate/insight proposers, there is NO decision-LLM here: in an
 * MCP setting the *host* model is the judge — it decides whether to call
 * suggest, shows the preview to the user, and only calls write on a yes. So
 * proposal generation is a pure render, not an LLM gate.
 *
 * The decline store reuse is intentional: the record/load functions are
 * stateless and idempotent, so a one-shot MCP tool can call them directly.
 * They were the proactive-curator decline store; they are now inlined in
 * `internal/proactive-curator-helpers.ts` so this add-on stays self-contained
 * (no dependency on a separately published `@vortex-os/proactive-curator`).
 */

import {
  assertSafeBasename,
  loadDeclinedFingerprints,
  recordDecline,
  recordAcceptance,
} from "../internal/proactive-curator-helpers.js";

export const SUGGEST_DOCUMENT_TOOL_NAME = "suggest_document";
export const WRITE_DOCUMENT_TOOL_NAME = "write_document";
export const DECLINE_DOCUMENT_TOOL_NAME = "decline_document";

const PROPOSAL_KIND = "mcp-document";

export const suggestDocumentToolDefinition = {
  name: SUGGEST_DOCUMENT_TOOL_NAME,
  description:
    "Propose saving content as a formal knowledge document under data/<topic>/<name>.md. " +
    "Writes NOTHING — returns a preview, the resolved target path, and a fingerprint. " +
    "Show the preview to the user; only call write_document if they accept. Operational " +
    "records (memories, decision-log, worklog) are auto-kept elsewhere — this tool is for " +
    "curating prose into a durable, structured document the user chooses to keep.",
  inputSchema: {
    type: "object" as const,
    properties: {
      topic: { type: "string", description: "Topic folder under data/ (e.g. 'notes', 'projects/acme')." },
      name: { type: "string", description: "Document name / filename stem (no .md), e.g. 'onboarding-summary'." },
      title: { type: "string", description: "Human title for the document (frontmatter + H1)." },
      content: { type: "string", description: "Markdown body of the document." },
      description: { type: "string", description: "One-line description for frontmatter." },
      tags: { type: "array", items: { type: "string" }, description: "Optional frontmatter tags." },
    },
    required: ["topic", "name", "content"],
  },
};

export const writeDocumentToolDefinition = {
  name: WRITE_DOCUMENT_TOOL_NAME,
  description:
    "Write a document proposed by suggest_document, AFTER the user has explicitly accepted. " +
    "Creates data/<topic>/<name>.md with frontmatter (never overwrites an existing file) and " +
    "records the acceptance. Do not call this without a preceding suggest_document and a user yes.",
  inputSchema: {
    type: "object" as const,
    properties: {
      topic: { type: "string", description: "Same topic passed to suggest_document." },
      name: { type: "string", description: "Same name passed to suggest_document." },
      title: { type: "string", description: "Same title." },
      content: { type: "string", description: "Same markdown body." },
      description: { type: "string", description: "Same one-line description." },
      tags: { type: "array", items: { type: "string" }, description: "Same tags." },
    },
    required: ["topic", "name", "content"],
  },
};

export const declineDocumentToolDefinition = {
  name: DECLINE_DOCUMENT_TOOL_NAME,
  description:
    "Record that the user declined a suggest_document proposal, so the same suggestion is " +
    "suppressed for a while (30-day expiry). Pass the same topic + name.",
  inputSchema: {
    type: "object" as const,
    properties: {
      topic: { type: "string", description: "Same topic passed to suggest_document." },
      name: { type: "string", description: "Same name passed to suggest_document." },
    },
    required: ["topic", "name"],
  },
};

export interface DocumentArgs {
  readonly topic: string;
  readonly name: string;
  readonly title?: string;
  readonly content: string;
  readonly description?: string;
  readonly tags?: readonly string[];
}

export interface DocumentToolDeps {
  /** Absolute path to the instance data dir (the parent of data/<topic>/). */
  readonly cwd: string;
  /** Inject the current date (tests pass a fixed Date; the bin passes new Date()). */
  readonly now?: Date;
}

export interface SuggestResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly fingerprint?: string;
  readonly targetPath?: string;
  readonly relPath?: string;
  readonly alreadyExists?: boolean;
  readonly previouslyDeclined?: boolean;
  readonly preview?: string;
}

export interface WriteResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly writtenPath?: string;
  readonly relPath?: string;
}

export interface DeclineResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly fingerprint?: string;
}

// ── path safety ──────────────────────────────────────────────────────────────
// topic/name come from a model; refuse anything that could escape data/ or that
// contains path separators in the name. Returns an error string or null if ok.
//
// The underscore-meta guard checks the NORMALIZED path, not the raw first
// segment: a raw first-segment check (`topic.split('/')[0]`) is bypassable by a
// leading `.` (e.g. './_memory' has first segment '.', but join+normalize
// collapses it to '_memory/…', planting a file in the auto-managed memory SoT
// dir). Normalizing first closes every '.'/'.//' variant at once.
/** Non-underscore top-level dirs VortEX maintains structurally — never a doc target. */
const RESERVED_TOP_DIRS = new Set(["worklog", "decision-log", "runbooks", "hubs"]);

function validate(args: DocumentArgs): string | null {
  const topic = (args.topic ?? "").trim();
  const name = (args.name ?? "").trim();
  if (topic.length === 0) return "topic is required";
  if (name.length === 0) return "name is required";
  if ((args.content ?? "").trim().length === 0) return "content is required";
  // The filename must be a safe basename: no separators, control chars, or
  // Windows-reserved characters (notably the colon, which on NTFS opens an
  // alternate data stream). assertSafeBasename throws; surface its message.
  try {
    assertSafeBasename(name);
  } catch (e) {
    return (e as Error).message;
  }
  // No traversal, no absolute, no backslash/forward escapes.
  const bad = /(^|[\\/])\.\.([\\/]|$)/;
  if (bad.test(topic)) return `topic must not contain '..': ${topic}`;
  if (name.includes("/") || name.includes("\\")) return `name must not contain path separators: ${name}`;
  if (topic.startsWith("/") || topic.startsWith("\\") || /^[a-zA-Z]:/.test(topic))
    return `topic must be a relative path under data/: ${topic}`;
  // topic must not reach into the underscore meta dirs (those are auto-managed).
  // Normalize first so `./_memory`, `.//_memory`, `a/../_memory`, etc. all
  // collapse to their real on-disk segments before the check.
  const relNorm = normalize(topic).replace(/\\/g, "/");
  if (relNorm.startsWith("..")) return `topic must be a relative path under data/: ${topic}`;
  const segs = relNorm.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segs.some((s) => s.startsWith("_")))
    return `topic must not target an auto-managed _ directory: ${topic}`;
  if (segs.length > 0 && RESERVED_TOP_DIRS.has(segs[0]!))
    return `topic must not target a reserved system directory (${segs[0]}): ${topic}`;
  return null;
}

function ymd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function relTarget(topic: string, name: string): string {
  // Always forward-slash for the rel path we report/\u200Bfingerprint, and normalize
  // the topic first so the canonical on-disk path is what gets fingerprinted /
  // decline-bookkept (e.g. './notes' and 'notes' resolve to the same rel path).
  const canonical = normalize(topic.trim()).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  return `data/${canonical}/${name}.md`;
}

function absTarget(cwd: string, topic: string, name: string): string {
  return join(cwd, "data", topic, `${name}.md`);
}

export function renderDocumentBody(args: DocumentArgs, now: Date): string {
  const date = ymd(now);
  const title = (args.title ?? args.name).trim();
  const desc = (args.description ?? "").trim();
  const tags = ["document", ...(args.tags ?? [])];
  const fm = [
    "---",
    `title: ${title}`,
    desc ? `description: ${desc}` : null,
    "type: document",
    `created: ${date}`,
    `updated: ${date}`,
    `tags: [${tags.join(", ")}]`,
    "---",
  ]
    .filter((l) => l !== null)
    .join("\n");
  return `${fm}\n\n# ${title}\n\n${args.content.trim()}\n`;
}

export function documentFingerprint(relPath: string, body: string): string {
  return createHash("sha256").update(`${relPath}\n${body}`).digest("hex").slice(0, 16);
}

// Coarser, path-level key for declines. A decline can't see the body (content
// may not be re-sent), so both the recorded decline and the suggest-side
// suppression check key off the rel path alone — they MUST stay identical, so
// they share this one helper.
export function declineFingerprint(relPath: string): string {
  return createHash("sha256").update(relPath).digest("hex").slice(0, 16);
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

// The shared decline store, inlined in `internal/proactive-curator-helpers.ts`.
// These functions are now always present (no separate package to resolve), so
// this returns them directly. The signature still returns the object (rather
// than the functions inline) so the call sites keep their best-effort try/catch
// wrappers unchanged — the propose/write flow never depends on the store, and a
// runtime fs error in decline-bookkeeping is still swallowed at the call site.
//
// `recordDecline` / `recordAcceptance` are called with `kind: "mcp-document"`,
// which is now a tracked `ProposalKind`. The loose `Record<string, unknown>`
// arg type still preserves the original call boundary (the prior lazy import
// cast to the same loose shape). As of FIX M3 the `mcp-document` decline IS
// read back by `loadDeclinedFingerprints` (it scans all three kinds), so a
// recorded decline actually suppresses a later matching suggest.
function loadDeclineStore(): {
  loadDeclinedFingerprints: (cwd: string, now: Date) => Promise<ReadonlySet<string>>;
  recordDecline: (cwd: string, args: Record<string, unknown>) => Promise<void>;
  recordAcceptance: (cwd: string, args: Record<string, unknown>) => Promise<void>;
} {
  return {
    loadDeclinedFingerprints,
    recordDecline: recordDecline as unknown as (cwd: string, args: Record<string, unknown>) => Promise<void>,
    recordAcceptance: recordAcceptance as unknown as (cwd: string, args: Record<string, unknown>) => Promise<void>,
  };
}

/** Build a proposal preview. Writes nothing. */
export async function runSuggestDocument(args: DocumentArgs, deps: DocumentToolDeps): Promise<SuggestResult> {
  const err = validate(args);
  if (err) return { ok: false, error: err };
  const now = deps.now ?? new Date();
  const rel = relTarget(args.topic, args.name);
  const body = renderDocumentBody(args, now);
  const fingerprint = documentFingerprint(rel, body);
  const abs = absTarget(deps.cwd, args.topic.trim(), args.name.trim());

  // runDeclineDocument can't know the body (content may not be re-sent on a
  // decline), so it records a rel-ONLY fingerprint. Match it on the suggest
  // side with the SAME key so a prior decline suppresses this suggestion. We
  // also keep the body-based fingerprint check (a decline made with the full
  // rel+body fingerprint, were one ever recorded, still matches).
  const declineKey = declineFingerprint(rel);
  let previouslyDeclined = false;
  const store = loadDeclineStore();
  try {
    const declined = await store.loadDeclinedFingerprints(deps.cwd, now);
    previouslyDeclined = declined.has(fingerprint) || declined.has(declineKey);
  } catch {
    /* best-effort: a decline-store read error must not block the preview */
  }

  return {
    ok: true,
    fingerprint,
    targetPath: abs,
    relPath: rel,
    alreadyExists: await exists(abs),
    previouslyDeclined,
    preview: body,
  };
}

/** Write the document (create-file; never overwrites) and record acceptance. */
export async function runWriteDocument(args: DocumentArgs, deps: DocumentToolDeps): Promise<WriteResult> {
  const err = validate(args);
  if (err) return { ok: false, error: err };
  const now = deps.now ?? new Date();
  const rel = relTarget(args.topic, args.name);
  const body = renderDocumentBody(args, now);
  const abs = absTarget(deps.cwd, args.topic.trim(), args.name.trim());

  // Defense-in-depth: confirm the resolved absolute path stays under data/.
  const dataRoot = normalize(join(deps.cwd, "data")) + sep;
  if (!(normalize(abs) + sep).startsWith(dataRoot)) {
    return { ok: false, error: `resolved path escapes data/: ${abs}` };
  }
  if (await exists(abs)) {
    return { ok: false, error: `file already exists (refusing to overwrite): ${rel}` };
  }

  await mkdir(join(deps.cwd, "data", args.topic.trim()), { recursive: true });
  // Exclusive create — close the check-then-write race (another writer could
  // land between the exists() check above and here). EEXIST maps to the same
  // clean "refusing to overwrite" result the pre-check returns.
  try {
    assertNoEntryAt(abs);
    await writeFile(abs, body, { encoding: "utf8", flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      return { ok: false, error: `file already exists (refusing to overwrite): ${rel}` };
    }
    throw e;
  }

  const store = loadDeclineStore();
  try {
    await store.recordAcceptance(deps.cwd, {
      kind: PROPOSAL_KIND,
      fingerprint: documentFingerprint(rel, body),
      topic: args.topic.trim(),
      actionKind: "create-file",
      writtenPath: abs,
      now,
    });
  } catch {
    /* acceptance log is best-effort */
  }

  return { ok: true, writtenPath: abs, relPath: rel };
}

/** Record a decline so the same suggestion is suppressed for 30 days. */
export async function runDeclineDocument(
  args: { readonly topic: string; readonly name: string; readonly content?: string },
  deps: DocumentToolDeps,
): Promise<DeclineResult> {
  const topic = (args.topic ?? "").trim();
  const name = (args.name ?? "").trim();
  if (topic.length === 0 || name.length === 0) return { ok: false, error: "topic and name are required" };
  const now = deps.now ?? new Date();
  const rel = relTarget(topic, name);
  // Fingerprint over rel path only here (content may not be re-sent on decline);
  // suggest fingerprints over rel+body, so decline is a coarser path-level guard.
  // Shared helper with the suggest-side check so the two keys never drift.
  const fingerprint = declineFingerprint(rel);

  const store = loadDeclineStore();
  try {
    await store.recordDecline(deps.cwd, {
      kind: PROPOSAL_KIND,
      fingerprint,
      topic,
      actionKind: "create-file",
      targetPath: rel,
      now,
    });
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  return { ok: true, fingerprint };
}
