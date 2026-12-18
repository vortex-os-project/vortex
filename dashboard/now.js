// VortEX dashboard — "now" slot: what is running right now (/api/now, schema vortex-now/1).
// Four views over the same data, switched from the top-right buttons and remembered per
// browser: A machines and queues (default), B conveyor, C pixel shop, D plain list.
// Hover or focus any figure for a detail layer; click pins it. Read-only.
(function () {
  "use strict";
  const ROOT_ID = "now";
  const POLL_MS = 5000;
  const VIEWS = ["a", "b", "c", "list"];

  const L = {
    ko: {
      title: "작업 현황", viewA: "실행기와 대기열", viewB: "컨베이어", viewC: "픽셀 가게", viewList: "목록",
      thisPc: "이 PC", empty: "실행 중인 작업이 없습니다.", loading: "불러오는 중…", noConn: "자료를 못 받았습니다",
      running: "실행 중", queued: "대기 중", held: "보류", waiting: "유휴", done: "완료", failed: "실패", stopped: "멈춤", unknown: "확인 안 됨",
      session: "세션", subagent: "서브에이전트", shell: "백그라운드 명령", review: "교차 검토", schedule: "예약", other: "작업", extract: "추출", request: "요청",
      extractTitle: (t) => "지식 그래프 추출" + (t === "worklog" ? " (작업일지)" : t === "conversation" ? " (대화)" : t === "records" ? " (기록)" : ""),
      kState: "상태", kKind: "종류", kWhere: "자리", kOwner: "주인", kTime: "경과", kDetail: "내용", kProgress: "진행", kSub: "딸린 일", kModel: "모델", kEffort: "추론 강도",
      ago: (s) => `${s} 전`, sec: "초", min: "분", hr: "시간", day: "일",
      srcOk: "갱신", srcStale: "오래됨", srcErr: "연결 안 됨", quiet: (n) => `유휴 세션 ${n}개는 숨김`,
      inLine: (n) => `대기 ${n}건`, queueZone: "대기열", statusArea: "상태", slot: (n) => `슬롯 ${n}`, freeSlot: "유휴", more: (n) => `외 ${n}건`, pinHint: "누르면 고정, 다시 누르거나 Esc로 닫음",
      rs_ok: "정상", rs_unknown: "확인 안 됨", devNone: "표시할 장비가 없습니다.", devNoReport: "보고 없음", devUnavail: "표시 불가", rs_busy: "바쁨", rs_maint: "정비 중", rs_down: "꺼짐", tblWhat: "일", tblWhere: "자리", tblState: "상태", tblTime: "경과",
      lvWarn: "주의", lvBad: "높음", laneEmpty: "비어 있음", reservedFor: (s) => `예약${s ? ": " + s : ""}`, doneList: "최근 종료", endedAgo: (s) => `${s} 전 종료`,
      sumRun: "실행 중", sumLine: "대기", sumDone: "최근 종료", sumSlots: (a, b) => `슬롯 ${a}/${b}`,
      moreSlots: (n, busy) => `슬롯 ${n}개 더${busy ? ` (실행 중 ${busy})` : ""}`,
      cdDetails: "자세히", cdLess: "접기", cdWarnChip: (s) => `주의: ${s}`, cdMem: "메모리", cdFree: "여유", cdOther: "기타 사용", cdSafety: (n) => `여유선 ${n}GiB`,
      cdUsed: (u, t, p) => `사용 ${u} / ${t}GiB, ${p}%`, cd_model: "모델", cd_system: "시스템", cd_other: "기타",
      "ml:CPU": "CPU", "ml:Memory": "메모리", "ml:GPU": "GPU", "ml:GPU temp": "GPU 온도", "ml:VRAM": "VRAM",
      lapseStale: (t) => (t ? `오래됨, 마지막 관측 ${t}` : "오래됨"), lapseDown: "끊김", lapseUnpublished: "미배포", lapseSkew: "시계 어긋남", srcWithdrawn: "게시 중단",
      kAct: "최근 활동", actRound: (d, t) => `회차 ${d}/${t}`, actProg: (d, t) => `진행 ${d}/${t}`, actTools: (s) => `도구: ${s}`, actErr: (n) => `오류 ${n}`,
      actLast: (s) => `마지막 활동 ${s} 전`, tc_read: "읽기", tc_search: "찾기", tc_run: "명령", tc_edit: "고침", tc_web: "웹", tc_other: "기타",
      ev_run_start: "시작", "ev_reviewer_start:codex": "Codex 검토 시작", "ev_reviewer_start:gb10": "GB10 검토 시작", "ev_reviewer_start:claude": "Claude 초안 검토 시작",
      ev_reviewer_answer_ok: "검토 답 받음", ev_reviewer_answer_missing: "검토 답 없음", ev_post_ok: "결과 올림", ev_post_retry: "올리기 다시 시도",
      "ev_run_end:ok": "끝남(성공)", "ev_run_end:error": "끝남(오류)", "ev_run_end:timeout": "끝남(시간 초과)", "ev_run_end:cancel": "끝남(취소)",
    },
    en: {
      title: "Active Workloads", viewA: "Runners & queues", viewB: "Conveyor", viewC: "Pixel shop", viewList: "List",
      thisPc: "This PC", empty: "No active workloads.", loading: "Loading…", noConn: "No data received",
      running: "running", queued: "queued", held: "held", waiting: "idle", done: "done", failed: "failed", stopped: "stopped", unknown: "unconfirmed",
      session: "session", subagent: "sub-agent", shell: "background command", review: "cross-check", schedule: "scheduled", other: "task", extract: "extraction", request: "request",
      extractTitle: (t) => "Knowledge graph extraction" + (t === "worklog" ? " (worklog)" : t === "conversation" ? " (conversations)" : t === "records" ? " (records)" : ""),
      kState: "State", kKind: "Kind", kWhere: "Where", kOwner: "Owner", kTime: "Elapsed", kDetail: "Detail", kProgress: "Progress", kSub: "Sub-tasks", kModel: "Model", kEffort: "Effort",
      ago: (s) => `${s} ago`, sec: "s", min: "m", hr: "h", day: "d",
      srcOk: "updated", srcStale: "stale", srcErr: "unreachable", quiet: (n) => `${n} idle session(s) hidden`,
      inLine: (n) => `${n} in line`, queueZone: "Queue", statusArea: "Status", slot: (n) => `slot ${n}`, freeSlot: "idle", more: (n) => `+${n} more`, pinHint: "Click to pin; click again or Esc to close",
      rs_ok: "ok", rs_unknown: "unknown", devNone: "No devices to show.", devNoReport: "no report", devUnavail: "unavailable", rs_busy: "busy", rs_maint: "maintenance", rs_down: "down", tblWhat: "Task", tblWhere: "Where", tblState: "State", tblTime: "Elapsed",
      lvWarn: "warn", lvBad: "high", laneEmpty: "empty", reservedFor: (s) => `reserved${s ? ": " + s : ""}`, doneList: "Finished", endedAgo: (s) => `ended ${s} ago`,
      sumRun: "running", sumLine: "in line", sumDone: "recently finished", sumSlots: (a, b) => `slots ${a}/${b}`,
      moreSlots: (n, busy) => `+${n} more slots${busy ? ` (${busy} running)` : ""}`,
      cdDetails: "Details", cdLess: "Less", cdWarnChip: (s) => `Warning: ${s}`, cdMem: "Memory", cdFree: "free", cdOther: "Other used", cdSafety: (n) => `headroom line ${n}GiB`,
      cdUsed: (u, t, p) => `used ${u} / ${t}GiB, ${p}%`, cd_model: "model", cd_system: "system", cd_other: "other",
      "ml:CPU": "CPU", "ml:Memory": "Memory", "ml:GPU": "GPU", "ml:GPU temp": "GPU temp", "ml:VRAM": "VRAM",
      lapseStale: (t) => (t ? `stale, last observed ${t}` : "stale"), lapseDown: "unreachable", lapseUnpublished: "not deployed", lapseSkew: "clock skew", srcWithdrawn: "publishing stopped",
      kAct: "Recent activity", actRound: (d, t) => `round ${d}/${t}`, actProg: (d, t) => `progress ${d}/${t}`, actTools: (s) => `Tools: ${s}`, actErr: (n) => `${n} failed`,
      actLast: (s) => `last activity ${s} ago`, tc_read: "read", tc_search: "search", tc_run: "run", tc_edit: "edit", tc_web: "web", tc_other: "other",
      ev_run_start: "started", "ev_reviewer_start:codex": "Codex review started", "ev_reviewer_start:gb10": "GB10 review started", "ev_reviewer_start:claude": "Claude draft review started",
      ev_reviewer_answer_ok: "review answer received", ev_reviewer_answer_missing: "no review answer", ev_post_ok: "result posted", ev_post_retry: "posting retried",
      "ev_run_end:ok": "ended (ok)", "ev_run_end:error": "ended (error)", "ev_run_end:timeout": "ended (timed out)", "ev_run_end:cancel": "ended (cancelled)",
    },
  };
  L.zh = L.en; L.ja = L.en;
  const lang = () => {
    try { if (typeof LANG === "string" && L[LANG]) return LANG; } catch { /* page without LANG */ }
    return (navigator.language || "en").startsWith("ko") ? "ko" : "en";
  };
  // own keys only: a source-supplied kind such as "constructor" must not reach Object.prototype
  const tr = (k, ...a) => {
    const d = L[lang()] || L.en;
    const v = Object.hasOwn(d, k) ? d[k] : Object.hasOwn(L.en, k) ? L.en[k] : k;
    return typeof v === "function" ? v(...a) : v;
  };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* blocked */ } };

  // #now-b style links pick a view (shareable, and lets a screenshot tool choose one)
  const hashView = (location.hash.match(/^#now-(a|b|c|list)$/) || [])[1];
  let DOC = null, ERR = null, VIEW = hashView || (VIEWS.includes(lsGet("vx.now.view")) ? lsGet("vx.now.view") : "a");
  let byId = new Map(), pinned = null, timer = null;
  // tooltip state: curTip = item whose tooltip is shown; hoverId = item under the pointer (forgotten at every re-render, the DOM is
  // replaced; found again on the next pointer move); tipOff = item whose tooltip Esc closed while it was under the pointer or focused
  let curTip = null, tipOff = null, hoverId = null, restoring = false;

  // ── time ──
  function dur(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + tr("sec");
    const m = Math.floor(s / 60);
    if (m < 60) return m + tr("min");
    const h = Math.floor(m / 60);
    if (h < 48) return h + tr("hr") + (m % 60 ? " " + (m % 60) + tr("min") : "");
    return Math.floor(h / 24) + tr("day");
  }
  const hhmm = (iso) => { const t = Date.parse(iso); if (!Number.isFinite(t)) return ""; const d = new Date(t); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); };
  // why a resource's state is not shown (its origin is past its deadline, down, not deployed, or its clock is off)
  function lapseText(l) {
    if (!l || typeof l !== "object") return "";
    if (l.state === "down") return tr("lapseDown");
    if (l.state === "unpublished") return tr("lapseUnpublished");
    if (l.state === "skew") return tr("lapseSkew");
    return tr("lapseStale", hhmm(l.at));
  }

  // ── observation deadlines (server.mjs / now-normalize.mjs give every remote value an origin) ──
  // A remote source lists its origins with `expiresAt` (effective observation + 120 s). Past it, every value of
  // that origin goes: the resource keeps only its identity and a "stale, last observed HH:MM" marker; its work
  // items and notices go too. Checked by a 1 s timer of its own (independent of polling), on return to the tab
  // before the first paint, before a response is shown, and right before a detail is opened again.
  // → true when something newly expired (the caller re-renders).
  function expireDoc(nowMs) {
    if (!DOC || !Array.isArray(DOC.sources)) return false;
    const dead = new Map();
    let fresh = false;
    for (const s of DOC.sources) {
      if (!s || typeof s !== "object" || !Array.isArray(s.origins)) continue;
      s.origins = s.origins.map((o) => {
        if (!o || typeof o !== "object" || typeof o.key !== "string") return o;
        if (o.lapse) { dead.set(o.key, { state: o.lapse, at: o.observedAt }); return o; }
        if (Date.parse(o.expiresAt) > nowMs) return o;
        fresh = true;
        s.stale = true;
        dead.set(o.key, { state: "stale", at: o.observedAt });
        const x = { ...o, state: "stale", lapse: "stale" };
        delete x.expiresAt;
        return x;
      });
    }
    if (!dead.size) return false;
    const live = (k) => typeof k === "string" && !dead.has(k);
    const owned = (x) => x && typeof x === "object" && typeof x.origin === "string"; // local data has no origin: never expires
    DOC.resources = (Array.isArray(DOC.resources) ? DOC.resources : []).map((r) => {
      if (!owned(r)) return r;
      const x = { ...r };
      if (!live(r.stateOrigin)) { x.state = "unknown"; if (dead.has(r.stateOrigin)) x.lapse = dead.get(r.stateOrigin); delete x.stateOrigin; }
      if (!live(r.noteOrigin)) { x.note = ""; delete x.noteOrigin; }
      if (!live(r.origin)) { delete x.slots; x.lanes = []; x.reserved = []; }
      x.meters = (Array.isArray(r.meters) ? r.meters : []).filter((m) => m && live(m.origin));
      x.counts = (Array.isArray(r.counts) ? r.counts : []).filter((c) => c && live(c.origin));
      if (r.memory && !live(r.memory.origin)) delete x.memory;
      return x;
    });
    const items = (Array.isArray(DOC.items) ? DOC.items : []).filter((it) => !owned(it) || live(it.origin));
    const ids = new Set(items.map((it) => it && it.id));
    DOC.items = items.map((it) => (owned(it) && it.parent !== undefined && !ids.has(it.parent) ? { ...it, parent: undefined } : it));
    DOC.notices = (Array.isArray(DOC.notices) ? DOC.notices : []).filter((n) => !owned(n) || live(n.origin));
    return fresh;
  }
  function elapsed(it) {
    const end = it.endedAt ? Date.parse(it.endedAt) : Date.now();
    const start = Date.parse(it.state === "queued" ? (it.queuedAt || it.startedAt) : it.startedAt);
    return Number.isFinite(start) ? dur(end - start) : "";
  }

  // ── model ──
  // free-text kinds from a source are shown as written; only these get a translated label
  const KNOWN_KINDS = ["session", "subagent", "shell", "review", "schedule", "other", "extract", "request"];
  const kindLabel = (k) => (KNOWN_KINDS.includes(k) ? tr(k) : String(k ?? ""));
  const STATE_CLS = { running: "run", queued: "wait", held: "held", waiting: "idle", done: "done", failed: "bad", stopped: "done", unknown: "unk" };
  const STATE_GLYPH = { running: "●", queued: "◔", held: "⏸", waiting: "○", done: "✓", failed: "✕", stopped: "■", unknown: "?" };
  function resLabel(r) { return r.label || (r.kind === "pc" ? tr("thisPc") : r.id.replace(/^[^:]+:/, "")); }
  // Resource kinds that only report a state (a cluster node, the cluster itself, a GitOps controller, a set of
  // health checks): they take no work, so the board draws no work scene (desks, idle robots, queue) for them.
  // In views A, B and C they are drawn as status cards in one "Status" area under the scenes (README, resource kind).
  // A resource of such a kind that still has items keeps its scene, so no work is ever hidden.
  const STATUS_KINDS = ["node", "cluster", "gitops", "checks"];
  const isStatusRes = (r) => !!r && STATUS_KINDS.includes(r.kind) && !(Array.isArray(r.top) && r.top.length);
  function model() {
    const res = (DOC.resources || []).map((r) => ({ ...r, top: [] }));
    const resMap = new Map(res.map((r) => [r.id, r]));
    byId = new Map();
    for (const it of DOC.items || []) {
      // this PC's own extraction batch (now-extract.mjs) carries a fixed title: shown in the page's language
      if (it && it.id === "local:extract" && it.kind === "extract" && it.origin === undefined) it.title = tr("extractTitle", it.target);
      byId.set(it.id, it);
    }
    // children are kept per parent OBJECT (the one the parent id resolves to), so every item has exactly one parent
    // object and, when ids collide, no child list is shared between two items
    const kids = new Map();
    for (const it of DOC.items || []) {
      const p = it.parent ? byId.get(it.parent) : null;
      if (p) { if (!kids.has(p)) kids.set(p, []); kids.get(p).push(it); }
    }
    let orphan = null;
    const place = (it) => {
      let r = resMap.get(it.resource);
      if (!r) {
        if (!orphan) { orphan = { id: "_other", label: "", kind: "other", state: "unknown", top: [] }; res.push(orphan); }
        r = orphan;
      }
      r.top.push(it);
    };
    // An item whose parent is present hangs under it. Only an item that sits ON a parent cycle (or is its own
    // parent) would never be reached from a root, so exactly one member of each cycle becomes a root and the edge
    // that closes the loop is cut; whatever hangs off a cycle stays a child of its parent. Items are tracked by
    // object, not id (the server shortens ids, so two items can share one).
    const reached = new Set();
    const mark = (it) => { const st = [it]; while (st.length) { const x = st.pop(); if (reached.has(x)) continue; reached.add(x); st.push(...(kids.get(x) || [])); } };
    const n = (DOC.items || []).length;
    const onCycle = (it) => { let cur = it, i = 0; while (cur && cur.parent && i++ <= n) { cur = byId.get(cur.parent); if (cur === it) return true; } return false; };
    const promote = (it) => { const sib = kids.get(byId.get(it.parent)); const i = sib ? sib.indexOf(it) : -1; if (i >= 0) sib.splice(i, 1); place(it); mark(it); };
    for (const it of DOC.items || []) { if (it.parent && byId.has(it.parent)) continue; place(it); mark(it); }
    for (const it of DOC.items || []) if (!reached.has(it) && onCycle(it)) promote(it);
    for (const it of DOC.items || []) if (!reached.has(it)) promote(it); // safety net, e.g. ids that collide
    for (const it of DOC.items || []) it._kids = kids.get(it) || [];
    // Pictures: on a resource without fixed slots (this PC) every sub-task gets its own
    // figure — the background work IS the point there. The list keeps the hierarchy.
    for (const r of res) {
      r.roots = r.top.slice();
      r.flat = !r.slots;
      if (r.flat) {
        // every descendant (each once; the tree is drawn two levels deep)
        const seen = new Set(r.roots);
        for (const it of r.roots) { const q = [...it._kids]; while (q.length) { const k = q.shift(); if (seen.has(k)) continue; seen.add(k); r.top.push(k); q.push(...k._kids); } }
      }
    }
    const order = { running: 0, unknown: 1, queued: 2, held: 3, waiting: 4, failed: 5, stopped: 6, done: 7 };
    for (const r of res) {
      r.top.sort((a, b) => (order[a.state] - order[b.state]) || ((a.rank ?? 99) - (b.rank ?? 99)) || String(a.startedAt).localeCompare(String(b.startedAt)));
      r.running = r.top.filter((i) => i.state === "running" || i.state === "unknown");
      r.queued = r.top.filter((i) => i.state === "queued");
      r.idle = r.top.filter((i) => i.state === "held" || i.state === "waiting");
      r.finished = r.top.filter((i) => i.state === "done" || i.state === "failed" || i.state === "stopped");
    }
    // a resource with nothing to show is still drawn (an empty machine is information)
    // every real resource is drawn even when idle (an empty machine is information); only the
    // synthetic bucket for items without a known resource is hidden when empty
    return res.filter((r) => r.id !== "_other" || r.top.length);
  }
  const runningKids = (it) => it._kids.filter((k) => k.state === "running" || k.state === "unknown");
  let FLAT = false; // set per resource while drawing: children are drawn on their own, no "+n"

  // ── svg helpers ──
  const T = (x, y, s, cls = "", anc = "start") => `<text x="${x}" y="${y}" class="${cls}" text-anchor="${anc}">${esc(s)}</text>`;
  const clip = (s, n) => { s = String(s || ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
  // Text width: measured with the page's real font on a canvas (bold and capitals are wider
  // than any fixed guess); the estimate below is only the fallback when no canvas exists.
  const glyphW = (ch, px) => (ch.codePointAt(0) >= 0x1100 ? px : px * 0.6);
  // SAME family list as "#now svg text" in index.html - measure what is drawn. weight: 400 / 600 (.lbl) / 700 (.zt .lnt .mval)
  const SVG_FONT = 'system-ui,"Segoe UI","Malgun Gothic","Apple SD Gothic Neo",sans-serif';
  let measureCtx = null;
  try { measureCtx = document.createElement("canvas").getContext("2d"); } catch { measureCtx = null; }
  const wt = (w) => (w === true ? 700 : Number(w) || 400);
  const textW = (str, px = 12.5, weight = 400) => {
    const s = String(str || "");
    if (measureCtx) { measureCtx.font = `${wt(weight)} ${px}px ${SVG_FONT}`; return measureCtx.measureText(s).width; }
    let w = 0; for (const ch of s) w += glyphW(ch, px) * (wt(weight) >= 600 ? 1.15 : 1); return w;
  };
  function clipW(str, maxPx, px = 12.5, weight = 400) {
    const s = String(str || "");
    if (textW(s, px, weight) <= maxPx) return s;
    const chars = [...s];
    let n = chars.length;
    while (n > 0 && textW(chars.slice(0, n).join("") + "…", px, weight) > maxPx) n--;
    return chars.slice(0, n).join("") + "…";
  }
  function G(it, inner, box) {
    const [x, y, w, h] = box;
    const aria = [it.title, tr(it.state), elapsed(it)].filter(Boolean).join(", ");
    return `<g class="it s-${STATE_CLS[it.state] || "unk"}" data-id="${esc(it.id)}" tabindex="0" role="button" aria-label="${esc(aria)}">${inner}<rect class="hit" x="${x}" y="${y}" width="${w}" height="${h}" rx="3"/></g>`;
  }
  const badge = (x, y, it, anc = "start") => T(x, y, `${STATE_GLYPH[it.state] || "?"} ${tr(it.state)}`, `bdg b-${STATE_CLS[it.state] || "unk"}`, anc);
  const zone = (x, y, w, h, title, sub) =>
    `<rect class="zone" x="${x}" y="${y}" width="${w}" height="${h}" rx="3"/><rect class="zacc" x="${x}" y="${y}" width="${Math.min(w, 160)}" height="2"/>` +
    T(x + 12, y + 20, title, "zt") + (sub ? T(x + w - 12, y + 20, sub, "sm", "end") : "");
  const person = (cx, cy, cls, anim) =>
    `<g class="${anim ? "bob" : ""}"><circle class="head" cx="${cx}" cy="${cy}" r="10"/><rect class="${cls}" x="${cx - 12}" y="${cy + 12}" width="24" height="34" rx="3"/></g>`;
  const bodyCls = (it) => it.kind === "session" ? "body-sub" : it.state === "queued" ? "body-wait" : "body-bot";
  const kidsNote = (it) => { if (FLAT) return ""; const n = runningKids(it).length; return n ? ` +${n}` : ""; };
  const METERS_MAX = 6; // the server keeps at most 6 per resource; every one is drawn
  // Meters as small tiles: a label, one big number, a thin bar. The number says what it means on
  // its own ("5%", "79℃", "82/122GiB") - no "/100" on a percentage, no "/100" on a temperature.
  // Colour changes only when the source gives thresholds (warn / crit), and always with a word,
  // never colour alone; a busy machine is not a warning.
  // Over a threshold the tile's border, its bar and a filled pill with the word ("warn" / "high")
  // all take the level colour, so the tile reads at a glance without relying on colour alone.
  const TILE_H = 70, TILE_GAP = 8, VAL_PX = 23, PILL_H = 18;
  const pillW = (lv) => (lv === "ok" ? 0 : Math.ceil(textW(tr(lv === "bad" ? "lvBad" : "lvWarn"), 11, 700)) + 16);
  // 2 digits below 1 so a small value never reads "0.0"; 1 digit below 10; whole numbers above
  const fmtNum = (v) => (Number.isInteger(v) || Math.abs(v) >= 10 ? String(Math.round(v)) : v.toFixed(Math.abs(v) >= 1 ? 1 : 2));
  // temperature units take no "/max": ℃, ℉, °C, °F, or a bare C / F
  const isTemp = (u) => /^(℃|℉|°?[CF])$/.test(u);
  function meterText(m) {
    const u = m.unit || "";
    if (u === "%" || isTemp(u) || !m.max) return fmtNum(m.value) + u;
    return `${fmtNum(m.value)}/${fmtNum(m.max)}${u}`;
  }
  // judged on the number the tile shows, so "90℃" never sits next to "warn" when 90 is the crit line
  function meterLevel(m) {
    const v = Number(fmtNum(m.value));
    if (m.crit != null && v >= m.crit) return "bad";
    if (m.warn != null && v >= m.warn) return "warn";
    return "ok";
  }
  const tileW = (m) => { const p = pillW(meterLevel(m)); return Math.min(320, Math.max(112, textW(meterText(m), VAL_PX, 700) + 30, textW(m.label, 12) + 30 + (p ? p + 8 : 0))); };
  // layout only: how tall the tiles get inside maxW (wrapping to more rows)
  function tilesLayout(r, maxW) {
    const ms = (r.meters || []).slice(0, METERS_MAX);
    const pos = [];
    let x = 0, row = 0;
    for (const m of ms) {
      const w = tileW(m);
      if (x && x + w > maxW) { x = 0; row++; }
      pos.push({ m, x, row, w });
      x += w + TILE_GAP;
    }
    const width = pos.reduce((a, p) => Math.max(a, p.x + p.w), 0);
    return { pos, h: ms.length ? (row + 1) * (TILE_H + TILE_GAP) : 0, w: width };
  }
  function meterTiles(r, x, y, maxW) {
    let s = "";
    for (const { m, x: dx, row, w } of tilesLayout(r, maxW).pos) {
      const tx = x + dx, ty = y + row * (TILE_H + TILE_GAP), lv = meterLevel(m);
      // the bar matches the number: a percentage is out of 100; a temperature without max is out of
      // 100 too (or its crit line if higher), so a hot reading still draws a coloured bar
      const scale = m.unit === "%" ? 100 : m.max || (isTemp(m.unit || "") ? Math.max(100, Number(m.crit) || 0) : 0);
      const frac = scale ? Math.max(0, Math.min(1, m.value / scale)) : null;
      const pw = pillW(lv);
      s += `<rect class="mtile${lv === "ok" ? "" : " mt-" + lv}" x="${tx}" y="${ty}" width="${w}" height="${TILE_H}" rx="10"/>` +
        T(tx + 12, ty + 20, clipW(m.label, w - 24 - (pw ? pw + 8 : 0), 12), "mlab") +
        (pw ? `<rect class="mpill mp-${lv}" x="${tx + w - 10 - pw}" y="${ty + 7}" width="${pw}" height="${PILL_H}" rx="${PILL_H / 2}"/>` +
          T(tx + w - 10 - pw / 2, ty + 20, tr(lv === "bad" ? "lvBad" : "lvWarn"), "mlv", "middle") : "") +
        T(tx + 12, ty + 48, clipW(meterText(m), w - 24, VAL_PX, 700), "mval");
      if (frac !== null) s += `<rect class="mtrack" x="${tx + 12}" y="${ty + 57}" width="${w - 24}" height="5" rx="2.5"/>` +
        `<rect class="mfill mf-${lv}" x="${tx + 12}" y="${ty + 57}" width="${Math.max(frac > 0 ? 2 : 0, (w - 24) * frac).toFixed(1)}" height="5" rx="2.5"/>`;
    }
    return s;
  }
  const resState = (r) => r.state && r.state !== "ok" && r.state !== "unknown" ? ` · ${r.state === "maint" ? "🔧 " : r.state === "down" ? "⛔ " : ""}${tr("rs_" + r.state)}` : "";

  // Finished work that repeats (a watcher re-armed each round) folds into one entry "×n": same
  // state and same title once numbers are masked. The newest one represents the group.
  function groupDone(list) {
    const m = new Map();
    for (const it of list) {
      const k = it.state + "|" + String(it.title || "").replace(/\d+/g, "#");
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(it);
    }
    return [...m.values()].map((g) => {
      // newest first; on equal times the later-started one, then the higher round number in the title
      g.sort((a, b) => String(b.endedAt || "").localeCompare(String(a.endedAt || "")) ||
        String(b.startedAt || "").localeCompare(String(a.startedAt || "")) ||
        String(b.title || "").localeCompare(String(a.title || ""), undefined, { numeric: true }));
      return { it: g[0], n: g.length };
    }).sort((a, b) => String(b.it.endedAt || "").localeCompare(String(a.it.endedAt || ""))); // newest first, so a cut hides the oldest
  }
  const doneTitle = (g, px, maxPx, weight = 400) => clipW(g.it.title, maxPx - (g.n > 1 ? textW(" ×" + g.n, px, weight) : 0), px, weight) + (g.n > 1 ? " ×" + g.n : "");
  const endedAgo = (it) => { const t = Date.parse(it.endedAt); return Number.isFinite(t) ? tr("endedAgo", dur(Date.now() - t)) : ""; };
  // priority lines: queued items go to the line they name; unknown or missing lines join the last one
  function laneRows(r) {
    const lanes = r.lanes || [];
    if (!lanes.length) return null;
    const rows = lanes.map((l, i) => ({ lane: l, i, items: [] }));
    for (const it of r.queued) { const k = lanes.findIndex((l) => l.id === it.lane); rows[k >= 0 ? k : rows.length - 1].items.push(it); }
    return rows;
  }
  // How many chips of these widths fit between x0 and maxX. When not all fit, room for the
  // "+n more" label is kept free first, so the label never lands on a chip.
  function fitCount(widths, x0, maxX, gap, moreW) {
    let x = x0;
    if (widths.every((w) => { const ok = x + w <= maxX; x += w + gap; return ok; })) return widths.length;
    x = x0;
    let k = 0;
    for (const w of widths) { if (x + w > maxX - moreW) break; x += w + gap; k++; }
    return k;
  }
  // draw a row of chips left to right; a "+n more" label follows the last one that fits
  function chipRow(list, x0, maxX, widthOf, draw, morePx = 11.5) {
    const widths = list.map(widthOf);
    const moreW = textW(tr("more", list.length), morePx) + 10;
    const k = fitCount(widths, x0, maxX, 6, moreW);
    let s = "", x = x0;
    for (let i = 0; i < k; i++) { s += draw(list[i], x, widths[i]); x += widths[i] + 6; }
    return { s, more: list.length - k, x };
  }
  function laneRow(row, x, y, w) {
    w = Math.max(160, w);
    let s = `<rect class="ln ln${row.i % 6}" x="${x}" y="${y}" width="64" height="28" rx="3"/>` + T(x + 32, y + 18, clipW(row.lane.label || row.lane.id, 58, 12, 700), "lnt", "middle");
    s += `<rect class="lane" x="${x + 70}" y="${y + 2}" width="${w - 70}" height="24" rx="12"/>`;
    if (!row.items.length) return s + T(x + 84, y + 18, tr("laneEmpty"), "sm");
    const label = (it) => clipW(it.title, 150, 11.5) + " " + elapsed(it);
    const r = chipRow(row.items, x + 78, x + w - 6, (it) => textW(label(it), 11.5) + 16,
      (it, cx, cw) => G(it, `<rect class="chip" x="${cx}" y="${y + 4}" width="${cw}" height="20" rx="10"/>` + T(cx + cw / 2, y + 18, label(it), "sm", "middle"), [cx, y + 4, cw, 20]));
    s += r.s;
    if (r.more) s += T(r.x + 2, y + 18, tr("more", r.more), "sm");
    return s;
  }
  const reservedOf = (r, slotNo) => (r.reserved || []).find((v) => v.slot === slotNo);
  // Which running item sits in which slot: free slots fill first, reserved ones only when every
  // free slot is taken, so a reservation stays visible while it can still be honoured.
  function slotPlan(r, n) {
    const out = new Array(n).fill(null);
    const free = [], resv = [];
    for (let i = 0; i < n; i++) (reservedOf(r, i + 1) ? resv : free).push(i);
    const order = [...free, ...resv];
    r.running.slice(0, n).forEach((it, k) => { out[order[k]] = it; });
    return out;
  }
  // a resource's summary numbers, as small pills that stop before maxX ("+n" when some do not fit)
  function countChips(r, x, y, maxX) {
    const list = r.counts || [];
    const label = (c) => `${c.label} ${c.value}`;
    const res = chipRow(list, x, maxX, (c) => textW(label(c), 11) + 18,
      (c, cx, w) => `<rect class="cnt c-${c.level}" x="${cx}" y="${y - 14}" width="${w}" height="20" rx="10"/>` + T(cx + w / 2, y, label(c), `sm ct-${c.level}`, "middle"), 11);
    return res.s + (res.more ? T(res.x + 2, y, tr("more", res.more), "sm") : "");
  }
  // a resource's frame: title on the left, its note on the right, summary numbers between them
  // wall === false: the title and note only, no frame (the row panel around the scene is the frame)
  function zoneR(r, x, y, w, h, wall = true) {
    const title = resLabel(r) + resState(r), note = r.note ? clip(r.note, 60) : "";
    return (wall ? zone(x, y, w, h, title, note) : T(x + 12, y + 20, title, "zt") + (note ? T(x + w - 12, y + 20, note, "sm", "end") : "")) + countChips(r, x + 24 + textW(title, 13, 700), y + 20, x + w - 24 - (note ? textW(note, 11.5) : 0));
  }
  // a figure per kind of work: people for sessions and agents, objects for machine-like work
  function figure(it, cx, cy) {
    const anim = it.state === "running";
    if (it.kind === "shell") return `<g class="${anim ? "bob" : ""}"><rect class="ico-scr" x="${cx - 20}" y="${cy - 8}" width="40" height="28" rx="3"/><path class="ico-ln" d="M${cx - 13} ${cy + 1} l5 4 l-5 4 M${cx - 3} ${cy + 11} h12"/><rect class="ico-st" x="${cx - 4}" y="${cy + 20}" width="8" height="10"/><rect class="ico-st" x="${cx - 14}" y="${cy + 30}" width="28" height="5" rx="2"/></g>`;
    if (it.kind === "review") return `<g class="${anim ? "bob" : ""}"><circle class="ico-o" cx="${cx - 4}" cy="${cy + 8}" r="13"/><path class="ico-h" d="M${cx + 5} ${cy + 17} l12 14"/></g>`;
    if (it.kind === "schedule") return `<g class="${anim ? "bob" : ""}"><path class="ico-bell" d="M${cx - 15} ${cy + 26} q4 -4 4 -14 q0 -14 11 -16 q11 2 11 16 q0 10 4 14 z"/><circle class="ico-bell" cx="${cx}" cy="${cy + 31}" r="4"/></g>`;
    // a request handed to a machine (e.g. a review job queued on a GPU box): an envelope
    if (it.kind === "request") return `<g class="${anim ? "bob" : ""}"><rect class="ico-scr" x="${cx - 20}" y="${cy - 2}" width="40" height="28" rx="3"/><path class="ico-ln" d="M${cx - 20} ${cy - 1} l20 15 l20 -15"/></g>`;
    return person(cx, cy, bodyCls(it), anim);
  }

  // ── view A: machines and queues ──
  // opt as for sceneC: tiles === false (no meter tiles, the row's card shows the meters), wall === false (no zone
  // frame, the row panel is the frame), W (scene width in units, default 1120)
  const NO_TILES = { pos: [], h: 0, w: 0 };
  function sceneA(res, opt = {}) {
    const W = opt.W || 1120; let y = 12, s = "";
    for (const r of res) {
      FLAT = r.flat;
      // hard cap: the server already clamps, but never draw an unbounded number of boxes
      const slots = Math.min(32, Math.max(1, r.slots || r.running.length || 1));
      const leftAligned = !(r.queued.length || r.slots || (r.lanes || []).length);
      const winW = leftAligned
        ? Math.max(150, Math.min(250, Math.floor((W - 120) / Math.min(slots, 4)) - 8))
        : Math.max(130, Math.min(200, Math.floor(560 / Math.min(slots, 4))));
      const rows = Math.ceil(slots / 4);
      const tl = opt.tiles === false ? NO_TILES : tilesLayout(r, W - 96);
      const meterH = tl.h ? tl.h + 6 : 0;
      const lanes = laneRows(r);
      const lanesH = lanes ? lanes.length * 36 + 8 : 0;
      const h = 80 + Math.max(rows * 128, lanesH) + meterH + (r.idle.length || r.finished.length ? 44 : 0);
      s += zoneR(r, 16, y, W - 32, h, opt.wall !== false);
      // machine body on the right, queue walks in from the left
      const mx = leftAligned ? 36 : W - 32 - Math.min(slots, 4) * (winW + 8) - 24, my = y + 34;
      const mw = Math.min(slots, 4) * (winW + 8) + 16, mh = rows * 128 + 8;
      s += `<rect class="machine${r.state === "down" || r.state === "maint" ? " off" : ""}" x="${mx}" y="${my}" width="${mw}" height="${mh}" rx="10"/>`;
      const plan = slotPlan(r, slots);
      for (let i = 0; i < slots; i++) {
        const col = i % 4, row = Math.floor(i / 4);
        const wx = mx + 8 + col * (winW + 8), wy = my + 8 + row * 128;
        const it = plan[i];
        if (!it) {
          const rv = reservedOf(r, i + 1);
          s += `<rect class="win" x="${wx}" y="${wy}" width="${winW}" height="120" rx="3"/><rect class="${rv ? "slot-resv" : "slot-empty"}" x="${wx + 10}" y="${wy + 22}" width="${winW - 20}" height="88" rx="3"/>` +
            T(wx + 8, wy + 15, tr("slot", i + 1), "sm") + T(wx + winW / 2, wy + (rv ? 62 : 70), tr("freeSlot"), "lbl", "middle") +
            (rv ? T(wx + winW / 2, wy + 82, clipW(tr("reservedFor", rv.label), winW - 28, 11.5), "sm resv-t", "middle") : "");
          continue;
        }
        const inner = `<rect class="win" x="${wx}" y="${wy}" width="${winW}" height="120" rx="3"/>` +
          T(wx + 8, wy + 15, r.slots ? tr("slot", i + 1) : clipW(kindLabel(it.kind), winW - 84, 11), "sm") + badge(wx + winW - 6, wy + 15, it, "end") +
          figure(it, wx + winW / 2, wy + 34) +
          T(wx + winW / 2, wy + 98, clipW(it.title + kidsNote(it), winW - 12, 12.5, 600), "lbl", "middle") +
          T(wx + winW / 2, wy + 113, elapsed(it), "tm", "middle") +
          (it.progress ? `<rect class="gtrack" x="${wx + 10}" y="${wy + 82}" width="${winW - 20}" height="5" rx="2"/><rect class="gfill" x="${wx + 10}" y="${wy + 82}" width="${((winW - 20) * Math.min(1, it.progress.done / it.progress.total)).toFixed(1)}" height="5" rx="2"/>` : "");
        s += G(it, inner, [wx, wy, winW, 120]);
      }
      if (r.running.length > slots) s += T(mx + mw, my + mh + 14, tr("more", r.running.length - slots), "sm", "end");
      // queue: one row per priority line when the source names lines, otherwise people in a line
      if (lanes) {
        lanes.forEach((row, k) => { s += laneRow(row, 36, my + 4 + k * 36, mx - 36 - 40); });
      } else {
        const qy = my + 30, room = mx - 60;
        const per = 78, fit = Math.max(1, Math.floor(room / per));
        s += r.queued.length ? T(36, y + 44, tr("inLine", r.queued.length), "sm") : "";
        r.queued.slice(0, fit).forEach((it, k) => {
          const cx = mx - 40 - k * per;
          s += G(it, person(cx, qy, "body-wait", false) + T(cx, qy + 62, clipW(it.title, per - 6, 12.5, 600), "lbl", "middle") +
            T(cx, qy + 76, (it.rank != null ? "#" + it.rank + " " : "") + elapsed(it), "tm", "middle"), [cx - 36, qy - 14, 72, 96]);
        });
        if (r.queued.length > fit) s += T(40, qy + 40, tr("more", r.queued.length - fit), "sm");
      }
      // meter tiles right under the machine they belong to
      if (meterH) s += meterTiles(r, Math.max(36, Math.min(mx, W - 48 - tl.w)), my + Math.max(mh, lanesH) + 10, W - 96);
      // idle / finished strip along the bottom (repeats folded into "×n")
      const sy = y + h - 30;
      const strip = [...r.idle.map((it) => ({ it, n: 1 })), ...groupDone(r.finished)];
      const lab = (g) => `${STATE_GLYPH[g.it.state]} ${doneTitle(g, 12, 190)}`;
      const row = chipRow(strip, 36, W - 40, (g) => textW(lab(g), 12) + 22,
        (g, sx, w) => G(g.it, `<rect class="chip" x="${sx}" y="${sy - 14}" width="${w}" height="22" rx="11"/>` + T(sx + w / 2, sy + 1, lab(g), `sm b-${STATE_CLS[g.it.state]}`, "middle"), [sx, sy - 14, w, 22]));
      s += row.s + (row.more ? T(row.x + 2, sy + 1, tr("more", row.more), "sm") : "");
      y += h + 14;
    }
    return { svg: s, w: W, h: y };
  }

  // ── view B: conveyor ── (opt as for sceneA)
  function sceneB(res, opt = {}) {
    const W = opt.W || 1120; let y = 12, s = "";
    for (const r of res) {
      FLAT = r.flat;
      const slotted = !!r.slots;
      const nSlots = slotted ? Math.min(8, r.slots) : 0;
      const cols = slotted ? Math.min(4, nSlots) : 0, rows = slotted ? Math.ceil(nSlots / 4) : 0;
      const cw = 118, ch = 108;
      const sx = 400, sw = slotted ? cols * (cw + 8) + 8 : 300;
      const stationH = slotted ? 30 + rows * (ch + 8) : 120;
      // held / idle items get their own row under the priority lines (they are not in any line)
      const lanes0 = laneRows(r);
      const lanes = lanes0 && r.idle.length ? [...lanes0, { lane: { id: "_held", label: tr("held") }, i: 5, items: r.idle }] : lanes0;
      const lanesH = lanes ? lanes.length * 36 : 0;
      const tl = opt.tiles === false ? NO_TILES : tilesLayout(r, W - 72);
      const meterH = tl.h ? tl.h + 4 : 0;
      const bodyH = Math.max(stationH, lanesH, 120);
      const h = 44 + bodyH + 26 + meterH + 10;
      s += zoneR(r, 16, y, W - 32, h, opt.wall !== false);
      const top = y + 36, by = top + bodyH + 4;
      // the belt runs under everything: waiting → station → finished
      s += `<rect class="belt" x="36" y="${by}" width="${W - 72}" height="16" rx="8"/><line class="beltline" x1="44" y1="${by + 8}" x2="${W - 44}" y2="${by + 8}"/>`;
      for (let x = 50; x < W - 50; x += 60) s += `<circle class="roller" cx="${x}" cy="${by + 8}" r="4.5"/>`;
      // station: a press with one chamber per slot, or one open press for a resource without slots
      if (slotted) {
        // the press shows up to 8 chambers; the rest are counted (with how many of them are busy).
        // The count is placed first so the title on the left is clipped to the room it leaves.
        const plan = slotPlan(r, Math.min(32, r.slots));
        const hidden = plan.length - nSlots, hiddenBusy = plan.slice(nSlots).filter(Boolean).length;
        const moreTxt = hidden > 0 ? tr("moreSlots", hidden, hiddenBusy) : "";
        const moreW = moreTxt ? textW(moreTxt, 11.5) + 12 : 0;
        s += `<rect class="machine${r.state === "down" || r.state === "maint" ? " off" : ""}" x="${sx}" y="${top}" width="${sw}" height="${stationH}" rx="6"/>` +
          T(sx + 10, top + 18, clipW(`${resLabel(r)} · ${Math.min(r.running.length, r.slots)}/${r.slots}`, Math.max(24, sw - 20 - moreW), 11.5), "sm");
        if (moreTxt) s += T(sx + sw - 10, top + 18, moreTxt, "sm", "end");
        for (let i = 0; i < nSlots; i++) {
          const col = i % 4, row = Math.floor(i / 4);
          const qx = sx + 8 + col * (cw + 8), qy = top + 26 + row * (ch + 8), cx = qx + cw / 2;
          const it = plan[i];
          if (!it) {
            const rv = reservedOf(r, i + 1);
            s += `<rect class="win" x="${qx}" y="${qy}" width="${cw}" height="${ch}" rx="3"/>` + T(qx + 6, qy + 14, tr("slot", i + 1), "sm") +
              `<rect class="${rv ? "slot-resv" : "slot-empty"}" x="${qx + 8}" y="${qy + 22}" width="${cw - 16}" height="${ch - 30}" rx="3"/>` +
              T(cx, qy + (rv ? 56 : 64), tr("freeSlot"), "lbl", "middle") + (rv ? T(cx, qy + 76, clipW(tr("reservedFor", rv.label), cw - 22, 11), "sm resv-t", "middle") : "");
            continue;
          }
          s += G(it, `<rect class="win" x="${qx}" y="${qy}" width="${cw}" height="${ch}" rx="3"/>` + T(qx + 6, qy + 14, tr("slot", i + 1), "sm") +
            `<g class="${it.state === "running" ? "press-anim" : ""}"><rect class="piston" x="${cx - 4}" y="${qy + 20}" width="8" height="14"/><rect class="presshead" x="${cx - 22}" y="${qy + 32}" width="44" height="6" rx="1"/></g>` +
            `<rect class="box" x="${cx - 18}" y="${qy + 42}" width="36" height="26" rx="2"/><path class="boxtape" d="M${cx} ${qy + 42} L${cx} ${qy + 68}"/>` +
            T(cx, qy + 84, clipW(it.title + kidsNote(it), cw - 10, 12.5, 600), "lbl", "middle") + T(cx, qy + 99, elapsed(it), "tm", "middle"),
            [qx, qy, cw, ch]);
        }
        // running items beyond every slot (a source reporting more work than it has slots)
        const over = r.running.length - plan.filter(Boolean).length;
        if (over > 0) s += T(sx + sw, top + stationH + 14, tr("more", over), "sm", "end");
      } else {
        s += `<rect class="presshead" x="${sx}" y="${top}" width="${sw}" height="22" rx="3"/>` + T(sx + sw / 2, top + 15, clipW(`${resLabel(r)} · ${r.running.length}`, sw - 16, 11.5), "sm", "middle");
        const n = Math.max(1, Math.min(4, r.running.length || 1));
        r.running.slice(0, 4).forEach((it, i) => {
          const cx = sx + (sw / n) * (i + 0.5);
          s += G(it, `<g class="${it.state === "running" ? "press-anim" : ""}"><rect class="piston" x="${cx - 4}" y="${top + 22}" width="8" height="18"/></g>` +
            `<rect class="box" x="${cx - 20}" y="${by - 30}" width="40" height="30" rx="2"/><path class="boxtape" d="M${cx} ${by - 30} L${cx} ${by}"/>` +
            T(cx, by - 56, clipW(it.title + kidsNote(it), sw / n - 8, 12.5, 600), "lbl", "middle") + T(cx, by - 40, elapsed(it), "tm", "middle"),
            [cx - sw / n / 2 + 4, top, sw / n - 8, by - top]);
        });
        if (r.running.length > 4) s += T(sx + sw, by + 30, tr("more", r.running.length - 4), "sm", "end");
      }
      // waiting: one row per priority line, else parcels on the belt (nearest the station first)
      if (lanes) lanes.forEach((row, k) => { s += laneRow(row, 36, top + k * 36, sx - 36 - 20); });
      else {
        const waiting = [...r.queued, ...r.idle];
        waiting.slice(0, 4).forEach((it, k) => {
          const cx = sx - 50 - k * 88;
          s += G(it, `<rect class="${it.state === "queued" ? "boxwait" : "box held"}" x="${cx - 18}" y="${by - 26}" width="36" height="26" rx="2"/>` +
            T(cx, by - 46, clipW(it.title, 84, 11), "sm", "middle") + T(cx, by - 32, elapsed(it), "tm", "middle"), [cx - 42, by - 60, 84, 60]);
        });
        if (waiting.length > 4) s += T(40, top + 14, tr("more", waiting.length - 4), "sm");
      }
      // finished: a short list on the right, repeats folded into "×n"
      const fx = sx + sw + 28, fw = W - 40 - fx;
      const groups = groupDone(r.finished);
      if (groups.length) {
        s += T(fx, top + 14, tr("doneList"), "sm");
        const cap = Math.max(1, Math.floor((bodyH - 22) / 36));
        groups.slice(0, cap).forEach((g, k) => {
          const ly = top + 24 + k * 36;
          s += G(g.it, `<rect class="box${g.it.state === "done" ? "" : " held"}" x="${fx}" y="${ly + 2}" width="22" height="18" rx="2"/>` +
            T(fx + 11, ly + 15, STATE_GLYPH[g.it.state] || "?", `sm b-${STATE_CLS[g.it.state] || "unk"}`, "middle") +
            T(fx + 30, ly + 12, doneTitle(g, 12.5, fw - 32, 600), "lbl") + T(fx + 30, ly + 27, endedAgo(g.it), "tm"), [fx - 2, ly, fw, 34]);
        });
        if (groups.length > cap) s += T(fx + fw, top + bodyH - 2, tr("more", groups.length - cap), "sm", "end");
      }
      if (meterH) s += meterTiles(r, 36, by + 30, W - 72);
      y += h + 14;
    }
    return { svg: s, w: W, h: y };
  }

  // ── view C: pixel shop ──
  // Pixel robots at desks. One set of SVG symbols is reused for everyone; size and the CSS variable
  // --shirt (set by the classes rc-s / rc-a / rc-w / rc-i / rq0..5) make the differences.
  //   rbw  working: seated upright at a lit monitor     rbi  idle: the same seat, dozing, monitor off, "Z z z"
  //   rbq  queued: small standing robot holding a ticket
  // All colours come from CSS variables with fallbacks, so the classic theme (which lacks some of the
  // ucf tokens) still draws a complete picture.
  const RS = "var(--shirt,#6b7a90)", RE = "var(--rbeye,#a8ecff)", RV = "#0d1116", RD = "var(--dim,#78838f)", RA = "var(--accent,#3d86e8)";
  const rbRect = (x, y, w, h, f, o = "") => `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${f}"${o ? ` opacity="${o}"` : ""}/>`;
  const rbShade = (x, y, w, h) => rbRect(x, y, w, h, "#000", ".3");
  // The symbols hold only the STATIC parts. Everything that moves (eyes, typing, monitor lines, nodding head,
  // Zs) is drawn inline next to the <use>: a CSS animation does not run on the clone a <use> makes, and a
  // selector under #now does not reach it either, so animated parts must be real elements of the page.
  const RB_DEFS = `<defs>` +
    `<symbol id="rbw" viewBox="0 0 52 44" shape-rendering="crispEdges">` +
      rbRect(2, 11, 2, 21, RD) + rbRect(4, 20, 3, 2, RD) + rbRect(0, 30, 52, 3, RD) +
      `<rect x="0" y="33" width="52" height="11" fill="var(--panel2,#161a20)" stroke="var(--line,#2a313b)" stroke-width="1"/>` +
      rbRect(6, 36, 10, 1, "var(--line,#2a313b)") + rbRect(6, 39, 6, 1, "var(--line,#2a313b)") +
      rbRect(11, 34, 2, 6, RD) + rbRect(6, 40, 12, 1, RD) + rbRect(5, 31, 14, 2, RD) +
      `<g transform="translate(6,12)">` + rbRect(8, 0, 1, 3, RS) + rbRect(7, 0, 3, 1, RE) + rbRect(3, 3, 10, 7, RS) + rbRect(6, 5, 7, 3, RV) + rbRect(7, 10, 3, 1, RS) + rbShade(7, 10, 3, 1) + `</g>` +
      rbRect(25, 10, 26, 22, RA, ".2") + rbRect(27, 12, 22, 15, RA) + rbRect(28, 13, 20, 13, "#0f2338") +
      rbRect(36, 27, 4, 2, RD) + rbRect(33, 29, 10, 1, RD) +
    `</symbol>` +
    `<symbol id="rbi" viewBox="0 0 52 44" shape-rendering="crispEdges">` +
      rbRect(2, 11, 2, 21, RD) + rbRect(4, 20, 3, 2, RD) + rbRect(0, 30, 52, 3, RD) +
      `<rect x="0" y="33" width="52" height="11" fill="var(--panel2,#161a20)" stroke="var(--line,#2a313b)" stroke-width="1"/>` +
      rbRect(6, 36, 10, 1, "var(--line,#2a313b)") + rbRect(6, 39, 6, 1, "var(--line,#2a313b)") +
      rbRect(11, 34, 2, 6, RD) + rbRect(6, 40, 12, 1, RD) + rbRect(5, 31, 14, 2, RD) +
      `<g transform="translate(6,12)">` + rbRect(3, 11, 10, 7, RS) + rbRect(9, 13, 2, 2, RE) + rbRect(11, 14, 2, 4, RS) + rbShade(11, 14, 2, 4) + `</g>` +
      rbRect(28, 13, 20, 13, RD) + rbRect(29, 14, 18, 11, RV) + rbRect(37, 19, 2, 1, "#2a313b") + rbRect(36, 27, 4, 2, RD) + rbRect(33, 29, 10, 1, RD) +
    `</symbol>` +
    `<symbol id="rbq" viewBox="0 0 20 28" shape-rendering="crispEdges">` +
      rbRect(9, 0, 1, 3, RS) + rbRect(8, 0, 3, 1, RE) + rbRect(5, 3, 10, 7, RS) + rbRect(8, 5, 7, 3, RV) +
      rbRect(9, 10, 3, 1, RS) + rbShade(9, 10, 3, 1) + rbRect(5, 11, 10, 9, RS) + rbRect(9, 13, 2, 2, RE) + rbRect(14, 13, 3, 2, RS) +
      rbRect(16, 8, 4, 6, "#f4f1e6") + rbRect(17, 9, 2, 1, "#9aa3ad") + rbRect(17, 11, 2, 1, "#9aa3ad") +
      rbRect(6, 20, 3, 6, RS) + rbShade(6, 20, 3, 6) + rbRect(11, 20, 3, 6, RS) + rbShade(11, 20, 3, 6) + rbRect(5, 26, 4, 2, RS) + rbRect(10, 26, 4, 2, RS) +
    `</symbol></defs>`;
  // the moving parts, in the desk's own units (the robot sits at translate(6,12))
  const ANIM_WORK = `<g transform="translate(6,12)"><g class="rbeye">` + rbRect(9, 6, 1, 1, RE) + rbRect(11, 6, 1, 1, RE) + `</g>` +
    `<g class="rbtyp">` + rbRect(3, 11, 10, 7, RS) + rbRect(9, 13, 2, 2, RE) + `</g>` +
    `<g class="rbarm">` + rbRect(11, 13, 5, 2, RS) + rbShade(13, 13, 1, 2) + `</g></g>` +
    `<rect class="rbln rbl1" x="30" y="15" width="9" height="1" fill="var(--ok,#35d65a)"/>` +
    `<rect class="rbln rbl2" x="30" y="17" width="13" height="1" fill="#8fc0ff"/>` +
    `<rect class="rbln rbl3" x="30" y="19" width="7" height="1" fill="var(--info,#3ddbd9)"/>` +
    `<rect class="rbln rbl4" x="30" y="21" width="11" height="1" fill="#8fc0ff"/>`;
  const ANIM_IDLE = `<g transform="translate(6,12)"><g class="rbnod">` + rbRect(8, 2, 1, 3, RS) + rbRect(7, 2, 3, 1, RE) + rbRect(4, 5, 10, 7, RS) + rbRect(5, 7, 8, 3, RV) + rbRect(6, 8, 2, 1, RE) + rbRect(10, 8, 2, 1, RE) + `</g></g>` +
    [[24, 8], [28, 4], [32, 0]].map(([zx, zy], k) => `<g class="rbzz rbz${k + 1}">` + rbRect(zx, zy, 4, 1, RD) + rbRect(zx + 2, zy + 1, 1, 1, RD) + rbRect(zx + 1, zy + 2, 1, 1, RD) + rbRect(zx, zy + 3, 4, 1, RD) + `</g>`).join("");
  const ANIM_QUEUE = `<g class="rbqe">` + rbRect(11, 6, 1, 1, RE) + rbRect(13, 6, 1, 1, RE) + `</g>`;
  // monitor geometry in desk units, for the tree lines: right edge, top edge, centre x, and the upper third
  const MON = { rbw: { r: 49, top: 12 }, rbi: { r: 48, top: 13 } }, MON_CX = 38, MON_UP = 17;

  // Animation phase from the wall clock. The scene is rebuilt on every poll, which would restart every CSS animation
  // from zero (a 7 s look-around would never get to move). Each period gets a negative delay of (now mod period),
  // set as --phNN on the scene wrapper and used as animation-delay in the CSS, so a re-render continues the motion.
  const PH_PERIODS = [["ph06", 0.6], ["ph12", 1.2], ["ph24", 2.4], ["ph28", 2.8], ["ph30", 3], ["ph40", 4], ["ph70", 7]];
  const animPhase = () => { const t0 = Date.now() / 1000; return PH_PERIODS.map(([k, p]) => "--" + k + ":" + (-(t0 % p)).toFixed(3) + "s").join(";"); };
  // geometry (SVG units; the scene is 1120 wide)
  const RW = 52, RH = 44;                  // one desk scene in symbol units
  const S_BIG = 2.4, S_KID = 2.4 * 0.65, S_SLOT = 2.0;
  const CW = 124, CH = 156, CGAP = 8;      // one slot cell
  const QCW = 80, QCOLS = 3, QH = 118;     // one queue cell, columns of the queue zone, row height
  const QW = QCOLS * QCW + 24;             // width of the queue zone
  const QLEFT = 32 + QW + 30;              // where the desks start when a queue zone is drawn
  const roleCls = (it, r) => (r.slots ? "rc-w" : it.kind === "session" ? "rc-s" : "rc-a");
  const DESK_ANIM = { rbw: ANIM_WORK, rbi: ANIM_IDLE };
  const desk = (id, cls, x, y, sc, k = 0) => `<g class="${cls} rbd${k % 3}" shape-rendering="crispEdges" transform="translate(${+x.toFixed(2)} ${+y.toFixed(2)}) scale(${+sc.toFixed(3)})"><use href="#${id}" width="${RW}" height="${RH}"/>${DESK_ANIM[id]}</g>`;
  const deskId = (it) => (it.state === "waiting" ? "rbi" : "rbw");
  // the desk of one item: dozing when it waits, working otherwise; an unconfirmed one is dimmed and marked
  const deskOf = (it, r, x, y, sc, k) => {
    const d = it.state === "waiting" ? desk("rbi", "rc-i", x, y, sc, k) : desk("rbw", roleCls(it, r), x, y, sc, k);
    return it.state === "unknown" ? `<g class="pxdim">${d}</g>` : d;
  };
  // the line of waiting robots: queued ones ordered by the line they name (unknown or missing = the last
  // line; no lines = one plain queue), then held / idle ones as dim figures
  // (a resource without slots seats its idle sessions at their own dozing desks, so only held ones queue there)
  function queueList(r) {
    const lanes = r.lanes || [];
    const idle = r.slots ? r.idle : r.idle.filter((it) => it.state === "held");
    const idx = (it) => { const k = lanes.findIndex((l) => l.id === it.lane); return k >= 0 ? k : lanes.length - 1; };
    const q = r.queued.map((it, i) => ({ it, i, lane: lanes.length ? idx(it) : -1 })).sort((a, b) => (a.lane - b.lane) || (a.i - b.i));
    return [...q, ...idle.map((it) => ({ it, lane: -1, held: true }))];
  }
  function queueZone(r, list, x, y, w, h) {
    const lanes = r.lanes || [];
    const rows = Math.max(1, Math.floor((h - 28 - 18) / QH)), cap = QCOLS * rows;
    let s = `<rect class="pxq" x="${x}" y="${y}" width="${w}" height="${h}" rx="8"/>` + T(x + 12, y + 18, tr("queueZone"), "zt");
    if (!list.length) s += T(x + 12, y + 44, tr("laneEmpty"), "sm");
    list.slice(0, cap).forEach((e, k) => {
      const it = e.it, qx = x + 12 + (k % QCOLS) * QCW, qy = y + 28 + Math.floor(k / QCOLS) * QH;
      const bx = qx + 3, bw = QCW - 8, mid = bx + bw / 2;
      let inner = "";
      if (e.held) inner += `<rect class="pqbg" x="${bx}" y="${qy}" width="${bw}" height="15" rx="7"/>` + T(mid, qy + 11, clipW(tr(it.state), bw - 8, 10.5, 700), "pqt", "middle");
      else if (lanes.length) inner += `<rect class="ln ln${e.lane % 6}" x="${bx}" y="${qy}" width="${bw}" height="15" rx="7"/>` + T(mid, qy + 11, clipW(lanes[e.lane].label || lanes[e.lane].id, bw - 8, 10.5, 700), "pqb", "middle");
      inner += `<g class="${e.held ? "held rc-i" : (lanes.length ? "rq" + (e.lane % 6) : "rqn")} rbsw${k % 3}"><g shape-rendering="crispEdges" transform="translate(${mid - 20} ${qy + 18}) scale(2)"><use href="#rbq" width="20" height="28"/>${ANIM_QUEUE}</g></g>` +
        T(mid, qy + 88, clipW(it.title, QCW - 6, 11), "sm", "middle") + T(mid, qy + 101, elapsed(it), "tm2", "middle");
      s += G(it, inner, [qx, qy, QCW - 2, QH - 4]);
    });
    if (list.length > cap) s += T(x + w - 12, y + h - 6, tr("more", list.length - cap), "sm", "end");
    return s;
  }
  // one desk of a resource with slots; the plan says which running item sits here
  function slotCell(r, it, i, x, y) {
    const sc = S_SLOT, sx = x + (CW - RW * sc) / 2, sy = y + 20, ty = y + 20 + RH * sc + 16;
    if (!it) {
      const rv = reservedOf(r, i + 1);
      return `<rect class="pxcell idle" x="${x}" y="${y}" width="${CW}" height="${CH}" rx="6"/>` + (rv ? `<rect class="slot-resv" x="${x + 4}" y="${y + 4}" width="${CW - 8}" height="${CH - 8}" rx="5"/>` : "") +
        T(x + 8, y + 15, tr("slot", i + 1), "sm") + desk("rbi", "rc-i", sx, sy, sc, i) + T(x + CW / 2, ty, tr("freeSlot"), "lbl", "middle") +
        (rv ? T(x + CW / 2, ty + 15, clipW(tr("reservedFor", rv.label), CW - 16, 11.5), "sm resv-t", "middle") : "");
    }
    const prog = it.progress && it.progress.total > 0 ? Math.max(0, Math.min(1, it.progress.done / it.progress.total)) : null;
    const inner = `<rect class="pxcell" x="${x}" y="${y}" width="${CW}" height="${CH}" rx="6"/>` + T(x + 8, y + 15, tr("slot", i + 1), "sm") +
      // the state badge (only an unconfirmed item gets one here) has its own line, clear of "slot N"
      (it.state === "running" ? "" : T(x + CW - 6, y + 33, clipW(`${STATE_GLYPH[it.state] || "?"} ${tr(it.state)}`, CW - 12, 11, 700), `bdg b-${STATE_CLS[it.state] || "unk"}`, "end")) +
      deskOf(it, r, sx, sy, sc, i) +
      T(x + CW / 2, ty, clipW(it.title + kidsNote(it), CW - 12, 12.5, 600), "lbl", "middle") + T(x + CW / 2, ty + 14, elapsed(it), "tm2", "middle") +
      (prog === null ? "" : `<rect class="gtrack" x="${x + 10}" y="${ty + 21}" width="${CW - 20}" height="5" rx="2"/><rect class="gfill" x="${x + 10}" y="${ty + 21}" width="${((CW - 20) * prog).toFixed(1)}" height="5" rx="2"/>`);
    return G(it, inner, [x, y, CW, CH]);
  }
  // Desk groups come straight from model(): its roots and their _kids are the single source of truth for who hangs
  // under whom (cycles already broken, each item once). A group is a seated root with every seated descendant beside
  // it (deeper levels flattened); a seated item under a root that is not seated (finished, queued) with no seated
  // ancestor stands on its own. Order follows the model's own sort.
  const isSeated = (i) => i.state === "running" || i.state === "unknown" || i.state === "waiting";
  function deskGroups(r) {
    const order = new Map(r.top.map((it, i) => [it, i])), groups = [];
    const walk = (node, owner) => {
      let g = owner;
      if (isSeated(node)) { if (owner) owner.ks.push(node); else { g = { p: node, ks: [] }; groups.push(g); } }
      for (const k of node._kids) walk(k, g);
    };
    for (const root of r.roots) walk(root, null);
    const by = (x, y) => (order.get(x) ?? 1e9) - (order.get(y) ?? 1e9);
    for (const g of groups) g.ks.sort(by);
    return groups.sort((x, y) => by(x.p, y.p));
  }
  // opt.tiles === false: no meter tiles (the scene rows show the meters on the device card);
  // opt.defs === false: the robot symbols are already in the page (drawn by the first row);
  // opt.wall === false: no frame of its own (the row panel is the frame); opt.W: scene width in units (default 1120)
  // opt.grow: desks and slots stay on ONE line and the scene widens to hold them (up to GROW_MAX units), so a row
  // with many robots scrolls sideways instead of wrapping down; the returned w is the widened width
  const GROW_MAX = 8000;
  function sceneC(res, opt = {}) {
    const W0 = opt.W || 1120; let y = 12, s = `<g style="${animPhase()}">` + (opt.defs === false ? "" : RB_DEFS), wMax = W0;
    const tiles = opt.tiles !== false; // the phase variables sit on one wrapper (closed at the end)
    const W1 = RW * S_BIG, H1 = RH * S_BIG, W2 = RW * S_KID, H2 = RH * S_KID;
    const per = W1 + 22, kper = W2 + 14, rowH = H1 + 52, rowsMax = 3;
    for (const r of res) {
      FLAT = r.flat;
      const line = queueList(r), hasQ = !!r.slots || line.length > 0; // a slotted resource always shows its queue, so the columns do not change when it fills or empties
      const left = hasQ ? QLEFT : 32;
      // the room one line of this resource's desks (or slots) needs; the scene grows to it, never past GROW_MAX
      const need = !opt.grow ? 0 : r.slots ? Math.min(32, r.slots) * (CW + CGAP) - CGAP
        : deskGroups(r).reduce((n, g) => n + per + g.ks.length * kper, 0);
      const W = Math.max(W0, Math.min(GROW_MAX, Math.ceil(left + need + 32)));
      wMax = Math.max(wMax, W);
      const tl = tiles ? tilesLayout(r, W - 64) : { h: 0 }, shift = tl.h ? tl.h + 6 : 0;
      const avail = W - 32 - left;
      const top = y + 46 + shift;
      let body = "", lines = "", stageH = 0, over = 0; // tree lines are collected apart and drawn last, above every desk and frame
      if (r.slots) {
        const n = Math.min(32, r.slots), plan = slotPlan(r, n);
        const cols = Math.max(1, Math.floor((avail + CGAP) / (CW + CGAP)));
        stageH = Math.ceil(n / cols) * (CH + CGAP) - CGAP;
        for (let i = 0; i < n; i++) body += slotCell(r, plan[i], i, left + (i % cols) * (CW + CGAP), top + Math.floor(i / cols) * (CH + CGAP));
        over = Math.max(0, r.running.length - n);
        if (over) { stageH += 18; body += T(W - 32, top + stageH - 4, tr("more", over), "sm", "end"); }
      } else {
        // desks: running items and idle (waiting) sessions, in the model's order
        const seated = r.top.filter(isSeated);
        const groups = deskGroups(r);
        if (!groups.length) { stageH = CH; body = desk("rbi", "rc-i", left, top + 8, S_SLOT) + T(left + RW * S_SLOT / 2, top + 8 + RH * S_SLOT + 16, tr("freeSlot"), "lbl", "middle"); }
        else {
          // Groups stay together (owner decision 2026-12-10: sub-agents must stay with their session). A group is one
          // top-level item plus its descendants. Groups go left to right; one that does not fit in the rest of the
          // row wraps whole to the next row. Only a group wider than a full row continues its children on the rows
          // below it, still joined by the trunk. When the rows run out, the groups that are left fold into one "+N".
          const capK = Math.max(1, Math.floor((avail - per) / kper)); // children beside a session in a full row
          const rowUsed = new Array(rowsMax).fill(0), place = [];
          let ri = 0, shown = 0, rowsN = 1;
          for (const g of groups) {
            const need = per + g.ks.length * kper;
            if (rowUsed[ri] > 0 && rowUsed[ri] + need > avail) ri++;
            if (ri >= rowsMax) break;
            if (need <= avail) { place.push({ g, ri, x: rowUsed[ri], kidRows: [g.ks] }); rowUsed[ri] += need; shown += 1 + g.ks.length; rowsN = Math.max(rowsN, ri + 1); continue; }
            const chunks = []; for (let i = 0; i < g.ks.length; i += capK) chunks.push(g.ks.slice(i, i + capK));
            const used = chunks.slice(0, rowsMax - ri);
            place.push({ g, ri, x: 0, kidRows: used });
            shown += 1 + used.reduce((n, c) => n + c.length, 0);
            for (let c = 0; c < used.length; c++) rowUsed[ri + c] = avail;
            ri += used.length - 1; rowsN = Math.max(rowsN, ri + 1);
          }
          over = seated.length - shown;
          let k = 0;
          for (const { g, ri: gr, x: gox, kidRows } of place) {
            const it = g.p, gx = left + gox, ry = top + gr * rowH;
            // an unconfirmed item gets a dashed frame, a dimmed desk and a "?" badge (a stale session looks nothing like a working one)
            const frame = (x0, y0, w0, h0, i0) => (i0.state === "unknown" ? `<rect class="pxcell" x="${+x0.toFixed(2)}" y="${+y0.toFixed(2)}" width="${+w0.toFixed(2)}" height="${+h0.toFixed(2)}" rx="6"/>` : "");
            body += G(it, frame(gx - 4, ry - 2, W1 + 8, H1 + 34, it) + deskOf(it, r, gx, ry, S_BIG, k++) +
              (it.state === "unknown" ? T(gx + W1, ry + 12, clipW(`${STATE_GLYPH.unknown} ${tr("unknown")}`, W1, 11, 700), "bdg b-unk", "end") : "") +
              // the same metric as the .lbl class that draws it (12.5px, weight 600), clipped to the desk pitch
              T(gx + W1 / 2, ry + H1 + 14, clipW(it.title + kidsNote(it), per - 6, 12.5, 600), "lbl", "middle") + T(gx + W1 / 2, ry + H1 + 28, elapsed(it), "tm2", "middle"), [gx - 6, ry - 2, W1 + 12, H1 + 36]);
            // the trunk leaves the parent's monitor (right edge, upper third); every branch ends on the top edge of its child's monitor, centred
            const trunkY0 = ry + MON_UP * S_BIG, trunkX = gx + MON[deskId(it)].r * S_BIG, k0 = gx + W1 + 22, xv = gx + W1 + 11;
            const f2 = (v) => +v.toFixed(2);
            kidRows.forEach((kr, c) => {
              if (!kr.length) return;
              const rowY = top + (gr + c) * rowH, ky = rowY + H1 - H2, trunkY = rowY + MON_UP * S_BIG, lastC = k0 + (kr.length - 1) * kper + MON_CX * S_KID;
              const trunk = c === 0 ? `M ${f2(trunkX)} ${f2(trunkY)} H ${f2(lastC)}` : `M ${f2(xv)} ${f2(trunkY)} H ${f2(lastC)}`;
              lines += `<path class="ptrunk" d="${trunk}"/><path class="ptrunk pflow" d="${trunk}"/>`;
              // a continuation row hangs from the first one by a vertical line in the gap beside the session
              if (c > 0) lines += `<path class="ptrunk" d="M ${f2(xv)} ${f2(trunkY0)} V ${f2(trunkY)}"/>`;
              kr.forEach((ch, j) => {
                const kx = k0 + j * kper, cxm = kx + W2 / 2, bx = kx + MON_CX * S_KID, by = ky + MON[deskId(ch)].top * S_KID;
                lines += `<path class="pbranch" d="M ${f2(bx)} ${f2(trunkY)} V ${f2(by)}"/>`;
                body += G(ch, frame(kx - 2, ky - 2, kper - 6, H2 + 34, ch) + deskOf(ch, r, kx, ky, S_KID, k++) +
                    (ch.state === "unknown" ? T(kx + W2 - 2, ky + 11, "?", "bdg b-unk", "end") : "") +
                    `<text x="${cxm}" y="${rowY + H1 + 14}" class="sm" style="font-size:9.5px" text-anchor="middle">${esc(clipW(ch.title, kper - 6, 9.5))}</text>` +
                    T(cxm, rowY + H1 + 28, elapsed(ch), "tm2", "middle"), [kx - 2, ky - 2, kper - 6, H2 + 34]);
              });
            });
          }
          stageH = rowsN * rowH - 12;
          if (over > 0) { stageH += 18; body += T(W - 32, top + stageH - 4, tr("more", over), "sm", "end"); }
        }
      }
      if (hasQ) { stageH = Math.max(stageH, 28 + Math.min(2, Math.max(1, Math.ceil(line.length / QCOLS))) * QH + 18); }
      const fin = groupDone(r.finished);
      const h = (top - y) + stageH + 12 + (fin.length ? 30 : 0);
      if (opt.wall !== false) s += `<rect class="wall" x="16" y="${y}" width="${W - 32}" height="${h}" rx="6"/>`;
      const sign = resLabel(r) + resState(r);
      const signW = Math.max(120, textW(sign, 12.5, 600) + 32);
      s += `<rect class="pxsign${r.state === "maint" ? " gold" : ""}" x="32" y="${y + 10}" width="${signW}" height="26" rx="4"/>` + T(48, y + 28, sign, "lbl");
      // the note sits at the right edge of the first screenful (W0), not at the far end of a scene that grew
      if (r.note) s += T(W0 - 32, y + 28, clip(r.note, 60), "sm", "end");
      s += countChips(r, 44 + signW, y + 28, (r.note ? W0 : W) - 44 - (r.note ? textW(clip(r.note, 60), 11.5) + 8 : 0));
      if (tiles && (r.meters || []).length) s += meterTiles(r, 32, y + 46, W - 64);
      if (hasQ) s += queueZone(r, line, 32, top, QW, stageH) + `<path class="pxdiv" d="M ${32 + QW + 15} ${top + 4} V ${top + stageH - 4}"/>`;
      s += body + lines;
      // finished work as small receipts along the bottom, repeats folded into "×n"
      const rcpt = (g) => `${STATE_GLYPH[g.it.state]} ${doneTitle(g, 11, 170)}`;
      const rrow = chipRow(fin, 32, W - 32, (g) => textW(rcpt(g), 11) + 18,
        (g, rx, w) => G(g.it, `<rect class="chip" x="${rx}" y="${y + h - 28}" width="${w}" height="19" rx="3"/>` + T(rx + w / 2, y + h - 14, rcpt(g), `sm b-${STATE_CLS[g.it.state]}`, "middle"), [rx, y + h - 28, w, 19]), 11);
      s += rrow.s + (rrow.more ? T(rrow.x + 2, y + h - 14, tr("more", rrow.more), "sm") : "");
      y += h + 14;
    }
    return { svg: s + "</g>", w: wMax, h: y };
  }


  // ── view D: list ──
  function listView(res) {
    let h = `<div class="nowtbl" data-scroll="list|table"><table><thead><tr><th>${esc(tr("tblWhat"))}</th><th>${esc(tr("tblWhere"))}</th><th>${esc(tr("tblState"))}</th><th>${esc(tr("tblTime"))}</th></tr></thead><tbody>`;
    const row = (it, r, depth) => `<tr class="it s-${STATE_CLS[it.state] || "unk"}" data-id="${esc(it.id)}" tabindex="0">` +
      `<td style="padding-left:${8 + depth * 18}px">${depth ? "└ " : ""}<span class="kind">${esc(kindLabel(it.kind))}</span> ${esc(it.title)}</td>` +
      `<td>${esc(resLabel(r))}</td><td><span class="pill ${pillCls(it.state)}">${esc(STATE_GLYPH[it.state] + " " + tr(it.state))}</span></td><td class="t">${esc(elapsed(it))}</td></tr>`;
    for (const r of res) for (const it of r.roots) {
      const stack = [[it, 0]];
      while (stack.length) {
        const [node, depth] = stack.pop();
        h += row(node, r, depth);
        for (let i = node._kids.length - 1; i >= 0; i--) stack.push([node._kids[i], depth + 1]);
      }
    }
    return h + "</tbody></table></div>";
  }
  const pillCls = (st) => st === "running" ? "ok" : st === "queued" || st === "unknown" ? "warn" : st === "failed" ? "bad" : "info";

  // ── summary line: counts per resource, so a glance answers "how busy is everything" ──
  function summaryLine(res) {
    const parts = [];
    for (const r of res) {
      const bits = [];
      if (r.slots) bits.push(tr("sumSlots", Math.min(r.running.length, r.slots), r.slots));
      else if (r.running.length) bits.push(`${tr("sumRun")} ${r.running.length}`);
      if (r.queued.length) bits.push(`${tr("sumLine")} ${r.queued.length}`);
      if (r.finished.length) bits.push(`${tr("sumDone")} ${r.finished.length}`);
      for (const m of (r.meters || []).slice(0, 1)) bits.push(`${m.label} ${meterText(m)}`);
      if (bits.length) parts.push(`<span class="ms"><b>${esc(resLabel(r))}</b> ${esc(bits.join(" · "))}</span>`);
    }
    return parts.length ? `<div class="nowsum">${parts.join("")}</div>` : "";
  }

  // ── sources line ──
  function sourcesLine() {
    const parts = (DOC.sources || []).map((s) => {
      // why a LAN address was not used (a fixed phrase from the server) rides with the name
      const label = (s.kind === "local" ? tr("thisPc") : s.label || s.id) + (typeof s.lanError === "string" && s.lanError ? ` (LAN: ${s.lanError})` : "");
      if (s.kind === "local") return `<span class="ms"><span class="led on"></span>${esc(label)}${s.quietSessions ? ` <span class="muted">· ${esc(tr("quiet", s.quietSessions))}</span>` : ""}</span>`;
      const when = s.generatedAt ? tr("ago", dur(Date.now() - Date.parse(s.generatedAt))) : "";
      if (s.withdrawn) return `<span class="ms stale"><span class="led warn"></span>${esc(label)} · ${esc(tr("srcWithdrawn"))}${s.error ? ` (${esc(s.error)})` : ""}</span>`;
      // origins that show nothing right now (down, clock off, past their deadline): one short note each
      const lapsed = (Array.isArray(s.origins) ? s.origins : []).filter((o) => o && o.lapse && o.lapse !== "unpublished").slice(0, 8)
        .map((o) => `<span class="ms stale">${esc(label)}/${esc(o.label || o.id)} · ${esc(lapseText({ state: o.lapse, at: o.observedAt }))}</span>`).join("");
      if (lapsed && s.ok) return `<span class="ms"><span class="led on"></span>${esc(label)} · ${esc(tr("srcOk"))} ${esc(when)}</span>${lapsed}`;
      if (!s.ok && !s.generatedAt) return `<span class="ms bad"><span class="led"></span>${esc(label)} · ${esc(tr("srcErr"))}${s.error ? ` (${esc(s.error)})` : ""}</span>`;
      const warn = s.stale || !s.ok;
      return `<span class="ms${warn ? " stale" : ""}"><span class="led ${warn ? "warn" : "on"}"></span>${esc(label)} · ${esc(warn ? tr(s.ok ? "srcStale" : "srcErr") : tr("srcOk"))} ${esc(when)}${s.error ? ` (${esc(s.error)})` : ""}</span>`;
    });
    const notes = (DOC.notices || []).map((n) => `<span class="ms ${n.level === "info" ? "" : n.level === "bad" ? "bad" : "stale"}">${esc(n.text)}</span>`);
    return `<div class="nowsrc">${parts.join("")}${notes.join("")}</div>`;
  }

  // ── device cards: one compact card per resource, drawn from the same /api/now data ──
  // A resource's source decides how fresh its numbers are. Its id is "<source id>:<id>" (the local PC
  // is exactly "local"); the LONGEST source id that is a prefix followed by ":" wins, so sources "lab"
  // and "lab:gpu" cannot take each other's resources. No matching source = freshness unknown.
  const DEV_METERS = 4;
  const DEV_STATES = ["ok", "busy", "maint", "down", "unknown"];
  function sourceOf(rid, byIdSrc) {
    rid = String(rid ?? "");
    if (byIdSrc.has(rid) && rid === "local") return byIdSrc.get(rid);
    for (let i = rid.lastIndexOf(":"); i > 0; i = rid.lastIndexOf(":", i - 1)) if (byIdSrc.has(rid.slice(0, i))) return byIdSrc.get(rid.slice(0, i));
    return null;
  }
  // One card. `src` is the source that vouches for it (null = freshness unknown); `offline` = the browser
  // cannot reach the server, so nothing shown can be called current.
  // card-only display shortening: >= 1e6 becomes M/G/T/P (12000000000000 -> "12T"); smaller values use fmtNum.
  // Display only: levels come from meterLevel, and the card's title tooltip keeps the full value.
  const fmtCompact = (v) => {
    const a = Math.abs(v);
    if (a < 1e6) return fmtNum(v);
    const U = ["M", "G", "T", "P"]; let i = 0, x = a / 1e6;
    while (x >= 1000 && i < U.length - 1) { x /= 1000; i++; }
    return (v < 0 ? "-" : "") + (x >= 100 ? String(Math.round(x)) : String(+x.toFixed(1))) + U[i];
  };
  function cardMeterText(m) {
    const u = m.unit || "";
    if (u === "%" || isTemp(u) || !m.max) return fmtCompact(m.value) + u;
    return `${fmtCompact(m.value)}/${fmtCompact(m.max)}${u}`;
  }
  function cardState(r, src, offline, now, placeholder) {
    // "never delivered" = a placeholder card: the client has no resource for this source, whether its first fetch
    // failed (ok:false) or it reported an empty report (stale:true). That reads "no report"; "stale" is kept for
    // real devices that reported before, and "unreachable" (offline) wins when the browser cannot reach the server.
    // a resource whose state's origin is past its deadline (or down, not deployed, clock off) says why instead
    const lapse = !placeholder && r && r.lapse && typeof r.lapse === "object" ? r.lapse : null;
    const withdrawn = !!src && src.withdrawn === true;
    // a source that names origins is judged per value: only this resource's own lapse (or no connection to the
    // server) dims it; another origin of the same source running out does not touch it (warnings stay on)
    const perOrigin = !!src && Array.isArray(src.origins);
    const stale = offline || !!lapse || (!placeholder && !!src && !perOrigin && (src.stale === true || src.ok === false));
    let st = r.state === "maintenance" ? "maint" : r.state;
    if (!DEV_STATES.includes(st)) st = "unknown";
    if (!src || placeholder || lapse) st = "unknown"; // freshness unknown or nothing reported: never claim "ok"
    const dim = stale || !src || placeholder;
    const stateText = offline ? tr("srcErr") : lapse ? lapseText(lapse) : withdrawn ? tr("srcWithdrawn") : stale ? tr("srcStale") : placeholder ? tr("devNoReport") : tr("rs_" + st);
    // first valid time wins: generatedAt, else fetchedAt
    const ts = src ? [src.generatedAt, src.fetchedAt].map((v) => Date.parse(v)).find((v) => Number.isFinite(v)) : undefined;
    const seen = ts !== undefined ? tr("ago", dur(now - ts)) : "";
    return { stale, st, dim, stateText, seen };
  }
  function oneDeviceCard(r, src, items, offline, now, placeholder) {
    const { stale, st, dim, stateText, seen } = cardState(r, src, offline, now, placeholder);
    const meters = (Array.isArray(r.meters) ? r.meters : []).filter((m) => m && typeof m === "object" && Number.isFinite(m.value)).slice(0, DEV_METERS).map((m) => {
      const lv = dim ? "ok" : meterLevel(m);
      return `<div class="dm"><span class="dml">${esc(m.label)}</span><span class="dmv" title="${esc(String(m.value) + (m.max ? "/" + m.max : "") + (m.unit || ""))}">${esc(cardMeterText(m))}</span>` +
        (lv === "ok" ? "" : `<span class="pill ${lv === "bad" ? "bad" : "warn"}">${esc(tr(lv === "bad" ? "lvBad" : "lvWarn"))}</span>`) + `</div>`;
    }).join("");
    // up to two running items that name this resource (item.resource is the resource id)
    const work = placeholder || !Array.isArray(items) ? "" : items.filter((it) => it && typeof it === "object" && it.state === "running" && it.resource === r.id && it.title).slice(0, 2)
      .map((it) => `<div class="dw" title="${esc(it.title)}">${esc(it.title)}</div>`).join("");
    return `<div class="devcard${dim ? " stale" : ""}" data-state="${esc(stale ? "stale" : st)}">` +
      `<div class="dh"><span class="dd d-${stale ? "stale" : st}"></span><b class="dn">${esc(resLabel(r))}</b><span class="ds">${esc(stateText)}</span></div>` +
      (meters ? `<div class="dms">${meters}</div>` : "") + (work ? `<div class="dws">${work}</div>` : "") + (seen ? `<div class="dt">${esc(seen)}</div>` : "") + `</div>`;
  }
  function brokenDeviceCard(r) {
    let name = "?";
    try { if (r && typeof r.label === "string" && r.label) name = r.label; else if (r && typeof r.id === "string") name = r.id; } catch { /* keep "?" */ }
    return `<div class="devcard stale" data-state="unknown"><div class="dh"><span class="dd d-unknown"></span><b class="dn">${esc(name)}</b><span class="ds">${esc(tr("devUnavail"))}</span></div></div>`;
  }
  // the separate #devices column (list view only)
  function deviceCardsHtml(resources, sources, now, items, offline) {
    const list = (Array.isArray(resources) ? resources : []).filter((r) => r && typeof r === "object");
    const srcList = (Array.isArray(sources) ? sources : []).filter((s) => s && typeof s === "object");
    const byIdSrc = new Map(srcList.map((s) => [String(s.id), s]));
    // every card is drawn on its own: one bad entry becomes a small placeholder, the others still show
    const cards = list.map((r) => {
      try { return oneDeviceCard(r, sourceOf(r.id, byIdSrc), items, !!offline, now, false); } catch { return brokenDeviceCard(r); }
    });
    // a configured source that reported no resource (failed first fetch, or an empty report) still gets a card
    for (const s of srcList) {
      try {
        const sid = String(s.id);
        if (list.some((r) => sourceOf(r.id, byIdSrc) === s)) continue;
        const label = s.label || (sid === "local" ? tr("thisPc") : sid);
        cards.push(oneDeviceCard({ id: sid, label, state: "unknown" }, s, null, !!offline, now, true));
      } catch { cards.push(brokenDeviceCard({ id: String(s.id) })); }
    }
    return cards.length ? cards.join("") : `<div class="muted">${esc(tr("devNone"))}</div>`;
  }
  // A failure while drawing the cards must never stop the Active Workloads render: logged once, then ignored.
  let devErrLogged = false;
  function renderDevices() {
    const el = document.getElementById("devices");
    if (!el) return;
    try {
      const html = DOC ? deviceCardsHtml(DOC.resources, DOC.sources, Date.now(), DOC.items, !!ERR) : `<div class="muted">${esc(ERR ? tr("noConn") : tr("loading"))}</div>`;
      if (!sameAsShown(shownDevices, el, html)) { el.innerHTML = html; shownDevices = shownOf(el, html); } // unchanged: left alone (see render)
    } catch (e) {
      if (!devErrLogged) { devErrLogged = true; try { console.error("[now] device cards failed:", e); } catch { /* no console */ } }
    }
  }

  // ── pixel-shop rows: one row per resource = its scene on the left, its device card on the right ──
  // Local meters arrive with English labels; known ones get a display string, unknown ones are shown as given.
  function meterLabel(label) {
    const k = "ml:" + label, d = L[lang()] || L.en;
    return Object.hasOwn(d, k) ? d[k] : Object.hasOwn(L.en, k) ? L.en[k] : String(label ?? "");
  }
  // Interaction state of the cards, kept across the 5 s re-render. Key = "<source id>|<resource id>", so two
  // sources can never share a card's state. pin: the user opened it; supp: the auto-expand reason (sig) the user
  // closed it for; sig: the current reason, set while drawing (m = memory bar, w = warning).
  const CARDS = new Map();
  const CARDS_KEEP = 50; // remembered states of cards that are not on screen right now (a card may come back)
  const DRAWN = new Set(); // keys of the cards drawn by the current render
  const cardKey = (r, src) => (src ? String(src.id) : "") + "|" + String((r && r.id) ?? "");
  function cardSt(key) {
    let s = CARDS.get(key);
    if (!s) { s = { pin: false, supp: null, sig: "" }; CARDS.set(key, s); }
    return s;
  }
  const cardOpen = (s) => s.pin || (s.sig !== "" && s.supp !== s.sig);
  function cardClose(s) { s.pin = false; if (s.sig !== "") s.supp = s.sig; }
  function toggleCard(key) {
    const s = CARDS.get(key);
    if (!s) return;
    if (cardOpen(s)) cardClose(s); else s.pin = true;
    render();
  }
  // Esc: closes the given card (or every open one) and drops its user pin; an auto-opened card stays closed
  // until its reason changes (see sig above)
  function escCards(key) {
    // cards are on screen in the scene rows and in the Status area (views A, B and C); DRAWN holds them
    if (!DRAWN.size) return false;
    let changed = false;
    // only cards that are on screen right now (a state kept for a card that is not drawn is left alone)
    for (const [k, s] of CARDS) if (DRAWN.has(k) && (key === undefined || key === k) && cardOpen(s)) { cardClose(s); changed = true; }
    if (changed) render();
    return changed;
  }
  // after a render: states of cards that were not drawn are dropped when they hold nothing, and the rest
  // (a pin or a closed auto-open) are capped, oldest first; a card that is on screen is never dropped
  function pruneCards(drawn) {
    const gone = [];
    for (const [k, v] of CARDS) { if (drawn.has(k)) continue; if (!v.pin && v.supp === null) CARDS.delete(k); else gone.push(k); }
    for (const k of gone.slice(0, Math.max(0, gone.length - CARDS_KEEP))) CARDS.delete(k);
  }
  const f1 = (v) => (Math.round(v * 10) / 10).toFixed(1);
  const f2 = (v) => +v.toFixed(1);
  // memory budget (contract: total, used in GiB; parts[{label,size,kind}]; safety; note). Anything that does not
  // fit the contract gives null (no bar). A "free" part is ignored: the free share is total - used.
  function memParse(m) {
    if (!m || typeof m !== "object") return null;
    const num = (v) => typeof v === "number" && Number.isFinite(v);
    if (!(num(m.total) && m.total > 0 && num(m.used) && m.used >= 0 && m.used <= m.total)) return null;
    const parts = [];
    let sum = 0;
    for (const p of Array.isArray(m.parts) ? m.parts.slice(0, 8) : []) {
      if (!p || typeof p !== "object" || !num(p.size) || p.size <= 0 || p.kind === "free") continue;
      const size = Math.min(p.size, m.used - sum);
      if (size <= 0) break;
      const kind = p.kind === "model" || p.kind === "system" ? p.kind : "other";
      parts.push({ label: typeof p.label === "string" && p.label ? p.label : tr("cd_" + kind), size, kind });
      sum += size;
    }
    if (m.used - sum > 0.05) parts.push({ label: tr("cdOther"), size: m.used - sum, kind: "other" });
    return { label: typeof m.label === "string" ? m.label : "", total: m.total, used: m.used, parts, free: m.total - m.used,
      safety: num(m.safety) && m.safety > 0 && m.safety <= m.total ? m.safety : null, note: typeof m.note === "string" ? m.note : "" };
  }
  // a thin bar: parts as segments, the free rest, an optional headroom line; labels go BELOW the bar.
  // `safety` is the capacity to keep free (README, Memory budget), so the line is drawn at total - safety.
  function memBarHtml(mem, dim) {
    let mi = 0;
    const seg = (p) => `<i class="ms mk-${p.kind}${p.kind === "model" ? " mc" + (mi++ % 3) : ""}" style="width:${f2(p.size / mem.total * 100)}%" title="${esc(p.label + " " + f1(p.size) + "GiB")}"></i>`;
    mi = 0;
    const segs = mem.parts.map(seg).join("") + `<i class="ms mfree" style="flex:1 1 0"></i>`;
    mi = 0;
    const labels = mem.parts.map((p) => `<span class="ml"><i class="sw mk-${p.kind}${p.kind === "model" ? " mc" + (mi++ % 3) : ""}"></i><span class="mln">${esc(p.label)}</span> <span class="mlv">${esc(f1(p.size))}GiB</span></span>`).join("") +
      `<span class="ml"><i class="sw mfree"></i><span class="mln">${esc(tr("cdFree"))}</span> <span class="mlv">${esc(f1(mem.free))}GiB</span></span>` +
      (mem.safety !== null ? `<span class="ml msafe" title="${esc(f1(mem.safety) + "GiB")}">${esc(tr("cdSafety", f1(mem.total - mem.safety)))}</span>` : "");
    const pct = Math.round(mem.used / mem.total * 100), used = tr("cdUsed", f1(mem.used), f1(mem.total), pct);
    return `<div class="dmem${dim ? " dim" : ""}"><div class="dmemh"><b>${esc(mem.label || tr("cdMem"))}</b><span class="dmemu">${esc(used)}</span></div>` +
      `<div class="mbarw"><div class="mbar" role="img" aria-label="${esc(used)}">${segs}</div>${mem.safety !== null ? `<span class="mlimit" style="left:${f2((mem.total - mem.safety) / mem.total * 100)}%"></span>` : ""}</div>` +
      `<div class="mlabels">${labels}</div>${mem.note ? `<div class="dmemn">${esc(mem.note)}</div>` : ""}</div>`;
  }
  // meter history as a thin line: one sub-path per run of numbers, so a null (gap) is never bridged
  const SP_W = 120, SP_H = 22;
  function sparkline(m) {
    const h = m && m.hist;
    if (!h || typeof h !== "object" || !Array.isArray(h.v)) return "";
    const v = h.v.slice(-60).map((x) => (typeof x === "number" && Number.isFinite(x) ? x : null));
    const real = v.filter((x) => x !== null);
    if (!real.length) return "";
    let lo, hi;
    if (m.unit === "%") { lo = 0; hi = 100; }
    else if (typeof m.max === "number" && m.max > 0) { lo = 0; hi = m.max; }
    else { lo = Math.min(...real); hi = Math.max(...real); if (hi - lo < 1e-9) { lo -= 1; hi += 1; } }
    const n = v.length, px = (i) => (n > 1 ? (i / (n - 1)) * SP_W : SP_W / 2);
    const py = (val) => 1 + (1 - Math.max(0, Math.min(1, (val - lo) / (hi - lo)))) * (SP_H - 2);
    let d = "", run = [];
    const flush = () => {
      if (run.length === 1) d += `M${f2(run[0][0])} ${f2(run[0][1])}h0.01`;
      else if (run.length) d += "M" + run.map(([x, y]) => `${f2(x)} ${f2(y)}`).join("L");
      run = [];
    };
    v.forEach((val, i) => { if (val === null) flush(); else run.push([px(i), py(val)]); });
    flush();
    return `<svg class="spk" viewBox="0 0 ${SP_W} ${SP_H}" preserveAspectRatio="none" aria-hidden="true" focusable="false"><path d="${d}"/></svg>`;
  }
  const CS_DOT = { ok: "d-ok", busy: "d-busy", maint: "d-maint", down: "d-down", warn: "d-warn", unk: "d-unknown", stale: "d-stale", disc: "d-stale" };
  // The card of a scene row (views A, B and C) and of the Status area. Priority of its state: disconnected > stale > maintenance / down > warning > ok.
  // A warning is judged on the DISPLAYED values (meterLevel) and only for fresh data: stale data shows "stale".
  // opt.counts: also show the resource's summary numbers (`counts`) as chips; a status card has no scene whose sign
  // would show them
  const CNT_LEVELS = ["info", "ok", "warn", "bad"];
  function countsHtml(r) {
    const list = (Array.isArray(r.counts) ? r.counts : []).filter((c) => c && typeof c === "object" && (typeof c.label === "string" || typeof c.label === "number")).slice(0, 8);
    return list.length ? `<div class="dcnts">${list.map((c) => `<span class="dcnt c-${CNT_LEVELS.includes(c.level) ? c.level : "info"}">${esc(String(c.label))} <b>${esc(String(c.value ?? ""))}</b></span>`).join("")}</div>` : "";
  }
  function rowCardHtml(r, src, items, offline, now, placeholder, opt = {}) {
    const c = cardState(r, src, offline, now, placeholder);
    const ms = (Array.isArray(r.meters) ? r.meters : []).filter((m) => m && typeof m === "object" && Number.isFinite(m.value)).slice(0, METERS_MAX);
    let worst = null;
    if (!c.dim) for (const m of ms) {
      const lv = meterLevel(m);
      if (lv === "bad" && (!worst || worst.lv !== "bad")) worst = { m, lv };
      else if (lv === "warn" && !worst) worst = { m, lv };
    }
    let cs;
    if (offline) cs = "disc";
    else if (c.stale) cs = "stale";
    else if (placeholder || !src) cs = "unk";
    else if (c.st === "unknown") cs = "unk";
    else if (c.st === "down") cs = "down";
    else if (c.st === "maint") cs = "maint";
    else if (worst) cs = "warn";
    else cs = c.st === "busy" ? "busy" : "ok";
    const mem = placeholder ? null : memParse(r.memory);
    const key = cardKey(r, src), s = cardSt(key);
    DRAWN.add(key);
    const sig = (mem ? "m" : "") + (cs === "warn" ? "w" : "");
    if (s.supp !== null && s.supp !== sig) s.supp = null; // the reason changed: the card may open by itself again
    s.sig = sig;
    const open = cardOpen(s);
    const name = resLabel(r), stateText = cs === "warn" ? tr("lvWarn") : c.stateText;
    const chip = cs === "warn" ? `<div class="dchipw"><span class="pill ${worst.lv === "bad" ? "bad" : "warn"} dchip"><span class="dcn">${esc(tr("cdWarnChip", meterLabel(worst.m.label)))}</span> <span class="dcv">${esc(cardMeterText(worst.m))}</span></span></div>` : "";
    let body;
    if (!open) {
      const sum = ms.slice(0, 3).map((m) => `<span class="dsi"><b class="dsn">${esc(meterLabel(m.label))}</b> <span class="dsv">${esc(cardMeterText(m))}</span></span>`).join("");
      body = chip ? "" : sum ? `<div class="dsum">${sum}</div>` : "";
    } else {
      const sps = ms.map(sparkline), anySp = sps.some(Boolean);
      const rows = ms.map((m, i) => {
        const lv = c.dim ? "ok" : meterLevel(m);
        return `<div class="dm2"><span class="dml">${esc(meterLabel(m.label))}</span>${sps[i] || '<span class="spk"></span>'}<span class="dmvw"><span class="dmv" title="${esc(String(m.value) + (m.max ? "/" + m.max : "") + (m.unit || ""))}">${esc(cardMeterText(m))}</span>` +
          (lv === "ok" ? "" : `<span class="pill ${lv === "bad" ? "bad" : "warn"}">${esc(tr(lv === "bad" ? "lvBad" : "lvWarn"))}</span>`) + `</span></div>`;
      }).join("");
      const work = placeholder || !Array.isArray(items) ? "" : items.filter((it) => it && typeof it === "object" && it.state === "running" && it.resource === r.id && it.title).slice(0, 2)
        .map((it) => `<div class="dw" title="${esc(it.title)}">${esc(it.title)}</div>`).join("");
      body = `<div class="dbody">${r.note ? `<div class="dnote">${esc(r.note)}</div>` : ""}${rows ? `<div class="dms2" style="--spk:${anySp ? "72px" : "0px"}">${rows}</div>` : ""}${mem ? memBarHtml(mem, c.dim) : ""}${work ? `<div class="dws">${work}</div>` : ""}</div>`;
    }
    return `<article class="devcard dev2 cs-${cs}${c.dim ? " stale" : ""}${open ? " open" : ""}" data-cs="${cs}" data-state="${esc(c.stale ? "stale" : c.st)}" data-open="${open}" data-cardbox="${esc(key)}">` +
      `<div class="dh"><span class="dd ${CS_DOT[cs]}"></span><b class="dn" title="${esc(name)}">${esc(name)}</b><span class="ds">${esc(stateText)}</span></div>` +
      `<div class="dsub"><span class="dt">${esc(c.seen)}</span><button type="button" class="dtog" data-card="${esc(key)}" aria-expanded="${open}">${esc(tr(open ? "cdLess" : "cdDetails"))}</button></div>` +
      chip + (opt.counts && !placeholder ? countsHtml(r) : "") + body + `</article>`;
  }
  // one row per resource; a source that reported no resource at all still gets its (card-only) row
  // The scene is drawn at 1x: its width follows the room the row leaves (row panel padding 12px each side, the card
  // column and a 16px gap; see #now .devrow in index.html), never below 1120 units; a narrower window scales it down.
  // The card stays on the right from 761px up (300px wide below 1280px, clamp(340px,19vw,380px) above) and drops
  // under the scene only on a phone-width window.
  function sceneWidth(root) {
    const rw = root && root.clientWidth, vw = typeof window !== "undefined" && window.innerWidth;
    if (!(rw > 0) || !(vw > 0)) return 1120;
    const cardW = vw <= 760 ? 0 : vw < 1280 ? 300 : Math.min(380, Math.max(340, vw * 0.19));
    const left = rw - 24 - (cardW ? cardW + 16 : 0);
    return Math.max(1120, Math.min(2000, Math.floor(left)));
  }
  const SCENE_MIN = 480; // = the min-width of "#now .nowscene svg" in index.html
  // view "a", "b" or "c" picks the scene drawn in each row; the row frame and the card are the same in all three
  function rowsHtml(res, W, view) {
    const now = Date.now(), offline = !!ERR;
    const srcList = (Array.isArray(DOC.sources) ? DOC.sources : []).filter((x) => x && typeof x === "object");
    const byIdSrc = new Map(srcList.map((x) => [String(x.id), x]));
    const card = (fn) => { try { return fn(); } catch { return ""; } };
    let h = "", first = true;
    for (const r of res) {
      const sc = view === "a" ? sceneA([r], { tiles: false, wall: false, W }) : view === "b" ? sceneB([r], { tiles: false, wall: false, W })
        : sceneC([r], { tiles: false, defs: first, wall: false, W, grow: true });
      first = false;
      // a scene that grew past W (more robots than one line of W holds) keeps the scale of a W-wide scene: its
      // extra width spills to the right of the row and scrolls, while the device card keeps its place
      const grown = sc.w > W ? +(sc.w / W).toFixed(4) : 0;
      const svgStyle = grown ? `width:min(calc(100% * ${grown}), ${sc.w}px);min-width:${Math.round(SCENE_MIN * grown)}px;max-width:none` : `max-width:${sc.w}px`;
      const real = (DOC.resources || []).includes(r) || (DOC.resources || []).some((x) => x && x.id === r.id);
      const cd = real ? card(() => rowCardHtml(r, sourceOf(r.id, byIdSrc), DOC.items, offline, now, false)) || brokenDeviceCard(r) : "";
      h += `<section class="devrow${cd ? "" : " nocard"}" data-res="${esc(r.id)}"><div class="nowscene devscene" data-scroll="${view === "c" ? "shop" : "scene|" + view}|${esc(cardKey(r, sourceOf(r.id, byIdSrc)))}"><svg viewBox="0 0 ${sc.w} ${sc.h}" style="${svgStyle}" role="group" aria-label="${esc(resLabel(r))}">${sc.svg}</svg></div>` +
        (cd ? `<div class="devside">${cd}</div>` : "") + `</section>`;
    }
    for (const x of srcList) {
      const solo = card(() => {
        const sid = String(x.id);
        if ((DOC.resources || []).some((r) => r && sourceOf(r.id, byIdSrc) === x)) return "";
        return rowCardHtml({ id: sid, label: x.label || (sid === "local" ? tr("thisPc") : sid), state: "unknown" }, x, null, offline, now, true);
      });
      if (solo) h += `<section class="devrow"><div class="devscene devempty">${esc(tr("devNoReport"))}</div><div class="devside">${solo}</div></section>`;
    }
    return `<div class="devrows">${h}</div>`;
  }
  // The Status area: status-only resources (STATUS_KINDS) as device cards in one responsive grid under the scenes
  function statusHtml(stat) {
    if (!stat.length) return "";
    const now = Date.now(), offline = !!ERR;
    const srcList = (Array.isArray(DOC.sources) ? DOC.sources : []).filter((x) => x && typeof x === "object");
    const byIdSrc = new Map(srcList.map((x) => [String(x.id), x]));
    const cards = stat.map((r) => { try { return rowCardHtml(r, sourceOf(r.id, byIdSrc), DOC.items, offline, now, false, { counts: true }); } catch { return brokenDeviceCard(r); } }).join("");
    return `<section class="nowstat" aria-label="${esc(tr("statusArea"))}"><h3 class="stath">${esc(tr("statusArea"))}</h3><div class="statgrid">${cards}</div></section>`;
  }

  // ── render ──
  // An answer that changes nothing on screen leaves the DOM alone: rebuilding the scenes every 5 s re-parsed and
  // re-laid out every SVG even when the picture was the same. The animation phase (--phNN, from the clock) is left
  // out of the comparison: it only makes a REBUILT scene continue its motion, and an untouched scene keeps moving.
  // The element must also still hold what was written (its first node is the same object).
  const phaseless = (html) => html.replace(/--ph\d+:-?[\d.]+s;?/g, "");
  const shownOf = (el, html) => ({ key: phaseless(html), node: el.firstChild });
  const sameAsShown = (shown, el, html) => !!(shown && shown.node && shown.node === el.firstChild && shown.key === phaseless(html));
  let shownNow = null, shownDevices = null;
  function render() {
    const root = document.getElementById(ROOT_ID);
    if (!root) return;
    // the animations run only while something runs (CSS: #now.now-still stops them all)
    if (root.classList) root.classList.toggle("now-still", !(DOC && (DOC.items || []).some((it) => it && it.state === "running")));
    // Views A, B and C share one frame: one row per resource (its scene on the left, its device card on the right).
    // The separate #devices column is hidden (by CSS, on this class) in them and is shown only by the list view.
    const rows = VIEW !== "list";
    const wide = typeof root.closest === "function" ? root.closest(".wide") : null;
    if (wide && wide.classList) wide.classList.toggle("rows", rows);
    DRAWN.clear(); // the device cards drawn by this render (scene rows and the Status area)
    // Status-only resources (STATUS_KINDS) get no work scene in views A, B and C: they are drawn as cards in the
    // Status area under the rows. The list view has no rows and no Status area, so there #devices keeps every card.
    const res = DOC ? model() : [];
    const stat = rows ? res.filter(isStatusRes) : [], work = stat.length ? res.filter((r) => !stat.includes(r)) : res;
    if (!rows) renderDevices();
    const tabs = [["a", "viewA"], ["b", "viewB"], ["c", "viewC"], ["list", "viewList"]]
      .map(([v, k]) => `<button role="tab" data-view="${v}" aria-selected="${VIEW === v}" tabindex="${VIEW === v ? 0 : -1}">${esc(tr(k))}</button>`).join("");
    let body;
    if (!DOC) body = `<div class="muted">${esc(ERR ? tr("noConn") : tr("loading"))}</div>`;
    else {
      const any = (DOC.items || []).length > 0;
      if (VIEW === "list") body = any ? listView(res) : `<div class="muted">${esc(tr("empty"))}</div>`;
      else {
        body = rowsHtml(work, sceneWidth(root), VIEW) + statusHtml(stat) + (any ? "" : `<div class="muted" style="margin-top:6px">${esc(tr("empty"))}</div>`) + summaryLine(work);
      }
      body += sourcesLine();
      if (ERR) body += `<div class="muted" style="margin-top:4px">⚠ ${esc(tr("noConn"))}</div>`;
      // card states are pruned only by a render that drew a set of cards (the list view draws none: it keeps them all)
      if (rows) pruneCards(DRAWN);
    }
    const html = `<div class="nowhead"><div class="nowtabs" role="tablist" aria-label="${esc(tr("title"))}">${tabs}</div></div>${body}`;
    if (!sameAsShown(shownNow, root, html)) {
      hoverId = null; // the DOM is replaced below: what is under the pointer is unknown until it moves
      // focus comes back to the same scene item, tab or card toggle after the rebuild
      const ae = document.activeElement;
      let keepFocus = null;
      if (ae && root.contains(ae)) for (const a of ["data-id", "data-view", "data-card"]) { const v = ae.getAttribute(a); if (v) { keepFocus = [a, v]; break; } }
      // horizontal scroll positions are kept per scene (key = source|resource), not by position in the page
      const scrollKey = (el, i) => (el.getAttribute && el.getAttribute("data-scroll")) || "#" + i;
      const keepScroll = new Map([...root.querySelectorAll(".nowscene, .nowtbl")].map((el, i) => [scrollKey(el, i), el.scrollLeft]));
      root.innerHTML = html;
      shownNow = shownOf(root, html);
      const scrolled = root.querySelectorAll(".nowscene, .nowtbl");
      [...scrolled].forEach((el, i) => { const left = keepScroll.get(scrollKey(el, i)); if (left) el.scrollLeft = left; });
      if (keepFocus) {
        const el = root.querySelector(`[${keepFocus[0]}="${CSS.escape(keepFocus[1])}"]`);
        if (el) { restoring = true; try { el.focus({ preventScroll: true }); } finally { restoring = false; } } // programmatic: no tooltip logic
      }
    }
    if (pinned) {
      const el = root.querySelector(`[data-id="${CSS.escape(pinned)}"]`);
      if (el && byId.has(pinned)) showPop(el); else hidePop(true);
    } else if (pop && !pop.hidden && (curTip === null || !byId.has(curTip))) {
      // a detail opened by hover or focus whose item is gone (expired, withdrawn, revoked) closes with it
      pop.hidden = true;
      curTip = null;
    }
  }

  // ── detail layer ──
  let pop = null;
  function popEl() {
    if (!pop) { pop = document.createElement("div"); pop.id = "nowpop"; pop.setAttribute("role", "tooltip"); pop.hidden = true; document.body.appendChild(pop); }
    return pop;
  }
  // the tooltip's label/value rows; the model row appears only when the item says something
  function popRows(it, r) {
    const mv = typeof it.model === "string" && it.model ? it.model : "", ev = typeof it.effort === "string" && it.effort ? it.effort : "";
    const mdl = [mv, ev].filter(Boolean).join(", ");
    return [
      [tr("kState"), `${STATE_GLYPH[it.state] || ""} ${tr(it.state)}`],
      [tr("kKind"), kindLabel(it.kind)],
      [tr("kWhere"), r ? resLabel(r) : ""],
      [tr("kOwner"), it.owner || ""],
      [tr(mv ? "kModel" : "kEffort"), mdl],
      [tr("kTime"), elapsed(it)],
      [tr("kProgress"), it.progress ? `${it.progress.done}/${it.progress.total}${it.progress.label ? " " + it.progress.label : ""}` : ""],
      [tr("kDetail"), it.detail || ""],
    ].filter(([, v]) => v);
  }
  // "Recent activity" of a PINNED detail (README, item activity): built only from the item's `activity` codes and
  // whole numbers (now-normalize.mjs keeps nothing else), each code through the fixed label table above; a code
  // without a label is skipped, never shown as written. → null when the item carries no activity.
  const ACT_SHOWN = 20; // event lines drawn (newest first); the rest is "+n more"
  const ACT_CATS = ["read", "search", "run", "edit", "web", "other"];
  const ACT_BAD = new Set(["reviewer_answer_missing", "run_end:error", "run_end:timeout"]);
  const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  function activityView(it, nowMs) {
    const a = it && it.activity;
    if (!a || typeof a !== "object" || Array.isArray(a)) return null;
    const start = Date.parse(it.startedAt);
    // how long ago "start + sec" was ("" without a usable start or number)
    const since = (sec) => (Number.isFinite(start) && intIn(sec, 0, 7 * 86400) ? dur(nowMs - (start + sec * 1000)) : "");
    const head = [];
    const ended = it.state === "done" || it.state === "failed" || it.state === "stopped";
    if (ended) head.push({ text: [`${STATE_GLYPH[it.state]} ${tr(it.state)}`, endedAgo(it)].filter(Boolean).join(", "), bad: it.state === "failed" });
    // progress joins the section only as numbers (a progress with its own label stays in the Progress row)
    const p = it.progress;
    const prog = !!p && !p.label && intIn(p.done, 0, 1e6) && intIn(p.total, 1, 1e6) && p.done <= p.total;
    if (prog) head.push({ text: tr(it.kind === "review" ? "actRound" : "actProg", p.done, p.total) });
    const tools = a.tools && typeof a.tools === "object" ? a.tools : {};
    const parts = [];
    for (const c of ACT_CATS) {
      const x = Object.hasOwn(tools, c) ? tools[c] : null;
      if (!x || !intIn(x.ok, 0, 1e9) || !intIn(x.err, 0, 1e9) || x.ok + x.err === 0) continue;
      parts.push(`${tr("tc_" + c)} ${x.ok + x.err}` + (x.err ? ` (${tr("actErr", x.err)})` : ""));
    }
    if (parts.length) head.push({ text: tr("actTools", parts.join(", ")) });
    const last = since(a.last);
    if (!ended && last) head.push({ text: tr("actLast", last) });
    const events = (Array.isArray(a.events) ? a.events : [])
      .filter((e) => e && typeof e.k === "string" && Object.hasOwn(L.en, "ev_" + e.k) && intIn(e.t, 0, 7 * 86400))
      .map((e) => { const s = since(e.t); return { label: tr("ev_" + e.k), ago: s ? tr("ago", s) : "", bad: ACT_BAD.has(e.k), t: e.t }; })
      .reverse() // newest first (the normalizer keeps them in time order)
      .sort((x, y) => y.t - x.t);
    if (!head.length && !events.length) return null;
    return { head, events: events.slice(0, ACT_SHOWN), more: Math.max(0, events.length - ACT_SHOWN), prog };
  }
  function activityHtml(v) {
    if (!v) return "";
    const head = v.head.map((h) => `<div${h.bad ? ' class="err"' : ""}>${esc(h.text)}</div>`).join("");
    const lines = v.events.map((e) => `<li${e.bad ? ' class="err"' : ""}>${esc(e.label)}${e.ago ? ` <span class="muted">${esc(e.ago)}</span>` : ""}</li>`).join("") +
      (v.more ? `<li class="muted">${esc(tr("more", v.more))}</li>` : "");
    return `<div class="pk">${esc(tr("kAct"))}</div>${head}${lines ? `<ul>${lines}</ul>` : ""}`;
  }
  function showPop(el) {
    // deadlines first: a detail never shows a value that expired since the last paint (the re-render shows the
    // pinned detail again only when its item is still there)
    if (expireDoc(Date.now())) { render(); return; }
    const it = byId.get(el.getAttribute("data-id"));
    if (!it) return;
    const r = (DOC.resources || []).find((x) => x.id === it.resource);
    // the activity section is drawn in a pinned detail only (a hover stays light); it then carries the progress line itself
    const act = pinned !== null && pinned === it.id ? activityView(it, Date.now()) : null;
    const rows = popRows(it, r).filter(([k]) => !(act && act.prog && k === tr("kProgress")));
    const kids = (it._kids || []).slice(0, 8).map((k) => `<li>${esc(STATE_GLYPH[k.state] || "")} ${esc(kindLabel(k.kind))}: ${esc(k.title)} <span class="muted">${esc(elapsed(k))}</span></li>`).join("");
    curTip = it.id;
    const p = popEl();
    p.innerHTML = `<div class="ph">${esc(it.title)}</div><dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>` +
      (kids ? `<div class="pk">${esc(tr("kSub"))}</div><ul>${kids}</ul>` : "") + activityHtml(act) + `<div class="hint">${esc(tr("pinHint"))}</div>`;
    p.hidden = false;
    const b = el.getBoundingClientRect();
    const pw = Math.min(act ? 420 : 320, window.innerWidth - 24);
    p.style.maxWidth = pw + "px";
    const ph = p.offsetHeight;
    let left = Math.min(Math.max(12, b.left + b.width / 2 - pw / 2), window.innerWidth - pw - 12);
    let top = b.bottom + 8;
    if (top + ph > window.innerHeight - 8) top = Math.max(8, b.top - ph - 8);
    p.style.left = left + "px";
    p.style.top = top + "px";
    document.querySelectorAll(`#${ROOT_ID} .it.active`).forEach((n) => n.classList.remove("active"));
    el.classList.add("active");
  }
  function hidePop(force) {
    if (pinned && !force) return;
    if (force) pinned = null;
    if (pop) pop.hidden = true;
    document.querySelectorAll(`#${ROOT_ID} .it.active`).forEach((n) => n.classList.remove("active"));
  }
  function togglePin(g) {
    const id = g.getAttribute("data-id");
    if (pinned === id) { hidePop(true); return; }
    pinned = id;
    showPop(g);
    poll(); // opening a detail asks for fresh data on the same single line (skipped while a request runs)
  }
  // Esc: ONE press closes ONE layer, by precedence, decided here and nowhere else.
  //   1. a menu is open: only the menu closes (menu.js does it and marks the event as handled)
  //   2. any tooltip is visible, pinned or shown by hover / focus: only the tooltip closes, and it is not shown
  //      again until the pointer leaves its item (or the focus moves to another item)
  //   3. views A, B and C (the list view draws no card): the card that has the focus collapses (every open drawn card when none has it);
  //      the focus stays on the card's toggle
  // Returns the layer that was closed: "menu" | "tip" | "cards" | "none".
  function onEscape(e) {
    if (!e || e.key !== "Escape") return "none";
    const de = document.documentElement;
    if (e.defaultPrevented || (de && de.classList && de.classList.contains("vx-menu-open"))) return "menu";
    if (pop && !pop.hidden) {
      // keep the tooltip from coming back only where something would bring it back: the item is under the pointer or focused
      const ae = document.activeElement, focusId = ae && ae.getAttribute ? ae.getAttribute("data-id") : null;
      tipOff = curTip !== null && (curTip === hoverId || curTip === focusId) ? curTip : null;
      hidePop(true);
      if (e.preventDefault) e.preventDefault();
      return "tip";
    }
    if (!DRAWN.size) return "none"; // no device card on the board (list view, or no card drawn)
    const ae = document.activeElement;
    const box = ae && ae.closest ? ae.closest("[data-cardbox]") : null;
    if (!escCards(box ? box.getAttribute("data-cardbox") : undefined)) return "none";
    if (e.preventDefault) e.preventDefault();
    return "cards";
  }
  function wire() {
    const root = document.getElementById(ROOT_ID);
    if (!root || root.__nowWired) return;
    root.__nowWired = true;
    const itOf = (e) => e.target.closest && e.target.closest(".it[data-id]");
    // a tooltip that Esc closed stays closed for its item until the pointer leaves it or the focus moves to another item
    // tipOff is cleared only when the pointer leaves that item, or the focus moves to a DIFFERENT item by the user
    const mayShow = (g) => !pinned && tipOff !== g.getAttribute("data-id");
    root.addEventListener("mouseover", (e) => { const g = itOf(e); if (!g) return; hoverId = g.getAttribute("data-id"); if (mayShow(g)) showPop(g); });
    root.addEventListener("pointermove", (e) => { const g = itOf(e); hoverId = g ? g.getAttribute("data-id") : null; });
    root.addEventListener("mouseout", (e) => { const g = itOf(e); if (g && !g.contains(e.relatedTarget)) { const id = g.getAttribute("data-id"); if (hoverId === id) hoverId = null; if (tipOff === id) tipOff = null; hidePop(false); } });
    root.addEventListener("focusin", (e) => {
      if (restoring) return; // the refresh gave the focus back: not a user action
      const g = itOf(e);
      if (!g) return;
      if (tipOff !== null && tipOff !== g.getAttribute("data-id")) tipOff = null;
      if (mayShow(g)) showPop(g);
    });
    root.addEventListener("focusout", () => hidePop(false));
    root.addEventListener("click", (e) => {
      const tab = e.target.closest("[data-view]");
      if (tab) { VIEW = tab.getAttribute("data-view"); lsSet("vx.now.view", VIEW); hidePop(true); render(); root.querySelector(`[data-view="${VIEW}"]`)?.focus(); return; }
      const cb = e.target.closest("[data-card]");
      if (cb) { toggleCard(cb.getAttribute("data-card")); return; }
      const g = itOf(e);
      if (!g) return;
      togglePin(g);
    });
    root.addEventListener("keydown", (e) => {
      const tab = e.target.closest("[data-view]");
      if (tab && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
        const i = VIEWS.indexOf(VIEW), n = VIEWS[(i + (e.key === "ArrowRight" ? 1 : VIEWS.length - 1)) % VIEWS.length];
        VIEW = n; lsSet("vx.now.view", VIEW); render(); root.querySelector(`[data-view="${VIEW}"]`)?.focus(); e.preventDefault(); return;
      }
      const g = itOf(e);
      // SVG <g> has no click(): pin directly (works for table rows too)
      if (g && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); togglePin(g); }
    });
    document.addEventListener("keydown", onEscape);
    window.addEventListener("scroll", () => { if (!pinned) hidePop(false); }, { passive: true });
  }

  // ── polling: ONE /api/now request per tab at a time ──
  // The 5 s tick, the return to the tab and a re-opened detail all use the same line: while a request runs they
  // do nothing, so the next request starts at the first tick after it ended or was cut at the 10 s deadline.
  // Answers are therefore shown in request order, which is the order the server committed them. A cut request
  // (deadline, or a restart) is never shown: its signal is checked right before the answer is taken, with
  // nothing in between. When an answer shows a change the tab must act on for a source (a new approval mark, a
  // new publishing id, publishing stopped, revoked), everything kept of that source is dropped and a new
  // request starts at once.
  const POLL_DEADLINE_MS = 10000;
  let flight = null; // the request in progress: { ac } (null = none)
  const lastSig = new Map(); // source id -> what the last shown answer said about its approval and publishing
  const pubId = (v) => (typeof v === "string" ? v.split(":")[0] : "");
  // Take an answer (synchronous). → true when a source's approval or publishing changed.
  function applyDoc(doc) {
    const changed = [];
    const seen = new Set();
    for (const s of Array.isArray(doc && doc.sources) ? doc.sources : []) {
      if (!s || typeof s !== "object" || s.kind === "local") continue;
      const id = String(s.id);
      seen.add(id);
      // `approvals` = the current marks of every address (a move between LAN and outside is no approval change)
      const sig = [typeof s.approvals === "string" ? s.approvals : s.approval || "", pubId(s.publishEpoch), s.withdrawn ? "w" : "", s.revoked ? "r" : ""].join("|");
      if (lastSig.has(id) && lastSig.get(id) !== sig) changed.push(id);
      lastSig.set(id, sig);
    }
    for (const id of [...lastSig.keys()]) if (!seen.has(id)) lastSig.delete(id);
    for (const id of changed) forgetSource(id);
    DOC = doc;
    ERR = null;
    expireDoc(Date.now()); // the browser's own clock: nothing already past its deadline is painted
    return changed.length > 0;
  }
  // Drop what the tab keeps of a source beyond the document: its cards' open/closed state and an open detail.
  function forgetSource(id) {
    for (const k of [...CARDS.keys()]) if (k.startsWith(id + "|")) CARDS.delete(k);
    if (pinned && pinned.startsWith(id + ":")) hidePop(true);
    if (curTip !== null && String(curTip).startsWith(id + ":") && pop && !pop.hidden) { pop.hidden = true; curTip = null; }
  }
  // restart: cut the request in progress (its answer is dropped) and send a new one
  function poll(restart) {
    if (flight) {
      if (!restart) return;
      flight.ac.abort();
      flight = null;
    }
    const f = { ac: new AbortController() };
    flight = f;
    const ac = f.ac;
    // covers the fetch AND reading the body; the line is free again at once, whatever the cut request does later
    const deadline = setTimeout(() => {
      ac.abort();
      if (flight !== f) return;
      flight = null;
      ERR = new Error("timeout");
      render();
    }, POLL_DEADLINE_MS);
    (async () => {
      let doc = null, err = null;
      try {
        const r = await fetch("/api/now", { cache: "no-store", signal: ac.signal });
        if (!r.ok) { ac.abort(); throw new Error("HTTP " + r.status); } // do not leave an error body open
        doc = await r.json();
      } catch (e) { err = e; }
      clearTimeout(deadline);
      if (flight !== f) return; // cut by a restart: the newer request owns the line
      flight = null;
      let again = false;
      if (!ac.signal.aborted && doc && typeof doc === "object") again = applyDoc(doc); // checked and taken in one step
      else ERR = err || new Error("aborted");
      ac.abort(); // a no-op once the body is read
      render();
      if (again) poll(true);
    })();
  }
  function schedule() {
    clearInterval(timer);
    timer = setInterval(() => {
      let paused = false;
      try { paused = typeof window.__vxPaused === "function" ? window.__vxPaused() : false; } catch { /* none */ }
      if (!document.hidden && !paused) poll();
    }, POLL_MS);
    // deadlines are enforced by their own timer: values go on time even when polling stops or lags
    clearInterval(expiryTimer);
    expiryTimer = setInterval(() => { if (expireDoc(Date.now())) render(); }, 1000);
  }
  let expiryTimer = null;

  function start() {
    if (!document.getElementById(ROOT_ID)) return;
    wire();
    render();
    poll();
    schedule();
    // back on the tab: deadlines are checked before the first paint, then the same single line asks for news
    document.addEventListener("visibilitychange", () => { if (document.hidden) return; expireDoc(Date.now()); render(); poll(); });
    // the page's language switch re-renders labels on the next paint
    document.getElementById("lang")?.addEventListener("change", () => setTimeout(render, 0));
    // a row's scene (views A, B and C) is drawn to the room the row has, so a resize redraws it (once the resizing pauses)
    let rt = null;
    window.addEventListener("resize", () => { if (VIEW === "list") return; clearTimeout(rt); rt = setTimeout(render, 150); });
  }
  window.__vxNowTest = { figure: (it) => figure(it, 100, 100), onEscape, showTip: (el) => showPop(el), activityView, activityHtml, tipVisible: () => !!(pop && !pop.hidden), rowCard: rowCardHtml, sparkline, memBar: (m) => { const p = memParse(m); return p ? memBarHtml(p, false) : ""; }, meterLabel, toggleCard, escCards, cardKey, cards: () => new Map([...CARDS].map(([k, v]) => [k, { ...v, open: cardOpen(v) }])), popRows, devices: deviceCardsHtml, model: () => model(), list: () => listView(model()), sceneC: () => sceneC(model()).svg, groups: () => model().filter((r) => r.flat).map((r) => deskGroups(r)), set: (d) => { DOC = d; render(); }, view: (v) => { VIEW = v; render(); }, poll: (restart) => poll(restart), inflight: () => !!flight, expire: (t) => expireDoc(t), doc: () => DOC, err: () => ERR, pin: (id) => { pinned = id; }, pinned: () => pinned, schedule: () => schedule() };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
