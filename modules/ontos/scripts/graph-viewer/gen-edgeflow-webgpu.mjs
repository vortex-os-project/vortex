#!/usr/bin/env node
// ontos 그래프 → 오프라인 단독 HTML 뷰어 생성기.
// 색인(data/_indexes/ontos.sqlite)에서 객체·관계를 읽어, 인터넷 없이 열리는
// HTML 한 장(임베드 데이터 + 바닐라 canvas force 그래프)을 만든다.
//   node gen.mjs [data-dir] [out.html]
// 기본 out = %USERPROFILE%\Downloads\ontos-graph.html
import Database from "better-sqlite3";
import { writeFileSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dataDir = process.argv[2] || "data";
// 기본 출력 = 현재 폴더. (대시보드는 항상 out 인자를 명시해 호출한다.)
const out = process.argv[3] || "ontos-graph-webgpu.html";
const ONTOLOGY_MODE = process.env.ONTOS_VIEW === "ontology" || process.env.ONTOS_VIEW === "schema";
// 스키마 모드: 인스턴스가 아니라 규칙표 자체(유형 = 노드, 관측된 유형쌍 = 간선)를 그린다.
const SCHEMA_MODE = process.env.ONTOS_VIEW === "schema";
const TYPE_KO_SRC = { problem: "문제", decision: "결정", rule: "규칙", action: "조치",
  component: "구성요소", person: "인물", doc: "문서", project: "프로젝트" };

const db = new Database(join(dataDir, "_indexes", "ontos.sqlite"), { readonly: true });
let objects = db.prepare("SELECT id, type, COALESCE(subtype,'') AS subtype, label FROM objects").all();
let relations = db
  .prepare("SELECT rel, source_id AS source, target_id AS target, COALESCE(confidence,0) AS confidence FROM relations")
  .all();
db.close();

// ── 스키마 모드: 2D 생성기와 똑같은 합성 결과를 쓴다 ─────────────────────────
// 자기관계(문제 ↻ recurs-as 등)는 3D 선 렌더러로 그릴 수 없어 노드 라벨의 ↻ 표시와
// 부제 안내로만 남긴다. 고리가 필요하면 2D 로 보면 된다.
let SCHEMA_SELF_COUNT = 0;
if (SCHEMA_MODE) {
  const { synthesizeSchemaBipartite } = await import(new URL("./schema-graph.mjs", import.meta.url).href);
  // 이 생성기는 규칙표를 따로 읽지 않으므로 여기서 유형 목록과 함께 한 번에 가져온다.
  let TYPES = ["component", "problem", "decision", "rule", "action", "person", "doc"];
  let RULES_DR = {};
  try {
    const dr = await import(new URL("../../dist/enrich/domain-range.js", import.meta.url).href);
    if (Array.isArray(dr.OBJECT_TYPES) && dr.OBJECT_TYPES.length) TYPES = dr.OBJECT_TYPES.slice();
    RULES_DR = dr.DOMAIN_RANGE ?? {};
  } catch { /* 못 읽으면 기본 유형 목록만으로 진행 */ }
  const syn = synthesizeSchemaBipartite({
    objects, relations,
    domainRange: RULES_DR,
    typeKo: TYPE_KO_SRC,
    typeOrder: TYPES,
  });
  objects = syn.nodes;
  relations = syn.edges;
  SCHEMA_SELF_COUNT = 0;       // 관계가 노드가 되어 2D/3D 차이가 없어졌다
}

// Memory-derived rule objects carry the English file slug as their label (e.g.
// "feedback_no_unverified_mechanism_as_fact"). Map those to the file's Korean `description`
// so the graph reads in Korean (display truncates long labels already). Records the object
// can't be matched to a memory file keep their original label.
function memorySlugToKorean(dir) {
  const map = {};
  let files = [];
  try {
    files = readdirSync(join(dir, "_memory"));
  } catch {
    return map;
  }
  for (const f of files) {
    if (!f.endsWith(".md") || f.startsWith("_")) continue;
    let txt = "";
    try {
      txt = readFileSync(join(dir, "_memory", f), "utf8");
    } catch {
      continue;
    }
    const fm = txt.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) continue;
    const name = (fm[1].match(/^name:\s*(.+)$/m) || [])[1];
    const desc = (fm[1].match(/^description:\s*(.+)$/m) || [])[1];
    const slug = (name || f.replace(/\.md$/, "")).trim();
    if (slug && desc) map[slug] = desc.trim();
  }
  return map;
}
const isEnglishSlug = (s) => /^[a-z][a-z0-9]*([_-][a-z0-9]+)+$/.test(s); // lowercase joined by _/- , no spaces/Korean

// Failure-ledger objects (problem:failure:<key>) carry the English recurrence_key as their label.
// Map each key to Korean so the graph reads in Korean like the rule nodes: prefer the covering rule
// memory's Korean `description`, else fall back to the failure file's Korean H1 heading.
function failureKeyToKorean(dir, memMap) {
  const map = {};
  let files = [];
  try {
    files = readdirSync(join(dir, "_failures"));
  } catch {
    return map;
  }
  for (const f of files.sort()) {
    if (!f.endsWith(".md") || f.startsWith("_")) continue;
    let txt = "";
    try {
      txt = readFileSync(join(dir, "_failures", f), "utf8");
    } catch {
      continue;
    }
    const fm = txt.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) continue;
    const key = (fm[1].match(/^recurrence_key:\s*(.+)$/m) || [])[1];
    if (!key) continue;
    const k = key.trim();
    if (map[k]) continue; // first (oldest) occurrence wins — stable across rebuilds
    const rule = (fm[1].match(/^rule:\s*(.+)$/m) || [])[1];
    let ko = rule && memMap[rule.trim()] ? memMap[rule.trim()] : "";
    if (!ko) {
      const h1 = (txt.match(/^#\s+(.+)$/m) || [])[1];
      if (h1) ko = h1.trim();
    }
    if (ko) map[k] = ko;
  }
  return map;
}

// Per-occurrence metadata (signal + date) for failure OCCURRENCE nodes (…@<file-stem>) so the graph
// can show WHEN each incident happened and WHETHER it was a real failure (self_detected) or one the
// write-guard blocked (guard_denied). Read straight from each ledger file.
function failureFileMeta(dir) {
  const map = {};
  let files = [];
  try {
    files = readdirSync(join(dir, "_failures"));
  } catch {
    return map;
  }
  for (const f of files) {
    if (!f.endsWith(".md") || f.startsWith("_")) continue;
    const stem = f.replace(/\.md$/, "");
    let txt = "";
    try {
      txt = readFileSync(join(dir, "_failures", f), "utf8");
    } catch {
      continue;
    }
    const fm = txt.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    const block = fm ? fm[1] : "";
    const signal = ((block.match(/^signal:\s*(.+)$/m) || [])[1] || "").trim();
    let date = ((block.match(/^created:\s*(.+)$/m) || [])[1] || "").trim();
    const fnDate = stem.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!date && fnDate) date = fnDate[1] + "-" + fnDate[2] + "-" + fnDate[3];
    map[stem] = { signal: signal, date: date };
  }
  return map;
}

const memKo = memorySlugToKorean(dataDir);
const failKo = failureKeyToKorean(dataDir, memKo);
const failMeta = failureFileMeta(dataDir);
for (const o of objects) {
  if (o.id && o.id.indexOf("problem:failure:") === 0 && o.id.indexOf("@") > 0) {
    const meta = failMeta[o.id.split("@")[1]];
    if (meta) { o.signal = meta.signal; o.date = meta.date; }
  }
  if (!o.label || !isEnglishSlug(o.label)) continue;
  if (memKo[o.label]) o.label = memKo[o.label];
  else if (failKo[o.label]) o.label = failKo[o.label];
}

// LOCAL time (not UTC) — the viewer is read by a person in their own timezone, so a
// `toISOString()` UTC stamp read ~9h off ("어제 오후"처럼 보임). Format local Y-M-D H:M.
const _ts = new Date();
const _p2 = (n) => String(n).padStart(2, "0");
const stamp =
  _ts.getFullYear() + "-" + _p2(_ts.getMonth() + 1) + "-" + _p2(_ts.getDate()) + " " + _p2(_ts.getHours()) + ":" + _p2(_ts.getMinutes());
// 라벨엔 대화 마이닝에서 온 임의 텍스트가 들어올 수 있다 — "</script>"나 U+2028/2029가
// <script> 블록을 깨고 나가지 못하게 이스케이프 (same-origin 대시보드에 서빙되므로).
const data = JSON.stringify({ objects, relations, stamp })
  .replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

// renderer JS: NO backticks / no ${} inside (so it survives the outer template literal).
const RENDER = readFileSync(new URL('./render-webgpu.js', import.meta.url), 'utf8');
// 파고들기 로직은 2D 와 공용 (drilldown.js) — 한쪽만 고치는 실수를 구조적으로 막는다.
const DRILL = readFileSync(new URL('./drilldown.js', import.meta.url), 'utf8');

// ── structural smoke-check (defense for failure `shipped-without-end-to-end-activation-check`,
// 2026-06-24) ── WebGPU output can't be verified from Node, so a render edit that PARSES can still
// ship a blank screen (a stray brace once pushed the per-frame render call OUT of the animate loop →
// rendered once, then froze/blank, and node --check still passed). Assert the structure BEFORE writing
// and REFUSE to emit a broken file, so "looks fine to node" can never reach the browser as a blank page.
(function smokeCheckRender(src){
  const fail = (m) => { throw new Error("[gen-edgeflow-webgpu] render-webgpu.js " + m + " — refusing to write a blank-render file."); };
  const o = (src.match(/{/g) || []).length, c = (src.match(/}/g) || []).length;
  if (o !== c) fail("brace imbalance ({ " + o + " vs } " + c + ")");
  const a = src.indexOf("function animate(){");
  if (a < 0) fail("has no animate() loop");
  let depth = 0, end = -1;                                   // find animate()'s matching close brace
  for (let i = src.indexOf("{", a); i < src.length; i++) {
    const ch = src[i]; if (ch === "{") depth++; else if (ch === "}") { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) fail("animate() body never closes");
  const body = src.slice(a, end);
  if (!/renderer\.renderAsync\(|post\.renderAsync\(/.test(body)) fail("per-frame render call is OUTSIDE animate() (would render once then blank)");
  if (!/setAnimationLoop\(\s*animate\s*\)/.test(src)) fail("setAnimationLoop(animate) is missing (the loop never runs)");
})(RENDER);

const html =
  '<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1"><title>' + (SCHEMA_MODE ? '온톨로지 스키마 — WebGPU' : ONTOLOGY_MODE ? '온톨로지 그래프 — WebGPU' : 'ontos 그래프 — WebGPU 엣지 흐름') + '</title>' +
  "<style>" +
  "*{box-sizing:border-box}body{margin:0;font-family:'Segoe UI','Malgun Gothic','Apple SD Gothic Neo',system-ui,sans-serif;color:#e6e9ef;background:#0f1115;font-size:15px}" +
  // padding-left 64px: the dashboard's fixed hamburger button (outer wrapper page) floats over
  // this page's top-left — this page runs inside the wrapper's iframe, where menu.js bails out,
  // so its automatic header padding never applies here (2026-07-08 title-overlap fix).
  "header{padding:14px 18px 14px 64px;border-bottom:1px solid #2a2f3a;background:#171a21}" +
  "h1{font-size:19px;margin:0 0 4px}.meta{color:#9aa3b2;font-size:13px}" +
  "#bar{display:flex;flex-wrap:wrap;gap:8px 14px;align-items:center;padding:10px 18px;border-bottom:1px solid #2a2f3a;background:#171a21;font-size:14px}" +
  "#types{display:flex;flex-wrap:wrap;gap:6px 12px}#types label{display:inline-flex;align-items:center;gap:5px;cursor:pointer}" +
  ".dot{width:10px;height:10px;border-radius:50%;display:inline-block}" +
  "#q{padding:6px 11px;border:1px solid #2a2f3a;border-radius:6px;background:#1e222b;color:#e6e9ef;font:inherit;min-width:210px}" +
  "#wrap{position:relative;height:calc(100vh - 152px);min-height:420px;background:#0f1115;border-bottom:1px solid #2a2f3a}" +
  "#g{width:100%;height:100%;display:block;cursor:grab}" +
  "#info{position:absolute;top:10px;left:10px;background:rgba(23,26,33,.97);border:1px solid #2a2f3a;border-radius:8px;padding:9px 11px;font-size:13px;max-width:340px;display:none;box-shadow:0 2px 10px rgba(0,0,0,.45)}" +
  "#info code,li code,#detail code{font-size:12px;color:#9aa3b2;background:#1e222b;padding:1px 4px;border-radius:4px;word-break:break-all}" +
  "#qcount{color:#9aa3b2;font-size:13px}" +
  "#detail{position:absolute;top:10px;right:10px;width:330px;max-height:calc(100% - 20px);overflow:auto;background:rgba(23,26,33,.98);border:1px solid #2a2f3a;border-radius:10px;padding:11px 13px;font-size:13px;display:none;box-shadow:0 6px 18px rgba(0,0,0,.5)}" +
  "#detail .dh{display:flex;justify-content:space-between;align-items:flex-start;gap:8px;font-size:14px;line-height:1.4}" +
  "#detail #dclose{border:none;background:#1e222b;color:#e6e9ef;border-radius:6px;cursor:pointer;padding:2px 8px;font-size:13px;flex:none}" +
  "#detail .dmeta{color:#9aa3b2;margin:4px 0 8px;display:flex;align-items:center;gap:5px;flex-wrap:wrap}" +
  "#detail .dsec{font-weight:600;color:#cbd5e1;margin:9px 0 3px}" +
  "#detail .dlist{list-style:none;margin:0;padding:0}" +
  "#detail .dlist li{padding:5px 6px;border-radius:6px;cursor:pointer;display:flex;gap:5px;align-items:baseline;flex-wrap:wrap}" +
  "#detail .dlist li:hover{background:#23262e}" +
  "#detail .rel{color:#9aa3b2;font-size:12px;background:#1e222b;padding:0 5px;border-radius:4px}#detail .lbl{flex:1;min-width:0}" +
  "#fit{padding:6px 11px;border:1px solid #2a2f3a;border-radius:6px;background:#1e222b;color:#e6e9ef;font:inherit;cursor:pointer}#fit:hover{background:#283041}" +
  "#viewMode{margin-left:auto;display:inline-flex;align-items:center;gap:6px;color:#9aa3b2;white-space:nowrap}#viewMode select{padding:6px 9px;border:1px solid #2a2f3a;border-radius:6px;background:#1e222b;color:#e6e9ef;font:inherit;cursor:pointer}#viewMode select:hover{border-color:#7aa2f7}" +
  "#legend{position:absolute;right:10px;bottom:10px;background:rgba(23,26,33,.95);border:1px solid #2a2f3a;border-radius:8px;font-size:12px;max-width:280px;box-shadow:0 2px 10px rgba(0,0,0,.4)}" +
  "#legend>summary{cursor:pointer;padding:7px 11px;color:#cbd5e1;font-weight:600;list-style:none}#legend>summary::-webkit-details-marker{display:none}" +
  "#legendBody{padding:0 11px 10px;color:#9aa3b2;line-height:1.7}#legendBody .lg{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:1px 0}" +
  "#legendBody .sw{width:16px;border-top:3px solid;display:inline-block}#legendBody .ring{width:10px;height:10px;border-radius:50%;border:2px solid;display:inline-block;box-sizing:border-box}" +
  "#legendBody hr{border:none;border-top:1px solid #2a2f3a;margin:7px 0}#legendBody .ttl{color:#cbd5e1;font-weight:600;margin:2px 0}" +
  "#isoWrap{position:fixed;left:0;right:0;bottom:0;z-index:30;font-size:14px}" +
  "#isoBar{background:#171a21;border-top:1px solid #2a2f3a;padding:11px 18px;cursor:pointer;color:#cbd5e1;font-weight:600;font-size:15px;display:flex;justify-content:space-between;align-items:center}#isoBar:hover{background:#1c2029}" +
  "#isoPanel{display:none;background:#0f1115;border-top:1px solid #2a2f3a;max-height:48vh;overflow:auto;padding:12px 18px}#isoWrap.open #isoPanel{display:block}" +
  "#isoCaret{transition:transform .15s;display:inline-block}#isoWrap.open #isoCaret{transform:rotate(180deg)}" +
  "#iso{max-width:1000px;font-size:14px}#iso details{margin:4px 0}#iso summary{cursor:pointer;display:flex;align-items:center;gap:6px}" +
  "#iso ul{margin:6px 0 10px 18px;padding:0;columns:2;font-size:14px}#iso li{margin:2px 0;break-inside:avoid;list-style:disc}" +
  "</style><script type=\"importmap\">{\"imports\":{\"three\":\"https://unpkg.com/three@0.184.0/build/three.webgpu.js\",\"three/webgpu\":\"https://unpkg.com/three@0.184.0/build/three.webgpu.js\",\"three/tsl\":\"https://unpkg.com/three@0.184.0/build/three.tsl.js\",\"three/addons/\":\"https://unpkg.com/three@0.184.0/examples/jsm/\"}}</script></head><body>" +
  "<header><h1>" + (SCHEMA_MODE ? "온톨로지 스키마 — 유형과 허용 관계 (3D)" : ONTOLOGY_MODE ? "온톨로지 그래프 — WebGPU (규칙을 통과한 관계만)" : "ontos 지식 그래프 — WebGPU 엣지 흐름 (시제품)") + "</h1><div class=meta id=counts></div></header>" +
  '<script>var ONT=' + (ONTOLOGY_MODE?'true':'false') + ',SCHEMA=' + (SCHEMA_MODE?'true':'false') +
    ',SELFN=' + SCHEMA_SELF_COUNT + ';</scr'+'ipt><div id="bar"><div id="types"></div><input id="q" placeholder="라벨 검색 — 일치 강조 · Enter=첫 일치로 이동"> <span id="qcount"></span><button id="fit" title="전체를 화면에 맞춤">⊙ 중앙 정렬</button><label id="viewMode">보기 <select><option value="3d" selected>3D · WebGPU</option><option value="2d">2D · Canvas</option></select></label></div>' +
  '<div id="wrap"><canvas id="g"></canvas><div id="info"></div><div id="detail"></div>' +
  '<details id="legend" open><summary>범례 · 조작</summary><div id="legendBody"></div></details></div>' +
  '<div id="isoWrap"><div id="isoPanel"><div id="iso"></div></div><div id="isoBar"><span id="isoSum">외딴 노드 (연결선 없음)</span><span id="isoCaret">▲</span></div></div>' +
  "<script>window.__ONTOS__=" +
  data +
  ";document.getElementById('counts').textContent=" +
  '"객체 "+window.__ONTOS__.objects.length+"개 · 관계 "+window.__ONTOS__.relations.length+"개 · 색인 "+window.__ONTOS__.stamp' +
  '+((typeof SCHEMA!=="undefined"&&SCHEMA)?" · 읽는 법: 유형 → 관계 → 유형":" (오프라인 단독 실행)");' +
  "if(new URLSearchParams(location.search).get('embed')==='1'){var _vml=document.getElementById('viewMode');if(_vml)_vml.style.display='none';}var _vm=document.querySelector('#viewMode select');if(_vm)_vm.addEventListener('change',function(e){location.href=(ONT?'/ontology':'/graph')+'?v='+e.target.value;});" +
  "</script><script>" +
  DRILL +
  "</script><script type=\"module\">" +
  RENDER +
  "</script></body></html>";

writeFileSync(out, html, "utf8");
console.log("wrote " + out + " — " + objects.length + " objects, " + relations.length + " relations");
