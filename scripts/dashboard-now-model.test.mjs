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
  statSync, openSync, readSync, closeSync, Buffer, fstatSync, fsConstants, sep);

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
ok(row(ko, { ...base, model: "only-model" })?.[1] === "only-model" && row(ko, { ...base, effort: "high" })?.[1] === "high", "tooltip: either value alone is shown");
ok(row(ko, base) === undefined && row(ko, { ...base, model: "", effort: 5 }) === undefined, "tooltip: no row when unknown");

// 8. pixel shop: a parent keeps its size, children are smaller and joined by lines; orphans render as before
{
  const it = (id, extra = {}) => ({ id, state: "running", kind: "session", title: id, resource: "pc", startedAt: "2026-01-01T00:00:00Z", ...extra });
  const doc = (items) => ({ resources: [{ id: "pc", kind: "pc", label: "PC", state: "ok" }], items, sources: [] });
  const sceneOf = (items) => { en.set(doc(items)); return en.sceneC(); };
  const count = (s, re) => (s.match(re) || []).length;
  const family = sceneOf([it("p1"), it("c1", { parent: "p1", kind: "subagent" }), it("c2", { parent: "p1", kind: "subagent" })]);
  ok(count(family, /class="plink"/g) === 2, "pixel shop: two children give two connecting lines");
  ok(count(family, /scale\(1\.6\)/g) === 1 && count(family, /scale\(1\.04\)/g) === 2, "pixel shop: parent at full scale, children at 65%");
  ok(["p1", "c1", "c2"].every((id) => family.includes('data-id="' + id + '"')), "pixel shop: parent and children keep their click targets");
  const orphan = sceneOf([it("o1", { parent: "gone", kind: "subagent" })]);
  ok(count(orphan, /class="plink"/g) === 0 && count(orphan, /scale\(1\.6\)/g) === 1 && orphan.includes('data-id="o1"'), "pixel shop: an orphan child renders as a normal figure");
}

rmSync(dir, { recursive: true, force: true });
