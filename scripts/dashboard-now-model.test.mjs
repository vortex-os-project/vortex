// Dashboard "running now": model + reasoning effort read from transcripts (nowModelEffort, nowSubagentModel, nowTag)
// and the tooltip row (now.js popRows). Run: node scripts/<this file> (part of `npm run test:tooling`).
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, statSync, openSync, readSync, closeSync, fstatSync, constants as fsConstants } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, sep } from "node:path";
import vm from "node:vm";

const src = readFileSync(fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url)), "utf8");
const nowSrc = readFileSync(fileURLToPath(new URL("../dashboard/now.js", import.meta.url)), "utf8");
// nowTag lives in now-normalize.mjs (shared with the remote-document normalizer)
const { nowTag } = await import("../dashboard/now-normalize.mjs");
const c = src.indexOf("const NOW_MODEL_TAIL_BYTES");
const d = src.indexOf("function localNow(");
const body = src.slice(src.indexOf("const NOW_OPEN_FLAGS"), src.indexOf("function nowTaskNotices")) + "\n" + src.slice(c, d)
  + "\nreturn { nowModelEffort, nowSubagentModel };";
const { nowModelEffort, nowSubagentModel } = new Function("statSync", "openSync", "readSync", "closeSync", "Buffer", "fstatSync", "fsConstants", "sep", "nowTag", body)(
  statSync, (...x) => { if (globalThis.__failOpen) throw new Error("boom"); return openSync(...x); }, readSync, closeSync, Buffer, fstatSync, fsConstants, sep, nowTag);

const ok = (cond, m) => { console.log((cond ? "PASS " : "FAIL ") + m); if (!cond) process.exitCode = 1; };
const dir = mkdtempSync(join(tmpdir(), "vx-model-"));
const jl = (...rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const asst = (model, effort, extra = {}) => ({ type: "assistant", ...(effort ? { effort } : {}), message: { model, role: "assistant", content: "x" }, ...extra });

// 1. Claude session: the LAST assistant record wins
const sess = join(dir, "s1.jsonl");
writeFileSync(sess, jl(asst("claude-opus-5-5", "low"), { type: "user", message: { content: "hi" } }, asst("claude-opus-5-5", "high"), { type: "system", subtype: "turn_duration" }));
let v = nowModelEffort(sess, "claude");
ok(v?.model === "claude-opus-5-5" && v?.effort === "high", "session: last assistant record gives model and effort");

// 2. cache refreshes when the file changes
writeFileSync(sess, jl(asst("claude-sonnet-5-5", "medium")));
v = nowModelEffort(sess, "claude");
ok(v?.model === "claude-sonnet-5-5" && v?.effort === "medium", "session: a changed transcript is re-read");

// 3. subagent transcript next to the session
mkdirSync(join(dir, "s1", "subagents"), { recursive: true });
writeFileSync(join(dir, "s1", "subagents", "agent-abc123.jsonl"), jl({ type: "user", isSidechain: true }, asst("claude-sonnet-5-5", "medium", { isSidechain: true, agentId: "abc123" })));
v = nowSubagentModel(sess, "abc123");
ok(v?.model === "claude-sonnet-5-5" && v?.effort === "medium", "subagent: model and effort from its own transcript");
ok(nowSubagentModel(sess, "tu:placeholder") === undefined && nowSubagentModel(sess, "missing1") === undefined && nowSubagentModel(sess, "../x") === undefined,
  "subagent: placeholder id, missing file and path-like id give nothing");

// 4. Codex session: the LAST turn_context
const cx = join(dir, "rollout.jsonl");
writeFileSync(cx, jl({ type: "session_meta", payload: { model: "ignored" } }, { type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "medium" } }, { type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "high" } }, { type: "event_msg", payload: {} }));
v = nowModelEffort(cx, "codex");
ok(v?.model === "gpt-6.2-sol" && v?.effort === "high", "codex: last turn_context gives model and effort");

// 5. nothing guessed
const none = join(dir, "none.jsonl");
writeFileSync(none, jl({ type: "user", message: { content: "hi" } }, { type: "assistant", message: { role: "assistant", content: "x" } }));
ok(nowModelEffort(none, "claude") === undefined, "missing fields: no model, no effort");
const onlyModel = join(dir, "om.jsonl");
writeFileSync(onlyModel, jl(asst("claude-opus-5-5", undefined)));
v = nowModelEffort(onlyModel, "claude");
ok(v?.model === "claude-opus-5-5" && v?.effort === undefined, "only a model: effort stays absent");
ok(nowModelEffort(join(dir, "gone.jsonl"), "claude") === undefined, "unreadable path: nothing");
{ // 8. a failed read is not cached for good
  const fp = join(dir, "flaky.jsonl");
  writeFileSync(fp, jl(asst("claude-opus-5-5", "high")));
  globalThis.__failOpen = true;
  const bad = nowModelEffort(fp, "claude");
  globalThis.__failOpen = false;
  const good = nowModelEffort(fp, "claude");
  ok(bad === undefined && good?.model === "claude-opus-5-5", "failed read: not cached, next call recovers while the file is unchanged");
}
const synth = join(dir, "syn.jsonl");
writeFileSync(synth, jl(asst("<synthetic>", undefined)));
ok(nowModelEffort(synth, "claude") === undefined, "synthetic placeholder model is not shown");

// 6. sanitization
ok(nowTag("<img src=x onerror=1>") === "img srcx onerror1", "hostile value loses its markup characters");
ok(nowTag("a".repeat(200)).length === 60 && nowTag("<>") === undefined && nowTag(5) === undefined && nowTag("high") === "high", "length cap, empty and non-string values");
const hostile = join(dir, "h.jsonl");
writeFileSync(hostile, jl(asst("evil\"><script>", "hi\nddd")));
v = nowModelEffort(hostile, "claude");
ok(v && !/[<>"\n]/.test(v.model + v.effort), "hostile transcript values are cleaned");

// 7. tooltip rows (now.js)
function load(lang) {
  const sandbox = {
    document: { getElementById: () => null, createElement: () => { throw new Error("no canvas"); }, readyState: "complete", addEventListener() {} },
    location: { hash: "" }, navigator: { language: lang }, localStorage: { getItem: () => null, setItem() {} },
    window: {}, Date, setInterval() {}, clearInterval() {},
  };
  sandbox.window = sandbox;
  vm.runInNewContext(nowSrc, sandbox);
  return sandbox.__vxNowTest;
}
const base = { id: "x", state: "running", kind: "session", title: "t" };
const ko = load("ko"), en = load("en");
const row = (h, it) => h.popRows(it, null).find(([k]) => k === "모델" || k === "Model");
ok(row(ko, { ...base, model: "claude-sonnet-5-5", effort: "medium" })?.[1] === "claude-sonnet-5-5, medium" && row(ko, { ...base, model: "m", effort: "e" })[0] === "모델", "tooltip (ko): one row 'model, effort'");
ok(row(en, { ...base, model: "m", effort: "high" })?.[0] === "Model", "tooltip (en): label is Model");
const erow = (h, it) => h.popRows(it, null).find(([k]) => k === "추론 강도" || k === "Effort");
ok(row(ko, { ...base, model: "only-model" })?.[1] === "only-model", "tooltip: a model alone is shown under Model");
ok(row(ko, { ...base, effort: "high" }) === undefined && erow(ko, { ...base, effort: "high" })?.[1] === "high" && erow(en, { ...base, effort: "high" })?.[0] === "Effort", "tooltip: effort alone is labelled Effort, never Model");
ok(erow(ko, { ...base, model: "m", effort: "high" }) === undefined, "tooltip: with both, only the Model row is shown");
ok(row(ko, base) === undefined && row(ko, { ...base, model: "", effort: 5 }) === undefined, "tooltip: no row when unknown");

// 7b. this PC's extraction batch (now-extract.mjs): kind label and fixed title follow the page's language;
// the same id from anywhere else (an origin) keeps its own title
{
  const ex = { id: "local:extract", kind: "extract", resource: "pc", state: "running", target: "worklog", title: "Knowledge graph extraction (worklog)", progress: { done: 10, total: 72 } };
  const shown = (h, it) => { h.set({ resources: [{ id: "pc", kind: "pc", label: "PC", state: "ok" }], items: [{ ...it }], sources: [] }); return h.model().flatMap((r) => r.top)[0]; };
  ok(shown(ko, ex).title === "지식 그래프 추출 (작업일지)" && shown(en, ex).title === "Knowledge graph extraction (worklog)", "extraction item: title in the page's language");
  ok(shown(ko, { ...ex, target: "constructor" }).title === "지식 그래프 추출" && shown(ko, { ...ex, origin: "x/*", title: "own" }).title === "own", "extraction item: an unknown target adds nothing; an item with an origin keeps its title");
  const kindRow = (h, it) => h.popRows(it, null).find(([k]) => k === "종류" || k === "Kind")?.[1];
  const progRow = (h, it) => h.popRows(it, null).find(([k]) => k === "진행" || k === "Progress")?.[1];
  ok(kindRow(ko, ex) === "추출" && kindRow(en, ex) === "extraction" && progRow(ko, ex) === "10/72", "extraction item: translated kind and done/total in the detail layer");
}

// 7c. a request handed to a machine (kind "request", e.g. a review job on a GPU box): translated kind, own figure
{
  const rq = { id: "r1", kind: "request", resource: "pc", state: "running", title: "shadow review (tier 3)" };
  const kindOf = (h, it) => h.popRows(it, null).find(([k]) => k === "종류" || k === "Kind")?.[1];
  ok(kindOf(ko, rq) === "요청" && kindOf(en, rq) === "request", "request item: translated kind");
  ok(/class="ico-scr"/.test(ko.figure(rq)) && !/class="ico-scr"/.test(ko.figure({ ...rq, kind: "extract" })) && /class="ico-o"/.test(ko.figure({ ...rq, kind: "review" })), "request item: drawn as an envelope; extraction keeps the worker figure");
  ok(kindOf(ko, { ...rq, kind: "constructor" }) === "constructor", "an unknown kind is still shown as written");
}

// 8. pixel shop (robots at desks). Rewritten for the redraw: working robots are one reusable symbol at a desk;
// a parent desk is full size, its children are 65% desks joined by a tree (one trunk, one branch per child).
{
  const it = (id, extra = {}) => ({ id, state: "running", kind: "session", title: id, resource: "pc", startedAt: "2026-01-01T00:00:00Z", ...extra });
  const doc = (items) => ({ resources: [{ id: "pc", kind: "pc", label: "PC", state: "ok" }], items, sources: [] });
  const sceneOf = (items) => { en.set(doc(items)); return en.sceneC(); };
  const count = (s, re) => (s.match(re) || []).length;
  const family = sceneOf([it("p1"), it("c1", { parent: "p1", kind: "subagent" }), it("c2", { parent: "p1", kind: "subagent" })]);
  ok(count(family, /class="ptrunk"/g) === 1 && count(family, /class="pbranch"/g) === 2, "pixel shop: one trunk and one branch per child");
  ok(count(family, /scale\(2\.4\)/g) === 1 && count(family, /scale\(1\.56\)/g) === 2, "pixel shop: parent desk at full size, children at 65%");
  ok(["p1", "c1", "c2"].every((id) => family.includes('data-id="' + id + '"')), "pixel shop: parent and children keep their click targets");
  ok(/<symbol id="rbw"/.test(family) && /<symbol id="rbi"/.test(family) && /<symbol id="rbq"/.test(family) && !/class="pskin"/.test(family), "pixel shop: robot symbols are defined once, no human sprite left");
  const orphan = sceneOf([it("o1", { parent: "gone", kind: "subagent" })]);
  ok(count(orphan, /class="pbranch"/g) === 0 && orphan.includes('data-id="o1"') && count(orphan, /scale\(2\.4\)/g) === 1, "pixel shop: an orphan child stands alone at full size");
  const ended = sceneOf([it("pe", { state: "done", endedAt: "2026-01-01T00:05:00Z" }), it("ce", { parent: "pe", kind: "subagent" })]);
  ok(count(ended, /class="pbranch"/g) === 0 && ended.includes('data-id="ce"'), "pixel shop: a child of an ended parent stands alone");
  const cyc = sceneOf([it("ca", { parent: "cb" }), it("cb", { parent: "ca", kind: "subagent" }), it("self", { parent: "self" })]);
  ok(["ca", "cb", "self"].every((id) => cyc.includes('data-id="' + id + '"')) && count(cyc, /class="pbranch"/g) === 1, "pixel shop: cycles and self-parents are broken, every item is drawn once");
  const deep = sceneOf([it("g1"), it("g2", { parent: "g1", kind: "subagent" }), it("g3", { parent: "g2", kind: "subagent" })]);
  ok(count(deep, /class="pbranch"/g) === 2 && ["g1", "g2", "g3"].every((id) => deep.includes('data-id="' + id + '"')), "pixel shop: a grandchild hangs on the same trunk (depth two)");
  const idle = sceneOf([]);
  ok(/class="rc-i/.test(idle) && !/class="rc-s/.test(idle), "pixel shop: a resource with nothing running shows one dozing grey desk");
}

// Owner decision 2026-12-10: sub-agents stay with their session. The slot-less row layout places whole GROUPS
// (a top-level item plus its descendants) left to right, wraps a group whole to the next row, and folds what is
// left into one "+N" only when the rows are used up. (This replaces the rule "top-level items first, children in
// the room that is left".)
{
  const it = (id, extra = {}) => ({ id, state: "running", kind: "session", title: id, resource: "pc", startedAt: "2026-01-01T00:00:00Z", rank: 1, ...extra });
  const doc = (items) => ({ resources: [{ id: "pc", kind: "pc", label: "PC", state: "ok" }], items, sources: [] });
  const count = (s, re) => (s.match(re) || []).length;
  const moreOf = (s) => [...s.matchAll(/>[+]([0-9]+) more</g)].map((m) => +m[1]);
  const pos = (s, id) => { const m = new RegExp('data-id="' + id + '"[^]*?translate\\(([0-9.]+) ([0-9.]+)\\)').exec(s); return m ? { x: +m[1], y: +m[2] } : null; };

  // the screenshot case: 7 roots, the first with 3 children and 1 grandchild: all of them stay with it, nothing is folded
  const seven = [1, 2, 3, 4, 5, 6, 7].map((n) => it("p" + n, { rank: n }));
  en.set(doc([...seven, it("a1", { parent: "p1", kind: "subagent", rank: 99 }), it("a2", { parent: "p1", kind: "subagent", rank: 99 }), it("a3", { parent: "p1", kind: "subagent", rank: 99 }), it("g1", { parent: "a1", kind: "subagent", rank: 99 })]));
  let sc = en.sceneC();
  ok(["p1", "p2", "p3", "p4", "p5", "p6", "p7", "a1", "a2", "a3", "g1"].every((id) => count(sc, new RegExp('data-id="' + id + '"', "g")) === 1) && moreOf(sc).length === 0, "pixel shop: the first root keeps all its sub-agents (children and grandchild), every item drawn once, nothing folded");
  const rowOf = (id) => pos(sc, id).y;
  ok(["a1", "a2", "a3", "g1"].every((id) => Math.abs(pos(sc, id).y - pos(sc, "a1").y) < 0.01) && rowOf("a1") > rowOf("p1") && Math.abs(rowOf("p1") - rowOf("p2")) < 0.01, "pixel shop: the children sit in their session's row beside it");

  // a group wraps whole: a, b, c each have 3 children (431.8 wide); c does not fit after a and b, so it moves down with its children
  const fam = (p, n) => [it(p, { rank: p.charCodeAt(0) }), ...Array.from({ length: n }, (_, i) => it(p + i, { parent: p, kind: "subagent", rank: 99 }))];
  en.set(doc([...fam("a", 3), ...fam("b", 3), ...fam("c", 3)]));
  sc = en.sceneC();
  ok(Math.abs(pos(sc, "a").y - pos(sc, "b").y) < 0.01 && pos(sc, "c").y > pos(sc, "b").y + 100 && ["c0", "c1", "c2"].every((id) => Math.abs(pos(sc, id).y - pos(sc, "c0").y) < 0.01 && pos(sc, id).y > pos(sc, "b0").y + 100) && moreOf(sc).length === 0, "pixel shop: a group that does not fit wraps whole to the next row, children with it");

  // a group wider than a full row continues its children on the rows below it, joined by the trunk
  en.set(doc(fam("w", 12)));
  sc = en.sceneC();
  ok(count(sc, /class="pbranch"/g) === 12 && count(sc, /data-id="w[0-9]*"/g) === 13 && moreOf(sc).length === 0 && pos(sc, "w11").y > pos(sc, "w0").y + 100, "pixel shop: a group wider than a row continues its children on the next row, still joined");

  // rows exhausted: the groups that are left fold into one "+N", counting items once
  en.set(doc([...fam("p", 30), it("q", { rank: 200 })]));
  sc = en.sceneC();
  ok(moreOf(sc).length === 1 && count(sc, /data-id="[pqk][0-9]*"/g) + moreOf(sc)[0] === 32 && moreOf(sc)[0] === 4, "pixel shop: when the rows run out the rest is counted once (hidden children and the unplaced group)");
  en.set(doc(Array.from({ length: 30 }, (_, i) => it("s" + i, { rank: i }))));
  sc = en.sceneC();
  ok(count(sc, /data-id="s[0-9]+"/g) === 21 && moreOf(sc).join() === "9", "pixel shop: 30 top-level items fill three rows of 7, nine are folded into one more");

  // neighbouring click areas never overlap
  en.set(doc([...seven, it("a1", { parent: "p1", kind: "subagent", rank: 99 }), it("a2", { parent: "p1", kind: "subagent", rank: 99 }), it("a3", { parent: "p1", kind: "subagent", rank: 99 })]));
  const hits = (en.sceneC().match(/<rect[^>]*class="hit"[^>]*>/g) || []).map((r) => ({ x: +/ x="([0-9.-]+)"/.exec(r)[1], y: +/ y="([0-9.-]+)"/.exec(r)[1], w: +/width="([0-9.-]+)"/.exec(r)[1] }));
  let clash = false;
  for (let i = 0; i < hits.length; i++) for (let j = i + 1; j < hits.length; j++) { const a = hits[i], b = hits[j]; if (Math.abs(a.y - b.y) < 40 && a.x < b.x + b.w - 0.001 && b.x < a.x + a.w - 0.001) clash = true; }
  ok(hits.length >= 10 && !clash, "pixel shop: click areas of neighbouring figures do not overlap");

  // every item appears exactly once, drawn or counted, over random forests
  let seed = 777; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let bad = "";
  for (let g = 0; g < 200 && !bad; g++) {
    const n = 1 + Math.floor(rnd() * 45);
    const items = Array.from({ length: n }, (_, i) => it("n" + i, { rank: i, ...(i > 0 && rnd() < 0.6 ? { parent: "n" + Math.floor(rnd() * i), kind: "subagent" } : {}) }));
    en.set(doc(items));
    const s2 = en.sceneC(), drawn = count(s2, /data-id="n[0-9]+"/g), more = moreOf(s2);
    if (more.length > 1 || drawn + (more[0] || 0) !== n || new Set(s2.match(/data-id="n[0-9]+"/g)).size !== drawn) bad = `n=${n} drawn=${drawn} more=${more}`;
  }
  ok(!bad, "pixel shop: over 200 random forests every item is drawn or counted exactly once " + bad);
}

{ // slot-less resource: a waiting session sits at its own dozing desk; the queue zone is for queued and held only
  const it = (id, extra = {}) => ({ id, state: "running", kind: "session", title: id, resource: "pc", startedAt: "2026-01-01T00:00:00Z", ...extra });
  const doc = (items) => ({ resources: [{ id: "pc", kind: "pc", label: "PC", state: "ok" }], items, sources: [] });
  const count = (s, re) => (s.match(re) || []).length;
  en.set(doc([it("w1", { state: "waiting" }), it("w1k", { parent: "w1", kind: "subagent" })]));
  let sc = en.sceneC();
  ok(sc.includes('data-id="w1"') && /class="rc-i rbd0"/.test(sc) && count(sc, /href="#rbq"/g) === 0 && !/class="pxq"/.test(sc), "waiting session: a dozing desk with its data-id, no queue figure, no queue zone");
  ok(count(sc, /class="pbranch"/g) === 1 && sc.includes('data-id="w1k"'), "waiting session: its running sub-agent stays attached by the tree");
  en.set(doc([it("r1"), it("h1", { state: "held" }), it("w2", { state: "waiting" })]));
  sc = en.sceneC();
  ok(/class="pxq"/.test(sc) && count(sc, /href="#rbq"/g) === 1 && sc.includes('data-id="h1"') && sc.includes('data-id="w2"'), "queue zone on a slot-less resource holds only the held item; the waiting session has its own desk");
}

{ // resources with slots: one desk per slot (idle ones included), queue zone, lanes, held, reserved, progress
  const mk = (extra = {}, items = []) => ({ resources: [{ id: "g", kind: "gpu", label: "G", state: "ok", slots: 4, ...extra }], items, sources: [] });
  const job = (id, state, extra = {}) => ({ id, resource: "g", kind: "job", state, title: id, startedAt: "2026-01-01T00:00:00Z", ...extra });
  const count = (s, re) => (s.match(re) || []).length;
  const run2 = [job("r1", "running", { progress: { done: 1, total: 4 } }), job("r2", "running")];
  en.set(mk({ reserved: [{ slot: 4, label: "nt" }] }, run2));
  let sc = en.sceneC();
  ok(count(sc, /class="pxcell idle"/g) === 2 && count(sc, /class="pxcell"/g) === 2, "slots: idle desks equal the free slots (4 slots, 2 running)");
  ok(/class="gfill"/.test(sc) && /class="slot-resv"/.test(sc) && sc.includes("reserved: nt"), "slots: progress and reservation are drawn inside the slot");
  ok(/class="pxq"/.test(sc) && sc.includes(">Queue<"), "slots: the queue zone is always drawn, also when nobody waits and there are no lanes");
  const lanes = [{ id: "u", label: "Urgent" }, { id: "n", label: "Normal" }, { id: "b", label: "Batch" }];
  en.set(mk({ lanes }, [...run2, job("qa", "queued", { lane: "b" }), job("qb", "queued", { lane: "u" }), job("qc", "queued", { lane: "zzz" }), job("hh", "held")]));
  sc = en.sceneC();
  ok(/class="pxq"/.test(sc) && sc.includes(">Queue<") && /class="pxdiv"/.test(sc), "queue zone: drawn left of the slots with a label and a divider");
  const order = [...sc.matchAll(/data-id="(q[abc]|hh)"/g)].map((m) => m[1]);
  ok(order.join() === "qb,qa,qc,hh", "queue zone: ordered by lane, unknown lane last, held after the queued");
  ok(sc.includes(">Urgent<") && count(sc, /class="ln ln2"/g) === 2 && /class="held rc-i/.test(sc), "queue zone: lane tickets by name, unknown lane joins the last one, held is a dim figure");
  en.set(mk({}, [...run2, job("n1", "queued"), job("n2", "queued")]));
  sc = en.sceneC();
  ok(/class="pxq"/.test(sc) && count(sc, /class="ln ln/g) === 0 && count(sc, /href="#rbq"/g) === 2, "queue zone: no lanes gives one plain queue without lane tickets");
  const many = Array.from({ length: 20 }, (_, i) => job("m" + i, "queued", { lane: "n" }));
  en.set(mk({ lanes }, many));
  sc = en.sceneC();
  const shownQ = count(sc, /href="#rbq"/g), moreQ = [...sc.matchAll(/>[+]([0-9]+) more</g)].map((m) => +m[1]);
  ok(moreQ.length === 1 && shownQ + moreQ[0] === 20, "queue zone: overflow is counted once");
  en.set(mk({ slots: 2 }, [job("a", "running"), job("b", "running"), job("c", "running"), job("d", "running")]));
  sc = en.sceneC();
  ok(count(sc, /class="pxcell"/g) === 2 && [...sc.matchAll(/>[+]([0-9]+) more</g)].map((m) => +m[1]).join() === "2", "slots: running items beyond the slots are counted once");
}

{ // text safety: everything that came from a source is text
  const bad = `<img src=x onerror=alert(1)> "q" 'a' & 한글`;
  en.set({ resources: [{ id: "g", kind: "gpu", label: bad, state: "ok", slots: 2, lanes: [{ id: "x", label: bad }], note: bad }],
    items: [{ id: bad, resource: "g", kind: "job", state: "running", title: bad, startedAt: "2026-01-01T00:00:00Z" },
      { id: "q1", resource: "g", kind: "job", state: "queued", title: bad, lane: "x", queuedAt: "2026-01-01T00:00:00Z" }], sources: [] });
  const sc = en.sceneC();
  ok(!/<img/.test(sc) && sc.includes("&lt;img src=x onerror=alert(1)&gt;") && sc.includes("&quot;q&quot;") && sc.includes("한글"), "pixel shop: quotes, angle brackets, ampersands and Korean render as text");
  ok(!/data-id="[^"]*[<>]/.test(sc), "pixel shop: ids are escaped in attributes");
}

{ // review round 1: model (cycles, identity), animation placement, badges, titles, tree coordinates, unknown desks
  const it = (id, extra = {}) => ({ id, state: "running", kind: "session", title: id, resource: "pc", startedAt: "2026-01-01T00:00:00Z", ...extra });
  const doc = (items, res = {}) => ({ resources: [{ id: "pc", kind: "pc", label: "PC", state: "ok", ...res }], items, sources: [] });
  const count = (s, re) => (s.match(re) || []).length;
  en.set(doc([it("main"), it("child", { parent: "main" }), it("nested", { parent: "child" }), it("sibling", { parent: "main" })]));
  const list = en.list();
  ok([...list.matchAll(/data-id="([^"]+)"/g)].map(m => m[1]).join() === "main,child,nested,sibling" &&
    list.includes("padding-left:44px"), "list: nested agents appear once under their parent before siblings");
  const idsUnder = (x, depth = 0) => (depth > 12 ? ["LOOP"] : [x.id, ...x._kids.flatMap((k) => idsUnder(k, depth + 1))]);

  // 1. only an item ON a cycle is promoted; whatever hangs off the cycle stays a child
  en.set(doc([it("T", { parent: "A" }), it("A", { parent: "B" }), it("B", { parent: "A" })]));
  let pc = en.model().find((r) => r.id === "pc");
  ok(pc.roots.map((x) => x.id).join() === "A" && pc.roots[0]._kids.map((x) => x.id).sort().join() === "B,T", "model: a node hanging off a cycle stays a child, one cycle member is the root");
  const cyc = en.sceneC();
  ok(count(cyc, /data-id="T"/g) === 1 && count(cyc, /data-id="A"/g) === 1 && count(cyc, /data-id="B"/g) === 1, "pixel shop: every item of the cycle case is drawn exactly once");

  // 2. property check: over random parent graphs every item appears exactly once across roots and _kids
  let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let bad = "";
  for (let g = 0; g < 300 && !bad; g++) {
    const n = 1 + Math.floor(rnd() * 8), names = Array.from({ length: n }, (_, i) => "n" + i);
    const items = names.map((id) => it(id, rnd() < 0.35 ? {} : { parent: names[Math.floor(rnd() * n)] }));
    for (const slots of [undefined, 3]) {
      en.set(doc(items.map((x) => ({ ...x })), slots ? { slots } : {}));
      const r = en.model().find((x) => x.id === "pc");
      const all = r.roots.flatMap((x) => idsUnder(x)).sort().join();
      if (all !== names.slice().sort().join()) bad = JSON.stringify(items.map((x) => [x.id, x.parent])) + " -> " + all;
      if (!slots && r.top.length !== n) bad = "flat top " + r.top.length + " of " + n + " " + JSON.stringify(items.map((x) => [x.id, x.parent]));
    }
  }
  ok(!bad, "model: over 300 random parent graphs every item appears exactly once " + bad);

  // 3. two children whose (shortened) ids collide are both kept
  en.set(doc([it("P"), it("dup", { parent: "P", kind: "subagent", title: "first" }), it("dup", { parent: "P", kind: "subagent", title: "second" })]));
  const dup = en.sceneC();
  ok(count(dup, /data-id="dup"/g) === 2 && count(dup, /class="pbranch"/g) === 2, "pixel shop: items with the same id are both drawn (identity, not id)");

  // 4. animation: moving parts are real page elements, never inside a symbol (a <use> clone does not animate)
  en.set(doc([it("w", { state: "waiting" }), it("r")]));
  const anim = en.sceneC();
  const defs = anim.slice(anim.indexOf("<defs>"), anim.indexOf("</defs>"));
  const outside = anim.replace(defs, "");
  ok(!/class="rb/.test(defs) && /class="rbln rbl1"/.test(outside) && /class="rbeye"/.test(outside) && /class="rbnod"/.test(outside) && /class="rbzz rbz1"/.test(outside), "pixel shop: animated parts sit outside the symbols (working and dozing desks)");

  // 5. an unconfirmed item in a slot: the badge is on its own line, clear of "slot N", and fits the cell
  en.set({ resources: [{ id: "g", kind: "gpu", label: "G", state: "ok", slots: 2 }], items: [{ id: "u", resource: "g", kind: "job", state: "unknown", title: "u", startedAt: "2026-01-01T00:00:00Z" }], sources: [] });
  const cell = en.sceneC();
  const slotY = +/<text x="[0-9.]+" y="([0-9.]+)" class="sm" text-anchor="start">slot 1</.exec(cell)[1];
  const badgeM = /<text x="[0-9.]+" y="([0-9.]+)" class="bdg b-unk" text-anchor="end">([^<]*)</.exec(cell);
  ok(!!badgeM && +badgeM[1] > slotY + 8 && badgeM[2].includes("unconfirmed") && badgeM[2].length * 11 * 0.6 <= 124 - 12, "slot cell: the unconfirmed badge has its own line and fits the cell width");
  ok(/class="pxdim"/.test(cell) && /class="it s-unk"/.test(cell), "slot cell: an unconfirmed item is dimmed");

  // 6. big-desk titles use the .lbl metric (12.5px, 600) and are clipped to the desk pitch
  const lbl = (title) => { en.set(doc([it("t", { title })])); return /class="lbl" text-anchor="middle">([^<]*)</.exec(en.sceneC())[1]; };
  const lat = lbl("W".repeat(60)), ko1 = lbl("가".repeat(60));
  ok(lat.endsWith("…") && lat.length * 12.5 * 0.6 <= 141 && ko1.endsWith("…") && ko1.length * 12.5 <= 141, "pixel shop: a long title is clipped with an ellipsis to the desk pitch");

  // 7. tree lines touch the desks: trunk from the parent's monitor right edge (upper third), each branch ends on the top edge of its child's monitor
  const near = (a, b) => Math.abs(a - b) < 0.02;
  const tree = (parentState, kidState) => {
    en.set(doc([it("p", { state: parentState }), it("c", { parent: "p", kind: "subagent", state: kidState })]));
    const sc = en.sceneC();
    const pg = /<g class="rc-[si] rbd0" shape-rendering="crispEdges" transform="translate\(([0-9.]+) ([0-9.]+)\) scale\(2\.4\)"/.exec(sc);
    const kg = /<g class="rc-[ai] rbd1" shape-rendering="crispEdges" transform="translate\(([0-9.]+) ([0-9.]+)\) scale\(1\.56\)"/.exec(sc);
    const tr = /class="ptrunk" d="M ([0-9.]+) ([0-9.]+) H ([0-9.]+)"/.exec(sc), br = /class="pbranch" d="M ([0-9.]+) ([0-9.]+) V ([0-9.]+)"/.exec(sc);
    if (!pg || !kg || !tr || !br) return false;
    const [gx, ry, kx, ky] = [+pg[1], +pg[2], +kg[1], +kg[2]];
    const right = parentState === "waiting" ? 48 : 49, ktop = kidState === "waiting" ? 13 : 12;
    return near(+tr[1], gx + right * 2.4) && near(+tr[2], ry + 17 * 2.4) && near(+br[1], kx + 38 * 1.56) && near(+br[2], +tr[2]) && near(+br[3], ky + ktop * 1.56) && near(+tr[3], +br[1]);
  };
  ok(tree("running", "running") && tree("waiting", "running") && tree("running", "waiting"), "pixel shop: trunk starts at the parent monitor edge, branches end on the child monitor top (working and dozing)");

  // 8. an unconfirmed session on a slot-less resource is not drawn like a working one
  en.set(doc([it("k", { state: "unknown" }), it("w2")]));
  const unk = en.sceneC();
  ok(/class="it s-unk"[^>]*data-id="k"/.test(unk) && count(unk, /class="pxdim"/g) === 1 && count(unk, /class="pxcell"/g) === 1 && count(unk, /bdg b-unk/g) === 1 && unk.includes("unconfirmed"), "pixel shop: an unconfirmed session is dimmed, framed and marked; a working one is not");
}

{ // review round 2: one source of truth for the tree, tree lines on top, queue zone always present on slotted resources
  const it = (id, extra = {}) => ({ id, state: "running", kind: "session", title: id, resource: "pc", startedAt: "2026-01-01T00:00:00Z", rank: 1, ...extra });
  const doc = (items, res = {}) => ({ resources: [{ id: "pc", kind: "pc", label: "PC", state: "ok", ...res }], items, sources: [] });
  const count = (s, re) => (s.match(re) || []).length;

  // 10. the scene's groups ARE the model's roots and _kids (same objects), also for cycles and for colliding ids
  const descendants = (x) => { const out = [], q = [...x._kids]; while (q.length) { const k = q.shift(); out.push(k); q.push(...k._kids); } return out; };
  const same = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
  en.set(doc([it("T", { parent: "A" }), it("A", { parent: "B" }), it("B", { parent: "A" })]));
  let model = en.model().find((r) => r.id === "pc"), groups = en.groups()[0];
  ok(groups.length === 1 && groups[0].p === model.roots[0] && groups[0].p.id === "A" && same(groups[0].ks, model.roots[0]._kids) && count(en.sceneC(), /class="pbranch"/g) === 2, "pixel shop: the cycle case (T under A, A under B, B under A) is one group, root A with T and B, exactly as model() has it");
  let seed = 4242; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let bad = "";
  for (let g = 0; g < 300 && !bad; g++) {
    const n = 1 + Math.floor(rnd() * 14), pool = Math.max(1, Math.round(n * (0.5 + rnd())));   // pool smaller than n gives colliding ids
    const states = ["running", "running", "running", "unknown", "waiting"];
    const items = Array.from({ length: n }, (_, i) => it("x" + Math.floor(rnd() * pool), { title: "t" + i, state: states[Math.floor(rnd() * states.length)], rank: i, ...(rnd() < 0.7 ? { parent: "x" + Math.floor(rnd() * pool) } : {}) }));
    en.set(doc(items));
    model = en.model().find((r) => r.id === "pc"); groups = en.groups()[0];
    const seen = new Map(), walk = (x, d) => { seen.set(x, (seen.get(x) || 0) + 1); if (d < 30) x._kids.forEach((k) => walk(k, d + 1)); };
    model.roots.forEach((x) => walk(x, 0));
    if (items.some((x) => seen.get(x) !== 1)) bad = "model: an item is not exactly once " + JSON.stringify(items.map((x) => [x.id, x.parent]));
    else if (groups.length !== model.roots.length || !model.roots.every((x) => groups.some((gr) => gr.p === x && same(gr.ks, descendants(x))))) bad = "groups differ from model " + JSON.stringify(items.map((x) => [x.id, x.parent]));
    else { const sc = en.sceneC(), drawn = count(sc, /class="it s-/g), more = [...sc.matchAll(/>[+]([0-9]+) more</g)].map((m) => +m[1]); if (drawn + (more[0] || 0) !== n || more.length > 1) bad = `scene drawn ${drawn} more ${more} of ${n}`; }
  }
  ok(!bad, "pixel shop: over 300 random forests (cycles, colliding ids) the scene's groups equal model()'s roots and _kids, every item drawn or counted once " + bad);

  // 8. the tree lines are the top layer: after every desk and frame, and they take no pointer events
  const near = (a, b) => Math.abs(a - b) < 0.02;
  const lineCase = (ps, ks) => {
    en.set(doc([it("p", { state: ps }), it("c", { parent: "p", kind: "subagent", state: ks })]));
    const sc = en.sceneC();
    const pg = /<g class="rc-[si] rbd0" shape-rendering="crispEdges" transform="translate\(([0-9.]+) ([0-9.]+)\) scale\(2\.4\)"/.exec(sc);
    const kg = /<g class="rc-[ai] rbd1" shape-rendering="crispEdges" transform="translate\(([0-9.]+) ([0-9.]+)\) scale\(1\.56\)"/.exec(sc);
    const tr = /class="ptrunk" d="M ([0-9.]+) ([0-9.]+) H ([0-9.]+)"/.exec(sc), br = /class="pbranch" d="M ([0-9.]+) ([0-9.]+) V ([0-9.]+)"/.exec(sc);
    if (!pg || !kg || !tr || !br) return "missing parts";
    const [gx, ry, kx, ky] = [+pg[1], +pg[2], +kg[1], +kg[2]];
    const right = ps === "waiting" ? 48 : 49, ktop = ks === "waiting" ? 13 : 12;
    const geo = near(+tr[1], gx + right * 2.4) && near(+tr[2], ry + 17 * 2.4) && near(+br[1], kx + 38 * 1.56) && near(+br[3], ky + ktop * 1.56);
    const onTop = sc.lastIndexOf('class="hit"') < sc.indexOf('class="ptrunk"') && sc.lastIndexOf('class="pxcell"') < sc.indexOf('class="pbranch"') && sc.lastIndexOf("<use ") < sc.indexOf('class="pbranch"');
    return geo && onTop ? "" : `geo ${geo} onTop ${onTop}`;
  };
  const why = ["running", "waiting", "unknown"].flatMap((p) => ["running", "waiting", "unknown"].map((k) => [p, k, lineCase(p, k)])).filter((x) => x[2]);
  ok(why.length === 0, "pixel shop: trunk and branches end on the monitors and are drawn above every desk and frame, for every mix of working, dozing and unconfirmed " + JSON.stringify(why));
  ok(/#now \.ptrunk, #now \.pbranch \{ pointer-events:none; \}/.test(readFileSync(fileURLToPath(new URL("../dashboard/index.html", import.meta.url)), "utf8")), "pixel shop: tree lines take no pointer events");

  // 4. a slotted resource always draws its queue zone, so the columns never change
  const slotted = (items, slots = 32) => ({ resources: [{ id: "g", kind: "gpu", label: "G", state: "ok", slots }], items, sources: [] });
  const job = (id, state, extra = {}) => ({ id, resource: "g", kind: "job", state, title: id, startedAt: "2026-01-01T00:00:00Z", ...extra });
  en.set(slotted([]));
  let sc = en.sceneC();
  ok(/class="pxq"/.test(sc) && sc.includes(">Queue<") && sc.includes(">empty<"), "slots: an empty queue still shows the zone with its label and an empty hint");
  const cols = (s) => new Set([...s.matchAll(/class="pxcell(?: idle)?" x="([0-9.]+)"/g)].map((m) => m[1])).size;
  const emptyCols = cols(sc);
  en.set(slotted([job("q1", "queued"), job("q2", "queued"), job("h", "held")]));
  ok(cols(en.sceneC()) === emptyCols && emptyCols >= 4, "slots: 32 slots use the same columns with and without queued items");
}

{ // review round 3: lane colours shared by ticket and robot; animation phase continuous across re-renders
  const html = readFileSync(fileURLToPath(new URL("../dashboard/index.html", import.meta.url)), "utf8");
  const hex = (n) => { const d = new RegExp("--lane" + n + ":(#[0-9a-f]{6});", "i").exec(html); return d && d[1].toLowerCase(); };
  const ticketVar = (n) => (new RegExp("#now \\.ln" + n + " \\{ fill:var\\((--lane" + n + ")\\); \\}").exec(html) || [])[1];
  const robotVar = (n) => (new RegExp("#now \\.rq" + n + " \\{ --shirt:var\\((--lane" + n + ")\\); \\}").exec(html) || [])[1];
  const lanes = [0, 1, 2, 3, 4, 5];
  ok(lanes.every((n) => ticketVar(n) && ticketVar(n) === robotVar(n) && hex(n)) && new Set(lanes.map(hex)).size === 6, "lane colours: for lanes 0 to 5 the ticket (.lnN) and the queue robot (.rqN) use the same colour variable, and the six colours differ");

  // every animated rule starts from the wall-clock phase
  const rules = html.match(/\{[^}]*animation:\s*rb[a-z]+ [^}]*\}/g) || [];
  ok(rules.length >= 9 && rules.every((r) => /animation-delay:[^;]*var\(--ph[0-9]{2},0s\)/.test(r)), "animation: every shop animation rule takes its delay from the --phNN phase variable (" + rules.length + " rules)");

  // the scene carries the phase, and two renders 5 s apart (a poll) continue the same motion
  const periods = { ph06: 0.6, ph12: 1.2, ph24: 2.4, ph28: 2.8, ph30: 3, ph40: 4, ph70: 7 };
  const sceneAt = (ms) => {
    const FD = function (...a) { return new Date(...a); }; FD.now = () => ms; FD.parse = Date.parse;
    const sandbox = { document: { getElementById: () => null, createElement: () => { throw new Error("no canvas"); }, readyState: "complete", addEventListener() {} }, location: { hash: "" }, navigator: { language: "en" }, localStorage: { getItem: () => null, setItem() {} }, window: {}, Date: FD, setInterval() {}, clearInterval() {} };
    sandbox.window = sandbox; vm.runInNewContext(nowSrc, sandbox);
    const h = sandbox.__vxNowTest;
    h.set({ resources: [{ id: "pc", kind: "pc", label: "PC", state: "ok" }], items: [{ id: "a", resource: "pc", kind: "session", state: "running", title: "a", startedAt: "2026-01-01T00:00:00Z" }], sources: [] });
    return h.sceneC();
  };
  const vars = (s) => Object.fromEntries(Object.keys(periods).map((k) => [k, +new RegExp("--" + k + ":(-?[0-9.]+)s").exec(s)[1]]));
  const s1 = sceneAt(1767225600000 + 1234), s2 = sceneAt(1767225600000 + 1234 + 5000);
  ok(s1.startsWith('<g style="--ph06:') && s1.endsWith("</g>") && Object.keys(periods).every((k) => /^-/.test(String(vars(s1)[k])) || vars(s1)[k] === 0), "animation: the scene sits in a wrapper that carries the phase variables");
  const v1 = vars(s1), v2 = vars(s2), mod = (x, m) => ((x % m) + m) % m;
  ok(Object.entries(periods).every(([k, per]) => -v1[k] >= 0 && -v1[k] < per && Math.abs(mod(-v1[k] + 5, per) - mod(-v2[k], per)) < 0.002), "animation: five seconds later (a re-render) the phase has moved on by exactly five seconds, so the motion continues instead of restarting");
}

{ // review round 4: staggered delays are never positive
  const html = readFileSync(fileURLToPath(new URL("../dashboard/index.html", import.meta.url)), "utf8");
  const per = { ph06: 0.6, ph12: 1.2, ph24: 2.4, ph28: 2.8, ph30: 3, ph40: 4, ph70: 7 };
  const st = [...html.matchAll(/animation-delay:calc\(var\(--(ph[0-9]{2}),0s\) \+ ([0-9.]+)s - ([0-9.]+)s\)/g)].map((m) => ({ k: m[1], off: +m[2], sub: +m[3] }));
  ok(st.length === 7 && st.every((d) => d.sub === per[d.k] && d.off >= 0 && d.off < per[d.k]), "animation: all 7 staggered delays have the form phase + offset - period with the period of their variable");
  ok(!/animation-delay:calc\(var\(--ph[0-9]{2},0s\) \+ [0-9.]+s\)/.test(html), "animation: no staggered delay is left without the period subtracted");
  let seedA = 99, badD = "";
  const rndA = () => (seedA = (seedA * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let i = 0; i < 2000 && !badD; i++) {
    const tt = rndA() * 1e6;
    for (const d of st) {
      const phase = -(tt % per[d.k]), delay = phase + d.off - d.sub;
      const want = (((phase + d.off) % per[d.k]) + per[d.k]) % per[d.k], got = ((delay % per[d.k]) + per[d.k]) % per[d.k];
      if (!(delay <= 0) || Math.abs(want - got) > 1e-6 && Math.abs(Math.abs(want - got) - per[d.k]) > 1e-6) badD = JSON.stringify({ tt, d, delay });
    }
  }
  ok(!badD, "animation: for random times every staggered delay is at most 0 and keeps the intended phase " + badD);
}

rmSync(dir, { recursive: true, force: true });
