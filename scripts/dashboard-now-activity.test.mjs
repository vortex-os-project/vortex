// Dashboard work-item activity: the optional `activity` block of a remote item (now-normalize.mjs normalizeActivity
// and its use in normalizeNowDoc) and the "Recent activity" section of a pinned detail (now.js activityView, showPop).
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const { normalizeNowDoc, normalizeActivity, expireNowBody, ACT_EVENTS, ACT_MAX_EVENTS } = await import("../dashboard/now-normalize.mjs");
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) process.exitCode = 1; };
const iso = (ms) => new Date(ms).toISOString();
const T0 = Date.parse("2026-12-12T01:00:00Z");
const J = (v) => JSON.stringify(v);

// a well-formed block as the publisher sends it (codes and whole numbers only)
const goodAct = () => ({
  v: 1, seq: 17, elapsed: 80, last: 75,
  tools: { read: { ok: 12, err: 0 }, search: { ok: 3, err: 0 }, run: { ok: 7, err: 1 }, edit: { ok: 0, err: 0 }, web: { ok: 0, err: 0 }, other: { ok: 1, err: 0 } },
  events: [{ k: "run_start", t: 0 }, { k: "reviewer_start:codex", t: 30 }, { k: "reviewer_answer_ok", t: 70 }, { k: "post_ok", t: 75 }],
});
// one bot item inside a document with origins; `obs` = the origin's observation time
const docWith = (item, obs = T0) => ({
  schema: "vortex-now/1", generatedAt: iso(obs), origins: [{ id: "bot", state: "ok", observedAt: iso(obs) }],
  resources: [{ id: "bot", label: "Bot", kind: "bot", origin: "bot", state: "busy", slots: 2 }],
  items: [{ id: "j0123456789ab", resource: "bot", origin: "bot", state: "running", kind: "review", title: "cross-check", startedAt: iso(obs - 90_000), ...item }],
  notices: [],
});
const norm = (doc, receivedMs = T0) => normalizeNowDoc(doc, "lab", { receivedMs }).items[0];

// ── 1. pass-through of a well-formed block ───────────────────────────────────
{
  const it = norm(docWith({ activity: goodAct(), progress: { done: 2, total: 7 } }));
  ok(J(it.activity) === J(goodAct()), "a well-formed block passes unchanged (same fields, same order)");
  ok(J(it.progress) === J({ done: 2, total: 7, label: "" }), "progress stays as before (numbers, empty label)");
  const ended = norm(docWith({ state: "done", endedAt: iso(T0 - 5000), startedAt: iso(T0 - 90_000),
    activity: { ...goodAct(), events: [...goodAct().events, { k: "run_end:ok", t: 80 }] } }));
  ok(ended.state === "done" && ended.endedAt === iso(T0 - 5000) && ended.activity.events.at(-1).k === "run_end:ok", "an ended item keeps its state, endedAt and run_end event");
  for (const st of ["failed", "stopped"]) ok(norm(docWith({ state: st, endedAt: iso(T0 - 5000), activity: goodAct() })).activity !== undefined, `ended state ${st} carries activity`);
  ok(ACT_EVENTS.length === 12 && ACT_EVENTS.includes("reviewer_start:gb10") && ACT_EVENTS.includes("run_end:cancel"), "the code list matches the publisher (12 codes)");
}

// ── 2. allow-list: unknown fields, codes and categories ──────────────────────
{
  const a = goodAct();
  a.l = "free text"; a.path = "/secret/file"; a.tools.shell = { ok: 1, err: 0 }; a.tools.read.name = "Read";
  a.events.push({ k: "read", t: 10, l: "apps/x.mjs" }, { k: "Codex 답 도착", t: 11 }, { k: "run_start", t: 12, l: "dup" }, { k: "constructor", t: 13 }, { k: "__proto__", t: 14 });
  const out = normalizeActivity(a, { limitSec: 1000 });
  const s = J(out);
  ok(!/free text|secret|shell|Read|apps|Codex 답|dup|constructor|__proto__/.test(s), "unknown fields, categories, codes and labels are dropped, nothing raw survives");
  ok(J(Object.keys(out)) === J(["v", "seq", "elapsed", "last", "tools", "events"]) && J(Object.keys(out.tools.read)) === J(["ok", "err"]), "only the allowed keys remain");
  ok(out.events.filter((e) => e.k === "run_start").length === 1 && out.events[0].t === 0, "run_start once (the earliest)");
  ok(out.events.every((e) => J(Object.keys(e)) === J(["k", "t"])), "an event keeps only k and t");
}

// ── 3. malicious values ──────────────────────────────────────────────────────
{
  const bad = [NaN, Infinity, -1, 1.5, 1e300, "3", true, null, [3], { n: 3 }];
  for (const v of bad) {
    const out = normalizeActivity({ v: 1, seq: v, elapsed: v, last: v, tools: { read: { ok: v, err: 0 }, run: { ok: 1, err: v } }, events: [{ k: "post_ok", t: v }] }, { limitSec: 1000 });
    ok(out === undefined || (out.seq === undefined && out.elapsed === undefined && out.last === undefined && out.tools === undefined && out.events.length === 0),
      `value ${typeof v === "number" ? String(v) : J(v)}: every field with it is dropped`);
  }
  ok(normalizeActivity({ v: 1, seq: 1e9 + 1 }) === undefined && normalizeActivity({ v: 1, seq: 1e9 }).seq === 1e9, "seq cap 1e9");
  ok(normalizeActivity({ v: 1, tools: { read: { ok: 1_000_000, err: 0 } } }) === undefined && normalizeActivity({ v: 1, tools: { read: { ok: 999_999, err: 0 } } }).tools.read.ok === 999_999, "count cap 999,999");
  ok(normalizeActivity({ v: 1, elapsed: 7 * 86400 + 1 }, { limitSec: 1e9 }) === undefined && normalizeActivity({ v: 1, elapsed: 7 * 86400 }, { limitSec: 1e9 }).elapsed === 7 * 86400, "seconds cap 7 days");
  for (const a of [null, undefined, "x", 5, [goodAct()], { ...goodAct(), v: 2 }, { ...goodAct(), v: "1" }, { v: 1 }])
    ok(normalizeActivity(a, { limitSec: 1000 }) === undefined, `whole block dropped: ${a === undefined ? "undefined" : J(a).slice(0, 40)}`);
  ok(normalizeActivity({ v: 1, tools: [{ ok: 1, err: 0 }], events: "post_ok" }) === undefined, "tools as a list and events as a string: nothing left");
  ok(normalizeActivity({ v: 1, events: [null, 5, "x", [], { k: { k: "post_ok" }, t: 1 }, { k: "post_ok".repeat(1000), t: 1 }, { k: "post_ok", t: 1 }] }, { limitSec: 10 }).events.length === 1, "junk events, nested objects and long strings dropped; the good one stays");
  const deep = { v: 1, seq: 1 }; let cur = deep; for (let i = 0; i < 1000; i++) { cur.tools = { read: {} }; cur = cur.tools.read; }
  ok(J(normalizeActivity(deep)) === J({ v: 1, seq: 1 }), "deep nesting is not walked");
  const parsed = JSON.parse('{"v":1,"seq":2,"tools":{"__proto__":{"ok":1,"err":1}},"events":[{"k":"post_ok","t":1,"__proto__":{"x":1}}]}');
  const p = normalizeActivity(parsed, { limitSec: 10 });
  ok(J(p) === J({ v: 1, seq: 2, events: [{ k: "post_ok", t: 1 }] }) && ({}).ok === undefined, "__proto__ keys neither pass nor pollute");
}

// ── 4. caps on the event list, ordering, run_end only when ended ─────────────
{
  const many = Array.from({ length: 45 }, (_, i) => ({ k: "post_ok", t: i }));
  const out = normalizeActivity({ v: 1, events: many }, { limitSec: 100 });
  ok(out.events.length === ACT_MAX_EVENTS && out.events[0].t === 5 && out.events.at(-1).t === 44, `more than ${ACT_MAX_EVENTS}: the newest ${ACT_MAX_EVENTS} are kept`);
  ok(normalizeActivity({ v: 1, seq: 1, events: Array.from({ length: 201 }, () => ({ k: "post_ok", t: 1 })) }, { limitSec: 100 }).events === undefined, "a list over 200 is not read (events dropped, rest kept)");
  const sorted = normalizeActivity({ v: 1, events: [{ k: "post_ok", t: 9 }, { k: "run_start", t: 0 }, { k: "post_retry", t: 5 }, { k: "run_start", t: 3 }] }, { limitSec: 100 });
  ok(J(sorted.events.map((e) => e.t)) === J([0, 5, 9]), "events in time order, a later run_start dropped");
  const ends = [{ k: "run_end:error", t: 9 }, { k: "run_end:ok", t: 8 }];
  ok(normalizeActivity({ v: 1, events: ends }, { limitSec: 100 }).events.length === 0, "run_end on a running item is dropped");
  ok(J(normalizeActivity({ v: 1, events: ends }, { limitSec: 100, ended: true }).events) === J([{ k: "run_end:ok", t: 8 }]), "an ended item keeps one run_end (the earliest)");
}

// ── 5. time frame ────────────────────────────────────────────────────────────
{
  // running: start 90 s before the observation → seconds up to 91
  const a = { v: 1, elapsed: 91, last: 92, events: [{ k: "post_ok", t: 91 }, { k: "post_retry", t: 92 }] };
  const it = norm(docWith({ activity: a }));
  ok(it.activity.elapsed === 91 && it.activity.last === undefined && J(it.activity.events) === J([{ k: "post_ok", t: 91 }]), "running: nothing past observation − start + 1 s; nothing past elapsed");
  const fut = norm(docWith({ activity: { v: 1, elapsed: 200 } }));
  ok(fut.activity === undefined, "running: elapsed beyond the frame is dropped (block empty → no key)");
  const endDoc = docWith({ state: "failed", startedAt: iso(T0 - 90_000), endedAt: iso(T0 - 60_000), activity: { v: 1, events: [{ k: "post_ok", t: 31 }, { k: "post_ok", t: 32 }] } });
  ok(J(norm(endDoc).activity.events) === J([{ k: "post_ok", t: 31 }]), "ended: frame is start → endedAt + 1 s");
  ok(norm(docWith({ startedAt: undefined, activity: goodAct() })).activity === undefined, "no startedAt: no activity");
  ok(norm(docWith({ startedAt: iso(T0 + 60_000), activity: goodAct() })).activity === undefined, "start after the observation: no activity");
  ok(norm(docWith({ state: "done", endedAt: iso(T0 - 100_000), activity: goodAct() })).activity === undefined, "ended before it started: no activity");
  ok(norm(docWith({ state: "done", activity: goodAct() })).activity === undefined, "ended without endedAt: no activity");
  for (const st of ["queued", "held", "waiting", "unknown", "weird"]) ok(norm(docWith({ state: st, activity: goodAct() })).activity === undefined, `state ${st}: no activity`);
  // a document without origins: the frame ends at its generatedAt
  const legacy = { schema: "vortex-now/1", generatedAt: iso(T0), items: [{ id: "x", title: "t", state: "running", startedAt: iso(T0 - 10_000), activity: { v: 1, events: [{ k: "post_ok", t: 11 }, { k: "post_ok", t: 12 }] } }] };
  ok(J(norm(legacy).activity.events) === J([{ k: "post_ok", t: 11 }]), "document without origins: frame ends at generatedAt");
  // expiry: the block goes with its item
  const b = normalizeNowDoc(docWith({ activity: goodAct() }), "lab", { receivedMs: T0 });
  ok(b.items[0].activity && expireNowBody(b, T0 + 121_000).items.length === 0, "past the origin's deadline the item and its activity go together");
}

// ── 6. backward compatibility: documents without activity normalize exactly as before ─────────
// GOLDEN = the output of the normalizer BEFORE this field existed (origin/main 2026-12-12), for these documents.
{
  const docs = [
    { schema: "vortex-now/1", generatedAt: iso(T0), origins: [{ id: "bot", label: "Bot", state: "ok", observedAt: iso(T0 - 2000) }, { id: "gate", state: "ok", observedAt: iso(T0) }],
      resources: [{ id: "bot", label: "Bot desk", kind: "bot", origin: "bot", state: "busy", slots: 2, note: "two at a time", counts: [{ label: "queued", value: 1, level: "info" }] },
        { id: "gpu", label: "GPU", kind: "gpu", origin: "gate", state: "ok", meters: [{ label: "GPU", value: 40, unit: "%" }], memory: { total: 128, used: 60 } }],
      items: [
        { id: "j0123456789ab", resource: "bot", origin: "bot", state: "running", kind: "review", title: "cross-check", startedAt: iso(T0 - 90_000), lane: "W2", progress: { done: 2, total: 7 } },
        { id: "j0123456789ac", resource: "bot", origin: "bot", state: "done", kind: "review", title: "cross-check", startedAt: iso(T0 - 300_000), endedAt: iso(T0 - 30_000) },
        { id: "j0123456789ad", resource: "bot", origin: "bot", state: "failed", kind: "session", title: "request", startedAt: iso(T0 - 300_000), endedAt: iso(T0 - 20_000) },
        { id: "j0123456789ae", resource: "bot", origin: "bot", state: "stopped", kind: "other", title: "task", startedAt: iso(T0 - 300_000), endedAt: iso(T0 - 10_000) },
        { id: "x1", resource: "gpu", origin: "gate", state: "queued", kind: "request", title: "ticket", queuedAt: iso(T0 - 5000), rank: 1, progress: { done: 3, total: 10, label: "steps" }, detail: "d", owner: "o", model: "m-1", effort: "high" },
      ],
      notices: [{ origin: "gate", level: "warn", text: "gate notice" }] },
    { schema: "vortex-now/1", generatedAt: iso(T0 - 1000),
      resources: [{ id: "pc", label: "PC", kind: "pc", state: "ok" }],
      items: [{ id: "s1", resource: "pc", state: "running", kind: "session", title: "a session", startedAt: iso(T0 - 60_000), progress: { done: 1, total: 4 } },
        { id: "s2", parent: "s1", resource: "pc", state: "done", kind: "subagent", title: "sub", startedAt: iso(T0 - 50_000), endedAt: iso(T0 - 40_000) }],
      notices: [] },
  ];
  const GOLDEN = [
    "{\"resources\":[{\"id\":\"lab0:bot\",\"label\":\"Bot desk\",\"kind\":\"bot\",\"origin\":\"lab0/bot\",\"state\":\"busy\",\"stateOrigin\":\"lab0/bot\",\"slots\":2,\"note\":\"two at a time\",\"noteOrigin\":\"lab0/bot\",\"meters\":[],\"lanes\":[],\"reserved\":[],\"counts\":[{\"label\":\"queued\",\"value\":1,\"level\":\"info\",\"origin\":\"lab0/bot\"}]},{\"id\":\"lab0:gpu\",\"label\":\"GPU\",\"kind\":\"gpu\",\"origin\":\"lab0/gate\",\"state\":\"ok\",\"stateOrigin\":\"lab0/gate\",\"note\":\"\",\"noteOrigin\":\"lab0/gate\",\"meters\":[{\"label\":\"GPU\",\"value\":40,\"unit\":\"%\",\"origin\":\"lab0/gate\"}],\"lanes\":[],\"reserved\":[],\"counts\":[],\"memory\":{\"total\":128,\"used\":60,\"unit\":\"GiB\",\"parts\":[{\"label\":\"other\",\"size\":60,\"kind\":\"other\"}],\"origin\":\"lab0/gate\"}}],\"items\":[{\"id\":\"lab0:j0123456789ab\",\"resource\":\"lab0:bot\",\"origin\":\"lab0/bot\",\"kind\":\"review\",\"state\":\"running\",\"title\":\"cross-check\",\"detail\":\"\",\"owner\":\"\",\"lane\":\"W2\",\"startedAt\":\"2026-12-12T00:58:30.000Z\",\"progress\":{\"done\":2,\"total\":7,\"label\":\"\"}},{\"id\":\"lab0:j0123456789ac\",\"resource\":\"lab0:bot\",\"origin\":\"lab0/bot\",\"kind\":\"review\",\"state\":\"done\",\"title\":\"cross-check\",\"detail\":\"\",\"owner\":\"\",\"startedAt\":\"2026-12-12T00:55:00.000Z\",\"endedAt\":\"2026-12-12T00:59:30.000Z\"},{\"id\":\"lab0:j0123456789ad\",\"resource\":\"lab0:bot\",\"origin\":\"lab0/bot\",\"kind\":\"session\",\"state\":\"failed\",\"title\":\"request\",\"detail\":\"\",\"owner\":\"\",\"startedAt\":\"2026-12-12T00:55:00.000Z\",\"endedAt\":\"2026-12-12T00:59:40.000Z\"},{\"id\":\"lab0:j0123456789ae\",\"resource\":\"lab0:bot\",\"origin\":\"lab0/bot\",\"kind\":\"other\",\"state\":\"stopped\",\"title\":\"task\",\"detail\":\"\",\"owner\":\"\",\"startedAt\":\"2026-12-12T00:55:00.000Z\",\"endedAt\":\"2026-12-12T00:59:50.000Z\"},{\"id\":\"lab0:x1\",\"resource\":\"lab0:gpu\",\"origin\":\"lab0/gate\",\"kind\":\"request\",\"state\":\"queued\",\"title\":\"ticket\",\"detail\":\"d\",\"owner\":\"o\",\"model\":\"m-1\",\"effort\":\"high\",\"rank\":1,\"queuedAt\":\"2026-12-12T00:59:55.000Z\",\"progress\":{\"done\":3,\"total\":10,\"label\":\"steps\"}}],\"notices\":[{\"level\":\"warn\",\"text\":\"gate notice\",\"source\":\"lab0\",\"origin\":\"lab0/gate\"}],\"origins\":[{\"key\":\"lab0/bot\",\"id\":\"bot\",\"label\":\"Bot\",\"state\":\"ok\",\"observedAt\":\"2026-12-12T00:59:58.000Z\",\"expiresAt\":\"2026-12-12T01:01:58.000Z\"},{\"key\":\"lab0/gate\",\"id\":\"gate\",\"label\":\"\",\"state\":\"ok\",\"observedAt\":\"2026-12-12T01:00:00.000Z\",\"expiresAt\":\"2026-12-12T01:02:00.000Z\"}]}",
    "{\"resources\":[{\"id\":\"lab1:pc\",\"label\":\"PC\",\"kind\":\"pc\",\"origin\":\"lab1/*\",\"state\":\"ok\",\"stateOrigin\":\"lab1/*\",\"note\":\"\",\"noteOrigin\":\"lab1/*\",\"meters\":[],\"lanes\":[],\"reserved\":[],\"counts\":[]}],\"items\":[{\"id\":\"lab1:s1\",\"resource\":\"lab1:pc\",\"origin\":\"lab1/*\",\"kind\":\"session\",\"state\":\"running\",\"title\":\"a session\",\"detail\":\"\",\"owner\":\"\",\"startedAt\":\"2026-12-12T00:59:00.000Z\",\"progress\":{\"done\":1,\"total\":4,\"label\":\"\"}},{\"id\":\"lab1:s2\",\"parent\":\"lab1:s1\",\"resource\":\"lab1:pc\",\"origin\":\"lab1/*\",\"kind\":\"subagent\",\"state\":\"done\",\"title\":\"sub\",\"detail\":\"\",\"owner\":\"\",\"startedAt\":\"2026-12-12T00:59:10.000Z\",\"endedAt\":\"2026-12-12T00:59:20.000Z\"}],\"notices\":[],\"origins\":[{\"key\":\"lab1/*\",\"id\":\"*\",\"label\":\"\",\"state\":\"ok\",\"observedAt\":\"2026-12-12T00:59:59.000Z\",\"expiresAt\":\"2026-12-12T01:01:59.000Z\"}]}",
  ];
  docs.forEach((d, i) => {
    const out = normalizeNowDoc(d, "lab" + i, { receivedMs: T0 });
    ok(J(out) === GOLDEN[i], `old document ${i + 1}: byte-identical to the normalizer before this change`);
    ok(out.items.every((it) => !Object.hasOwn(it, "activity")), `old document ${i + 1}: no activity key at all`);
  });
  // an unusable block changes nothing either
  const withJunk = structuredClone(docs[0]); withJunk.items[0].activity = { v: 2, events: [{ k: "post_ok", t: 1 }] }; withJunk.items[4].activity = goodAct();
  ok(J(normalizeNowDoc(withJunk, "lab0", { receivedMs: T0 })) === GOLDEN[0], "an unusable block (wrong version, queued item) leaves the output byte-identical");
}

// ── 7. the page: "Recent activity" in a pinned detail ────────────────────────
const nowJs = readFileSync(fileURLToPath(new URL("../dashboard/now.js", import.meta.url)), "utf8");
function page(lang) {
  const mkEl = () => ({ innerHTML: "", hidden: true, style: {}, contains: () => false, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, getAttribute: () => null, setAttribute() {}, appendChild() {}, classList: { add() {}, remove() {}, toggle() {} }, get offsetHeight() { return 10; }, getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10, bottom: 10 }) });
  const root = { ...mkEl(), closest: () => null };
  const popEl = mkEl();
  const sb = {
    document: { getElementById: (id) => (id === "now" ? root : null), createElement: (t) => { if (t === "canvas") throw new Error("no canvas"); return popEl; }, readyState: "loading",
      addEventListener() {}, hidden: false, activeElement: null, querySelectorAll: () => [], body: mkEl() },
    location: { hash: "" }, navigator: { language: lang }, localStorage: { getItem: () => null, setItem() {} }, console, Date,
    innerWidth: 1200, innerHeight: 800, CSS: { escape: (s) => s }, addEventListener() {}, setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {},
  };
  sb.window = sb;
  vm.runInNewContext(nowJs, sb);
  return { hook: sb.__vxNowTest, popEl };
}
const NOW = Date.now();
const pageItem = (extra = {}) => ({ id: "lab:j0123456789ab", resource: "lab:bot", origin: "lab/bot", state: "running", kind: "review", title: "cross-check",
  startedAt: iso(NOW - 90_000), progress: { done: 2, total: 7, label: "" }, activity: goodAct(), ...extra });
const pageDoc = (items) => ({ schema: "vortex-now/1", generatedAt: iso(NOW), resources: [{ id: "lab:bot", label: "Bot", kind: "bot", state: "busy", slots: 2, origin: "lab/bot" }], items,
  sources: [{ id: "lab", kind: "remote", ok: true, origins: [{ key: "lab/bot", id: "bot", state: "ok", observedAt: iso(NOW), expiresAt: iso(NOW + 60_000) }] }], notices: [] });
const el = (id) => ({ getAttribute: (a) => (a === "data-id" ? id : null), getBoundingClientRect: () => ({ left: 0, top: 0, width: 1, height: 1, bottom: 1 }), classList: { add() {} } });
{
  const ko = page("ko"), en = page("en");
  const v = ko.hook.activityView(pageItem(), NOW);
  ok(v && J(v.events.map((e) => e.label)) === J(["결과 올림", "검토 답 받음", "Codex 검토 시작", "시작"]), `ko: newest first, fixed labels (${v && v.events.map((e) => e.label)})`);
  ok(v.events[0].ago === "15초 전" && v.events.at(-1).ago === "1분 전", `ko: relative times (${v.events[0].ago}, ${v.events.at(-1).ago})`);
  ok(J(v.head.map((h) => h.text)) === J(["회차 2/7", "도구: 읽기 12, 찾기 3, 명령 8 (오류 1), 기타 1", "마지막 활동 15초 전"]), `ko: round, tool counts, last activity (${v.head.map((h) => h.text)})`);
  const ve = en.hook.activityView(pageItem(), NOW);
  ok(ve.events[0].label === "result posted" && ve.events[0].ago === "15s ago" && J(ve.head.map((h) => h.text)) === J(["round 2/7", "Tools: read 12, search 3, run 8 (1 failed), other 1", "last activity 15s ago"]), "en: same section in English");
  ok(en.hook.activityView(pageItem({ kind: "session" }), NOW).head[0].text === "progress 2/7", "a job that is not a review says progress, not round");
  // ended
  const done = ko.hook.activityView(pageItem({ state: "failed", endedAt: iso(NOW - 12_000), activity: { ...goodAct(), events: [...goodAct().events, { k: "run_end:error", t: 78 }] } }), NOW);
  ok(done.head[0].text === "✕ 실패, 12초 전 종료" && done.head[0].bad && done.events[0].label === "끝남(오류)" && done.events[0].bad && !done.head.some((h) => /마지막 활동/.test(h.text)),
    "ended: final state first, run_end line marked, no 'last activity'");
  // absent or unusable
  ok(ko.hook.activityView(pageItem({ activity: undefined }), NOW) === null && ko.hook.activityView(pageItem({ activity: [] }), NOW) === null && ko.hook.activityView(pageItem({ activity: { v: 1 }, progress: undefined }), NOW) === null,
    "no activity, a list, or an empty block: no section");
  // values that did not pass the normalizer (local data, a future field) are never shown as written
  const raw = ko.hook.activityView(pageItem({ progress: { done: 1, total: 3, label: "<b>x</b>" }, activity: { tools: { read: { ok: "5", err: 0 }, hack: { ok: 1, err: 0 } }, events: [{ k: "<img src=x>", t: 1 }, { k: "constructor", t: 2 }, { k: "toString", t: 3 }, { k: "post_ok", t: 4 }] } }), NOW);
  const rawHtml = ko.hook.activityHtml(raw);
  ok(raw.events.length === 1 && raw.events[0].label === "결과 올림" && !raw.head.length && !/img|constructor|toString|hack|&lt;b|<b>/.test(rawHtml), "unknown codes, categories and a labelled progress never reach the section");
  // more than 20 events
  const lots = ko.hook.activityView(pageItem({ activity: { v: 1, events: Array.from({ length: 33 }, (_, i) => ({ k: "post_ok", t: i })) } }), NOW);
  ok(lots.events.length === 20 && lots.events[0].ago === "58초 전" && lots.more === 13 && /외 13건/.test(ko.hook.activityHtml(lots)), "20 lines drawn, the rest as '+n more'");
  // pinned vs hover
  ko.hook.set(pageDoc([pageItem()]));
  ko.hook.showTip(el("lab:j0123456789ab"));
  ok(!/최근 활동/.test(ko.popEl.innerHTML) && /진행/.test(ko.popEl.innerHTML) && ko.popEl.style.maxWidth === "320px", "hover: no activity section, the Progress row as before, 320 px");
  ko.hook.pin("lab:j0123456789ab");
  ko.hook.showTip(el("lab:j0123456789ab"));
  const html = ko.popEl.innerHTML;
  ok(/<div class="pk">최근 활동<\/div>/.test(html) && /<li>결과 올림 <span class="muted">\d+초 전<\/span><\/li>/.test(html) && /회차 2\/7/.test(html), "pinned: the section with fixed labels and relative times");
  ok(!/<dt>진행<\/dt>/.test(html) && ko.popEl.style.maxWidth === "420px", "pinned: progress moves into the section (no duplicate row), 420 px wide");
  ko.hook.set(pageDoc([pageItem({ activity: undefined })]));
  ko.hook.pin("lab:j0123456789ab");
  ko.hook.showTip(el("lab:j0123456789ab"));
  ok(!/최근 활동/.test(ko.popEl.innerHTML) && /<dt>진행<\/dt>/.test(ko.popEl.innerHTML) && ko.popEl.style.maxWidth === "320px", "pinned item without activity: the detail is exactly as before");
}

// PR #52 round 1: a long pinned detail must stay inside the window (height cap and its own scroll)
{
  const html = readFileSync(fileURLToPath(new URL("../dashboard/index.html", import.meta.url)), "utf8");
  const rule = (html.match(/#nowpop \{[^}]*\}/) || [""])[0];
  ok(/max-height:\s*calc\(100vh - 16px\)/.test(rule) && /overflow-y:\s*auto/.test(rule), "the detail layer is capped to the window height and scrolls inside");
}
