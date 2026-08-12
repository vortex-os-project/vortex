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
const out = process.argv[3] || "ontos-graph.html";

const db = new Database(join(dataDir, "_indexes", "ontos.sqlite"), { readonly: true });
const objects = db.prepare("SELECT id, type, COALESCE(subtype,'') AS subtype, label FROM objects").all();
const relations = db
  .prepare("SELECT rel, source_id AS source, target_id AS target, COALESCE(confidence,0) AS confidence FROM relations")
  .all();
db.close();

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
const RENDER = String.raw`
(function () {
  var D = window.__ONTOS__;
  var TYPE_COLOR = { problem:"#ef4444", decision:"#4f46e5", rule:"#0d9488", action:"#fbbf24", component:"#9333ea", person:"#64748b" };
  var color = function (t) { return TYPE_COLOR[t] || "#64748b"; };
  // Korean labels for the fixed type/relation vocabulary (the node labels themselves come from the records).
  var TYPE_KO = { problem:"문제", decision:"결정", rule:"규칙", action:"조치", component:"구성요소", person:"인물" };
  var REL_KO = { "recurs-as":"재발", "covered-by":"방어", "causes":"유발", "supersedes":"대체", "affects":"영향", "depends-on":"의존", "resolved-by":"해결", "contradicts":"상충", "applies":"적용", "builds-on":"기반", "relates-to":"관련" };
  // Edge colour per relation type — so the kind of a link is readable at a glance, not just "connected".
  // recurs-as is the densest + least interesting, kept near-invisible; the decision-cross-refs get distinct hues.
  var REL_COLOR = { "builds-on":"#818cf8", "applies":"#2dd4bf", "supersedes":"#f59e0b", "contradicts":"#ef4444", "relates-to":"#94a3b8", "covered-by":"#22c55e", "resolved-by":"#22c55e", "causes":"#fb923c", "affects":"#a78bfa", "depends-on":"#a78bfa", "recurs-as":"#3f3f46" };
  var typeKo = function (t) { return TYPE_KO[t] || t; };
  var relKo = function (r) { return REL_KO[r] || r; };
  function hexA(h, a){ var n=parseInt(h.slice(1),16); return "rgba("+((n>>16)&255)+","+((n>>8)&255)+","+(n&255)+","+a+")"; }
  // Korean for the failure-occurrence signal (why the incident was recorded).
  var SIGNAL_KO = { self_detected:"자체 발견(실제 발생)", guard_denied:"가드 차단(방어됨)", user_pushback:"사용자 지적", tool_error:"도구 오류", test_failure:"테스트 실패", cross_check_miss:"교차검증 누락" };
  var signalKo = function (s) { return SIGNAL_KO[s] || s; };

  var nodes = {}, order = [];
  D.objects.forEach(function (o) {
    // A failure exists as a CLASS (problem:failure:<key>, no "@") + per-incident OCCURRENCE
    // (…@<file>). Both share the same human label, so mark the class with ⟳ (반복 클래스). Occurrence
    // nodes get a [MM-DD] date prefix (so the first/earliest is identifiable) and carry their signal
    // (self_detected vs guard_denied) for the ring colour + hover text below.
    var isFailClass = o.id.indexOf("problem:failure:") === 0 && o.id.indexOf("@") < 0;
    var isFailOcc = o.id.indexOf("problem:failure:") === 0 && o.id.indexOf("@") > 0;
    var base = o.label || o.id;
    var datePfx = (isFailOcc && o.date) ? "["+String(o.date).slice(5)+"] " : "";
    var disp = (isFailClass?"⟳ ":"") + datePfx + base;
    nodes[o.id] = { id:o.id, type:o.type, label:base, disp:disp, signal:(o.signal||""), isOcc:isFailOcc, deg:0, x:0, y:0, vx:0, vy:0 };
    order.push(o.id);
  });
  var edges = [];
  D.relations.forEach(function (r) {
    var a = nodes[r.source], b = nodes[r.target];
    if (!a || !b) return;
    a.deg++; b.deg++; edges.push({ s:a, t:b, rel:r.rel });
  });
  var connected = order.map(function (id){return nodes[id];}).filter(function (n){return n.deg>0;});
  var isolated  = order.map(function (id){return nodes[id];}).filter(function (n){return n.deg===0;});

  // Initial node positions are set by startIntro() (defined below) at boot, so the same code can REPLAY
  // the opening in any preset style from the toolbar.

  var canvas = document.getElementById("g"), ctx = canvas.getContext("2d");
  var W=0,H=0, DPR = window.devicePixelRatio||1;
  function resize(){ W = canvas.clientWidth; H = canvas.clientHeight; canvas.width=W*DPR; canvas.height=H*DPR; ctx.setTransform(DPR,0,0,DPR,0,0); }
  window.addEventListener("resize", resize);

  var view = { x:0, y:0, k:1 };   // pan/zoom (world center at 0,0)
  var hover = null, dragNode = null, panning = false, last = null, selected = null, downAt = null;
  var typeOn = {}; Object.keys(TYPE_COLOR).forEach(function(t){typeOn[t]=true;});
  var query = "", matchIds = {}, matchList = [];

  function visible(n){ return typeOn[n.type] !== false; }

  // force step
  var alpha = 1;
  // intro reveal state (a dramatic "gather" on open); introGrav boosts the pull-to-center early on,
  // introSwirl adds a tangential force for the vortex preset. introMode selects the opening style.
  var intro = true, introStart = null, introMs = 2200, introP = 0, introGrav = 1, introMode = "implode", introSwirl = 0;
  var morph = false, morphT0 = 0, morphMs = 950; // post-vortex: tween nodes from the spiral to the settled targets
  function easeOutBack(x){ var c1=1.70158, c3=c1+1; return 1 + c3*Math.pow(x-1,3) + c1*Math.pow(x-1,2); }
  function step() {
    if (alpha > 0.02) alpha *= 0.985;
    var k = alpha;
    for (var i=0;i<connected.length;i++){
      var a = connected[i];
      for (var j=i+1;j<connected.length;j++){
        var b = connected[j];
        var dx=a.x-b.x, dy=a.y-b.y, d2=dx*dx+dy*dy+0.01, d=Math.sqrt(d2);
        var rep = 1400 / d2 * k * 30;
        var fx = dx/d*rep, fy = dy/d*rep;
        a.vx+=fx; a.vy+=fy; b.vx-=fx; b.vy-=fy;
      }
      a.vx += (-a.x)*0.011*k*introGrav; a.vy += (-a.y)*0.011*k*introGrav; // gravity to center (intro boosts it for a fast implosion)
      if (introSwirl){ a.vx += -a.y*introSwirl*k; a.vy += a.x*introSwirl*k; } // vortex preset: tangential force → swirl inward
    }
    edges.forEach(function(e){
      var dx=e.t.x-e.s.x, dy=e.t.y-e.s.y, d=Math.sqrt(dx*dx+dy*dy)+0.01;
      var f = (d-90)*0.02*k;
      var fx=dx/d*f, fy=dy/d*f;
      e.s.vx+=fx; e.s.vy+=fy; e.t.vx-=fx; e.t.vy-=fy;
    });
    connected.forEach(function(n){ if(n===dragNode) return; n.x+=n.vx*0.5; n.y+=n.vy*0.5; n.vx*=0.82; n.vy*=0.82; });
  }

  function radius(n){ return 4 + Math.min(10, n.deg*1.3); }
  function w2s(x,y){ return { x:(x*view.k)+view.x+W/2, y:(y*view.k)+view.y+H/2 }; }
  function s2w(x,y){ return { x:(x-view.x-W/2)/view.k, y:(y-view.y-H/2)/view.k }; }

  function draw() {
    // intro progress (wall-clock) first — needed by both the motion and the glow/edge reveal
    if (intro){
      var _now = (window.performance&&performance.now)?performance.now():Date.now();
      if (introStart==null) introStart = _now;
      introP = Math.min(1, (_now - introStart)/introMs);
    }
    if (intro && introMode==="vortex"){
      // SCRIPTED spiral: rotate the whole 2-arm spiral rigidly (arms keep their shape) and wind it gently
      // inward. Decoupled from the force sim — which would scramble the arms — so the galaxy reads clearly.
      var spin = introP*1.5*Math.PI*2;                   // ~1.5 turns (direction chosen by eye — this way reads better)
      var shrink = 1 - 0.15*introP;                      // keep the spiral grand — only a slight inward draw, no shrinking-away
      for (var si=0; si<connected.length; si++){ var sn=connected[si];
        var aa = sn.armA + spin, rr = sn.armR*shrink;
        sn.x = Math.cos(aa)*rr; sn.y = Math.sin(aa)*rr; sn.vx=0; sn.vy=0;
      }
      // end the spiral by MORPHING straight to the pre-computed settled layout — fast and clean, with no
      // slow messy relaxation and no burst (the previous low-alpha hand-off took ages to round out).
      if (introP>=1){
        intro=false; introGrav=1; introSwirl=0; morph=true;
        morphT0 = (window.performance&&performance.now)?performance.now():Date.now();
        for (var mi0=0; mi0<connected.length; mi0++){ connected[mi0].mx0=connected[mi0].x; connected[mi0].my0=connected[mi0].y; }
        tweenView(computeFit(function(n){return n.tx;}, function(n){return n.ty;}), morphMs); // frame the settled targets
      }
    } else if (morph){
      // tween every node from its spiral spot straight to its settled target (easeOutCubic) → quick, round landing
      var _mn=(window.performance&&performance.now)?performance.now():Date.now();
      var mp=Math.min(1,(_mn-morphT0)/morphMs), me=1-Math.pow(1-mp,3);
      for (var mi=0; mi<connected.length; mi++){ var mnode=connected[mi];
        mnode.x=mnode.mx0+(mnode.tx-mnode.mx0)*me; mnode.y=mnode.my0+(mnode.ty-mnode.my0)*me; mnode.vx=mnode.vy=0;
      }
      if (mp>=1){
        // very end: don't dead-stop. Nudge slightly apart, then let the strong (matched) gravity gather it
        // back in a soft "몽글몽글" settle that rests on its own — a gentle organic finish, just a touch.
        morph=false;
        var ccx=0, ccy=0; for (var ci=0; ci<connected.length; ci++){ ccx+=connected[ci].x; ccy+=connected[ci].y; }
        ccx/=Math.max(1,connected.length); ccy/=Math.max(1,connected.length);
        for (var ei=0; ei<connected.length; ei++){ var en=connected[ei]; en.x=ccx+(en.x-ccx)*1.05; en.y=ccy+(en.y-ccy)*1.05; en.vx=en.vy=0; }
        introGrav=3; alpha=0.3; // introGrav matches the target's equilibrium → gathers back to the SAME round shape, no re-spread
      }
    } else {
      if (intro){ introGrav = 1 + (1-introP)*(1-introP)*2.6; introSwirl = 0; if (alpha<0.45) alpha=0.45; } // force-based modes (implode/cascade/…)
      step();
      if (intro && introP>=1){ intro=false; introGrav=1; introSwirl=0; tweenView(computeFit(), 850); }
    }
    ctx.clearRect(0,0,W,H);
    var focus = selected || hover;            // clicked node pins focus; else hover
    var nbr = {};
    if (focus){ nbr[focus.id]=1; edges.forEach(function(e){ if(e.s===focus)nbr[e.t.id]=1; if(e.t===focus)nbr[e.s.id]=1; }); }
    var searching = query.length>0;
    // apply a running view tween (intro→frame, or any programmatic ease); user input cancels it (handlers below)
    if (viewTween){
      if (panning || dragNode){ viewTween=null; }
      else {
        var _vn=(window.performance&&performance.now)?performance.now():Date.now();
        var vp=Math.min(1,(_vn-viewTween.t0)/viewTween.ms), ve=1-Math.pow(1-vp,3);
        view.x=viewTween.from.x+(viewTween.to.x-viewTween.from.x)*ve;
        view.y=viewTween.from.y+(viewTween.to.y-viewTween.from.y)*ve;
        view.k=viewTween.from.k+(viewTween.to.k-viewTween.from.k)*ve;
        if(vp>=1) viewTween=null;
      }
    }
    var introEdge = intro ? Math.max(0, Math.min(1,(introP-0.4)/0.45)) : 1;
    // edges
    if (intro) ctx.globalAlpha = introEdge;
    edges.forEach(function(e){
      if(!visible(e.s)||!visible(e.t)) return;
      var p=w2s(e.s.x,e.s.y), q=w2s(e.t.x,e.t.y);
      var hot = focus && (e.s===focus||e.t===focus);
      if (hot) { ctx.strokeStyle="rgba(129,140,248,.9)"; ctx.lineWidth=2; }
      else if (e.rel==="recurs-as") { ctx.strokeStyle="rgba(255,255,255,.05)"; ctx.lineWidth=1; }
      else { ctx.strokeStyle=hexA(REL_COLOR[e.rel]||"#94a3b8", .42); ctx.lineWidth=1.2; }
      ctx.beginPath(); ctx.moveTo(p.x,p.y); ctx.lineTo(q.x,q.y); ctx.stroke();
    });
    ctx.globalAlpha = 1;
    // nodes
    connected.forEach(function(n){
      if(!visible(n)) return;
      var p=w2s(n.x,n.y), r=radius(n)*Math.max(.7,Math.min(1.6,view.k));
      var match = searching && !!matchIds[n.id];
      var dim = focus ? (nbr[n.id]?1:0.12) : (searching ? (match?1:0.1) : 1);
      // intro pop-in: staggered per-node fade + scale overshoot + a glow (bloom) that fades as it settles
      var ir = r, ia = 1, glow = 0;
      if (intro) {
        var lp = Math.max(0, Math.min(1, (introP - n.appear)/0.32));
        ia = lp; ir = r*easeOutBack(lp); glow = 17*(1-introP)*lp;
      }
      ctx.globalAlpha = dim*ia;
      if (glow>0){ ctx.shadowBlur=glow; ctx.shadowColor=color(n.type); }
      ctx.beginPath(); ctx.arc(p.x,p.y,Math.max(0.5,ir),0,Math.PI*2);
      ctx.fillStyle = color(n.type); ctx.fill();
      ctx.shadowBlur=0;
      if(n===selected){ ctx.lineWidth=3.5; ctx.strokeStyle="#e6e9ef"; ctx.stroke(); }
      else if(match){ ctx.lineWidth=3; ctx.strokeStyle="#f59e0b"; ctx.stroke(); }
      else if(n.isOcc && n.signal){ ctx.lineWidth=2; ctx.strokeStyle = (n.signal.indexOf("guard")===0) ? "#6ad19a" : "#facc15"; ctx.stroke(); } // 🟢 방어됨(guard) / 🟡 실제 발생
      ctx.globalAlpha = 1;
      // labels: focus + neighbors, high-degree, search match, or the selected node (held back until the intro settles)
      if ((!intro || introP>0.82) && (n===selected || (focus && nbr[n.id]) || (!focus && !searching && n.deg>=6) || match)){
        ctx.globalAlpha = dim;
        ctx.fillStyle="#e6e9ef"; ctx.font=(n===selected?"bold ":"")+"12.5px Segoe UI, Malgun Gothic, sans-serif";
        var t=n.disp.length>34? n.disp.slice(0,33)+"…": n.disp;
        ctx.fillText(t, p.x+r+3, p.y+4);
        ctx.globalAlpha=1;
      }
    });
    requestAnimationFrame(draw);
  }
  function focusNode(n){ if(!n) return; view.k=Math.max(view.k,1.5); view.x=-n.x*view.k; view.y=-n.y*view.k; }
  // Frame ALL visible connected nodes into the viewport — the "recenter / fit" action, so a layout
  // dragged off-screen (or just opening) snaps back to a readable whole-graph view in one click.
  // Compute (don't apply) the framing view: centre on the centroid and frame a ROBUST radius
  // (mean + 2sigma of distance-from-centroid), so a few far-flung stragglers don't force a zoom-out.
  function computeFit(ax, ay){
    ax = ax || function(n){return n.x;}; ay = ay || function(n){return n.y;};   // optional accessors → fit on targets
    var vis = connected.filter(visible);
    if(!vis.length){ return { x:0, y:0, k:1 }; }
    var cx=0, cy=0; vis.forEach(function(n){ cx+=ax(n); cy+=ay(n); }); cx/=vis.length; cy/=vis.length;
    var ds=vis.map(function(n){ var dx=ax(n)-cx, dy=ay(n)-cy; return Math.sqrt(dx*dx+dy*dy); });
    var mean=0; ds.forEach(function(d){ mean+=d; }); mean/=ds.length;
    var vsum=0; ds.forEach(function(d){ vsum+=(d-mean)*(d-mean); }); var std=Math.sqrt(vsum/ds.length);
    var R=Math.max(50, mean + 2*std);
    var k=Math.max(.2,Math.min(5, 0.92*Math.min(W,H)/(2*R)));
    return { x:-cx*k, y:-cy*k, k:k };
  }
  function fitToView(){ var f=computeFit(); view.x=f.x; view.y=f.y; view.k=f.k; viewTween=null; } // instant (button / middle-click)
  // Smoothly ease the view to a target over ms (easeOutCubic) — used so the intro flows INTO the framed
  // layout instead of snapping. Any user pan/zoom/drag cancels it (handled below).
  var viewTween = null;
  function tweenView(to, ms){
    viewTween = { t0:(window.performance&&performance.now)?performance.now():Date.now(), ms:ms,
                  from:{x:view.x,y:view.y,k:view.k}, to:to };
  }

  // (re)start the opening animation in a chosen preset — lets you A/B the intro styles live (▶ 다시 button).
  // All presets share the glow pop-in + edges-after-nodes + ease-into-frame; they differ in how nodes start.
  function startIntro(mode){
    introMode = mode || "implode";
    introMs = (introMode==="vortex") ? 2800 : 2200;   // swirl runs a touch longer than the others, but not too long
    var N = connected.length, maxDeg = 1;
    connected.forEach(function(n){ if(n.deg>maxDeg) maxDeg=n.deg; });
    connected.forEach(function(n,i){
      var a = (i/Math.max(1,N))*Math.PI*2 + (Math.random()-0.5)*0.7;
      n.vx = 0; n.vy = 0; n.appear = Math.random()*0.45;
      if (introMode==="supernova"){
        var r0 = Math.random()*60; n.x = Math.cos(a)*r0; n.y = Math.sin(a)*r0;       // start packed at center…
        var sp = 24 + Math.random()*16; n.vx = Math.cos(a)*sp; n.vy = Math.sin(a)*sp; // …burst outward, gravity recollects
        n.appear = Math.random()*0.22;
      } else if (introMode==="vortex"){
        // 2-arm spiral, placed on the arms and ROTATED parametrically during the intro (see draw) — decoupled
        // from the force sim, which would otherwise scramble the arms instantly. So the spiral reads crisply
        // like a galaxy. armA/armR are the node's fixed spot on its arm.
        var ARMS = 2, t = i/Math.max(1,N);
        var th = (i%ARMS)*Math.PI + t*1.8*Math.PI*2 + (Math.random()-0.5)*0.10;   // arm (π apart) · ~1.8 turns · slight width
        var r  = 120 + t*1300 + (Math.random()-0.5)*40;                            // centre→edge, slight radial width
        n.armA = th; n.armR = r; n.x = Math.cos(th)*r; n.y = Math.sin(th)*r; n.vx=0; n.vy=0;
        n.appear = t*0.18 + Math.random()*0.03;                                    // arms draw outward from the centre, fast
      } else {                                                                     // implode / cascade: wide ring
        var rr2 = 780 + Math.random()*700; n.x = Math.cos(a)*rr2; n.y = Math.sin(a)*rr2;
        if (introMode==="cascade"){ n.appear = (1 - n.deg/maxDeg)*0.6 + Math.random()*0.1; } // hubs first, then leaves
      }
    });
    intro = true; introStart = null; introP = 0; introGrav = 1; introSwirl = 0; alpha = 1; viewTween = null;
    view.x = 0; view.y = 0;
    if (introMode==="supernova") view.k = 0.95;
    else if (introMode==="vortex") view.k = Math.max(0.2, Math.min(0.9, 0.82*Math.min(W,H)/(2*1450))); // frame the WHOLE spiral
    else view.k = 0.82;
  }

  function nodeAt(sx,sy){
    for (var i=connected.length-1;i>=0;i--){ var n=connected[i]; if(!visible(n))continue;
      var p=w2s(n.x,n.y), r=radius(n)*Math.max(.7,Math.min(1.6,view.k))+3;
      if((p.x-sx)*(p.x-sx)+(p.y-sy)*(p.y-sy)<=r*r) return n; }
    return null;
  }
  // richer hover card (type · degree · signal · id · relation breakdown) shown NEAR the cursor.
  function hoverCard(n){
    var outs=0, ins=0, rels={};
    edges.forEach(function(e){ if(e.s===n){ outs++; rels[e.rel]=(rels[e.rel]||0)+1; } else if(e.t===n){ ins++; rels[e.rel]=(rels[e.rel]||0)+1; } });
    var h="<b>"+esc(n.disp)+"</b><br><span style='color:"+color(n.type)+"'>"+typeKo(n.type)+"</span> · 연결 "+n.deg+"개";
    if(n.signal) h+=" · "+esc(signalKo(n.signal));
    h+="<br><code>"+esc(n.id)+"</code>";
    h+="<div style='margin-top:5px;color:#cbd5e1'>나가는 관계 "+outs+" · 들어오는 관계 "+ins+"</div>";
    var keys=Object.keys(rels);
    if(keys.length){ h+="<div style='margin-top:3px;display:flex;flex-wrap:wrap;gap:4px 8px'>"; keys.forEach(function(r){ h+="<span style='color:"+(REL_COLOR[r]||"#94a3b8")+"'>"+esc(relKo(r))+" "+rels[r]+"</span>"; }); h+="</div>"; }
    return h;
  }
  canvas.addEventListener("mousemove", function(e){
    var sx=e.offsetX, sy=e.offsetY;
    if(dragNode){ if(downAt)downAt.moved=true; var w=s2w(sx,sy); dragNode.x=w.x; dragNode.y=w.y; dragNode.vx=dragNode.vy=0; alpha=Math.max(alpha,.3); return; }
    if(panning&&last){ if(downAt)downAt.moved=true; view.x+=sx-last.x; view.y+=sy-last.y; last={x:sx,y:sy}; return; }
    hover = nodeAt(sx,sy); canvas.style.cursor = hover?"pointer":"grab";
    var info=document.getElementById("info");
    if(hover && hover!==selected){
      info.style.display="block"; info.innerHTML=hoverCard(hover);
      var bw=info.offsetWidth, bh=info.offsetHeight, x=sx+16, y=sy+16;   // follow the cursor, flip at edges
      if(x+bw>W-8) x=sx-16-bw; if(y+bh>H-8) y=sy-16-bh;
      info.style.left=Math.max(4,x)+"px"; info.style.top=Math.max(4,y)+"px";
    } else info.style.display="none";
  });
  canvas.addEventListener("mousedown", function(e){
    if(e.button===1){ e.preventDefault(); fitToView(); return; } // middle (wheel) click = recenter / fit, like the 중앙 정렬 button (also blocks the browser autoscroll cursor)
    var n=nodeAt(e.offsetX,e.offsetY); downAt={x:e.offsetX,y:e.offsetY,node:n,moved:false}; if(n){dragNode=n;} else {panning=true; last={x:e.offsetX,y:e.offsetY};}
  });
  window.addEventListener("mouseup", function(){
    if(downAt && !downAt.moved){ // a click, not a drag/pan
      if(downAt.node){ selected=downAt.node; renderDetail(selected); }
      else { selected=null; renderDetail(null); }
    }
    dragNode=null; panning=false; last=null; downAt=null;
  });
  canvas.addEventListener("wheel", function(e){ e.preventDefault(); viewTween=null; var f=e.deltaY<0?1.1:0.9; view.k=Math.max(.2,Math.min(4,view.k*f)); }, {passive:false});

  function esc(s){ return String(s).replace(/[&<>]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;"}[c];}); }

  // controls
  var ctr=document.getElementById("types");
  Object.keys(TYPE_COLOR).forEach(function(t){
    var cnt=D.objects.filter(function(o){return o.type===t;}).length; if(!cnt) return;
    var id="t_"+t;
    var l=document.createElement("label");
    l.innerHTML="<input type=checkbox checked id="+id+"> <span class=dot style='background:"+TYPE_COLOR[t]+"'></span>"+typeKo(t)+" ("+cnt+")";
    ctr.appendChild(l);
    l.querySelector("input").addEventListener("change",function(e){ typeOn[t]=e.target.checked; renderIso(); });
  });
  // search: highlight + dim non-matches + count + Enter jumps to the first match
  var qEl=document.getElementById("q");
  function runQuery(){
    query=qEl.value.toLowerCase().trim();
    matchIds={}; matchList=[];
    if(query){ connected.forEach(function(n){ if(visible(n)&&n.label.toLowerCase().indexOf(query)>=0){ matchIds[n.id]=1; matchList.push(n); } }); }
    document.getElementById("qcount").textContent = query ? (matchList.length+"개 일치"+(matchList.length?" · Enter=이동":"")) : "";
  }
  qEl.addEventListener("input", runQuery);
  qEl.addEventListener("keydown", function(e){ if(e.key==="Enter" && matchList.length){ selected=matchList[0]; renderDetail(selected); } });

  // detail panel for a clicked node — its in/out relations, neighbors clickable to navigate
  function renderDetail(n){
    var box=document.getElementById("detail");
    if(!n){ box.style.display="none"; box.innerHTML=""; return; }
    var outs=[], ins=[];
    edges.forEach(function(e){ if(e.s===n) outs.push({rel:e.rel,o:e.t}); else if(e.t===n) ins.push({rel:e.rel,o:e.s}); });
    function row(r,arrow){ return "<li data-id='"+esc(r.o.id)+"' title='클릭=이동'><span class=rel>"+esc(relKo(r.rel))+"</span> "+arrow+" <span class=lbl style='color:"+color(r.o.type)+"'>"+esc(r.o.disp)+"</span></li>"; }
    var h="<div class=dh><b>"+esc(n.disp)+"</b><button id=dclose>✕</button></div>";
    h+="<div class=dmeta><span class=dot style='background:"+color(n.type)+"'></span>"+typeKo(n.type)+" · 연결 "+n.deg+"개"+(n.signal?" · "+esc(signalKo(n.signal)):"")+"<br><code>"+esc(n.id)+"</code></div>";
    if(outs.length) h+="<div class=dsec>나가는 관계 ("+outs.length+")</div><ul class=dlist>"+outs.map(function(r){return row(r,"→");}).join("")+"</ul>";
    if(ins.length) h+="<div class=dsec>들어오는 관계 ("+ins.length+")</div><ul class=dlist>"+ins.map(function(r){return row(r,"←");}).join("")+"</ul>";
    if(!outs.length&&!ins.length) h+="<div class=dmeta>연결된 관계 없음</div>";
    box.innerHTML=h; box.style.display="block";
    focusNode(n);
  }
  document.getElementById("detail").addEventListener("click", function(e){
    if(e.target && e.target.id==="dclose"){ selected=null; renderDetail(null); return; }
    var li=e.target.closest? e.target.closest("li[data-id]"):null;
    if(li){ var n=nodes[li.getAttribute("data-id")]; if(n){ selected=n; renderDetail(n); } }
  });

  // legend — relation-edge colours, failure-ring meaning, controls (built from the live vocab so it stays in sync)
  function buildLegend(){
    var body=document.getElementById("legendBody"); if(!body) return;
    var relOrder=["builds-on","applies","supersedes","contradicts","relates-to","covered-by","causes"];
    var h="<div class=ttl>관계(선)</div>";
    relOrder.forEach(function(r){ h+="<div class=lg><span class=sw style='border-color:"+REL_COLOR[r]+"'></span>"+relKo(r)+"</div>"; });
    h+="<div class=lg><span class=sw style='border-color:#3f3f46'></span>재발 (흐리게)</div>";
    h+="<hr><div class=ttl>실패 노드 테두리</div>";
    h+="<div class=lg><span class=ring style='border-color:#6ad19a'></span>방어됨(가드 차단)</div>";
    h+="<div class=lg><span class=ring style='border-color:#facc15'></span>실제 발생</div>";
    h+="<hr><div class=ttl>조작</div><div>클릭=자세히 · 드래그=이동 · 휠=확대/축소 · 빈 곳=선택 해제</div>";
    body.innerHTML=h;
  }

  // isolated list
  function renderIso(){
    var box=document.getElementById("iso");
    var byType={};
    isolated.filter(visible).forEach(function(n){ (byType[n.type]=byType[n.type]||[]).push(n); });
    var isoSum=document.getElementById("isoSum");
    if(isoSum) isoSum.textContent="외딴 노드 (연결선 없음) — "+isolated.filter(visible).length+"개";
    var h="";
    Object.keys(byType).sort().forEach(function(t){
      var arr=byType[t].sort(function(a,b){return a.label<b.label?-1:1;});
      h+="<details><summary><span class=dot style='background:"+color(t)+"'></span>"+typeKo(t)+" — 외딴 "+arr.length+"개</summary><ul>";
      arr.forEach(function(n){ h+="<li>"+esc(n.disp)+" <code>"+esc(n.id)+"</code></li>"; });
      h+="</ul></details>";
    });
    box.innerHTML = h || "<p style='color:#6b7280'>외딴 노드 없음</p>";
  }

  // recenter / fit button
  var fitBtn=document.getElementById("fit");
  if(fitBtn) fitBtn.addEventListener("click", function(){ fitToView(); });
  // isolated-nodes drawer: a fixed bottom bar that slides its panel UP over the graph on click
  // (so expanding never grows the page / adds a scroll — it overlays, then collapses back down).
  var isoBar=document.getElementById("isoBar"), isoWrap=document.getElementById("isoWrap");
  if(isoBar&&isoWrap) isoBar.addEventListener("click", function(){ isoWrap.classList.toggle("open"); });

  resize(); renderIso(); buildLegend();
  // Pre-compute a SETTLED layout (force equilibrium) once and store it as each node's morph target (tx,ty),
  // so the vortex intro can resolve straight into the final round graph quickly instead of slowly relaxing.
  connected.forEach(function(n,i){ var a=(i/Math.max(1,connected.length))*Math.PI*2; n.x=Math.cos(a)*300; n.y=Math.sin(a)*300; n.vx=n.vy=0; });
  introGrav=3; introSwirl=0; alpha=1;          // strong center gravity → a COMPACT, round target cluster (not a loose spread)
  for (var _pw=0; _pw<420; _pw++) step();
  introGrav=1;
  // clamp the settled layout into a tidy disk so the morph never flings weakly-connected stragglers far
  // out (rounder finish, no fragments shooting off-screen).
  (function(){
    var cx=0, cy=0; connected.forEach(function(n){ cx+=n.x; cy+=n.y; }); cx/=Math.max(1,connected.length); cy/=Math.max(1,connected.length);
    var ds=connected.map(function(n){ var dx=n.x-cx, dy=n.y-cy; return Math.sqrt(dx*dx+dy*dy); });
    var mean=0; ds.forEach(function(d){ mean+=d; }); mean/=Math.max(1,ds.length);
    var vsum=0; ds.forEach(function(d){ vsum+=(d-mean)*(d-mean); }); var std=Math.sqrt(vsum/Math.max(1,ds.length));
    var Rmax=mean + 1.3*std;
    connected.forEach(function(n){ var dx=n.x-cx, dy=n.y-cy, d=Math.sqrt(dx*dx+dy*dy);
      if (d>Rmax && d>0){ var s=Rmax/d; n.x=cx+dx*s; n.y=cy+dy*s; } });
  })();
  connected.forEach(function(n){ n.tx=n.x; n.ty=n.y; });
  // OPEN with the vortex intro: a 2-arm spiral winds in (scripted), then morphs into the settled round graph.
  startIntro("vortex");
  requestAnimationFrame(draw);
})();
`;

const html =
  '<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1"><title>ontos 그래프</title>' +
  "<style>" +
  "*{box-sizing:border-box}body{margin:0;font-family:'Segoe UI','Malgun Gothic','Apple SD Gothic Neo',system-ui,sans-serif;color:#e6e9ef;background:#0f1115;font-size:15px}" +
  // padding-left 64px: clear the dashboard wrapper's fixed hamburger button (see gen-edgeflow-webgpu).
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
  "</style></head><body>" +
  "<header><h1>ontos 지식 그래프</h1><div class=meta id=counts></div></header>" +
  '<div id="bar"><div id="types"></div><input id="q" placeholder="라벨 검색 — 일치 강조 · Enter=첫 일치로 이동"> <span id="qcount"></span><button id="fit" title="전체를 화면에 맞춤">⊙ 중앙 정렬</button><label id="viewMode">보기 <select><option value="3d">3D · WebGPU</option><option value="2d" selected>2D · Canvas</option></select></label></div>' +
  '<div id="wrap"><canvas id="g"></canvas><div id="info"></div><div id="detail"></div>' +
  '<details id="legend" open><summary>범례 · 조작</summary><div id="legendBody"></div></details></div>' +
  '<div id="isoWrap"><div id="isoPanel"><div id="iso"></div></div><div id="isoBar"><span id="isoSum">외딴 노드 (연결선 없음)</span><span id="isoCaret">▲</span></div></div>' +
  "<script>window.__ONTOS__=" +
  data +
  ";document.getElementById('counts').textContent=" +
  '"객체 "+window.__ONTOS__.objects.length+"개 · 관계 "+window.__ONTOS__.relations.length+"개 · 색인 "+window.__ONTOS__.stamp+" (오프라인 단독 실행)";' +
  "if(new URLSearchParams(location.search).get('embed')==='1'){var _vml=document.getElementById('viewMode');if(_vml)_vml.style.display='none';}var _vm=document.querySelector('#viewMode select');if(_vm)_vm.addEventListener('change',function(e){location.href='/graph?v='+e.target.value;});" +
  "</script><script>" +
  RENDER +
  "</script></body></html>";

writeFileSync(out, html, "utf8");
console.log("wrote " + out + " — " + objects.length + " objects, " + relations.length + " relations");
