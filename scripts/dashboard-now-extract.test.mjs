// Dashboard "running now": the extraction batch the dashboard starts, shown as a "This PC" item
// (dashboard/now-extract.mjs). Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import { createExtractTracker, NOW_EXTRACT_ITEM_ID, NOW_EXTRACT_KEEP_MS } from "../dashboard/now-extract.mjs";

const ok = (cond, m) => { console.log((cond ? "PASS " : "FAIL ") + m); if (!cond) process.exitCode = 1; };
const T0 = Date.parse("2026-12-12T00:00:00Z");
const run = (extra = {}) => ({ kind: "worklog", pid: 4242, total: 72, done: 10, backend: "codex", model: "gpt-6-luna", startedAt: "2026-12-11T23:50:00Z", updatedAt: "2026-12-11T23:59:58Z", note: "dashboard batch", ...extra });

{ // 1. nothing seen: nothing shown
  const t = createExtractTracker();
  ok(t.items(null, T0).length === 0 && t.items(null, T0, { markerPresent: true }).length === 0, "no run and none seen before: no item");
}
{ // 2. a live run: one running item with progress, engine and model
  const t = createExtractTracker();
  const [it, extra] = t.items(run(), T0);
  ok(!extra && it.id === NOW_EXTRACT_ITEM_ID && it.kind === "extract" && it.resource === "local" && it.state === "running", "a live run is one running local item of kind extract");
  ok(it.progress?.done === 10 && it.progress?.total === 72, "progress done/total from the marker");
  ok(it.detail === "codex" && it.model === "gpt-6-luna" && it.target === "worklog" && it.title === "Knowledge graph extraction (worklog)", "engine, model, target and fixed title");
  ok(it.startedAt === "2026-12-11T23:50:00.000Z" && it.updatedAt === "2026-12-11T23:59:58.000Z" && it.endedAt === undefined, "times from the marker, no end time while running");
}
{ // 3. the runner removed its marker: kept as done (no progress), end time = last time seen running
  const t = createExtractTracker();
  t.items(run({ done: 70 }), T0);
  t.items(run({ done: 71 }), T0 + 5_000);
  const [it] = t.items(null, T0 + 60_000, { markerPresent: false });
  ok(it?.state === "done" && it.progress === undefined && it.endedAt === new Date(T0 + 5_000).toISOString(), "a cleanly ended run is kept as done, ended when last seen");
  ok(t.items(null, T0 + 5_000 + NOW_EXTRACT_KEEP_MS).length === 1 && t.items(null, T0 + 5_001 + NOW_EXTRACT_KEEP_MS).length === 0, "the finished item is dropped after the keep window");
  ok(t.items(null, T0 + 5_000 + NOW_EXTRACT_KEEP_MS).length === 0, "and does not come back");
}
{ // 4. marker still on disk but no longer live (runner died / heartbeat stale): stopped, with the last progress
  const t = createExtractTracker();
  t.items(run({ done: 12 }), T0);
  const [it] = t.items(null, T0 + 10_000, { markerPresent: true });
  ok(it?.state === "stopped" && it.progress?.done === 12 && it.progress?.total === 72, "a run that did not end cleanly is stopped with its last progress");
}
{ // 5. a run noticed gone only much later is not shown as just finished
  const t = createExtractTracker();
  t.items(run(), T0);
  ok(t.items(null, T0 + NOW_EXTRACT_KEEP_MS + 60_000).length === 0, "a run last seen longer ago than the keep window is not shown at all");
}
{ // 6. a new run replaces the kept finished one
  const t = createExtractTracker();
  t.items(run(), T0);
  t.items(null, T0 + 1_000);
  const items = t.items(run({ kind: "conversation", backend: "source-host", pid: 99, done: 0, total: 3 }), T0 + 2_000);
  ok(items.length === 1 && items[0].state === "running" && items[0].target === "conversation" && items[0].title === "Knowledge graph extraction (conversations)", "a new run replaces the finished one");
}
{ // 7. numeric and shape edges
  const t = createExtractTracker();
  const prog = (r) => t.items(run(r), T0)[0].progress;
  ok(prog({ total: 0, done: 0 }) === undefined && prog({ total: -3 }) === undefined && prog({ total: 72.5 }) === undefined && prog({ total: "72" }) === undefined, "no progress without a positive whole total");
  ok(prog({ done: -1 }) === undefined && prog({ done: NaN }) === undefined && prog({ done: undefined }) === undefined, "no progress without a whole non-negative done");
  ok(prog({ done: 80, total: 72 })?.done === 72, "done above total is capped at total");
  ok(t.items({ kind: "other", updatedAt: "x" }, T0).length === 1 && t.items({ kind: "other" }, T0)[0].state === "done", "an unknown marker kind is not a live run (the previous one ends)");
  const odd = createExtractTracker().items(run({ backend: "<b>co\ndex</b>", model: { x: 1 }, startedAt: "not a date", updatedAt: 5 }), T0)[0];
  ok(odd.detail === "bcodex/b" && odd.model === undefined && odd.startedAt === undefined && odd.updatedAt === new Date(T0).toISOString(), `hostile marker fields are cleaned or dropped (${odd.detail})`);
}
