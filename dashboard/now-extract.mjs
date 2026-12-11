// Dashboard "now" slot: the knowledge-graph extraction batch this dashboard starts (the "/extraction" page buttons)
// as a "This PC" item. The batch runs in its own process (the ontos extraction runner) and reports through the
// advisory run marker data/_indexes/ontos-extract-run.json, read with @vortex-os/ontos `readExtractionRun` (live
// marker or null). This module turns successive reads of that marker into board items:
//   - a live marker  -> one running item (kind "extract", progress done/total when the marker carries both);
//   - marker gone    -> the last run seen stays as a finished item for NOW_EXTRACT_KEEP_MS: "done" when the runner
//                       removed its marker (it does so when the batch ends), "stopped" when the marker file is
//                       still there but no longer live (the runner died or its heartbeat went stale);
//   - a new run      -> replaces whatever was kept.
// The end time of a finished run is the last time it was SEEN running (never later), so a run that ended while
// nobody was looking does not show up long afterwards as "just finished".
import { nowStr, nowIso, nowTag } from "./now-normalize.mjs";

export const NOW_EXTRACT_ITEM_ID = "local:extract";
export const NOW_EXTRACT_KEEP_MS = 15 * 60_000; // same as other finished items on the board
const TARGETS = new Set(["worklog", "conversation", "records"]);
const TITLES = { worklog: "Knowledge graph extraction (worklog)", conversation: "Knowledge graph extraction (conversations)", records: "Knowledge graph extraction (records)" };

// done/total only as whole numbers with 0 <= done <= total and total > 0; anything else shows no progress
function progressOf(run) {
  const { done, total } = run;
  if (!Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(done) || done < 0) return undefined;
  return { done: Math.min(done, total), total };
}

function baseItem(run) {
  const backend = nowTag(run.backend);
  return {
    id: NOW_EXTRACT_ITEM_ID, kind: "extract", resource: "local", target: run.kind,
    title: TITLES[run.kind],
    detail: backend ? nowStr(backend, 40) : "",
    owner: "dashboard",
    model: nowTag(run.model),
    startedAt: nowIso(run.startedAt),
  };
}

/** One tracker per server. `items(run, nowMs, { markerPresent })` → 0 or 1 board items. */
export function createExtractTracker({ keepMs = NOW_EXTRACT_KEEP_MS } = {}) {
  let last = null;     // { run, seenAt } of the run seen live most recently
  let finished = null; // the kept finished item, with its end time in ms
  return {
    items(run, nowMs, { markerPresent = false } = {}) {
      const live = run && typeof run === "object" && TARGETS.has(run.kind) ? run : null;
      if (live) {
        last = { run: live, seenAt: nowMs };
        finished = null;
        const progress = progressOf(live);
        return [{ ...baseItem(live), state: "running", ...(progress ? { progress } : {}), updatedAt: nowIso(live.updatedAt) || new Date(nowMs).toISOString() }];
      }
      if (last) {
        const endMs = last.seenAt;
        const stopped = !!markerPresent;
        const progress = stopped ? progressOf(last.run) : undefined;
        const at = new Date(endMs).toISOString();
        finished = { endMs, item: { ...baseItem(last.run), state: stopped ? "stopped" : "done", ...(progress ? { progress } : {}), endedAt: at, updatedAt: at } };
        last = null;
      }
      if (finished && !(nowMs - finished.endMs <= keepMs)) finished = null;
      return finished ? [finished.item] : [];
    },
  };
}
