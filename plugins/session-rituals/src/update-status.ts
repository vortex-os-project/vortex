// Update status cache — lets the status bar show "a newer version exists"
// without ever touching the network.
//
// Why: the session-start update check (update-check.ts / addon-check.ts) only
// reaches the user through the agent relaying the injected report. If the agent
// skips that line, or the user works in a host without the SessionStart hook,
// the notice is invisible and installs quietly stay old. The status bar is
// rendered by the host itself on every repaint, so a badge there is seen
// directly. The bar must never hit the network (it renders constantly), so the
// session-start check records its result here and the bar only reads it.
//
// The file is machine-local (it lives under data/_indexes/, which instances
// keep out of git) and advisory: a missing, torn or stale file just means "no
// badge". Installed versions are re-read at render time, so updating clears
// the badge immediately even before the next session start.

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isStableUpdate } from "./semver.js";

/** Relative to the instance data dir. */
export const UPDATE_STATUS_REL = join("_indexes", "update-status.json");

export interface UpdateStatus {
  /** ISO time of the check. */
  readonly checkedAt: string;
  /** Latest published @vortex-os/base, or null when the check failed. */
  readonly baseLatest: string | null;
  /** The base registry check failed (offline, blocked proxy, timeout). */
  readonly baseFailed: boolean;
  /** Latest published version per installed add-on (short name, e.g. "memory-extended"). */
  readonly addons: readonly { readonly name: string; readonly latest: string }[];
}

/** Record the result of a session-start check. Best effort: never throws. */
export function writeUpdateStatus(dataDir: string, status: UpdateStatus): void {
  const p = join(dataDir, UPDATE_STATUS_REL);
  // Unpredictable name + exclusive create ("wx"): nothing can be pre-planted at a
  // temp path nobody can guess, so the write lands on our own file. (The name is
  // what protects here: on Windows "wx" alone would follow a dangling link.)
  const tmp = `${p}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(tmp, JSON.stringify(status), { encoding: "utf8", flag: "wx" });
    renameSync(tmp, p); // atomic replace; on Windows it can fail if a reader holds the file open
  } catch (err) {
    // advisory cache — a write failure only means no (or an older) badge. Remove the
    // temp file, also after a partial write (disk full); only an EEXIST means the
    // name belongs to something we did not create, so leave that alone.
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
    }
  }
}

/** Read the recorded status, or null when absent/unreadable/malformed. */
export function readUpdateStatus(dataDir: string): UpdateStatus | null {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, UPDATE_STATUS_REL), "utf8")) as Record<string, unknown>;
    if (typeof raw.checkedAt !== "string") return null;
    const addons = Array.isArray(raw.addons)
      ? (raw.addons as unknown[])
          .filter(
            (a): a is { name: string; latest: string } =>
              !!a &&
              typeof (a as { name?: unknown }).name === "string" &&
              typeof (a as { latest?: unknown }).latest === "string",
          )
          .map((a) => ({ name: a.name, latest: a.latest }))
      : [];
    return {
      checkedAt: raw.checkedAt,
      baseLatest: typeof raw.baseLatest === "string" ? raw.baseLatest : null,
      baseFailed: raw.baseFailed === true,
      addons,
    };
  } catch {
    return null;
  }
}

/** A "check failed" hint older than this is no longer worth showing. */
export const FAILED_HINT_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;

export interface UpdateBadge {
  /** Newer base version to show, or null. */
  readonly baseLatest: string | null;
  /** Number of installed add-ons whose recorded latest is newer than what is installed now. */
  readonly addonsBehind: number;
  /** Show the dim "update check failed" hint. */
  readonly checkFailed: boolean;
}

/**
 * Decide what the status bar shows. Pure: the caller passes the recorded status
 * and the versions installed RIGHT NOW, so an update clears the badge at once.
 * Returns null when there is nothing to show.
 */
export function computeUpdateBadge(
  status: UpdateStatus | null,
  installedBase: string | null,
  installedAddons: ReadonlyMap<string, string | null>,
  nowMs: number,
): UpdateBadge | null {
  if (!status) return null;
  const baseLatest = status.baseLatest && isStableUpdate(status.baseLatest, installedBase) ? status.baseLatest : null;
  let addonsBehind = 0;
  for (const a of status.addons) {
    if (isStableUpdate(a.latest, installedAddons.get(a.name) ?? null)) addonsBehind++;
  }
  const checkedMs = Date.parse(status.checkedAt);
  const checkFailed =
    status.baseFailed && Number.isFinite(checkedMs) && nowMs - checkedMs >= 0 && nowMs - checkedMs < FAILED_HINT_MAX_AGE_MS;
  if (!baseLatest && addonsBehind === 0 && !checkFailed) return null;
  return { baseLatest, addonsBehind, checkFailed };
}
