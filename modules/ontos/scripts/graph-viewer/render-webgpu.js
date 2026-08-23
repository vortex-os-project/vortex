// ontos 그래프 — WebGPU + TSL 렌더러 (galaxy 노드 입자 + bloom + 엣지 흐름 입자).
// gen-edgeflow-webgpu.mjs 가 이 파일을 단독 HTML의 <script type="module"> 안에 끼워 넣는다.
// three.webgpu / three.tsl 는 CDN(ESM, import map)에서 불러오므로 "볼 때"는 인터넷 +
// WebGPU 지원 브라우저(Chrome / Edge 최신판)가 필요하다.
import * as THREE from "three/webgpu";
import { float, vec3, vec4, uv, uniform, pass } from "three/tsl";
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DRenderer, CSS2DObject } from "three/addons/renderers/CSS2DRenderer.js";

(async function () {
  var D = window.__ONTOS__;
  var TYPE_COLOR = { problem:"#ef4444", decision:"#4f46e5", rule:"#0d9488", action:"#fbbf24", component:"#9333ea", person:"#64748b" };
  var color = function (t) { return TYPE_COLOR[t] || "#64748b"; };
  var TYPE_KO = { problem:"문제", decision:"결정", rule:"규칙", action:"조치", component:"구성요소", person:"인물" };
  var REL_KO = { "recurs-as":"재발", "covered-by":"방어", "causes":"유발", "supersedes":"대체", "affects":"영향", "depends-on":"의존", "resolved-by":"해결", "contradicts":"상충", "applies":"적용", "builds-on":"기반", "relates-to":"관련", "sibling-of":"형제", "enforced-by":"집행", "documented-in":"문서화" };
  var REL_COLOR = { "builds-on":"#818cf8", "applies":"#2dd4bf", "supersedes":"#f59e0b", "contradicts":"#ef4444", "relates-to":"#94a3b8", "covered-by":"#22c55e", "resolved-by":"#22c55e", "causes":"#fb923c", "affects":"#a78bfa", "depends-on":"#a78bfa", "recurs-as":"#3f3f46" };
  var typeKo = function (t) { return TYPE_KO[t] || t; };
  var relKo = function (r) { return REL_KO[r] || r; };
  var SIGNAL_KO = { self_detected:"자체 발견(실제 발생)", guard_denied:"가드 차단(방어됨)", user_pushback:"사용자 지적", tool_error:"도구 오류", test_failure:"테스트 실패", cross_check_miss:"교차검증 누락" };
  var signalKo = function (s) { return SIGNAL_KO[s] || s; };
  function esc(s){ return String(s).replace(/[&<>]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;"}[c];}); }

  // ---- nodes / edges (same model as the other variants) ----
  // Recency: a node's date comes from o.date (failure occurrences) or the YYYY-MM-DD[_HHMM] in
  // its id. rf = 1 today -> 0 at RECENT_DAYS old; fresh24 = exact-ish "last 24 hours" when the
  // id carries HHMM, else date-only nodes use local midnight.
  var NOW = Date.now(), RECENT_DAYS = 10;
  function eventTimeOf(o){
    var s = String((o && o.id) || "");
    var tm = s.match(/(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})/);
    if(tm) return new Date(+tm[1], +tm[2]-1, +tm[3], +tm[4], +tm[5]).getTime();
    var ds = o.date || "";
    var dm = String(ds).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if(dm) return new Date(+dm[1], +dm[2]-1, +dm[3]).getTime();
    if(!ds){ var im=s.match(/(\d{4})-(\d{2})-(\d{2})/); if(im) return new Date(+im[1], +im[2]-1, +im[3]).getTime(); }
    var t = Date.parse(ds);
    return isNaN(t) ? 0 : t;
  }
  function recencyOf(o){
    var t=eventTimeOf(o); if(!t) return 0;
    return Math.max(0, Math.min(1, 1-((NOW-t)/86400000)/RECENT_DAYS));
  }
  function fresh24Of(o){
    var t=eventTimeOf(o); if(!t) return false;
    var age = NOW - t;
    return age >= 0 && age <= 86400000;
  }
  var nodes = {}, order = [];
  D.objects.forEach(function (o) {
    var isFailClass = o.id.indexOf("problem:failure:") === 0 && o.id.indexOf("@") < 0;
    var isFailOcc = o.id.indexOf("problem:failure:") === 0 && o.id.indexOf("@") > 0;
    var base = o.label || o.id;
    var datePfx = (isFailOcc && o.date) ? "["+String(o.date).slice(5)+"] " : "";
    var disp = (isFailClass?"⟳ ":"") + datePfx + base;
    nodes[o.id] = { id:o.id, type:o.type, label:base, disp:disp, signal:(o.signal||""), isOcc:isFailOcc,
                    fresh24:fresh24Of(o),
                    rf:recencyOf(o), pulse:Math.random()*6.283, deg:0, x:0, y:0, z:0, vx:0, vy:0, vz:0 };
    order.push(o.id);
  });
  var edges = [];
  D.relations.forEach(function (r) {
    var a = nodes[r.source], b = nodes[r.target];
    if (!a || !b) return;
    a.deg++; b.deg++; edges.push({ s:a, t:b, rel:r.rel });
  });
  var connected = order.map(function (id){return nodes[id];}).filter(function (n){return (typeof SCHEMA !== "undefined" && SCHEMA) || n.deg>0;});
  // 실제로 그려지는(스프라이트가 만들어지는) 노드에만 표식을 둔다.
  connected.forEach(function(n){ n.drawn = true; });
  // 스키마 모드에서는 관계 없는 유형도 캔버스에 그린다 — 2D 뷰어와 같은 규칙.
  var SCHEMA_ALL = (typeof SCHEMA !== "undefined") && !!SCHEMA;
  var isolated  = SCHEMA_ALL ? [] : order.map(function (id){return nodes[id];}).filter(function (n){return n.deg===0;});
  function radius(n){ return 4 + Math.min(10, n.deg*1.3); }
  var typeOn = {}; Object.keys(TYPE_COLOR).forEach(function(t){typeOn[t]=true;});
  // ?types= 로 넘어온 유형만 켠다 (2D 와 같은 공용 함수).
  if (window.OntosDrill) OntosDrill.applyTypeFilter(typeOn);
  var query = "", matchIds = {}, matchList = [];
  function visibleType(n){ return typeOn[n.type] !== false; }
  function connectedCount(t){ return connected.filter(function(n){return n.type===t;}).length; }
  function totalCount(t){ return D.objects.filter(function(o){return o.type===t;}).length; }
  function isolatedCount(t){ return isolated.filter(function(n){return n.type===t;}).length; }
  function typeCountText(t){
    var connectedN = connectedCount(t), totalN = totalCount(t);
    return connectedN === totalN ? String(totalN) : (connectedN + "/" + totalN);
  }

  // ---- 3D force layout: settle once into clumps (identical to the WebGL variant) ----
  var LR = 1;
  (function settle(){
    connected.forEach(function(n){
      var u=Math.random()*2-1, th=Math.random()*Math.PI*2, rr=140+Math.random()*70, s=Math.sqrt(1-u*u);
      n.x=rr*s*Math.cos(th); n.y=rr*s*Math.sin(th); n.z=rr*u; n.vx=n.vy=n.vz=0;
    });
    var a=1;
    for (var it=0; it<300; it++){
      a*=0.99; var k=Math.max(0.05,a);
      for (var i=0;i<connected.length;i++){ var p=connected[i];
        for (var j=i+1;j<connected.length;j++){ var q=connected[j];
          var dx=p.x-q.x, dy=p.y-q.y, dz=p.z-q.z, d2=dx*dx+dy*dy+dz*dz+0.01, d=Math.sqrt(d2);
          var rep=1700/d2*k*30, fx=dx/d*rep, fy=dy/d*rep, fz=dz/d*rep;
          p.vx+=fx; p.vy+=fy; p.vz+=fz; q.vx-=fx; q.vy-=fy; q.vz-=fz; }
        p.vx+=(-p.x)*0.015*k; p.vy+=(-p.y)*0.015*k; p.vz+=(-p.z)*0.015*k;
      }
      edges.forEach(function(e){
        var dx=e.t.x-e.s.x, dy=e.t.y-e.s.y, dz=e.t.z-e.s.z, d=Math.sqrt(dx*dx+dy*dy+dz*dz)+0.01;
        var f=(d-75)*0.02*k, fx=dx/d*f, fy=dy/d*f, fz=dz/d*f;
        e.s.vx+=fx; e.s.vy+=fy; e.s.vz+=fz; e.t.vx-=fx; e.t.vy-=fy; e.t.vz-=fz; });
      connected.forEach(function(n){ n.x+=n.vx*0.5; n.y+=n.vy*0.5; n.z+=n.vz*0.5; n.vx*=0.82; n.vy*=0.82; n.vz*=0.82; });
    }
    var cx=0,cyy=0,cz=0; connected.forEach(function(n){ cx+=n.x; cyy+=n.y; cz+=n.z; });
    var N=Math.max(1,connected.length); cx/=N; cyy/=N; cz/=N;
    var maxR=1; connected.forEach(function(n){ n.x-=cx; n.y-=cyy; n.z-=cz;
      var d=Math.sqrt(n.x*n.x+n.y*n.y+n.z*n.z); if(d>maxR)maxR=d; });
    LR=maxR;
  })();

  // 레이아웃이 작을수록 노드도 작게 — 개요에서의 화면 점유율을 그래프 크기와 무관하게 맞춘다.
  var LAYOUT_REF = 1100;                               // 실측 기준(지식 그래프 LR ≈ 1151)
  var LAYOUT_K = Math.min(1, LR / LAYOUT_REF);

  // ---- opening VORTEX (like the 2D viewer): store each node's settled spot as its target, then lay
  // the nodes out on a near-flat 2-arm spiral. animate() winds the spiral in, then morphs to the 3D cloud. ----
  var introActive = true, introT0 = null, introPhase = "spiral", INTRO_MS = 1000, MORPH_MS = 480;
  // ?focus= 로 들어왔으면 도입 애니메이션을 건너뛴다 (2D 와 같은 방식).
  if (window.OntosDrill && OntosDrill.hasFocus()) { INTRO_MS = 1; MORPH_MS = 1; }
  (function setupVortex(){
    var N=connected.length, ARMS=2;
    connected.forEach(function(n,i){
      n.tx=n.x; n.ty=n.y; n.tz=n.z;                                  // settled target
      var t=i/Math.max(1,N);
      var th=(i%ARMS)*Math.PI + t*1.8*Math.PI*2 + (Math.random()-0.5)*0.12; // 2 arms, ~1.8 turns
      var r =LR*0.12 + t*LR*1.25 + (Math.random()-0.5)*LR*0.05;
      n.armA=th; n.armR=r;
      n.x=Math.cos(th)*r; n.y=Math.sin(th)*r;
      n.z=(0.5 - t)*LR*1.6 + (Math.random()-0.5)*LR*0.15;  // 3D FUNNEL: centre toward camera, rim away → tornado, not a flat disk
    });
  })();

  // ---- WebGPU guard: a clear message instead of a blank canvas on an unsupported browser ----
  var wrap = document.getElementById("wrap");
  if (!navigator.gpu) {
    wrap.innerHTML = "<div style='display:flex;align-items:center;justify-content:center;height:100%;color:#cbd5e1;text-align:center;padding:30px;font-size:16px;line-height:1.6'>" +
      "이 브라우저는 <b style='color:#fff'>&nbsp;WebGPU&nbsp;</b>를 지원하지 않습니다.<br>Chrome 또는 Edge 최신판으로 열어주세요.<br>" +
      "<span style='color:#6b7280'>(2D / WebGL 판은 같은 폴더의 ontos-graph-edgeflow.html / ontos-graph-three.html 을 보세요.)</span></div>";
    return;
  }

  var W = wrap.clientWidth, H = wrap.clientHeight;
  var scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0b0d12);
  var camera = new THREE.PerspectiveCamera(55, W/H, 1, 20000);
  camera.position.set(0, LR*0.85, LR*2.0);   // slightly elevated 3/4 view → the 3D funnel reads during the vortex intro
  var renderer = new THREE.WebGPURenderer({ antialias:true });
  // Compress highlights so overlapping additive glow (values > 1) doesn't blow out / haze on an HDR
  // display (it looked fine on SDR but washed out on a 4K-HDR monitor). Neutral preserves hue.
  renderer.toneMapping = THREE.NeutralToneMapping || THREE.ACESFilmicToneMapping;
  renderer.setPixelRatio(window.devicePixelRatio||1);
  renderer.setSize(W, H);
  renderer.domElement.style.cssText = "width:100%;height:100%;display:block;cursor:grab";
  var gEl = document.getElementById("g"); if(gEl) gEl.style.display="none";
  wrap.insertBefore(renderer.domElement, wrap.firstChild);
  try { await renderer.init(); }
  catch (e) {
    wrap.innerHTML = "<div style='display:flex;align-items:center;justify-content:center;height:100%;color:#f87171;padding:30px;text-align:center'>WebGPU 초기화 실패: " + esc(e&&e.message||e) + "</div>";
    return;
  }

  var controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true; controls.dampingFactor = 0.08;
  controls.enablePan = true; controls.screenSpacePanning = true; controls.panSpeed = 0.9; controls.rotateSpeed = 0.8;  // right-drag = pan (move), left-drag = rotate
  controls.autoRotate = true; controls.autoRotateSpeed = 0.25;
  controls.minDistance = LR*0.35; controls.maxDistance = LR*6;
  // After a manual drag, don't snap back to full spin — pause while dragging, then RAMP the
  // autorotate speed back up from 0 (ease-in) so it gently re-accelerates (feels less abrupt).
  var ROT_TARGET = 0.25, rotRamp = null, rotDir = 1, dragAz0 = 0;
  controls.addEventListener("start", function(){ rotRamp = null; controls.autoRotateSpeed = 0; dragAz0 = controls.getAzimuthalAngle(); });
  controls.addEventListener("end", function(){
    var dlt = controls.getAzimuthalAngle() - dragAz0;          // which way did the user spin it?
    while(dlt>Math.PI) dlt-=2*Math.PI; while(dlt<-Math.PI) dlt+=2*Math.PI;
    if(Math.abs(dlt)>0.012) rotDir = (dlt>0 ? -1 : 1);         // keep auto-spinning that same way
    if(controls.autoRotate) rotRamp = { t0: nowMs(), ms: 1700 };
  });
  controls.autoRotate = false;                                 // off until the opening vortex finishes

  // ---- TSL glow node material: a soft round additive glow whose alpha falls off from the
  // sprite centre (no texture). `dim` is a per-material uniform so a node can be dimmed/lit. ----
  function glowMaterial(hex){
    var c = new THREE.Color(hex);
    var dim = uniform(1.0), boost = uniform(1.0);          // dim = focus fade; boost = recency brightness
    var m = new THREE.SpriteNodeMaterial({ transparent:true, depthWrite:false, depthTest:false, blending:THREE.AdditiveBlending });
    var d = uv().sub(0.5).length();                       // 0 at centre → ~0.707 at corner
    // nebula look: a DENSE bright core (steep) + a faint WIDE halo (shallow) that fades gradually out.
    var core = float(1.0).sub(d.mul(2.0)).max(0.0).pow(2.6);
    var halo = float(1.0).sub(d.mul(2.0)).max(0.0).pow(0.85).mul(0.3);
    var a = core.add(halo);
    m.colorNode = vec4(vec3(c.r, c.g, c.b), a.mul(dim).mul(boost));
    m._dim = dim; m._boost = boost;
    return m;
  }

  function randUnit(){ var u=Math.random()*2-1, th=Math.random()*Math.PI*2, s=Math.sqrt(1-u*u); return new THREE.Vector3(s*Math.cos(th), s*Math.sin(th), u); }
  // node sprites — each gets its own glow material so it can be dimmed independently (171 mats: fine).
  // Failure-occurrence signal (2D viewer's ring) becomes a MOTION cue: 🟢 defended = green "electrons"
  // orbiting the node like a nucleus; 🟡 occurred = short yellow lightning crackling at the node.
  var sprites = [], defendedNodes = [], sparkNodes = [];
  connected.forEach(function(n){
    var mat = glowMaterial(color(n.type));
    var sp = new THREE.Sprite(mat);
    sp.position.set(n.x, n.y, n.z);
    // 레이아웃 계수: 노드 크기는 절대 월드 단위인데 카메라 거리는 LR 에 비례하므로,
    // 작은 그래프에서는 노드가 화면을 과하게 덮는다(측정 5.1배). LR >= LAYOUT_REF 면 1.0 이라
    // 큰 그래프는 그대로 유지된다.
    n.baseScale = (radius(n)*2.4 + 9) * (1 + (n.rf||0)*0.3) * (n.fresh24 ? 1.08 : 1) * LAYOUT_K;   // fresh-24h nodes are visible, not huge
    sp.scale.set(n.baseScale, n.baseScale, 1);
    sp.userData.node = n; n.sprite = sp;
    scene.add(sp); sprites.push(sp);
    if(n.fresh24){
      var hm = glowMaterial("#fef08a");
      var halo = new THREE.Sprite(hm);
      halo.position.set(n.x, n.y, n.z);
      halo.scale.set(n.baseScale*1.14, n.baseScale*1.14, 1);
      halo.userData.node = n; n.freshHalo = halo;
      scene.add(halo);
      if(hm._boost) hm._boost.value = 1.8;
    }
    if(n.isOcc && n.signal){
      if(n.signal.indexOf("guard")===0){                      // 🟢 defended → 3 electrons orbiting w/ comet trails
        n.electrons = [];
        for(var ei=0; ei<3; ei++){
          var n1=randUnit(), n2=randUnit(), v=new THREE.Vector3().crossVectors(n1,n2).normalize();
          var trail=[];
          for(var ti=0; ti<4; ti++){ var es=new THREE.Sprite(glowMaterial("#6ad19a")); es.visible=false; scene.add(es); trail.push(es); }
          n.electrons.push({ trail:trail, u:n1, v:v, phase:Math.random()*6.283, speed:10+Math.random()*6 });   // fast → electronic, not a crawling tadpole
        }
        defendedNodes.push(n);
      } else {                                                 // 🟡 occurred → lightning (sprite-based: lines didn't render in WebGPU)
        n.bolts=[];
        for(var bi=0; bi<2; bi++){
          var seg=[];
          for(var si=0; si<6; si++){ var bspr=new THREE.Sprite(glowMaterial("#ffe680")); bspr.visible=false; scene.add(bspr); seg.push(bspr); }   // 6 tightly-packed dots → a thin jagged streak
          n.bolts.push({ sprites:seg, phase:Math.random() });
        }
        sparkNodes.push(n);
      }
    }
  });
  function hideSignalEffects(n){
    if(n.electrons){
      for(var k=0;k<n.electrons.length;k++){
        var e=n.electrons[k];
        for(var L=0;L<e.trail.length;L++) e.trail[L].visible=false;
      }
    }
    if(n.bolts){
      for(var b=0;b<n.bolts.length;b++){
        var bolt=n.bolts[b];
        for(var s=0;s<bolt.sprites.length;s++) bolt.sprites[s].visible=false;
      }
    }
  }
  function updateSignals(t){
    for(var i=0;i<defendedNodes.length;i++){ var n=defendedNodes[i];
      if(!visibleType(n) || !n.sprite.visible){ hideSignalEffects(n); continue; }
      var dd=camera.position.distanceTo(n.sprite.position); if(dd<1)dd=1;
      var r=capWorld(n.baseScale, dd)*0.95, esz=capWorld(7, dd);
      for(var k=0;k<n.electrons.length;k++){ var e=n.electrons[k];
        for(var L=0;L<e.trail.length;L++){ var th=t*e.speed+e.phase - L*0.16, cx=Math.cos(th), sy=Math.sin(th), s=e.trail[L];
          s.visible=true;
          s.position.set(n.x+r*(cx*e.u.x+sy*e.v.x), n.y+r*(cx*e.u.y+sy*e.v.y), n.z+r*(cx*e.u.z+sy*e.v.z));
          var sc=esz*(1-L*0.2); s.scale.set(sc,sc,1);          // trailing ghosts shrink → comet tail
        }
      }
    }
    // lightning — short yellow jagged sprites that flicker at occurred nodes ("빠지직"). Sprites,
    // because dynamically-updated line geometry did not render under WebGPU.
    for(var j=0;j<sparkNodes.length;j++){ var m=sparkNodes[j];
      if(!visibleType(m) || !m.sprite.visible){ hideSignalEffects(m); continue; }
      var ddm=camera.position.distanceTo(m.sprite.position); if(ddm<1)ddm=1;
      var ws=capWorld(m.baseScale, ddm), bsz=capWorld(2.2, ddm);   // small dots
      for(var b=0;b<m.bolts.length;b++){ var bolt=m.bolts[b];
        var active=((t*2.4 + bolt.phase) % 1) < 0.26;          // brief flashes → crackle
        if(active){
          var d=randUnit(), rv=randUnit();                     // d = bolt direction, p = a perpendicular for the zig-zag
          var ppx=d.y*rv.z-d.z*rv.y, ppy=d.z*rv.x-d.x*rv.z, ppz=d.x*rv.y-d.y*rv.x, pl=Math.sqrt(ppx*ppx+ppy*ppy+ppz*ppz)||1; ppx/=pl; ppy/=pl; ppz/=pl;
          var outR=ws*0.6, inR=ws*0.22, amp=ws*0.085;          // VERY short, hugging the node tightly
          for(var s=0;s<6;s++){ var f=s/5, rr=outR+(inR-outR)*f, sgn=(s%2)?1:-1, a=amp*Math.sin(f*Math.PI), sp6=bolt.sprites[s];
            sp6.visible=true;
            sp6.position.set(m.x+d.x*rr+ppx*sgn*a, m.y+d.y*rr+ppy*sgn*a, m.z+d.z*rr+ppz*sgn*a);
            sp6.scale.set(bsz,bsz,1);
          }
        } else { for(var s2=0;s2<6;s2++) bolt.sprites[s2].visible=false; }
      }
    }
  }

  // ---- CSS2D labels: crisp HTML text over the canvas (in-scene 3D text would blur under bloom).
  // One label per node, attached to its sprite so it follows; shown only for focus + neighbors /
  // high-degree / search match / selected (like the 2D viewer) so it never turns into a wall of text. ----
  var labelRenderer = new CSS2DRenderer();
  labelRenderer.setSize(W, H);
  labelRenderer.domElement.style.cssText = "position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;overflow:hidden;z-index:2";
  wrap.appendChild(labelRenderer.domElement);
  // the info/detail panels must sit ABOVE the node-label layer, else a node's label bleeds over the card
  var _infoEl=document.getElementById("info"); if(_infoEl) _infoEl.style.zIndex="40";
  var _detailEl=document.getElementById("detail"); if(_detailEl) _detailEl.style.zIndex="40";
  // fighter-HUD "lock-on" box on the SELECTED node — 4 glowing cyan corner brackets that follow it.
  var lock = document.createElement("div");
  lock.style.cssText = "position:absolute;pointer-events:none;display:none;z-index:36;box-sizing:border-box";
  lock.innerHTML = "<span></span><span></span><span></span><span></span>";
  (function(){ var cs=lock.querySelectorAll("span"), base="position:absolute;width:13px;height:13px;border:2px solid #2ff0e6;box-shadow:0 0 7px #2ff0e6,inset 0 0 4px #2ff0e6;";
    cs[0].style.cssText=base+"left:-1px;top:-1px;border-right:none;border-bottom:none";
    cs[1].style.cssText=base+"right:-1px;top:-1px;border-left:none;border-bottom:none";
    cs[2].style.cssText=base+"left:-1px;bottom:-1px;border-right:none;border-top:none";
    cs[3].style.cssText=base+"right:-1px;bottom:-1px;border-left:none;border-top:none";
  })();
  wrap.appendChild(lock);
  function updateLock(){
    if(!selected){ lock.style.display="none"; return; }
    // 스프라이트는 연결선이 있는 노드에만 만든다. ?focus= 로 고립 노드를 지목해 열면
    // selected.sprite 가 없어 여기서 예외가 나고, 애니메이트 루프가 죽어 화면이 얼어붙는다
    // (2026-08-24 실측). 상세 패널은 정상이므로 조준 표시만 생략한다.
    if(!selected.sprite){ lock.style.display="none"; return; }
    var v=new THREE.Vector3(selected.x,selected.y,selected.z).project(camera);
    if(v.z>1){ lock.style.display="none"; return; }
    var sx=(v.x*0.5+0.5)*W, sy=(-v.y*0.5+0.5)*H;
    var dd=camera.position.distanceTo(selected.sprite.position)||1, ws=capWorld(selected.baseScale,dd);
    var apx=ws*(H*0.5)/0.5206/dd, sz=Math.max(30, apx*1.8+24);   // node apparent size + margin
    lock.style.display="block"; lock.style.left=(sx-sz/2)+"px"; lock.style.top=(sy-sz/2)+"px"; lock.style.width=sz+"px"; lock.style.height=sz+"px";
  }
  connected.forEach(function(n){
    var div = document.createElement("div");
    div.textContent = (n.fresh24 ? "✦ " : "") + (n.disp.length>34 ? n.disp.slice(0,33)+"…" : n.disp);
    div.style.cssText = "color:"+(n.fresh24?"#fef08a":"#e6e9ef")+";font:"+(n.fresh24?"700 ":"")+"12.5px 'Segoe UI','Malgun Gothic',sans-serif;text-shadow:0 1px 2px #000,0 0 "+(n.fresh24?"12px #f59e0b":"6px #000")+";white-space:nowrap;transform:translate(10px,-1px);pointer-events:none";
    var obj = new CSS2DObject(div); obj.visible = false;
    n.sprite.add(obj); n.labelObj = obj;
  });
  // ── 간선 관계명 (초점 노드의 간선만) ─────────────────────────────────────
  // 스키마 모드는 관계가 노드라 라벨이 이미 있으므로 켜지 않는다.
  // 스키마 모드만 제외한다 — 거기서는 관계가 노드라 라벨이 이미 있다.
  // 지식 그래프(ONT=false)에서야말로 관계가 색으로만 구분되므로 이 라벨이 필요하다.
  // 2D 뷰어와 일치시킨다: 스키마에서는 모든 간선, 그 밖에는 초점 노드의 간선.
  // (스키마에서 껐더니 2D 는 보이고 3D 는 안 보여 같은 데이터의 두 화면이 어긋났다.)
  var EDGE_LABELS_ALL = (typeof SCHEMA !== "undefined") && !!SCHEMA;
  var edgeLabelPool = [];
  {
    for (var ep = 0; ep < 40; ep++) {
      var ed = document.createElement("div");
      ed.style.cssText = "color:#dbeeff;font:11px 'Segoe UI','Malgun Gothic',sans-serif;" +
        "text-shadow:0 1px 3px #000,0 0 5px #000;white-space:nowrap;pointer-events:none;" +
        "transform:translate(-50%,-50%)";
      var eh = new THREE.Object3D();
      var eo = new CSS2DObject(ed);
      eo.visible = false;
      eh.add(eo); scene.add(eh);
      edgeLabelPool.push({ holder: eh, obj: eo, div: ed });
    }
  }
  function updateEdgeLabels(){
    if (!edgeLabelPool.length) return;
    var f = selected || hover;
    var used = 0;
    if ((EDGE_LABELS_ALL || f) && !introActive) {
      for (var i = 0; i < edges.length && used < edgeLabelPool.length; i++) {
        var e = edges[i];
        if (!EDGE_LABELS_ALL && e.s !== f && e.t !== f) continue;
        if (!e.s.sprite.visible || !e.t.sprite.visible) continue;
        var sl = edgeLabelPool[used++];
        sl.holder.position.set((e.s.x + e.t.x) / 2, (e.s.y + e.t.y) / 2, (e.s.z + e.t.z) / 2);
        sl.div.textContent = e.rel + (REL_KO[e.rel] ? " \u00b7 " + REL_KO[e.rel] : "");
        sl.div.style.color = REL_COLOR[e.rel] || "#dbeeff";
        sl.obj.visible = true;
      }
    }
    for (var j = used; j < edgeLabelPool.length; j++) edgeLabelPool[j].obj.visible = false;
  }
  function updateLabels(){
    if(introActive){ for(var z=0;z<connected.length;z++){ if(connected[z].labelObj) connected[z].labelObj.visible=false; } return; }  // labels hidden during the vortex
    var searching = query.length>0, f = selected || hover;
    connected.forEach(function(n){
      if(!n.labelObj) return;
      // 스키마는 노드가 7개뿐이라 차수 기준(deg>=6)으로는 라벨이 하나도 뜨지 않는다 — 늘 그린다.
      var show = (n===f) || (f && isNbr(n)) || SCHEMA_ALL || (!f && !searching && (n.deg>=6 || n.fresh24)) || (searching && !!matchIds[n.id]);
      n.labelObj.visible = !!show && n.sprite.visible;
    });
  }

  // edges — faint additive lines (rebuilt on type-filter change)
  var LineMat = THREE.LineBasicNodeMaterial || THREE.LineBasicMaterial;
  var lineGeo = new THREE.BufferGeometry();
  var lineMat = new LineMat({ vertexColors:true, transparent:true, blending:THREE.AdditiveBlending, depthWrite:false });
  lineMat.opacity = 0.16;
  var lines = new THREE.LineSegments(lineGeo, lineMat); scene.add(lines);
  function rebuildEdges(){
    var pos=[], col=[];
    edges.forEach(function(e){
      if(!visibleType(e.s)||!visibleType(e.t)) return;
      // recurs-as (occurrence↔class) kept VERY faint rather than omitted, so the structure exists
      // ambiently and brightens on hover/click (like the 2D viewer); other relations keep their colour.
      var c=new THREE.Color(e.rel==="recurs-as" ? "#26262d" : (REL_COLOR[e.rel]||"#94a3b8"));
      pos.push(e.s.x,e.s.y,e.s.z, e.t.x,e.t.y,e.t.z);
      col.push(c.r,c.g,c.b, c.r,c.g,c.b);
    });
    lineGeo.setAttribute("position", new THREE.Float32BufferAttribute(pos,3));
    lineGeo.setAttribute("color", new THREE.Float32BufferAttribute(col,3));
    if(lineGeo.attributes.position) lineGeo.attributes.position.needsUpdate = true;
  }
  rebuildEdges();
  lines.visible = false;                                    // hidden during the opening vortex

  // focus edges — when a node is SELECTED, draw ALL its edges (incl. the normally-omitted recurs-as)
  // bright, so a failure occurrence linked only by recurs-as to its class is no longer shown isolated.
  var focusLines = new THREE.LineSegments(new THREE.BufferGeometry(), new LineMat({ vertexColors:true, transparent:true, blending:THREE.AdditiveBlending, depthWrite:false }));
  focusLines.frustumCulled=false; focusLines.visible=false; scene.add(focusLines);
  function showFocusEdges(n){
    if(!n || !visibleType(n)){ focusLines.visible=false; return; }
    var pos=[], col=[];
    edges.forEach(function(e){ if(e.s===n||e.t===n){
      if(!visibleType(e.s)||!visibleType(e.t)) return;
      var c=new THREE.Color(e.rel==="recurs-as" ? "#9aa3b2" : (REL_COLOR[e.rel]||"#94a3b8"));   // recurs-as is too dark → light gray so it shows
      pos.push(e.s.x,e.s.y,e.s.z, e.t.x,e.t.y,e.t.z); col.push(c.r,c.g,c.b, c.r,c.g,c.b);
    }});
    var g=focusLines.geometry;
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos,3));
    g.setAttribute("color", new THREE.Float32BufferAttribute(col,3));
    focusLines.visible = pos.length>0;
  }

  // ---- edge-flow particles: small additive glow sprites that ride source→target along each
  // edge, showing the DIRECTION of a relation. Positions are updated on the CPU each frame
  // (≈350 sprites — trivial); the fade (emit at source, absorb at target) is encoded in SCALE,
  // so they share a per-relation-colour material (additive: bigger = brighter). ----
  var flowMatCache = {};
  function flowMat(hex){ if(!flowMatCache[hex]) flowMatCache[hex]=glowMaterial(hex); return flowMatCache[hex]; }
  var flows = [];
  // Two sprites per edge: a PRIMARY (always streaming) + a SECONDARY shown ONLY when that edge is
  // focused → the focused subgraph gets ~2× the particles ("1.5배쯤 더"). When a node is selected,
  // non-focus primaries are hidden so the selected links stand out.
  edges.forEach(function(e){
    if(e.rel==="recurs-as") return;
    var hex = REL_COLOR[e.rel]||"#94a3b8";
    var ph = Math.random(), sp_ = 0.10+Math.random()*0.05;
    function mk(phOff, secondary){
      var s=new THREE.Sprite(flowMat(hex)); s.scale.set(6,6,1); s.visible=!secondary;
      s.userData.flow={ e:e, phase:(ph+phOff)%1, speed:sp_, secondary:secondary };
      scene.add(s); flows.push(s);
    }
    mk(0, false);          // PRIMARY — always streaming
    mk(1/3, true); mk(2/3, true);   // + two more, shown ONLY on focus (evenly spaced) → ~1.5× the focused density
  });

  // ---- bloom postprocessing (best-effort — a version/API mismatch must NOT blank the screen) ----
  var USE_BLOOM = true;                                     // subtle post glow; sprite emission remains even if bloom falls back
  var post = null;
  if (USE_BLOOM) try {
    post = new THREE.PostProcessing(renderer);
    var scenePass = pass(scene, camera);
    var sceneColor = scenePass.getTextureNode ? scenePass.getTextureNode() : scenePass;
    var bloomPass = bloom(sceneColor, 0.18, 0.18, 0.42);   // strength, radius, threshold
    post.outputNode = sceneColor.add(bloomPass);
  } catch (e) { post = null; if(window.console) console.warn("[edgeflow-webgpu] bloom off:", e&&e.message); }

  // ---- interaction: hover (info) + click (select → detail) via raycaster ----
  var ray = new THREE.Raycaster(), mouse = new THREE.Vector2();
  var hover=null, selected=null, downXY=null, moved=false, nbrIds={};
  function isNbr(n){ return !!nbrIds[n.id]; }
  // pick = nearest NODE within a screen-pixel tolerance of the cursor. Only node sprites are considered —
  // the orbiting electrons / flow particles / lightning are pure effects and can NEVER be selected. The
  // tolerance grows with the node's apparent size, so a node is easy to click even while electrons orbit it.
  function pick(ev){
    var r=renderer.domElement.getBoundingClientRect();
    var mx=ev.clientX-r.left, my=ev.clientY-r.top;
    var k=(r.height*0.5)/0.5206;                              // px per (world-units / distance) at this fov(55°)
    var best=null, bestD=Infinity, v=new THREE.Vector3();
    for(var i=0;i<sprites.length;i++){ var sp=sprites[i]; if(!sp.visible) continue; var n=sp.userData.node;
      v.set(n.x,n.y,n.z).project(camera);
      if(v.z>1) continue;                                     // behind the camera
      var sx=(v.x*0.5+0.5)*r.width, sy=(-v.y*0.5+0.5)*r.height;
      var dd=camera.position.distanceTo(sp.position)||1, ws=capWorld(n.baseScale, dd);
      var tol=Math.max(12, ws*k/dd*0.6 + 6);                  // ~node radius + a few px
      var dx=sx-mx, dy=sy-my, d=Math.sqrt(dx*dx+dy*dy);
      if(d<tol && d<bestD){ bestD=d; best=n; }
    }
    return best;
  }
  // the "focused" node is the SELECTED one if any, else the HOVERED one (2D: `selected || hover`).
  function applyHighlight(){
    var f = selected || hover;
    sprites.forEach(function(sp){
      var n=sp.userData.node;                              // size is handled per-frame by sizeNodes()
      var dim = f ? (isNbr(n)?1:0.05) : (query ? (matchIds[n.id]?1:0.1) : 1);
      if(sp.material && sp.material._dim) sp.material._dim.value = dim;
    });
    updateLabels();
  }
  // recompute the highlight (neighbours + dim + focus edges) for whatever is focused now — no camera move.
  function refreshHighlight(){
    var f = selected || hover;
    nbrIds = {};
    if(f){ nbrIds[f.id]=1; edges.forEach(function(e){ if(e.s===f)nbrIds[e.t.id]=1; if(e.t===f)nbrIds[e.s.id]=1; }); }
    showFocusEdges(f); applyHighlight();
  }
  function selectNode(n){
    selected=n; nbrIds={};
    if(n){
      nbrIds[n.id]=1; edges.forEach(function(e){ if(e.s===n)nbrIds[e.t.id]=1; if(e.t===n)nbrIds[e.s.id]=1; });
      controls.autoRotate=false;
      // FIT: bring the clicked node to centre and frame its neighbours (distance from its farthest neighbour).
      var np=new THREE.Vector3(n.x,n.y,n.z), maxd=30;
      connected.forEach(function(m){ if(m!==n && nbrIds[m.id]){ var dd=Math.sqrt((m.x-n.x)*(m.x-n.x)+(m.y-n.y)*(m.y-n.y)+(m.z-n.z)*(m.z-n.z)); if(dd>maxd)maxd=dd; } });
      var dist=Math.max(LR*0.3, Math.min(LR*2.2, maxd*2.4+25));
      var dir=camera.position.clone().sub(controls.target); if(dir.lengthSq()<1e-6) dir.set(0,0,1); dir.normalize();
      tweenCam(np, np.clone().add(dir.multiplyScalar(dist)), 650, false);
    } else {
      // ZOOM OUT IN PLACE + resume rotation (2026-07-08): keep the DIRECTION the user is
      // currently viewing from and only pull back to the overview distance. This used to fly
      // to the fixed intro angle (0, .85LR, 2LR), which read as a "reset snap" — the whole
      // graph visibly re-rotated into the start position the moment the background was clicked.
      var back=camera.position.clone().sub(controls.target);
      if(back.lengthSq()<1e-6) back.set(0, LR*0.85, LR*2.0);
      back.normalize().multiplyScalar(Math.hypot(LR*0.85, LR*2.0));   // same overview distance as the home view
      tweenCam(new THREE.Vector3(0,0,0), back, 650, true);
    }
    renderDetail(n); refreshHighlight();   // dim others + show its edges; camera move handled above (click only)
  }
  // richer hover card: type · degree · signal · recency · id · relation breakdown (out/in + by type)
  function hoverCard(n){
    var outs=0, ins=0, rels={};
    edges.forEach(function(e){ if(e.s===n){ outs++; rels[e.rel]=(rels[e.rel]||0)+1; } else if(e.t===n){ ins++; rels[e.rel]=(rels[e.rel]||0)+1; } });
    var h="<b>"+esc(n.disp)+"</b><br><span style='color:"+color(n.type)+"'>"+typeKo(n.type)+"</span> · 연결 "+n.deg+"개";
    if(n.signal) h+=" · "+esc(signalKo(n.signal));
    if(n.rf>0){ var days=Math.round((1-n.rf)*10); h+=" · <span style='color:#fde68a'>🌟 최근"+(days<=0?" (오늘)":" ("+days+"일 전)")+"</span>"; }
    h+="<br><code>"+esc(n.id)+"</code>";
    h+="<div style='margin-top:5px;color:#cbd5e1'>나가는 관계 "+outs+" · 들어오는 관계 "+ins+"</div>";
    var keys=Object.keys(rels);
    if(keys.length){ h+="<div style='margin-top:3px;display:flex;flex-wrap:wrap;gap:4px 8px'>"; keys.forEach(function(r){ h+="<span style='color:"+(REL_COLOR[r]||"#94a3b8")+"'>"+esc(relKo(r))+" "+rels[r]+"</span>"; }); h+="</div>"; }
    return h;
  }
  renderer.domElement.addEventListener("pointermove", function(ev){
    if(downXY){ var dx=ev.clientX-downXY.x, dy=ev.clientY-downXY.y; if(dx*dx+dy*dy>16) moved=true; return; }  // dragging → no hover churn
    var nh=pick(ev);
    if(nh!==hover){ hover=nh; refreshHighlight();              // hover dims others + reveals its edges (no camera move)
      if(hover){ controls.autoRotate=false; rotRamp=null; }    // pause the spin while hovering a node…
      else if(!selected && !introActive){ controls.autoRotate=true; controls.autoRotateSpeed=ROT_TARGET*rotDir; rotRamp=null; }   // …resume when the cursor leaves
    }
    renderer.domElement.style.cursor=hover?"pointer":"grab";
    var info=document.getElementById("info");
    if(hover && hover!==selected){
      info.style.display="block"; info.innerHTML=hoverCard(hover);
      var bw=info.offsetWidth, bh=info.offsetHeight;            // place the card NEAR the cursor, flipping at edges
      var x=ev.offsetX+16, y=ev.offsetY+16;
      if(x+bw > W-8) x=ev.offsetX-16-bw;
      if(y+bh > H-8) y=ev.offsetY-16-bh;
      info.style.left=Math.max(4,x)+"px"; info.style.top=Math.max(4,y)+"px";
    } else info.style.display="none";
  });
  renderer.domElement.addEventListener("pointerdown", function(ev){ if(ev.button===1) ev.preventDefault(); downXY={x:ev.clientX,y:ev.clientY,button:ev.button}; moved=false; });
  renderer.domElement.addEventListener("pointerup", function(ev){
    if(downXY && !moved){
      if(downXY.button===0){ var n=pick(ev); selectNode(n||null); }        // left-click = select (or deselect on empty)
      else if(downXY.button===1){ selectNode(null); }                       // middle (wheel) click = fit ALL nodes + centre
    }
    downXY=null;
  });

  // ---- animation loop ----
  var t0 = (window.performance&&performance.now)?performance.now():Date.now();
  function updateFlows(){
    if(introActive){ for(var z=0;z<flows.length;z++) flows[z].visible=false; return; }   // no streams during the vortex
    var t=(((window.performance&&performance.now)?performance.now():Date.now())-t0)/1000;
    for(var i=0;i<flows.length;i++){ var sp=flows[i], f=sp.userData.flow, e=f.e;
      if(!visibleType(e.s)||!visibleType(e.t)){ sp.visible=false; continue; }
      var hot = selected && (e.s===selected||e.t===selected);
      if(f.secondary){ if(!hot){ sp.visible=false; continue; } }        // extra particle only on focused edges
      else if(selected && !hot){ sp.visible=false; continue; }          // dim surroundings: hide non-focus streams
      sp.visible=true;
      var ph=(t*f.speed*(hot?1.55:1)+f.phase)%1;          // focused edges flow a bit faster
      sp.position.set(e.s.x+(e.t.x-e.s.x)*ph, e.s.y+(e.t.y-e.s.y)*ph, e.s.z+(e.t.z-e.s.z)*ph);
      var fd=camera.position.distanceTo(sp.position); if(fd<1)fd=1;     // same apparent-size cap as nodes
      var sc = capWorld(hot?10:6, fd) * (0.35 + 0.65*Math.sin(ph*Math.PI));   // size encodes emit→absorb fade
      sp.scale.set(sc,sc,1);
    }
  }
  // Node/particle APPARENT size control. Without this a sprite grows with zoom-in (perspective)
  // until it fills the screen as a hazy blob. capWorld clamps the world scale so the on-screen size
  // grows at most to ~2× the overview size and then HOLDS (further zoom-in no longer enlarges it).
  var D0 = LR*2.2;                                          // the overview camera distance
  function capWorld(baseScreen, dist){ return Math.min(baseScreen, 2*baseScreen*dist/D0); }
  function sizeNodes(){
    var tN=(((window.performance&&performance.now)?performance.now():Date.now()))/1000;
    for(var i=0;i<sprites.length;i++){ var sp=sprites[i];
      var n=sp.userData.node, dd=camera.position.distanceTo(sp.position); if(dd<1)dd=1;
      if(!sp.visible){ if(n.freshHalo) n.freshHalo.visible=false; continue; }
      var ws=capWorld(n.baseScale, dd), mul=(n===selected)?1.7:((query&&matchIds[n.id])?1.4:1);
      sp.scale.set(ws*mul, ws*mul, 1);
      if(n.freshHalo){
        var hp = 1 + 0.08*Math.sin(tN*2.4 + n.pulse);
        n.freshHalo.visible = sp.visible;
        n.freshHalo.position.set(n.x,n.y,n.z);
        n.freshHalo.scale.set(ws*mul*1.20*hp, ws*mul*1.20*hp, 1);
        if(n.freshHalo.material && n.freshHalo.material._dim) n.freshHalo.material._dim.value = sp.material && sp.material._dim ? sp.material._dim.value : 1;
      }
      // recency: fresh nodes glow brighter and gently pulse ("alive"); older ones hold at 1.
      if(sp.material && sp.material._boost){
        var rf=n.rf||0;
        sp.material._boost.value = n.fresh24 ? (1.26 + 0.14*Math.sin(tN*2.4 + n.pulse)) : (rf>0 ? (1 + rf*(0.55 + 0.45*Math.sin(tN*1.6 + n.pulse))) : 1);
      }
    }
  }

  // smooth camera move (easeOutCubic) to a target + position — used to FIT on a clicked node's
  // neighbourhood and to return to the whole-graph view. autoRotate is paused during the move and
  // resumed (resume=true) only when returning to the full view.
  var camTween = null;
  function nowMs(){ return (window.performance&&performance.now)?performance.now():Date.now(); }
  function tweenCam(toT, toP, ms, resume){
    camTween = { t0:nowMs(), ms:ms, resume:!!resume,
      fromT:controls.target.clone(), toT:toT, fromP:camera.position.clone(), toP:toP };
  }
  function animate(){
    if(introActive){
      if(introT0==null) introT0=nowMs();
      var el=nowMs()-introT0;
      if(introPhase==="spiral"){
        var ip=Math.min(1, el/INTRO_MS), spin=ip*0.8*Math.PI*2, shrink=1-0.12*ip;   // wind the spiral in
        for(var ii=0; ii<connected.length; ii++){ var n=connected[ii]; var aa=n.armA+spin, rr=n.armR*shrink; n.x=Math.cos(aa)*rr; n.y=Math.sin(aa)*rr; }
        if(ip>=1){ introPhase="morph"; introT0=nowMs(); for(var k=0;k<connected.length;k++){ var m=connected[k]; m.mx0=m.x; m.my0=m.y; m.mz0=m.z; }
          controls.autoRotate=true; controls.autoRotateSpeed=ROT_TARGET*rotDir; }   // hand the spin straight to autorotate — no stop-then-ramp
      } else {                                                                       // morph spiral → settled 3D
        var mp=Math.min(1, el/MORPH_MS), me=1-Math.pow(1-mp,3);
        for(var jj=0; jj<connected.length; jj++){ var c=connected[jj]; c.x=c.mx0+(c.tx-c.mx0)*me; c.y=c.my0+(c.ty-c.my0)*me; c.z=c.mz0+(c.tz-c.mz0)*me; }
        if(mp>=1){ introActive=false; rebuildEdges(); lines.visible=true; updateLabels();
          // 다른 화면에서 ?focus= 로 지목해 열었으면 그 노드를 고른다 (2D 와 같은 공용 함수).
          if (window.OntosDrill) OntosDrill.applyFocus(nodes, function(t){
            if (t.drawn) { selectNode(t); }
            else { selected = t; renderDetail(t); OntosDrill.noteNotDrawn(); }   // 그려지지 않는 대상은 확대하지 않는다
          });
        }   // rebuild lines at the SETTLED spots (they were built at the spiral); autorotate already running
      }
      for(var si=0; si<sprites.length; si++){ var s=sprites[si], sn=s.userData.node; s.position.set(sn.x,sn.y,sn.z); }
    }
    if(camTween){
      var tp=Math.min(1,(nowMs()-camTween.t0)/camTween.ms), ee=1-Math.pow(1-tp,3);
      controls.target.lerpVectors(camTween.fromT, camTween.toT, ee);
      camera.position.lerpVectors(camTween.fromP, camTween.toP, ee);
      if(tp>=1){ if(camTween.resume){ controls.autoRotate=true; controls.autoRotateSpeed=0; rotRamp={ t0:nowMs(), ms:1700 }; } camTween=null; }
    }
    if(rotRamp){ var rp=Math.min(1,(nowMs()-rotRamp.t0)/rotRamp.ms); controls.autoRotateSpeed=ROT_TARGET*rotDir*rp*rp; if(rp>=1){ controls.autoRotateSpeed=ROT_TARGET*rotDir; rotRamp=null; } }
    controls.update();
    updateFlows();
    sizeNodes();
    if(!introActive) updateSignals((((window.performance&&performance.now)?performance.now():Date.now()))/1000);   // electrons + lightning (hidden during the vortex)
    updateLock();
    updateEdgeLabels();
    if(labelRenderer) labelRenderer.render(scene, camera);
    if(post) post.renderAsync(); else renderer.renderAsync(scene, camera);
  }
  renderer.setAnimationLoop(animate);
  function onResize(){ W=wrap.clientWidth; H=wrap.clientHeight; camera.aspect=W/H; camera.updateProjectionMatrix(); renderer.setSize(W,H); if(labelRenderer) labelRenderer.setSize(W,H); if(post&&post.setSize) post.setSize(W,H); }
  window.addEventListener("resize", onResize);

  // ---- chrome wiring (types / search / detail / iso / legend) — same as the WebGL variant ----
  var ctr=document.getElementById("types");
  Object.keys(TYPE_COLOR).forEach(function(t){
    var cnt=totalCount(t); if(!cnt) return;
    var id="t_"+t, l=document.createElement("label");
    l.title="화면 "+connectedCount(t)+"개 · 외딴 "+isolatedCount(t)+"개 · 전체 "+cnt+"개";
    l.innerHTML="<input type=checkbox checked id="+id+"> <span class=dot style='background:"+TYPE_COLOR[t]+"'></span>"+typeKo(t)+" ("+typeCountText(t)+")";
    ctr.appendChild(l);
    l.querySelector("input").addEventListener("change",function(e){ typeOn[t]=e.target.checked;
      sprites.forEach(function(sp){ if(sp.userData.node.type===t){
        sp.visible=e.target.checked;
        if(sp.userData.node.freshHalo) sp.userData.node.freshHalo.visible=e.target.checked;
        if(!e.target.checked) hideSignalEffects(sp.userData.node);
      } });
      if(!e.target.checked){
        if(selected && selected.type===t){ selected=null; renderDetail(null); }
        if(hover && hover.type===t) hover=null;
      }
      rebuildEdges(); renderIso(); refreshHighlight(); });
  });
  var qEl=document.getElementById("q");
  function runQuery(){
    query=qEl.value.toLowerCase().trim(); matchIds={}; matchList=[];
    if(query){ connected.forEach(function(n){ if(visibleType(n)&&n.label.toLowerCase().indexOf(query)>=0){ matchIds[n.id]=1; matchList.push(n); } }); }
    document.getElementById("qcount").textContent = query ? (matchList.length+"개 일치"+(matchList.length?" · Enter=이동":"")) : "";
    applyHighlight();
  }
  qEl.addEventListener("input", runQuery);
  qEl.addEventListener("keydown", function(e){ if(e.key==="Enter" && matchList.length){ selectNode(matchList[0]); } });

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
    // 스키마 → 인스턴스 파고들기 (2D 와 같은 공용 로직)
    var drill = window.OntosDrill ? OntosDrill.key(n, (typeof SCHEMA !== "undefined" && SCHEMA)) : null;
    if (drill) h += OntosDrill.sectionHtml(drill, esc);
    box.innerHTML=h; box.style.display="block";
    if (drill) OntosDrill.load(drill, function(){ return selected===n; }, {esc:esc, color:color});
  }
  document.getElementById("detail").addEventListener("click", function(e){
    if(window.OntosDrill && OntosDrill.handleClick(e)) return;
    if(e.target && e.target.id==="dclose"){ selectNode(null); return; }
    var li=e.target.closest? e.target.closest("li[data-id]"):null;
    if(li){ var n=nodes[li.getAttribute("data-id")]; if(n){ selectNode(n); } }
  });

  function buildLegend(){
    var body=document.getElementById("legendBody"); if(!body) return;
    var relOrder=["builds-on","applies","supersedes","contradicts","relates-to","covered-by","causes"];
    var h="<div class=ttl>관계(선)</div>";
    relOrder.forEach(function(r){ h+="<div class=lg><span class=sw style='border-color:"+REL_COLOR[r]+"'></span>"+relKo(r)+"</div>"; });
    h+="<div class=lg style='margin-top:4px;color:#cbd5e1'>✨ 흐르는 빛 = 관계 방향 (출처 → 대상)</div>";
    h+="<div class=lg style='color:#fef08a'>✦ 금색 광륜·상시 라벨 = 최근 24시간 노드</div>";
    h+="<div class=lg style='color:#cbd5e1'>🌟 약한 맥동 = 최근 노드 (10일 내)</div>";
    h+="<hr><div class=ttl>실패 노드</div>";
    h+="<div class=lg><span class=dot style='background:#6ad19a'></span>방어됨 — 초록 전자 궤도</div>";
    h+="<div class=lg><span class=dot style='background:#facc15'></span>실제 발생 — 노란 번개</div>";
    h+="<hr><div class=ttl>조작</div><div>왼쪽 드래그=회전 · 우클릭 드래그=이동 · 휠=확대/축소 · 휠 클릭=전체 맞춤 · 클릭=자세히 · 빈 곳=전체 보기</div>";
    h+="<div style='color:#6b7280;margin-top:3px'>WebGPU + TSL · 보기에 인터넷 + Chrome/Edge 필요</div>";
    body.innerHTML=h;
  }
  function renderIso(){
    var box=document.getElementById("iso"), byType={};
    isolated.filter(visibleType).forEach(function(n){ (byType[n.type]=byType[n.type]||[]).push(n); });
    var isoSum=document.getElementById("isoSum");
    if(isoSum) isoSum.textContent="외딴 노드 (연결선 없음) — "+isolated.filter(visibleType).length+"개";
    var h="";
    Object.keys(byType).sort().forEach(function(t){
      var arr=byType[t].sort(function(a,b){return a.label<b.label?-1:1;});
      h+="<details><summary><span class=dot style='background:"+color(t)+"'></span>"+typeKo(t)+" — 외딴 "+arr.length+"개</summary><ul>";
      arr.forEach(function(n){ h+="<li>"+esc(n.disp)+" <code>"+esc(n.id)+"</code></li>"; });
      h+="</ul></details>";
    });
    box.innerHTML = h || "<p style='color:#6b7280'>외딴 노드 없음</p>";
  }

  var fitBtn=document.getElementById("fit");
  if(fitBtn) fitBtn.addEventListener("click", function(){ selectNode(null); });
  var isoBar=document.getElementById("isoBar"), isoWrap=document.getElementById("isoWrap");
  // 스키마 모드는 외딴 노드가 없으므로 빈 막대를 띄우지 않는다.
  if (SCHEMA_ALL && isoWrap) isoWrap.style.display = "none";
  if(isoBar&&isoWrap) isoBar.addEventListener("click", function(){ isoWrap.classList.toggle("open"); });

  buildLegend(); renderIso(); updateLabels();
})();
