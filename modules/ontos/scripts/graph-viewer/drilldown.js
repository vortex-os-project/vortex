// 스키마 → 인스턴스 파고들기 — 2D·3D 뷰어가 공유하는 클라이언트 로직.
//
// 왜 공통 파일인가: 표시 규칙을 두 렌더러에 각각 적어 두었더니 하루에 세 번, 한쪽만 고치는
// 실수가 났다(라벨 상시표시 2D만 → 간선 관계명 3D만 끔 → 파고들기 2D만). 합성 로직은 이미
// schema-graph.mjs 로 합쳤으므로, 화면 쪽 공통 동작도 한 곳에 둔다. 두 뷰어가 같은 파일을
// 심어 쓰면 한쪽만 다르게 만드는 것이 구조적으로 불가능해진다.
//
// 온톨로지(유형·규칙)와 지식 그래프(개별 사실)는 층이 다르므로 스키마 노드에는 개별 내용이
// 없다. 그 두 층을 잇는 유일한 통로가 이 조회다.
(function () {
  "use strict";

  // 스키마 합성 노드의 id 에서 조회 키를 뽑는다. type:doc → 유형, rel:covered-by → 관계.
  function key(n, isSchema) {
    if (!isSchema || !n || !n.id) return null;
    if (n.id.indexOf("type:") === 0) return { kind: "type", key: n.id.slice(5) };
    if (n.id.indexOf("rel:") === 0) return { kind: "rel", key: n.id.slice(4) };
    return null;
  }

  // 상세 패널에 넣을 자리표시 HTML. 실제 목록은 load() 가 채운다.
  function sectionHtml(drill, esc) {
    var h = "";
    if (drill.kind === "type") {
      h += "<div class=dsec><a href='/graph?types=" + esc(drill.key) +
        "' target=_blank class=dgo>이 유형만 지식 그래프에서 보기 →</a></div>";
    }
    h += "<div class=dsec>실제 " + (drill.kind === "type" ? "대상" : "관계") + "</div>" +
      "<div id=dinst class=dmeta>불러오는 중…</div>";
    return h;
  }

  // 서버에서 인스턴스를 받아 목록을 그린다.
  //   stillCurrent() — 응답이 오는 동안 다른 노드를 골랐는지 판정 (클릭 사이 경합 방지)
  //   helpers        — { esc, color } 각 뷰어의 것을 그대로 쓴다
  function load(drill, stillCurrent, helpers) {
    var box = document.getElementById("dinst");
    if (!box) return;
    var esc = helpers.esc;
    var color = helpers.color;
    var url = "/api/ontology/instances?" + (drill.kind === "type" ? "type=" : "rel=") +
      encodeURIComponent(drill.key) + "&limit=60";
    fetch(url)
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !stillCurrent()) return;
        var b = document.getElementById("dinst");
        if (!b) return;
        if (!d.rows || !d.rows.length) {
          b.textContent = d.total ? "표시할 항목 없음" : "아직 사용된 적 없음";
          return;
        }
        var h;
        if (drill.kind === "type") {
          h = "<ul class=dlist>" + d.rows.map(function (o) {
            // 관계가 0건인 대상은 그래프에 그려지지 않는다 → 클릭 대상에서 빼고(data-goto 없음)
            // 흐리게 표시한다. 새 탭을 열고 나서 알게 되면 늦다(운영자 요청 2026-08-24).
            var drawable = !(typeof o.deg === "number" && o.deg === 0);
            return drawable
              ? "<li data-goto='" + esc(o.id) + "' title='클릭=지식 그래프에서 보기'>" +
                  "<span class=lbl style='color:" + color(o.type) + "'>" + esc(o.label || o.id) + "</span></li>"
              : "<li class=nodrill>" +
                  "<span class=lbl>" + esc(o.label || o.id) + "</span></li>";
          }).join("") + "</ul>";
        } else {
          h = "<ul class=dlist>" + d.rows.map(function (r) {
            return "<li data-goto='" + esc(r.sid) + "' title='클릭=출발 노드를 지식 그래프에서 보기'>" +
              "<span class=lbl style='color:" + color(r.stype) + "'>" + esc(r.slabel || r.sid) + "</span>" +
              " <span class=rel>→</span> " +
              "<span class=lbl style='color:" + color(r.ttype) + "'>" + esc(r.tlabel || r.tid) + "</span></li>";
          }).join("") + "</ul>";
        }
        if (d.total > d.rows.length) {
          h += "<div class=dmeta>전체 " + d.total + "건 중 " + d.rows.length + "건 표시</div>";
        }
        b.innerHTML = h;
      })
      .catch(function () {
        // 오프라인 단독 HTML 로 열면 서버가 없다 — 조용히 감춘다. 그 파일도 계속 쓸 수 있어야 한다.
        var b = document.getElementById("dinst");
        if (b) b.style.display = "none";
      });
  }

  // 목록 항목 클릭 처리. 처리했으면 true 를 돌려주니 호출한 쪽에서 return 하면 된다.
  function handleClick(e) {
    var go = e.target.closest ? e.target.closest("li[data-goto]") : null;
    if (!go) return false;
    // 새 탭으로 연다 — 규칙표 화면을 잃지 않아야 오가며 볼 수 있다.
    // 지금 보고 있는 표현(2D/3D)을 그대로 이어간다 — 2D 에서 눌렀는데 3D 로 열리면
    // 맥락이 끊긴다(운영자 지적 2026-08-24). v 가 없으면 래퍼의 기억값을 쓴다.
    var v = null; try { v = new URLSearchParams(location.search).get("v"); } catch (e) { v = null; }
    var q = "/graph?focus=" + encodeURIComponent(go.getAttribute("data-goto")) +
      ((v === "2d" || v === "3d") ? "&v=" + v : "");
    window.open(q, "_blank");
    return true;
  }

  // 스타일·안내 레이어를 여기서 심는다. 뷰어 CSS 가 두 파일에 흩어져 있어 한쪽만 고치는
  // 실수가 반복됐으므로, 이 기능에 필요한 것은 이 파일이 스스로 들고 온다.
  function installUi() {
    if (document.getElementById("ontos-drill-css")) return;
    var st = document.createElement("style");
    st.id = "ontos-drill-css";
    st.textContent =
      "#detail .dgo{color:#93c5fd;text-decoration:none;font-weight:600}" +
      "#detail .dgo:hover{text-decoration:underline}" +
      "#detail li.nodrill{opacity:.42;cursor:not-allowed}" +
      "#detail li.nodrill .lbl{color:#8b95a6}" +
      "#ontos-drill-tip{position:fixed;z-index:99;max-width:240px;padding:7px 10px;border-radius:6px;" +
      "background:#1f2430;border:1px solid #3a4250;color:#fbbf24;font-size:12px;line-height:1.5;" +
      "box-shadow:0 4px 14px rgba(0,0,0,.5);pointer-events:none;display:none}";
    document.head.appendChild(st);
    var tip = document.createElement("div");
    tip.id = "ontos-drill-tip";
    tip.textContent = "연결된 관계가 없어 그래프에 그려지지 않습니다";
    document.body.appendChild(tip);
    var box = document.getElementById("detail");
    if (!box) return;
    box.addEventListener("mouseover", function (e) {
      var li = e.target.closest ? e.target.closest("li.nodrill") : null;
      tip.style.display = li ? "block" : "none";
    });
    box.addEventListener("mousemove", function (e) {
      if (tip.style.display !== "block") return;
      // 커서 왼쪽 위에 띄운다 — 패널이 오른쪽 끝이라 오른쪽으로 열면 화면을 넘는다.
      tip.style.left = Math.max(8, e.clientX - 250) + "px";
      tip.style.top = Math.max(8, e.clientY - 34) + "px";
    });
    box.addEventListener("mouseleave", function () { tip.style.display = "none"; });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", installUi);
  else installUi();

  window.OntosDrill = { key: key, sectionHtml: sectionHtml, load: load, handleClick: handleClick };
})();

// ── URL 파라미터: 다른 화면에서 특정 노드/유형을 지목해 열 때 ─────────────────
// 이 둘도 공용이다. 2D 에만 넣었다가 목록 클릭이 3D 탭에서 아무 일도 하지 않는 일이 났다
// (2026-08-24, 같은 실수 4번째). 뷰어마다 적어 두면 반드시 한쪽이 빠진다.
(function () {
  "use strict";

  function param(name) {
    try {
      return new URLSearchParams(location.search).get(name);
    } catch (e) {
      return null;
    }
  }

  // ?types=problem,rule — 유형 필터를 미리 켠다. 뷰어의 typeOn 객체를 그대로 받아 고친다.
  // 반환값은 무언가 바뀌었는지 — 뷰어가 필터 UI 를 다시 그릴지 판단하는 데 쓴다.
  function applyTypeFilter(typeOn) {
    var want = param("types");
    if (!want || !typeOn) return false;
    var keep = {};
    want.split(",").forEach(function (t) {
      t = t.trim();
      if (t) keep[t] = true;
    });
    if (!Object.keys(keep).length) return false;
    Object.keys(typeOn).forEach(function (t) {
      typeOn[t] = !!keep[t];
    });
    return true;
  }

  // ?focus=<노드 id> — 그 노드를 선택한다. 인트로가 화면을 움직이는 중에 부르면 이동이
  // 상쇄되므로, 각 뷰어는 인트로가 끝난 시점에 한 번만 호출한다(내부에서 중복 방지).
  var focusDone = false;
  function applyFocus(nodesById, select) {
    if (focusDone) return false;
    focusDone = true;
    var want = param("focus");
    if (!want || !nodesById) return false;
    var target = nodesById[want];
    if (!target) return false;      // 색인이 갱신돼 사라진 id 면 조용히 무시
    select(target);
    return true;
  }

  // 인트로를 건너뛸지 판단하는 데 쓴다. ?focus= 로 들어온 것은 "이 노드를 보러 왔다"는
  // 뜻이므로, 빙빙 도는 도입 애니메이션은 목적을 방해하는 지연일 뿐이다(운영자 지적 2026-08-24).
  function hasFocus(){ return !!param("focus"); }

  // 관계가 0건인 대상은 그래프에 그려지지 않는다(연결선 없는 노드는 아래 서랍으로 간다).
  // 그런 대상을 지목해 열면 아무것도 없는 좌표로 확대돼 혼란스러우므로, 확대는 생략하고
  // 패널에 이유를 적는다(운영자 관측 2026-08-24).
  function noteNotDrawn(){
    var box = document.getElementById("detail");
    if (!box) return;
    var d = document.createElement("div");
    d.className = "dmeta";
    d.style.cssText = "color:#fbbf24;margin-top:6px";
    d.textContent = "연결된 관계가 없어 그래프에는 그려지지 않습니다. 아래 '외딴 노드' 목록에 있습니다.";
    box.appendChild(d);
  }

  window.OntosDrill.noteNotDrawn = noteNotDrawn;
  window.OntosDrill.hasFocus = hasFocus;
  window.OntosDrill.applyTypeFilter = applyTypeFilter;
  window.OntosDrill.applyFocus = applyFocus;
})();
