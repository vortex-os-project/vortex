import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Persistence for the consolidate namespace — mirrors the
 * proactive-curator decline store but lives under its own directory so
 * the two surfaces never collide on a fingerprint.
 *
 * Layout under `<cwd>/data/_session-archive/consolidate/`:
 *   rejected.json   — keyed by candidate fingerprint; expires after N days
 *   accepted.log    — JSONL audit trail of accepted candidates
 */

const STORE_DIR = "data/_session-archive/consolidate";
const REJECTED_FILE = "rejected.json";
const ACCEPTED_LOG = "accepted.log";
const DEFAULT_EXPIRY_DAYS = 30;

export interface RejectedEntry {
  readonly rejectedAt: string;
  /** Memory candidate name at the time of rejection — for audit display only. */
  readonly candidateName: string;
  readonly expiresAt: string;
}

interface RejectedFile {
  [fingerprint: string]: RejectedEntry;
}

export async function loadRejectedFingerprints(
  cwd: string,
  now: Date,
): Promise<ReadonlySet<string>> {
  const parsed = await readRejectedFile(cwd);
  if (!parsed) return new Set();
  const active = new Set<string>();
  const nowMs = now.getTime();
  for (const [fp, entry] of Object.entries(parsed)) {
    const expiresMs = new Date(entry.expiresAt).getTime();
    if (Number.isFinite(expiresMs) && expiresMs > nowMs) active.add(fp);
  }
  return active;
}

export async function recordRejection(
  cwd: string,
  args: {
    readonly fingerprint: string;
    readonly candidateName: string;
    readonly now: Date;
    readonly expiryDays?: number;
  },
): Promise<void> {
  await ensureStoreDir(cwd);
  const existing = (await readRejectedFile(cwd)) ?? {};
  const expiryDays = args.expiryDays ?? DEFAULT_EXPIRY_DAYS;
  const expiresAt = new Date(
    args.now.getTime() + expiryDays * 24 * 60 * 60 * 1000,
  ).toISOString();
  const updated = purgeExpired(existing, args.now);
  updated[args.fingerprint] = {
    rejectedAt: args.now.toISOString(),
    candidateName: args.candidateName,
    expiresAt,
  };
  await writeFile(
    join(cwd, STORE_DIR, REJECTED_FILE),
    JSON.stringify(updated, null, 2) + "\n",
    "utf8",
  );
}

export async function recordAcceptance(
  cwd: string,
  args: {
    readonly fingerprint: string;
    readonly candidateName: string;
    readonly writtenPath: string;
    readonly now: Date;
  },
): Promise<void> {
  await ensureStoreDir(cwd);
  const line = JSON.stringify({
    acceptedAt: args.now.toISOString(),
    fingerprint: args.fingerprint,
    candidateName: args.candidateName,
    writtenPath: args.writtenPath,
  });
  await appendFile(join(cwd, STORE_DIR, ACCEPTED_LOG), line + "\n", "utf8");
}

export async function resetRejected(cwd: string): Promise<void> {
  const file = join(cwd, STORE_DIR, REJECTED_FILE);
  if (!existsSync(file)) return;
  await writeFile(file, JSON.stringify({}, null, 2) + "\n", "utf8");
}

// Fingerprints are file-derived keys parsed from JSON on disk; a crafted file
// could carry `__proto__`/`constructor`/`prototype` keys. Build the accumulator
// with a null prototype and skip those keys — belt-and-suspenders against
// prototype pollution when rebuilding the store.
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function purgeExpired(
  entries: RejectedFile,
  now: Date,
): RejectedFile {
  const out: RejectedFile = Object.create(null) as RejectedFile;
  const nowMs = now.getTime();
  for (const [fp, entry] of Object.entries(entries)) {
    if (DANGEROUS_KEYS.has(fp)) continue;
    const expiresMs = new Date(entry.expiresAt).getTime();
    if (Number.isFinite(expiresMs) && expiresMs > nowMs) out[fp] = entry;
  }
  return out;
}

async function readRejectedFile(cwd: string): Promise<RejectedFile | null> {
  const file = join(cwd, STORE_DIR, REJECTED_FILE);
  if (!existsSync(file)) return null;
  try {
    const raw = await readFile(file, "utf8");
    return JSON.parse(raw) as RejectedFile;
  } catch {
    return null;
  }
}

async function ensureStoreDir(cwd: string): Promise<void> {
  await mkdir(join(cwd, STORE_DIR), { recursive: true });
}
