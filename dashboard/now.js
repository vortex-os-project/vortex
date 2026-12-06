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
      title: "지금 돌아가는 일", viewA: "기계와 줄", viewB: "컨베이어", viewC: "픽셀 가게", viewList: "목록",
      thisPc: "이 PC", empty: "지금 돌아가는 일이 없습니다.", loading: "불러오는 중…", noConn: "자료를 못 받았습니다",
      running: "도는 중", queued: "줄 서 있음", held: "보류", waiting: "대기", done: "끝남", failed: "실패", stopped: "멈춤", unknown: "확인 안 됨",
      session: "세션", subagent: "서브에이전트", shell: "백그라운드 명령", review: "교차 검토", schedule: "예약", other: "작업",
      kState: "상태", kKind: "종류", kWhere: "자리", kOwner: "주인", kTime: "경과", kDetail: "내용", kProgress: "진행", kSub: "딸린 일",
      ago: (s) => `${s} 전`, sec: "초", min: "분", hr: "시간", day: "일",
      srcOk: "갱신", srcStale: "오래됨", srcErr: "연결 안 됨", quiet: (n) => `쉬는 세션 ${n}개는 숨김`,
      inLine: (n) => `줄 ${n}건`, slot: (n) => `칸${n}`, freeSlot: "빈 칸", more: (n) => `외 ${n}건`, pinHint: "누르면 고정, 다시 누르거나 Esc로 닫음",
      rs_busy: "바쁨", rs_maint: "정비 중", rs_down: "꺼짐", tblWhat: "일", tblWhere: "자리", tblState: "상태", tblTime: "경과",
    },
    en: {
      title: "Running now", viewA: "Machines", viewB: "Conveyor", viewC: "Pixel shop", viewList: "List",
      thisPc: "This PC", empty: "Nothing is running right now.", loading: "Loading…", noConn: "No data received",
      running: "running", queued: "queued", held: "held", waiting: "idle", done: "done", failed: "failed", stopped: "stopped", unknown: "unconfirmed",
      session: "session", subagent: "sub-agent", shell: "background command", review: "cross-check", schedule: "scheduled", other: "task",
      kState: "State", kKind: "Kind", kWhere: "Where", kOwner: "Owner", kTime: "Elapsed", kDetail: "Detail", kProgress: "Progress", kSub: "Sub-tasks",
      ago: (s) => `${s} ago`, sec: "s", min: "m", hr: "h", day: "d",
      srcOk: "updated", srcStale: "stale", srcErr: "unreachable", quiet: (n) => `${n} idle session(s) hidden`,
      inLine: (n) => `${n} in line`, slot: (n) => `slot ${n}`, freeSlot: "free", more: (n) => `+${n} more`, pinHint: "Click to pin; click again or Esc to close",
      rs_busy: "busy", rs_maint: "maintenance", rs_down: "down", tblWhat: "Task", tblWhere: "Where", tblState: "State", tblTime: "Elapsed",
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
  function elapsed(it) {
    const end = it.endedAt ? Date.parse(it.endedAt) : Date.now();
    const start = Date.parse(it.state === "queued" ? (it.queuedAt || it.startedAt) : it.startedAt);
    return Number.isFinite(start) ? dur(end - start) : "";
  }

  // ── model ──
  // free-text kinds from a source are shown as written; only these get a translated label
  const KNOWN_KINDS = ["session", "subagent", "shell", "review", "schedule", "other"];
  const kindLabel = (k) => (KNOWN_KINDS.includes(k) ? tr(k) : String(k ?? ""));
  const STATE_CLS = { running: "run", queued: "wait", held: "held", waiting: "idle", done: "done", failed: "bad", stopped: "done", unknown: "unk" };
  const STATE_GLYPH = { running: "●", queued: "◔", held: "⏸", waiting: "○", done: "✓", failed: "✕", stopped: "■", unknown: "?" };
  function resLabel(r) { return r.label || (r.kind === "pc" ? tr("thisPc") : r.id.replace(/^[^:]+:/, "")); }
  function model() {
    const res = (DOC.resources || []).map((r) => ({ ...r, top: [] }));
    const resMap = new Map(res.map((r) => [r.id, r]));
    const kids = new Map();
    byId = new Map();
    for (const it of DOC.items || []) {
      byId.set(it.id, it);
      if (it.parent) { if (!kids.has(it.parent)) kids.set(it.parent, []); kids.get(it.parent).push(it); }
    }
    let orphan = null;
    for (const it of DOC.items || []) {
      if (it.parent && byId.has(it.parent)) continue;
      let r = resMap.get(it.resource);
      if (!r) {
        if (!orphan) { orphan = { id: "_other", label: "", kind: "other", state: "unknown", top: [] }; res.push(orphan); }
        r = orphan;
      }
      r.top.push(it);
    }
    for (const it of DOC.items || []) it._kids = kids.get(it.id) || [];
    // Pictures: on a resource without fixed slots (this PC) every sub-task gets its own
    // figure — the background work IS the point there. The list keeps the hierarchy.
    for (const r of res) {
      r.roots = r.top.slice();
      r.flat = !r.slots;
      if (r.flat) for (const it of r.roots) r.top.push(...it._kids);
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
  // width-aware clip: Hangul/CJK glyphs are about 1em wide, Latin about 0.6em
  const glyphW = (ch, px) => (ch.codePointAt(0) >= 0x1100 ? px : px * 0.6);
  function clipW(str, maxPx, px = 12.5) {
    const s = String(str || "");
    if (textW(s, px) <= maxPx) return s;
    let w = px * 0.8, out = ""; // room for the ellipsis
    for (const ch of s) { w += glyphW(ch, px); if (w > maxPx) break; out += ch; }
    return out + "…";
  }
  const textW = (str, px = 12.5) => { let w = 0; for (const ch of String(str || "")) w += glyphW(ch, px); return w; };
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
  function resMeters(r, x, y, w) {
    let s = "";
    (r.meters || []).slice(0, 3).forEach((m, i) => {
      const frac = m.max ? Math.max(0, Math.min(1, m.value / m.max)) : null;
      const yy = y + i * 20;
      s += T(x, yy + 9, clip(m.label, 10), "sm");
      if (frac !== null) s += `<rect class="gtrack" x="${x + 70}" y="${yy}" width="${w - 170}" height="9" rx="2"/><rect class="gfill${frac > 0.9 ? " hot" : ""}" x="${x + 70}" y="${yy}" width="${((w - 170) * frac).toFixed(1)}" height="9" rx="2"/>`;
      s += T(x + w - 4, yy + 9, `${m.value}${m.max ? "/" + m.max : ""}${m.unit || ""}`, "tm", "end");
    });
    return s;
  }
  const resState = (r) => r.state && r.state !== "ok" && r.state !== "unknown" ? ` · ${r.state === "maint" ? "🔧 " : r.state === "down" ? "⛔ " : ""}${tr("rs_" + r.state)}` : "";

  // ── view A: machines and queues ──
  function sceneA(res) {
    const W = 1120; let y = 12, s = "";
    for (const r of res) {
      FLAT = r.flat;
      // hard cap: the server already clamps, but never draw an unbounded number of boxes
      const slots = Math.min(32, Math.max(1, r.slots || r.running.length || 1));
      const leftAligned = !(r.queued.length || r.slots);
      const winW = leftAligned
        ? Math.max(150, Math.min(250, Math.floor((W - 120) / Math.min(slots, 4)) - 8))
        : Math.max(130, Math.min(200, Math.floor(560 / Math.min(slots, 4))));
      const rows = Math.ceil(slots / 4);
      const meterH = (r.meters || []).length ? Math.min(3, r.meters.length) * 20 + 8 : 0;
      const h = 80 + rows * 128 + meterH + (r.idle.length || r.finished.length ? 44 : 0);
      s += zone(16, y, W - 32, h, resLabel(r) + resState(r), r.note ? clip(r.note, 60) : "");
      // machine body on the right, queue walks in from the left
      const mx = leftAligned ? 36 : W - 32 - Math.min(slots, 4) * (winW + 8) - 24, my = y + 34;
      const mw = Math.min(slots, 4) * (winW + 8) + 16, mh = rows * 128 + 8;
      s += `<rect class="machine${r.state === "down" || r.state === "maint" ? " off" : ""}" x="${mx}" y="${my}" width="${mw}" height="${mh}" rx="10"/>`;
      for (let i = 0; i < slots; i++) {
        const col = i % 4, row = Math.floor(i / 4);
        const wx = mx + 8 + col * (winW + 8), wy = my + 8 + row * 128;
        const it = r.running[i];
        if (!it) {
          s += `<rect class="win" x="${wx}" y="${wy}" width="${winW}" height="120" rx="3"/><rect class="slot-empty" x="${wx + 10}" y="${wy + 22}" width="${winW - 20}" height="88" rx="3"/>` +
            T(wx + 8, wy + 15, tr("slot", i + 1), "sm") + T(wx + winW / 2, wy + 70, tr("freeSlot"), "lbl", "middle");
          continue;
        }
        const inner = `<rect class="win" x="${wx}" y="${wy}" width="${winW}" height="120" rx="3"/>` +
          T(wx + 8, wy + 15, r.slots ? tr("slot", i + 1) : clipW(kindLabel(it.kind), winW - 84, 11), "sm") + badge(wx + winW - 6, wy + 15, it, "end") +
          person(wx + winW / 2, wy + 34, bodyCls(it), it.state === "running") +
          T(wx + winW / 2, wy + 98, clipW(it.title + kidsNote(it), winW - 12), "lbl", "middle") +
          T(wx + winW / 2, wy + 113, elapsed(it), "tm", "middle") +
          (it.progress ? `<rect class="gtrack" x="${wx + 10}" y="${wy + 82}" width="${winW - 20}" height="5" rx="2"/><rect class="gfill" x="${wx + 10}" y="${wy + 82}" width="${((winW - 20) * Math.min(1, it.progress.done / it.progress.total)).toFixed(1)}" height="5" rx="2"/>` : "");
        s += G(it, inner, [wx, wy, winW, 120]);
      }
      if (r.running.length > slots) s += T(mx + mw, my + mh + 14, tr("more", r.running.length - slots), "sm", "end");
      // queue
      const qy = my + 30, room = mx - 60;
      const per = 78, fit = Math.max(1, Math.floor(room / per));
      s += r.queued.length ? T(36, y + 44, tr("inLine", r.queued.length), "sm") : "";
      r.queued.slice(0, fit).forEach((it, k) => {
        const cx = mx - 40 - k * per;
        s += G(it, person(cx, qy, "body-wait", false) + T(cx, qy + 62, clipW(it.title, per - 6), "lbl", "middle") +
          T(cx, qy + 76, (it.rank != null ? "#" + it.rank + " " : "") + elapsed(it), "tm", "middle"), [cx - 36, qy - 14, 72, 96]);
      });
      if (r.queued.length > fit) s += T(40, qy + 40, tr("more", r.queued.length - fit), "sm");
      if (meterH) s += resMeters(r, mx, my + mh + 10, mw);
      // idle / finished strip along the bottom
      const sy = y + h - 30;
      let sx = 36;
      for (const it of [...r.idle, ...r.finished].slice(0, 8)) {
        const label = `${STATE_GLYPH[it.state]} ${clip(it.title, 16)}`;
        const w = 30 + label.length * 9;
        if (sx + w > W - 40) break;
        s += G(it, `<rect class="chip" x="${sx}" y="${sy - 14}" width="${w}" height="22" rx="11"/>` + T(sx + w / 2, sy + 1, label, `sm b-${STATE_CLS[it.state]}`, "middle"), [sx, sy - 14, w, 22]);
        sx += w + 8;
      }
      y += h + 14;
    }
    return { svg: s, w: W, h: y };
  }

  // ── view B: conveyor ──
  function sceneB(res) {
    const W = 1120; let y = 12, s = "";
    for (const r of res) {
      FLAT = r.flat;
      const h = 170 + ((r.meters || []).length ? 30 : 0);
      s += zone(16, y, W - 32, h, resLabel(r) + resState(r), r.note ? clip(r.note, 60) : "");
      const by = y + 108;
      s += `<rect class="belt" x="36" y="${by}" width="${W - 72}" height="18" rx="9"/><line class="beltline" x1="44" y1="${by + 9}" x2="${W - 44}" y2="${by + 9}"/>`;
      for (let x = 50; x < W - 50; x += 60) s += `<circle class="roller" cx="${x}" cy="${by + 9}" r="5"/>`;
      // station
      const sx = 420, sw = 300;
      s += `<rect class="presshead" x="${sx}" y="${y + 32}" width="${sw}" height="22" rx="3"/>` + T(sx + sw / 2, y + 47, `${resLabel(r)} · ${r.running.length}${r.slots ? "/" + r.slots : ""}`, "sm", "middle");
      const n = Math.max(1, Math.min(4, r.running.length || 1));
      r.running.slice(0, 4).forEach((it, i) => {
        const cx = sx + (sw / n) * (i + 0.5);
        s += G(it, `<g class="${it.state === "running" ? "press-anim" : ""}"><rect class="piston" x="${cx - 4}" y="${y + 54}" width="8" height="18"/></g>` +
          `<rect class="box" x="${cx - 20}" y="${by - 30}" width="40" height="30" rx="2"/><path class="boxtape" d="M${cx} ${by - 30} L${cx} ${by}"/>` +
          T(cx, by + 36, clipW(it.title + kidsNote(it), sw / n - 8), "lbl", "middle") + T(cx, by + 50, elapsed(it), "tm", "middle"),
          [cx - sw / n / 2 + 4, y + 30, sw / n - 8, 128]);
      });
      if (r.running.length > 4) s += T(sx + sw, by + 64, tr("more", r.running.length - 4), "sm", "end");
      // waiting parcels on the left, nearest the station first
      const waiting = [...r.queued, ...r.idle];
      waiting.slice(0, 4).forEach((it, k) => {
        const cx = sx - 50 - k * 92;
        s += G(it, `<rect class="${it.state === "queued" ? "boxwait" : "box held"}" x="${cx - 18}" y="${by - 26}" width="36" height="26" rx="2"/>` +
          T(cx, by - 32, clipW(it.title, 86, 11), "sm", "middle") + T(cx, by + 36, elapsed(it), "tm", "middle"), [cx - 44, by - 46, 88, 90]);
      });
      if (waiting.length > 4) s += T(40, by - 34, tr("more", waiting.length - 4), "sm");
      // finished parcels on the right
      r.finished.slice(0, 4).forEach((it, k) => {
        const cx = sx + sw + 56 + k * 80;
        s += G(it, `<rect class="box${it.state === "done" ? "" : " held"}" x="${cx - 16}" y="${by - 24}" width="32" height="24" rx="2"/>` +
          T(cx, by - 8, STATE_GLYPH[it.state] || "?", `lbl b-${STATE_CLS[it.state] || "unk"}`, "middle") +
          T(cx, by + 36, clipW(it.title, 76, 11), "sm", "middle"), [cx - 38, by - 30, 76, 80]);
      });
      if ((r.meters || []).length) s += resMeters({ meters: r.meters.slice(0, 1) }, 36, y + h - 26, 360);
      y += h + 14;
    }
    return { svg: s, w: W, h: y };
  }

  // ── view C: pixel shop ──
  // 20x36 pixel figure drawn at 1.6x
  function sprite(x, y, body, anim) {
    return `<g class="${anim ? "bob" : ""}"><g transform="translate(${x} ${y}) scale(1.6)"><rect class="pskin" x="4" y="0" width="12" height="12"/><rect class="peye" x="7" y="4" width="2" height="2"/><rect class="peye" x="11" y="4" width="2" height="2"/>` +
      `<rect class="${body}" x="0" y="12" width="20" height="16"/><rect class="pleg" x="3" y="28" width="5" height="8"/><rect class="pleg" x="12" y="28" width="5" height="8"/></g></g>`;
  }
  function sceneC(res) {
    const W = 1120; let y = 12, s = "";
    for (const r of res) {
      FLAT = r.flat;
      const h = 210;
      s += `<rect class="wall" x="16" y="${y}" width="${W - 32}" height="${h}" rx="3"/>`;
      for (let x = 16, k = 0; x < W - 32; x += 40, k++) s += `<rect class="${k % 2 ? "aw1" : "aw2"}" x="${x}" y="${y}" width="${Math.min(40, W - 32 - x)}" height="18"/>`;
      const sign = resLabel(r) + resState(r);
      s += `<rect class="pxsign${r.state === "maint" ? " gold" : ""}" x="40" y="${y + 28}" width="${Math.max(120, textW(sign) + 32)}" height="26"/>` + T(56, y + 46, sign, "lbl");
      if (r.note) s += T(W - 40, y + 46, clip(r.note, 60), "sm", "end");
      const cy = y + 168; // counter top
      const cx0 = 470;
      s += `<rect class="pxdesk" x="${cx0 - 20}" y="${cy}" width="${W - cx0 - 20}" height="14"/>`;
      // staff behind the counter = running
      const per = 92, cap = Math.max(1, Math.floor((W - cx0 - 40) / per));
      r.running.slice(0, cap).forEach((it, i) => {
        const x = cx0 + i * per;
        s += G(it, sprite(x, cy - 58, it.kind === "session" ? "pstaff" : "pbot", it.state === "running") +
          `<rect class="pxmon" x="${x + 38}" y="${cy - 22}" width="26" height="20"/>` +
          T(x + 30, cy - 66, clipW(it.title + kidsNote(it), per - 6, 11), "sm", "middle") + T(x + 30, cy + 30, elapsed(it), "tm2", "middle"), [x - 12, cy - 82, per - 4, 120]);
      });
      if (r.running.length > cap) s += T(W - 40, cy + 30, tr("more", r.running.length - cap), "sm", "end");
      if (!r.running.length) s += `<rect class="shutter" x="${cx0}" y="${cy - 60}" width="220" height="58"/><rect class="shutter2" x="${cx0}" y="${cy - 40}" width="220" height="4"/>` + T(cx0 + 110, cy - 66, tr("freeSlot"), "sm", "middle");
      // customers in line = queued, then idle (dim)
      const line = [...r.queued, ...r.idle];
      const lper = 80, lcap = Math.max(1, Math.floor((cx0 - 80) / lper));
      line.slice(0, lcap).forEach((it, k) => {
        const x = cx0 - 90 - k * lper;
        s += G(it, `<g class="${it.state === "queued" ? "" : "held"}">${sprite(x, cy - 44, ["pbody1", "pbody2", "pbody3"][k % 3], false)}</g>` +
          T(x + 16, cy - 52, clipW(it.title, lper - 6, 11), "sm", "middle") + T(x + 16, cy + 30, elapsed(it), "tm2", "middle"), [x - 22, cy - 68, lper - 4, 106]);
      });
      if (line.length > lcap) s += T(40, cy - 60, tr("more", line.length - lcap), "sm");
      if (r.finished.length) {
        const count = (st) => r.finished.filter((i) => i.state === st).length;
        const parts = [["done", "✓"], ["failed", "✕"], ["stopped", "■"]].filter(([st]) => count(st)).map(([st, g]) => `${g} ${count(st)}`);
        s += T(W - 40, y + h - 10, parts.join("  "), "sm", "end");
      }
      y += h + 14;
    }
    return { svg: s, w: W, h: y };
  }

  // ── view D: list ──
  function listView(res) {
    let h = `<div class="nowtbl"><table><thead><tr><th>${esc(tr("tblWhat"))}</th><th>${esc(tr("tblWhere"))}</th><th>${esc(tr("tblState"))}</th><th>${esc(tr("tblTime"))}</th></tr></thead><tbody>`;
    const row = (it, r, depth) => `<tr class="it s-${STATE_CLS[it.state] || "unk"}" data-id="${esc(it.id)}" tabindex="0">` +
      `<td style="padding-left:${8 + depth * 18}px">${depth ? "└ " : ""}<span class="kind">${esc(kindLabel(it.kind))}</span> ${esc(it.title)}</td>` +
      `<td>${esc(resLabel(r))}</td><td><span class="pill ${pillCls(it.state)}">${esc(STATE_GLYPH[it.state] + " " + tr(it.state))}</span></td><td class="t">${esc(elapsed(it))}</td></tr>`;
    for (const r of res) for (const it of r.roots) {
      h += row(it, r, 0);
      for (const k of it._kids) h += row(k, r, 1);
    }
    return h + "</tbody></table></div>";
  }
  const pillCls = (st) => st === "running" ? "ok" : st === "queued" || st === "unknown" ? "warn" : st === "failed" ? "bad" : "info";

  // ── sources line ──
  function sourcesLine() {
    const parts = (DOC.sources || []).map((s) => {
      const label = s.kind === "local" ? tr("thisPc") : s.label || s.id;
      if (s.kind === "local") return `<span class="ms"><span class="led on"></span>${esc(label)}${s.quietSessions ? ` <span class="muted">· ${esc(tr("quiet", s.quietSessions))}</span>` : ""}</span>`;
      const when = s.generatedAt ? tr("ago", dur(Date.now() - Date.parse(s.generatedAt))) : "";
      if (!s.ok && !s.generatedAt) return `<span class="ms bad"><span class="led"></span>${esc(label)} · ${esc(tr("srcErr"))}${s.error ? ` (${esc(s.error)})` : ""}</span>`;
      const warn = s.stale || !s.ok;
      return `<span class="ms${warn ? " stale" : ""}"><span class="led ${warn ? "warn" : "on"}"></span>${esc(label)} · ${esc(warn ? tr(s.ok ? "srcStale" : "srcErr") : tr("srcOk"))} ${esc(when)}${s.error ? ` (${esc(s.error)})` : ""}</span>`;
    });
    const notes = (DOC.notices || []).map((n) => `<span class="ms ${n.level === "info" ? "" : n.level === "bad" ? "bad" : "stale"}">${esc(n.text)}</span>`);
    return `<div class="nowsrc">${parts.join("")}${notes.join("")}</div>`;
  }

  // ── render ──
  function render() {
    const root = document.getElementById(ROOT_ID);
    if (!root) return;
    const tabs = [["a", "viewA"], ["b", "viewB"], ["c", "viewC"], ["list", "viewList"]]
      .map(([v, k]) => `<button role="tab" data-view="${v}" aria-selected="${VIEW === v}" tabindex="${VIEW === v ? 0 : -1}">${esc(tr(k))}</button>`).join("");
    let body;
    if (!DOC) body = `<div class="muted">${esc(ERR ? tr("noConn") : tr("loading"))}</div>`;
    else {
      const res = model();
      const any = (DOC.items || []).length > 0;
      if (VIEW === "list") body = any ? listView(res) : `<div class="muted">${esc(tr("empty"))}</div>`;
      else {
        const sc = (VIEW === "b" ? sceneB : VIEW === "c" ? sceneC : sceneA)(res);
        body = `<div class="nowscene"><svg viewBox="0 0 ${sc.w} ${sc.h}" role="group" aria-label="${esc(tr("title"))}">${sc.svg}</svg></div>` +
          (any ? "" : `<div class="muted" style="margin-top:6px">${esc(tr("empty"))}</div>`);
      }
      body += sourcesLine();
      if (ERR) body += `<div class="muted" style="margin-top:4px">⚠ ${esc(tr("noConn"))}</div>`;
    }
    const keepFocus = document.activeElement && root.contains(document.activeElement) ? document.activeElement.getAttribute("data-id") || document.activeElement.getAttribute("data-view") : null;
    const keepScroll = [...root.querySelectorAll(".nowscene, .nowtbl")].map((el) => [el.className, el.scrollLeft]);
    root.innerHTML = `<div class="nowhead"><div class="nowtabs" role="tablist" aria-label="${esc(tr("title"))}">${tabs}</div></div>${body}`;
    for (const [cls, left] of keepScroll) { const el = root.querySelector("." + cls); if (el && left) el.scrollLeft = left; }
    if (keepFocus) {
      const el = root.querySelector(`[data-id="${CSS.escape(keepFocus)}"], [data-view="${CSS.escape(keepFocus)}"]`);
      if (el) el.focus({ preventScroll: true });
    }
    if (pinned) {
      const el = root.querySelector(`[data-id="${CSS.escape(pinned)}"]`);
      if (el && byId.has(pinned)) showPop(el); else hidePop(true);
    }
  }

  // ── detail layer ──
  let pop = null;
  function popEl() {
    if (!pop) { pop = document.createElement("div"); pop.id = "nowpop"; pop.setAttribute("role", "tooltip"); pop.hidden = true; document.body.appendChild(pop); }
    return pop;
  }
  function showPop(el) {
    const it = byId.get(el.getAttribute("data-id"));
    if (!it) return;
    const r = (DOC.resources || []).find((x) => x.id === it.resource);
    const rows = [
      [tr("kState"), `${STATE_GLYPH[it.state] || ""} ${tr(it.state)}`],
      [tr("kKind"), kindLabel(it.kind)],
      [tr("kWhere"), r ? resLabel(r) : ""],
      [tr("kOwner"), it.owner || ""],
      [tr("kTime"), elapsed(it)],
      [tr("kProgress"), it.progress ? `${it.progress.done}/${it.progress.total}${it.progress.label ? " " + it.progress.label : ""}` : ""],
      [tr("kDetail"), it.detail || ""],
    ].filter(([, v]) => v);
    const kids = (it._kids || []).slice(0, 8).map((k) => `<li>${esc(STATE_GLYPH[k.state] || "")} ${esc(kindLabel(k.kind))}: ${esc(k.title)} <span class="muted">${esc(elapsed(k))}</span></li>`).join("");
    const p = popEl();
    p.innerHTML = `<div class="ph">${esc(it.title)}</div><dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>` +
      (kids ? `<div class="pk">${esc(tr("kSub"))}</div><ul>${kids}</ul>` : "") + `<div class="hint">${esc(tr("pinHint"))}</div>`;
    p.hidden = false;
    const b = el.getBoundingClientRect();
    const pw = Math.min(320, window.innerWidth - 24);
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
    if (pinned === id) hidePop(true); else { pinned = id; showPop(g); }
  }
  function wire() {
    const root = document.getElementById(ROOT_ID);
    if (!root || root.__nowWired) return;
    root.__nowWired = true;
    const itOf = (e) => e.target.closest && e.target.closest(".it[data-id]");
    root.addEventListener("mouseover", (e) => { const g = itOf(e); if (g && !pinned) showPop(g); });
    root.addEventListener("mouseout", (e) => { const g = itOf(e); if (g && !g.contains(e.relatedTarget)) hidePop(false); });
    root.addEventListener("focusin", (e) => { const g = itOf(e); if (g && !pinned) showPop(g); });
    root.addEventListener("focusout", () => hidePop(false));
    root.addEventListener("click", (e) => {
      const tab = e.target.closest("[data-view]");
      if (tab) { VIEW = tab.getAttribute("data-view"); lsSet("vx.now.view", VIEW); hidePop(true); render(); root.querySelector(`[data-view="${VIEW}"]`)?.focus(); return; }
      const g = itOf(e);
      if (!g) return;
      const id = g.getAttribute("data-id");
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
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") hidePop(true); });
    window.addEventListener("scroll", () => { if (!pinned) hidePop(false); }, { passive: true });
  }

  async function poll() {
    try {
      const r = await fetch("/api/now", { cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      DOC = await r.json();
      ERR = null;
    } catch (e) { ERR = e; }
    render();
  }
  function schedule() {
    clearInterval(timer);
    timer = setInterval(() => {
      let paused = false;
      try { paused = typeof window.__vxPaused === "function" ? window.__vxPaused() : false; } catch { /* none */ }
      if (!document.hidden && !paused) poll();
    }, POLL_MS);
  }

  function start() {
    if (!document.getElementById(ROOT_ID)) return;
    wire();
    render();
    poll();
    schedule();
    document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
    // the page's language switch re-renders labels on the next paint
    document.getElementById("lang")?.addEventListener("change", () => setTimeout(render, 0));
  }
  window.__vxNowTest = { model: () => model(), set: (d) => { DOC = d; render(); }, view: (v) => { VIEW = v; render(); } };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
