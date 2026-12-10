// VortEX status dashboard — shared hamburger menu.
// Served at /menu.js and auto-injected by server.mjs send() into EVERY text/html page it serves
// (dashboard, /graph, /concepts, /extraction, /pages/* docs), so the same left drawer works on all
// of them. Self-contained: own styles, no dependencies, double-inject guarded. Fixed dark palette
// (not CSS vars) so it renders identically on pages with their own themes.
(() => {
  if (window.__vxMenu) return;
  window.__vxMenu = true;
  // Inside an iframe (e.g. /graph wraps the actual viewer in an embedded frame, and the
  // server injects this script into BOTH documents) the menu must not mount — otherwise
  // two stacked drawers appear and the user has to close each one (2026-07-08 report).
  try { if (window.top !== window.self) return; } catch { return; }

  // 상단 = 일반 사용자가 매일 쓰는 것(서버가 항상 제공하는 고정 경로). "내부 구조 ·
  // 개발자용" 아래 = 설계 다이어그램·추출 관리. /pages/* 문서 페이지는 서버가 /menu.js
  // 앞에 주입하는 window.__vxPages(이 머신에 실제로 존재하는 페이지만)로 채워지므로,
  // 페이지가 없는 인스턴스에서는 해당 항목이 그냥 안 보인다 (2026-08-11 base 승격).
  const pages = Array.isArray(window.__vxPages) ? window.__vxPages : [];
  const pageItem = (p) => [p.icon || "📄", p.label || p.slug, "/pages/" + p.slug];
  const ITEMS = [
    ["🌀", "대시보드", "/"],
    ["🕸", "지식 그래프", "/graph"],
    ["🔷", "온톨로지 그래프", "/ontology"],
    ["🧩", "코드맵", "/code-map"],
    ["📖", "개념 가이드", "/concepts"],
    ...pages.filter((p) => !p.dev).map(pageItem),
    ["divider", "내부 구조 · 동작 원리", null],
    ["⛏", "추출 상세보기", "/extraction"],
    ...pages.filter((p) => p.dev).map(pageItem),
  ];

  const style = document.createElement("style");
  style.textContent = `
  #vx-menu-btn { position:fixed; top:10px; left:14px; z-index:1000; width:36px; height:36px;
    display:flex; align-items:center; justify-content:center; cursor:pointer; user-select:none;
    background:#10131a; color:#e5e8ef; border:1px solid #232936; border-radius:6px; font-size:17px;
    box-shadow:0 2px 8px rgba(0,0,0,.4); transition:border-color .15s, color .15s; }
  #vx-menu-btn:hover { border-color:#3fbdb2; color:#3fbdb2; }
  #vx-menu-overlay { position:fixed; inset:0; z-index:1001; background:rgba(0,0,0,.45); opacity:0;
    pointer-events:none; transition:opacity .18s; }
  /* display/margins are set EXPLICITLY: host pages style bare elements (e.g. the extraction
     page has nav{display:flex;padding:...}) and the drawer is a <nav> — without its own
     display:block it inherited flex and the items collapsed into one-char columns (2026-07-08) */
  #vx-menu-drawer { position:fixed; top:0; left:0; bottom:0; z-index:1002; width:264px;
    display:block; margin:0; text-align:left;
    background:#10131a; border-right:1px solid #232936; transform:translateX(-100%);
    transition:transform .18s ease-out; overflow-y:auto; padding:14px 0 20px;
    font:13px/1.6 system-ui,"Segoe UI","Malgun Gothic",sans-serif; color:#e5e8ef; }
  .vx-menu-open #vx-menu-overlay { opacity:1; pointer-events:auto; }
  .vx-menu-open #vx-menu-drawer { transform:translateX(0); }
  #vx-menu-drawer .vx-title { display:flex; align-items:center; gap:8px; padding:4px 16px 12px;
    font-size:15px; font-weight:600; border-bottom:1px solid #232936; margin-bottom:8px; }
  #vx-menu-close { margin-left:auto; cursor:pointer; font-size:20px; line-height:1; color:#99a2b3;
    padding:2px 6px; border-radius:4px; }
  #vx-menu-close:hover { color:#e0697f; background:#161a22; }
  #vx-menu-drawer .vx-div { padding:12px 16px 4px; font-size:11px; color:#99a2b3; letter-spacing:.4px; }
  #vx-menu-drawer a.vx-item { display:flex; align-items:center; gap:10px; padding:7px 16px;
    margin:0; border:0; font:13px/1.6 system-ui,"Segoe UI","Malgun Gothic",sans-serif;
    white-space:nowrap; color:#e5e8ef; text-decoration:none; }
  #vx-menu-drawer a.vx-item:hover { background:#161a22; color:#6fd6cc; }
  #vx-menu-drawer a.vx-item.vx-now { color:#3fbdb2; background:#141a20; border-right:2px solid #3fbdb2; }
  #vx-menu-drawer a.vx-item .vx-ico { width:20px; text-align:center; flex:none; }
  `;
  document.head.appendChild(style);

  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const here = location.pathname.replace(/\/$/, "") || "/";

  const btn = document.createElement("div");
  btn.id = "vx-menu-btn";
  btn.title = "메뉴";
  btn.textContent = "☰";

  const overlay = document.createElement("div");
  overlay.id = "vx-menu-overlay";

  const drawer = document.createElement("nav");
  drawer.id = "vx-menu-drawer";
  drawer.innerHTML =
    `<div class="vx-title">🌀 VortEX<span id="vx-menu-close" title="메뉴 닫기">×</span></div>` +
    ITEMS.map(([ico, label, href]) => {
      if (href == null) return `<div class="vx-div">${esc(label)}</div>`;
      const now = (href.replace(/\/$/, "") || "/") === here ? " vx-now" : "";
      return `<a class="vx-item${now}" href="${esc(href)}"><span class="vx-ico">${esc(ico)}</span>${esc(label)}</a>`;
    }).join("");

  // navigating a menu link loads the next page in the SAME tab, which resets all
  // DOM state — persist the open/closed choice so the drawer greets the next page
  // in the state the user left it (localStorage may be blocked → non-fatal)
  const remember = (on) => { try { localStorage.setItem("vx_menu_open", on ? "1" : "0"); } catch { /* blocked */ } };
  const recall = () => { try { return localStorage.getItem("vx_menu_open") === "1"; } catch { return false; } };
  const setOpen = (on, keep) => {
    document.documentElement.classList.toggle("vx-menu-open", on);
    if (!keep) remember(on);
  };
  btn.addEventListener("click", () => setOpen(!document.documentElement.classList.contains("vx-menu-open")));
  overlay.addEventListener("click", () => setOpen(false));
  // Esc closes the menu only when it is open, and marks the event handled so the page's own Esc layers (tooltip, cards) stay out of it
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && document.documentElement.classList.contains("vx-menu-open")) { e.preventDefault(); setOpen(false); } });
  // 메뉴 항목 클릭 = 그 지면으로 이동하겠다는 뜻 — 드로어를 닫고(다음 지면도 닫힌 채로
  // 시작하도록 기억) 이동한다. 이전 동작(열림 상태 유지·복원)은 새 지면이 오버레이에
  // 덮인 채 떠서 한 번 더 클릭해야 밝아지는 불편을 만들었다 (2026-08-13 사용자 보고).
  drawer.addEventListener("click", (e) => {
    const a = e.target && e.target.closest ? e.target.closest("a.vx-item") : null;
    if (a) setOpen(false);
  });

  const mount = () => {
    if (document.getElementById("vx-menu-btn")) return; // belt: never mount twice into one document
    document.body.appendChild(btn);
    document.body.appendChild(overlay);
    document.body.appendChild(drawer);
    drawer.querySelector("#vx-menu-close").addEventListener("click", () => setOpen(false));
    // a sticky page header (the dashboard has one) would sit under the fixed button — make room
    const hdr = document.querySelector("header");
    if (hdr && !hdr.style.paddingLeft) hdr.style.paddingLeft = "62px";
    if (recall()) setOpen(true, true); // restore last state (slide-in on load)
  };
  document.body ? mount() : document.addEventListener("DOMContentLoaded", mount);
})();
