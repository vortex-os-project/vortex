// Dashboard "running now": model + reasoning effort read from transcripts (nowModelEffort, nowSubagentModel, nowTag)
// and the tooltip row (now.js popRows). Run: node scripts/<this file> (part of `npm run test:tooling`).
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, statSync, openSync, readSync, closeSync, fstatSync, constants as fsConstants } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, sep } from "node:path";
import vm from "node:vm";

const src = readFileSync(fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url)), "utf8");
const nowSrc = readFileSync(fileURLToPath(new URL("../dashboard/now.js", import.meta.url)), "utf8");
const a = src.indexOf("const NOW_FIRST_READ_BYTES");
const b = src.indexOf("function nowStr(");
const c = src.indexOf("const NOW_MODEL_TAIL_BYTES");
const d = src.indexOf("function localNow(");
const body = src.slice(a, b) + "\n" + src.slice(src.indexOf("const NOW_OPEN_FLAGS"), src.indexOf("function nowTaskNotices")) + "\n" + src.slice(c, d)
  + "\nreturn { nowModelEffort, nowSubagentModel, nowTag };";
const { nowModelEffort, nowSubagentModel, nowTag } = new Function("statSync", "openSync", "readSync", "closeSync", "Buffer", "fstatSync", "fsConstants", "sep", body)(
  statSync, (...x) => { if (globalThis.__failOpen) throw new Error("boom"); return openSync(...x); }, readSync, closeSync, Buffer, fstatSync, fsConstants, sep);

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

// 8. pixel shop (robots at desks). Rewritten for the redraw: working robots are one reusable symbol at a desk;
// a parent desk is full size, its children are 65% desks joined by a tree (one trunk, one branch per child).
{
  const it = (id, extra = {}) => ({ id, state: "running", kind: "session", title: id, resource: "pc", startedAt: "2026-01-01T00:00:00Z", ...extra });
  const doc = (items) => ({ resources: [{ id: "pc", kind: "pc", label: "PC", state: "ok" }], items, sources: [] });
  const sceneOf = (items) => { en.set(doc(items)); return en.sceneC(); };
  const count = (s, re) => (s.match(re) || []).length;
  const family = sceneOf([it("p1"), it("c1", { parent: "p1", kind: "subagent" }), it("c2", { parent: "p1", kind: "subagent" })]);
  ok(count(family, /class="ptrunk"/g) === 1 && count(family, /class="pbranch"/g) === 2, "pixel shop: one trunk and one branch per child");
  ok(count(family, /width="124\.8"/g) === 1 && count(family, /width="81\.12"/g) === 2, "pixel shop: parent desk at full size, children at 65%");
  ok(["p1", "c1", "c2"].every((id) => family.includes('data-id="' + id + '"')), "pixel shop: parent and children keep their click targets");
  ok(/<symbol id="rbw"/.test(family) && /<symbol id="rbi"/.test(family) && /<symbol id="rbq"/.test(family) && !/class="pskin"/.test(family), "pixel shop: robot symbols are defined once, no human sprite left");
  const orphan = sceneOf([it("o1", { parent: "gone", kind: "subagent" })]);
  ok(count(orphan, /class="pbranch"/g) === 0 && orphan.includes('data-id="o1"') && count(orphan, /width="124\.8"/g) === 1, "pixel shop: an orphan child stands alone at full size");
  const ended = sceneOf([it("pe", { state: "done", endedAt: "2026-01-01T00:05:00Z" }), it("ce", { parent: "pe", kind: "subagent" })]);
  ok(count(ended, /class="pbranch"/g) === 0 && ended.includes('data-id="ce"'), "pixel shop: a child of an ended parent stands alone");
  const cyc = sceneOf([it("ca", { parent: "cb" }), it("cb", { parent: "ca", kind: "subagent" }), it("self", { parent: "self" })]);
  ok(["ca", "cb", "self"].every((id) => cyc.includes('data-id="' + id + '"')) && count(cyc, /class="pbranch"/g) === 1, "pixel shop: cycles and self-parents are broken, every item is drawn once");
  const deep = sceneOf([it("g1"), it("g2", { parent: "g1", kind: "subagent" }), it("g3", { parent: "g2", kind: "subagent" })]);
  ok(count(deep, /class="pbranch"/g) === 2 && ["g1", "g2", "g3"].every((id) => deep.includes('data-id="' + id + '"')), "pixel shop: a grandchild hangs on the same trunk (depth two)");
  const idle = sceneOf([]);
  ok(/class="rc-i/.test(idle) && !/class="rc-s/.test(idle), "pixel shop: a resource with nothing running shows one dozing grey desk");
}

{ // top-level items first, "more" counted once, no overlapping hit areas
  const it = (id, extra = {}) => ({ id, state: "running", kind: "session", title: id, resource: "pc", startedAt: "2026-01-01T00:00:00Z", rank: 1, ...extra });
  const doc = (items) => ({ resources: [{ id: "pc", kind: "pc", label: "PC", state: "ok" }], items, sources: [] });
  const kids = Array.from({ length: 12 }, (_, i) => it("k" + i, { parent: "p", kind: "subagent", rank: 99 }));
  en.set(doc([it("p", { rank: 1 }), ...kids, it("q", { rank: 2 })]));
  const sc = en.sceneC();
  ok(sc.includes('data-id="q"') && sc.includes('data-id="p"'), "pixel shop: a later independent item is not pushed out by an earlier parent's children");
  const more = [...sc.matchAll(/>[+]([0-9]+) more</g)].map((m) => +m[1]);
  const drawn = (sc.match(/data-id="[pqk][0-9]*"/g) || []).length;
  ok(more.length === 1 && drawn + more[0] === 14, "pixel shop: items that do not fit are counted once in one more label");
  const NUM = "[0-9.-]+";
  const rects = sc.match(new RegExp("<rect[^>]*class=.hit.[^>]*>", "g")) || [];
  const xs = rects.map((r) => ({ x: +new RegExp(" x=.(" + NUM + ").").exec(r)[1], w: +new RegExp("width=.(" + NUM + ").").exec(r)[1], y: +new RegExp(" y=.(" + NUM + ").").exec(r)[1] }));
  let overlap = false;
  for (let i = 0; i < xs.length; i++) for (let j = i + 1; j < xs.length; j++) { const p = xs[i], q = xs[j]; if (Math.abs(p.y - q.y) < 40 && p.x < q.x + q.w - 0.001 && q.x < p.x + p.w - 0.001) overlap = true; }
  ok(xs.length >= 3 && !overlap, "pixel shop: click areas of neighbouring figures do not overlap");
}

{ // all six top-level items win over a child, even when the child does not fit
  const it = (id, extra = {}) => ({ id, state: "running", kind: "session", title: id, resource: "pc", startedAt: "2026-01-01T00:00:00Z", rank: 1, ...extra });
  const doc = (items) => ({ resources: [{ id: "pc", kind: "pc", label: "PC", state: "ok" }], items, sources: [] });
  const six = [1, 2, 3, 4, 5, 6, 7].map((n) => it("p" + n, { rank: n }));
  en.set(doc([...six, it("c", { parent: "p1", kind: "subagent", rank: 99 })]));
  const sc = en.sceneC();
  ok([1, 2, 3, 4, 5, 6, 7].every((n) => sc.includes('data-id="p' + n + '"')), "pixel shop: all top-level items are drawn before any child");
  ok(!sc.includes('data-id="c"') && />[+]1 more</.test(sc), "pixel shop: the child that does not fit is not drawn and is counted in more");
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
  ok(!/class="pxq"/.test(sc), "slots: no queue zone when nobody waits and there are no lanes");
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

rmSync(dir, { recursive: true, force: true });
