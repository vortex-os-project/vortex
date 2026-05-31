import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Inlined proactive-curator helpers (self-contained add-on, 2026-05-31).
 *
 * memory-extended ships as a public add-on (`base` + add-ons is the intended
 * public surface). The `consolidate` namespace and the `mcp` document tools
 * previously reached into the private `@vortex-os/proactive-curator` package
 * — `consolidate` for its proposal/judge TYPES, the document tools for its
 * stateless decline-store FUNCTIONS — which forced `proactive-curator` onto
 * the public registry just to satisfy those imports. To keep that package
 * private, the small surface memory-extended actually uses is inlined here.
 * The add-on stays standalone-capable: nothing here depends on a separately
 * published `@vortex-os/proactive-curator`, and the only runtime imports are
 * Node builtins (`node:fs`, `node:path`).
 *
 * Mirrors the precedent in `internal/frontmatter.ts`, which inlined the one
 * `@vortex-os/core` helper this package needed for the same reason.
 *
 * Two parts:
 *   (1) Type/interface definitions — structurally identical to the curator's
 *       (`Proposal`, `ProposalAction`, `AcceptResult`, `LLMJudge`,
 *       `ExpectedShape`). TypeScript is structural, so a host that holds the
 *       real curator objects stays assignable to these copies and vice-versa.
 *   (2) The decline store — `loadDeclinedFingerprints` / `recordDecline` /
 *       `recordAcceptance`. These are stateless and idempotent (no in-memory
 *       state; each call reads/writes `data/_proactive-curator/` afresh), so a
 *       one-shot MCP tool can call them directly. Behavior is copied verbatim
 *       from the curator, including the prototype-pollution guard and the
 *       expire-on-read / purge-on-write semantics. Only the three functions
 *       memory-extended uses are inlined; the curator's `resetDeclined` and
 *       its insight/hub proposers are deliberately NOT brought along.
 */

// ── (1) Types — structural copies of the curator's proposal/judge surface ──

/**
 * Host-supplied LLM adapter. Single-shot: a prompt plus a JSON-shaped
 * expected answer in, a structured (runtime-validated) answer out. Structural
 * copy of the curator's `LLMJudge` so a host's real judge stays compatible.
 */
export interface LLMJudge {
  readonly host: string;
  ask(prompt: string, expected: ExpectedShape): Promise<unknown>;
}

/**
 * Shape descriptor for the expected LLM response. `"string"` for a free-form
 * answer; `"json"` for a JSON value matching a best-effort `schema` descriptor
 * (the caller still runtime-validates). Structural copy of the curator type.
 */
export type ExpectedShape =
  | { readonly shape: "string" }
  | {
      readonly shape: "json";
      readonly schema: unknown;
    };

/**
 * Placement action chosen by a proposer. Four kinds cover the capture
 * lifecycle. All paths are `data/`-relative so proposals never embed absolute
 * paths. Structural copy of the curator's `ProposalAction` union.
 */
export type ProposalAction =
  | {
      readonly kind: "create-folder";
      readonly folderPath: string;
      readonly filename: string;
      readonly body: string;
    }
  | {
      readonly kind: "create-file";
      readonly folderPath: string;
      readonly filename: string;
      readonly body: string;
    }
  | {
      readonly kind: "append-section";
      readonly filePath: string;
      readonly sectionHeader: string;
      readonly body: string;
    }
  | {
      readonly kind: "update-file";
      readonly filePath: string;
      readonly body: string;
      readonly reason: string;
    };

/**
 * A single proposal handed to the host for the user to accept or decline.
 * `onAccept` / `onDecline` are thunks captured at evaluation time. Structural
 * copy of the curator's `Proposal`; the consolidate namespace specializes it.
 */
export interface Proposal {
  readonly kind: string;
  readonly fingerprint: string;
  readonly action: ProposalAction;
  readonly preview: string;
  readonly rationale: string;
  readonly sourceRefs: readonly string[];
  readonly onAccept: () => Promise<AcceptResult>;
  readonly onDecline: () => Promise<void>;
}

/**
 * Result returned by {@link Proposal.onAccept}. Structural copy of the
 * curator's `AcceptResult`.
 */
export interface AcceptResult {
  readonly writtenPath: string;
  readonly actionApplied: ProposalAction["kind"];
  readonly nextActionHint?: string;
}

// ── (2) Decline store — verbatim from the curator's `decline-store.ts` ──────
//
// Persistence layer for declined and accepted proposals under
// `<cwd>/data/_proactive-curator/`:
//   - `declined.json` — keyed by proposal kind + fingerprint; entries expire
//     after `expiryDays` (default 30), filtered out at read time and purged at
//     write time.
//   - `accepted.log` — append-only JSON-lines audit trail.
// All operations are functional (no in-memory state); last-write-wins on the
// rare concurrent write.

const STORE_DIR = "data/_proactive-curator";
const DECLINED_FILE = "declined.json";
const ACCEPTED_LOG = "accepted.log";
const DEFAULT_EXPIRY_DAYS = 30;

/**
 * Proposal kinds tracked in the declined-file structure. `capture-insight` and
 * `create-hub` are the curator's own kinds; `mcp-document` is the document
 * tools' kind. All three are persisted AND read back by
 * {@link loadDeclinedFingerprints} so a recorded decline actually suppresses a
 * later matching suggestion for the expiry window.
 *
 * (Historically `mcp-document` was written but never read back — see FIX M3 —
 * which silently broke the document-tool 30-day suppression. It is now a
 * first-class tracked kind.)
 */
export type ProposalKind = "capture-insight" | "create-hub" | "mcp-document";

export interface DeclinedEntry {
  /** ISO-8601 timestamp of when the user declined. */
  readonly declinedAt: string;
  /** Topic slug at decline time (audit trail; not part of the fingerprint). */
  readonly topic: string;
  /** ISO-8601 timestamp after which this entry is eligible for re-evaluation. */
  readonly expiresAt: string;
  /** The action the user declined — `create-file`, `append-section`, etc. */
  readonly actionKind: ProposalAction["kind"];
  /** Target path the declined action would have written/touched (data-relative). */
  readonly targetPath: string;
  /** Hub proposals only — the source-doc cluster that triggered this proposal. */
  readonly sourceDocs?: readonly string[];
}

interface DeclinedFile {
  "capture-insight": Record<string, DeclinedEntry>;
  "create-hub": Record<string, DeclinedEntry>;
  "mcp-document": Record<string, DeclinedEntry>;
}

/**
 * Load the active (un-expired) declined fingerprints. Missing or corrupt store
 * files return an empty set rather than throwing.
 */
export async function loadDeclinedFingerprints(
  cwd: string,
  now: Date,
): Promise<ReadonlySet<string>> {
  const parsed = await readDeclinedFile(cwd);
  if (!parsed) return new Set();
  const active = new Set<string>();
  const nowMs = now.getTime();
  for (const kind of ["capture-insight", "create-hub", "mcp-document"] as const) {
    const entries = parsed[kind] ?? {};
    for (const [fp, entry] of Object.entries(entries)) {
      if (isActive(entry, nowMs)) active.add(fp);
    }
  }
  return active;
}

/**
 * Persist a decline. Purges expired entries from disk in the same write so the
 * store does not grow unbounded.
 */
export async function recordDecline(
  cwd: string,
  args: {
    readonly kind: ProposalKind;
    readonly fingerprint: string;
    readonly topic: string;
    readonly actionKind: ProposalAction["kind"];
    readonly targetPath: string;
    readonly sourceDocs?: readonly string[];
    readonly now: Date;
    readonly expiryDays?: number;
  },
): Promise<void> {
  await ensureStoreDir(cwd);
  const existing = (await readDeclinedFile(cwd)) ?? emptyDeclinedFile();
  const expiryDays = args.expiryDays ?? DEFAULT_EXPIRY_DAYS;
  const expiresAt = new Date(
    args.now.getTime() + expiryDays * 24 * 60 * 60 * 1000,
  ).toISOString();

  const updated: DeclinedFile = {
    "capture-insight": purgeExpired(existing["capture-insight"], args.now),
    "create-hub": purgeExpired(existing["create-hub"], args.now),
    "mcp-document": purgeExpired(existing["mcp-document"], args.now),
  };
  const entry: DeclinedEntry = {
    declinedAt: args.now.toISOString(),
    topic: args.topic,
    expiresAt,
    actionKind: args.actionKind,
    targetPath: args.targetPath,
    ...(args.sourceDocs ? { sourceDocs: args.sourceDocs } : {}),
  };
  updated[args.kind] = { ...updated[args.kind], [args.fingerprint]: entry };

  await writeFile(
    join(cwd, STORE_DIR, DECLINED_FILE),
    JSON.stringify(updated, null, 2) + "\n",
    "utf8",
  );
}

/**
 * Append an acceptance record to the audit trail. Newline-delimited JSON so
 * the file is grep-/tail-friendly without a parser.
 */
export async function recordAcceptance(
  cwd: string,
  args: {
    readonly kind: ProposalKind;
    readonly fingerprint: string;
    readonly topic: string;
    readonly actionKind: ProposalAction["kind"];
    readonly writtenPath: string;
    readonly now: Date;
  },
): Promise<void> {
  await ensureStoreDir(cwd);
  const line = JSON.stringify({
    acceptedAt: args.now.toISOString(),
    kind: args.kind,
    fingerprint: args.fingerprint,
    topic: args.topic,
    actionKind: args.actionKind,
    writtenPath: args.writtenPath,
  });
  await appendFile(join(cwd, STORE_DIR, ACCEPTED_LOG), line + "\n", "utf8");
}

function isActive(entry: DeclinedEntry, nowMs: number): boolean {
  const expiresMs = new Date(entry.expiresAt).getTime();
  return Number.isFinite(expiresMs) && expiresMs > nowMs;
}

// Fingerprints are file-derived keys parsed from JSON on disk; a crafted file
// could carry `__proto__`/`constructor`/`prototype` keys. Build the accumulator
// with a null prototype and skip those keys — belt-and-suspenders against
// prototype pollution when rebuilding the store.
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function purgeExpired(
  entries: Record<string, DeclinedEntry> | undefined,
  now: Date,
): Record<string, DeclinedEntry> {
  if (!entries) return {};
  const out: Record<string, DeclinedEntry> = Object.create(null) as Record<string, DeclinedEntry>;
  const nowMs = now.getTime();
  for (const [fp, entry] of Object.entries(entries)) {
    if (DANGEROUS_KEYS.has(fp)) continue;
    if (isActive(entry, nowMs)) out[fp] = entry;
  }
  return out;
}

async function readDeclinedFile(cwd: string): Promise<DeclinedFile | null> {
  const file = join(cwd, STORE_DIR, DECLINED_FILE);
  if (!existsSync(file)) return null;
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as Partial<DeclinedFile>;
    // Backward compatible: an old declined.json predating the `mcp-document`
    // kind simply lacks that key, so it defaults to an empty record.
    return {
      "capture-insight": parsed["capture-insight"] ?? {},
      "create-hub": parsed["create-hub"] ?? {},
      "mcp-document": parsed["mcp-document"] ?? {},
    };
  } catch {
    return null;
  }
}

function emptyDeclinedFile(): DeclinedFile {
  return { "capture-insight": {}, "create-hub": {}, "mcp-document": {} };
}

async function ensureStoreDir(cwd: string): Promise<void> {
  await mkdir(join(cwd, STORE_DIR), { recursive: true });
}

/**
 * Reserved filename code points: path separators and the Windows-reserved set,
 * listed by code so this source carries no literal separator/reserved bytes.
 * The codes are 60,62,58,34,47,92,124,63,42 = the angle brackets, colon, double
 * quote, both slashes, pipe, question mark, asterisk. The colon matters on NTFS,
 * where a name containing it opens an alternate data stream instead of a plain
 * file. Control characters (code points below 0x20) are rejected separately.
 */
const RESERVED_FILENAME_CODES = new Set<number>([60, 62, 58, 34, 47, 92, 124, 63, 42]);

/**
 * Assert that `name` is a safe plain basename: non-empty, not "." or "..", and
 * free of path separators, control characters, and Windows-reserved characters.
 *
 * Used at write boundaries where the destination FOLDER is a trusted constant
 * (e.g. consolidate's fixed `_memory/` dir, which the canonical path gate
 * rejects as a system dir, so containment relies on the basename instead). A
 * denylist, not an ASCII allowlist, so non-Latin names (e.g. Korean) still
 * pass. Throws a clear Error. Inlined here to keep the add-on standalone — see
 * the file header.
 */
export function assertSafeBasename(name: string): void {
  const trimmed = (name ?? "").trim();
  let bad = trimmed.length === 0 || trimmed === "." || trimmed === "..";
  if (!bad) {
    for (let i = 0; i < name.length; i++) {
      const code = name.charCodeAt(i);
      if (code < 32 || RESERVED_FILENAME_CODES.has(code)) {
        bad = true;
        break;
      }
    }
  }
  if (bad) {
    throw new Error(
      "Unsafe filename " + JSON.stringify(name) +
        ": must be a plain basename (no path separators, traversal, control, or reserved characters such as the colon).",
    );
  }
}
