// Dashboard pixel-shop rows and device cards (PR D): row structure, card shapes, state priority, sparkline,
// memory bar, label i18n, interaction state across re-renders. Page-less: now.js runs in a vm sandbox.
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const nowJs = readFileSync(fileURLToPath(new URL("../dashboard/now.js", import.meta.url)), "utf8");
const page = readFileSync(fileURLToPath(new URL("../dashboard/index.html", import.meta.url)), "utf8");
let fails = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  " + String(detail).slice(0, 400)}`); if (!ok) fails++; };

// A sandbox with a fake #now element inside a fake .wide, so render() really runs.
function sandbox(lang = "en", extra = {}) {
  const wide = { classes: new Set(), classList: { toggle(c, on) { if (on) wide.classes.add(c); else wide.classes.delete(c); } } };
  const mk = () => ({ innerHTML: "", contains: () => false, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, getAttribute: () => null });
  const els = { now: { ...mk(), closest: (s) => (s === ".wide" ? wide : null), ev: {}, addEventListener(t, f) { this.ev[t] = f; } }, devices: mk(), lang: mk() };
  const sb = {
    document: { getElementById: (id) => els[id] ?? null, createElement: () => { throw new Error("no canvas"); }, readyState: "complete", addEventListener() {}, activeElement: null, querySelectorAll: () => [] },
    location: { hash: "" }, navigator: { language: lang }, localStorage: { getItem: () => null, setItem() {} }, console,
    Date, AbortController, setTimeout, clearTimeout, addEventListener() {}, setInterval() {}, clearInterval() {}, fetch: () => new Promise(() => {}), CSS: { escape: (s) => s }, ...extra,
  };
  sb.window = sb;
  vm.runInNewContext(nowJs, sb);
  return { hook: sb.__vxNowTest, els, wide, sb };
}
const plain = (h) => h.replace(/<[^>]*>/g, "");
const iso = (s) => new Date(Date.now() - s * 1000).toISOString();
const fresh = (id, extra = {}) => ({ id, kind: "remote", ok: true, stale: false, generatedAt: iso(10), ...extra });
const hist = (v) => ({ step: 5, end: Date.now(), v });
const mem = { label: "Unified memory", total: 128, used: 94, unit: "GiB", safety: 8, note: "stay resident", parts: [{ label: "model-a", size: 40, kind: "model" }, { label: "OS <b>x</b>", size: 12, kind: "system" }] };
const doc = (resources, sources, items = []) => ({ resources, items, sources, notices: [] });
const res = (id, extra = {}) => ({ id, label: id, kind: "gpu", state: "ok", slots: 2, ...extra });

// ---- row structure: views A, B and C share one row frame; #devices only in the list view
{
  const { hook, els, wide } = sandbox("en");
  const d = doc([res("a:gpu", { meters: [{ label: "CPU", value: 5, unit: "%" }] }), res("b:cpu", { slots: undefined, kind: "pc" })], [fresh("a"), fresh("b"), { id: "quiet", ok: false, stale: true }]);
  hook.set(d); hook.view("c");
  const h = els.now.innerHTML;
  check("pixel shop: one row per resource, each with its scene and its card", (h.match(/<section class="devrow/g) || []).length === 3 && (h.match(/<svg viewBox/g) || []).length === 2 && (h.match(/class="devside"/g) || []).length === 3, h.slice(0, 300));
  check("pixel shop: the scene sits left of the card inside the same row", /<section class="devrow[^"]*" data-res="a:gpu"><div class="nowscene devscene" data-scroll="shop\|a\|a:gpu"><svg[\s\S]*?<\/svg><\/div><div class="devside"><article class="devcard dev2/.test(h));
  check("pixel shop: the robot symbols are defined once (first row only)", (h.match(/id="rbw"/g) || []).length === 1);
  check("pixel shop: the scene has no frame of its own (no wall rect) and is drawn at 1x (max-width = its width)", !h.includes('class="wall"') && /<svg viewBox="0 0 1120 [0-9.]+" style="max-width:1120px"/.test(h));
  check("pixel shop: the scene no longer repeats the meter tiles (the card has them)", !h.includes('class="mtile'), "");
  check("pixel shop: a source with no resource gets a card-only row", h.includes('devempty">no report<'));
  check("#devices is hidden in the pixel-shop view (class on .wide)", wide.classes.has("rows"));
  // views A and B: the same frame as C, only the scene inside each row differs
  const frame = (x) => [...x.matchAll(/<section class="devrow[^"]*" data-res="([^"]*)">/g)].map((m) => m[1]).join(",");
  for (const [v, mark] of [["a", 'class="machine'], ["b", 'class="belt"']]) {
    els.devices.innerHTML = "";
    hook.view(v);
    const hv = els.now.innerHTML;
    check(`view ${v}: the same rows as the pixel shop (one per resource, same order, card-only row kept)`, frame(hv) === frame(h) && (hv.match(/class="devside"/g) || []).length === 3 && hv.includes('devempty">no report<'), frame(hv));
    check(`view ${v}: each work row holds its own scene (one svg per resource) left of its card`, (hv.match(/<svg viewBox/g) || []).length === 2 && new RegExp(`<section class="devrow[^"]*" data-res="a:gpu"><div class="nowscene devscene" data-scroll="scene\\|${v}\\|a\\|a:gpu"><svg[^>]*aria-label="a:gpu"[\\s\\S]*?<\\/svg><\\/div><div class="devside"><article class="devcard dev2`).test(hv), hv.slice(0, 400));
    check(`view ${v}: the view's own scene is drawn in the row`, hv.includes(mark));
    check(`view ${v}: no zone frame, no meter tiles in the scene (the row panel and the card have them)`, !hv.includes('class="zone"') && !hv.includes('class="zacc"') && !hv.includes('class="mtile') && hv.includes(">a:gpu<"));
    check(`view ${v}: the scene is drawn at 1x like the pixel shop`, /<svg viewBox="0 0 1120 [0-9.]+" style="max-width:1120px"/.test(hv));
    check(`view ${v}: no devices column (class on .wide, #devices not drawn)`, wide.classes.has("rows") && els.devices.innerHTML === "");
  }
  hook.view("list"); check("list view: no rows, the devices column is back", !wide.classes.has("rows") && !els.now.innerHTML.includes("devrow") && els.devices.innerHTML.includes("devcard"));
}
{
  const css = page.slice(page.indexOf("<style>"), page.indexOf("</style>"));
  check("css: .wide.rows hides #devwrap, keeps the page width and drops the grid", /\.wide\.rows \{ display:block; \}/.test(css) && /\.wide\.rows > #devwrap \{ display:none; \}/.test(css) && page.includes('<div id="devwrap">'));
  check("css: row = scene + card of clamp(340px,19vw,380px), card centred on the row, stacked below 1280px", /#now \.devrow \{[^}]*clamp\(340px,19vw,380px\)[^}]*align-items:center/.test(css) && /@media \(max-width:1279px\)[^@]*#now \.devrow \{ grid-template-columns:minmax\(0,1fr\)/.test(css));
  check("css: one frame per row (the row panel); the scene draws none and is not capped", /#now .devrow {[^}]*border:1px solid/.test(css) && !/.devscene svg { max-width/.test(css));
}

// ---- card shapes, state priority
const one = (hook, els, r, srcs, items) => { hook.set(doc([r], srcs, items)); hook.view("c"); return els.now.innerHTML; };
{
  const { hook, els } = sandbox("en");
  const m3 = [{ label: "CPU", value: 12, unit: "%", hist: hist([null, 10, 12, null, 14, 15]) }, { label: "GPU temp", value: 50, unit: "°C", warn: 60 }, { label: "Memory", value: 5, max: 16, unit: "GiB" }, { label: "VRAM", value: 1, max: 8, unit: "GiB" }];
  let h = one(hook, els, res("a:g", { meters: m3 }), [fresh("a")]);
  check("plain resource: collapsed (details toggle, 1-line summary of 3 meters, no graph, no body)", h.includes('data-open="false"') && h.includes(">Details<") && h.includes('class="dsum"') && !h.includes("VRAM 1") && !h.includes('class="spk"') && !h.includes("dbody"), h);
  check("collapsed card shows name, state label and observed age", h.includes(">a:g<") && h.includes(">ok<") && h.includes("10s ago"));
  h = one(hook, els, res("a:g", { memory: mem, meters: m3 }), [fresh("a")]);
  check("a resource with memory opens by itself: meters (6 max), sparkline, memory bar", h.includes('data-open="true"') && h.includes(">Less<") && h.includes('class="spk"') && h.includes('class="dmem"') && h.includes("VRAM"), h);
  hook.view("a"); hook.view("c");
  h = one(hook, els, res("a:g", { meters: [{ label: "GPU temp", value: 61, unit: "°C", warn: 60, crit: 80 }] }), [fresh("a")]);
  check("a warning opens the card and shows the reason chip from the displayed value", h.includes('data-cs="warn"') && plain(h).includes("Warning: GPU temp 61°C") && h.includes('data-open="true"') && h.includes("cs-warn"), h);
  const edge = one(hook, els, res("a:e", { meters: [{ label: "Temp", value: 59.6, unit: "°C", warn: 60 }] }), [fresh("a")]);
  check("warning uses the rounded value (59.6 shows 60, so warn)", edge.includes('data-cs="warn"') && plain(edge).includes("Temp 60°C"), edge);
  const ko = sandbox("ko"); const hk = one(ko.hook, ko.els, res("a:g", { meters: [{ label: "GPU temp", value: 61, unit: "°C", warn: 60 }] }), [fresh("a")]);
  check("ko: chip reads 주의: GPU 온도 61°C and the toggle says 접기", plain(hk).includes("주의: GPU 온도 61°C") && hk.includes(">접기<"), hk);
  // priority
  const hot = [{ label: "GPU temp", value: 95, unit: "°C", warn: 60, crit: 90 }];
  const st = (r, srcs) => (one(hook, els, r, srcs).match(/data-cs="(\w+)"/) || [])[1];
  check("priority: warning on a fresh ok source", st(res("a:g", { meters: hot }), [fresh("a")]) === "warn");
  check("priority: down beats warning", st(res("a:g", { state: "down", meters: hot }), [fresh("a")]) === "down");
  check("priority: maintenance beats warning", st(res("a:g", { state: "maint", meters: hot }), [fresh("a")]) === "maint");
  check("priority: stale beats down and warning", st(res("a:g", { state: "down", meters: hot }), [fresh("a", { stale: true })]) === "stale");
  const stale = one(hook, els, res("a:g", { meters: hot, memory: mem }), [fresh("a", { stale: true })]);
  check("stale data never shows a hot warning: no chip, no red border, no warn pill", !stale.includes("Warning:") && !stale.includes("cs-warn") && !stale.includes("pill bad") && stale.includes(">stale<") && stale.includes("devcard dev2 cs-stale stale"), stale);
  check("a stale card with memory still opens (memory is a reason of its own), but dimmed", stale.includes('class="dmem dim"'));
  const disc = hook.rowCard(res("a:g", { state: "down", meters: hot }), fresh("a", { stale: true }), [], true, Date.now(), false);
  check("priority: disconnected beats stale, down and warning", disc.includes('data-cs="disc"') && disc.includes(">unreachable<") && !disc.includes("Warning:") && !disc.includes("cs-down"), disc);
  check("no matching source: unknown, never ok, no warning", st(res("zz:g", { meters: hot }), [fresh("a")]) === "unk");
  check("red border only for warn/down (css)", /\.dev2\.cs-warn, \.dev2\.cs-down \{ border-color:var\(--bad\)/.test(page));
  // old documents (no hist, no memory) render in all four views
  const old = doc([{ id: "x", label: "X", kind: "pc", state: "ok", meters: [{ label: "CPU", value: 5, unit: "%" }] }], [{ id: "local", kind: "local", ok: true }], [{ id: "i", resource: "x", state: "running", title: "t", kind: "session", startedAt: iso(30) }]);
  hook.set(old);
  const okAll = ["a", "b", "c", "list"].every((v) => { hook.view(v); return els.now.innerHTML.includes("nowhead") && !els.now.innerHTML.includes("undefined") && !els.now.innerHTML.includes("NaN"); });
  check("old documents without hist/memory render in all four views", okAll);
}

// ---- sparkline
{
  const { hook } = sandbox("en");
  const sp = (v, extra = {}) => hook.sparkline({ label: "CPU", value: 1, unit: "%", hist: hist(v), ...extra });
  const runs = (s) => (s.match(/M/g) || []).length;
  check("sparkline: a null breaks the line (3 runs, never bridged)", runs(sp([1, 2, null, 4, 5, null, null, 8])) === 3, sp([1, 2, null, 4, 5, null, null, 8]));
  check("sparkline: no gap, one run; a lone point is a dot", runs(sp([1, 2, 3])) === 1 && sp([1, null, 3]).includes("h0.01"));
  check("sparkline: all null, missing, junk, or non-finite gives nothing", sp([null, null]) === "" && hook.sparkline({ label: "x", value: 1 }) === "" && hook.sparkline({ hist: { v: "no" } }) === "" && sp(["a", NaN, Infinity]) === "");
  check("sparkline: 60 slots map across the full width, fixed scale for a percentage", (() => { const s = sp(Array.from({ length: 60 }, (_, i) => i)); return s.includes("M0 ") && /L120 /.test(s); })());
  check("sparkline: values outside the scale are clamped", !/-\d/.test(sp([500, -50, 10])));
}

// ---- memory bar
{
  const { hook, els } = sandbox("en");
  const bar = hook.memBar(mem);
  check("memory bar: parts as segments, free rest, labels below the bar (not inside segments)", (bar.match(/class="ms mk-/g) || []).length === 3 && bar.includes("mfree") && bar.indexOf('class="mbar"') < bar.indexOf('class="mlabels"') && !/<i class="ms[^>]*>[^<]+<\/i>/.test(bar), bar);
  check("memory bar: model segment is 40/128 wide, used text has one decimal", bar.includes("width:31.3%") && bar.includes("used 94.0 / 128.0GiB, 73%"), bar);
  check("memory bar: parts below used get an 'Other used' remainder, headroom line at total - safety = 120/128", bar.includes("Other used") && bar.includes("left:93.8%") && bar.includes("headroom line 120.0GiB"), bar);
  check("memory bar: every label is escaped", !bar.includes("<b>x") && bar.includes("OS &lt;b&gt;x&lt;/b&gt;"), bar);
  check("memory bar: a bar is thin (css 8px) and the safety line is optional", /\.dev2 \.mbar \{[^}]*height:8px/.test(page) && !hook.memBar({ ...mem, safety: undefined }).includes("mlimit"));
  for (const bad of [undefined, null, "x", { total: 0, used: 0 }, { total: 10, used: 11 }, { total: 10, used: -1 }, { total: "10", used: 1 }, { total: 10, used: NaN }]) if (hook.memBar(bad) !== "") { check("memory bar: invalid memory gives no bar", false, JSON.stringify(bad)); break; }
  check("memory bar: invalid memory gives no bar", true);
  const h = one(hook, els, res("a:g", { memory: null }), [fresh("a")]);
  check("memory absent: no bar and the card stays collapsed", !h.includes("dmem") && h.includes('data-open="false"'));
  check("a free part in the input is ignored; parts above the used total are clamped", (() => { const b = hook.memBar({ total: 10, used: 4, parts: [{ label: "f", size: 6, kind: "free" }, { label: "m", size: 9, kind: "model" }] }); return !b.includes(">f<") && (b.match(/class="ms mk-/g) || []).length === 1 && b.includes("width:40%"); })());
}

// ---- label i18n
{
  const en = sandbox("en").hook, ko = sandbox("ko").hook;
  check("meter labels: known local labels map to ko, unknown shown as given", ["CPU", "Memory", "GPU", "GPU temp", "VRAM"].map((l) => ko.meterLabel(l)).join("|") === "CPU|메모리|GPU|GPU 온도|VRAM" && ko.meterLabel("Fan") === "Fan" && en.meterLabel("GPU temp") === "GPU temp" && ko.meterLabel("constructor") === "constructor");
  const { hook, els } = sandbox("ko");
  const h = one(hook, els, res("a:g", { memory: mem, meters: [{ label: "Memory", value: 5, unit: "%" }, { label: "<i>Fan</i>", value: 1, unit: "rpm" }] }), [fresh("a")]);
  check("card: mapped label shown, unknown label verbatim but escaped", h.includes(">메모리<") && h.includes("&lt;i&gt;Fan&lt;/i&gt;") && !h.includes("<i>Fan"), h);
}

// ---- interaction state across the 5 s re-render, keyed by source and resource
{
  const { hook, els } = sandbox("en");
  const mk = (extra) => doc([res("a:g", extra), res("b:g", extra)], [fresh("a"), fresh("b")]);
  const open = (id) => hook.cards().get(hook.cardKey({ id }, { id: id.split(":")[0] }))?.open;
  hook.set(mk({ meters: [{ label: "CPU", value: 5, unit: "%" }] })); hook.view("c");
  check("starts collapsed", open("a:g") === false && open("b:g") === false);
  hook.toggleCard(hook.cardKey({ id: "a:g" }, { id: "a" }));
  check("user toggle opens one card; the other source's card with the same name stays closed", open("a:g") === true && open("b:g") === false);
  hook.set(mk({ meters: [{ label: "CPU", value: 6, unit: "%" }] }));
  check("the open state survives a re-render", open("a:g") === true && els.now.innerHTML.includes('data-open="true"'));
  hook.escCards(); check("Esc closes the card and clears the pin", open("a:g") === false);
  hook.set(mk({ meters: [{ label: "CPU", value: 7, unit: "%" }] })); check("it stays closed after the next refresh", open("a:g") === false);
  // auto-expand: suppression lasts until the reason changes
  const key = hook.cardKey({ id: "a:g" }, { id: "a" });
  hook.set(mk({ memory: mem })); check("memory appears: auto-open", open("a:g") === true);
  hook.escCards(key); check("Esc on an auto-open card closes it", open("a:g") === false);
  hook.set(mk({ memory: { ...mem, used: 95 } })); hook.set(mk({ memory: mem }));
  check("suppression holds while the same reason continues (several refreshes)", open("a:g") === false);
  hook.set(mk({})); check("memory gone: collapsed", open("a:g") === false);
  hook.set(mk({ memory: mem })); check("memory back (reason changed): auto-open again", open("a:g") === true);
  hook.toggleCard(key); check("a user toggle can close an auto-open card; it stays closed on refresh", open("a:g") === false && (hook.set(mk({ memory: mem })), open("a:g") === false));
  const hot = [{ label: "GPU temp", value: 70, unit: "°C", warn: 60 }];
  hook.set(mk({ memory: mem, meters: hot })); check("warning added to memory (reason m -> mw): opens again", open("a:g") === true);
  hook.toggleCard(key); hook.set(mk({ memory: mem, meters: [{ label: "GPU temp", value: 40, unit: "°C", warn: 60 }] })); hook.set(mk({ memory: mem, meters: hot }));
  check("a warning that goes away and returns changes the reason: opens again", open("a:g") === true);
}
{
  // focus comes back to the card toggle after a re-render
  const { hook, els, sb } = sandbox("en");
  const focused = [];
  const btn = { getAttribute: (a) => (a === "data-card" ? "a|a:g" : null) };
  els.now.contains = (n) => n === btn;
  els.now.querySelector = (sel) => (sel === '[data-card="a|a:g"]' ? { focus: (o) => focused.push(o) } : null);
  sb.document.activeElement = btn;
  hook.set(doc([res("a:g")], [fresh("a")])); hook.view("c");
  check("focus is restored on the card toggle after a re-render", focused.length >= 1);
}

// ---- review round 1: one state decides everything; aligned columns; whole summary items; kept state; Esc scope
{
  const { hook, els } = sandbox("ko");
  const hot = [{ label: "GPU temp", value: 95, unit: "°C", warn: 60, crit: 90 }, { label: "CPU", value: 5, unit: "%" }];
  const unk = one(hook, els, res("a:g", { state: "unknown", meters: hot }), [fresh("a")]);
  check("unknown + hot meter: state unknown, no warning chip, no auto-open, summary kept", unk.includes('data-cs="unk"') && !unk.includes("주의:") && unk.includes('data-open="false"') && unk.includes('class="dsum"') && !unk.includes("cs-warn"), unk);
  const dn = one(hook, els, res("a:g", { state: "down", meters: hot }), [fresh("a")]);
  check("down + hot meter: state down (red border), no warning chip, summary present, collapsed", dn.includes('data-cs="down"') && dn.includes("cs-down") && !dn.includes("주의:") && dn.includes('class="dsum"') && dn.includes('data-open="false"'), dn);
  const mt = one(hook, els, res("a:g", { state: "maint", meters: hot }), [fresh("a")]);
  check("maintenance + hot meter: no warning chip, summary present", mt.includes('data-cs="maint"') && !mt.includes("주의:") && mt.includes('class="dsum"'), mt);
  const wn = one(hook, els, res("a:g", { meters: hot }), [fresh("a")]);
  check("ok-state resource with a hot meter is the only case with the chip and the auto-open", wn.includes('data-cs="warn"') && plain(wn).includes("주의: GPU 온도 95°C") && wn.includes('data-open="true"'));
}
{
  const { hook, els } = sandbox("en");
  const h = one(hook, els, res("a:g", { memory: mem, meters: [{ label: "CPU", value: 5, unit: "%", hist: hist([1, 2, 3]) }, { label: "Memory", value: 23.2, max: 24, unit: "GiB", warn: 20 }, { label: "VRAM", value: 1, max: 8, unit: "GiB" }] }), [fresh("a")]);
  const rows = h.split('<div class="dm2">').slice(1).map((x) => x.split('</div></div>')[0] + "</div>");
  const cells = (r) => (r.match(/<span class="dml">|<span class="spk">|<svg class="spk"|<span class="dmvw">/g) || []).length;
  check("every meter row has 3 cells (label, graph cell, value), with or without hist", rows.length === 3 && rows.every((r) => cells(r) === 3) && h.includes("23.2/24GiB"), rows.join(" | "));
  const m4 = h.includes('<span class="spk"></span>');
  check("a meter without hist gets an empty graph cell", m4);
  const sum = one(hook, els, res("a:g", { meters: [{ label: "GPU", value: 94, unit: "%" }, { label: "Memory", value: 83, max: 122, unit: "GiB" }, { label: "CPU", value: 5.6, unit: "%" }, { label: "VRAM", value: 1, unit: "GiB" }] }), [fresh("a")]);
  const items = sum.match(/<span class="dsi">/g) || [];
  const css = page.slice(page.indexOf("<style>"), page.indexOf("</style>"));
  check("collapsed summary: 3 whole items, wrapping to at most two lines, items never cut inside a value", items.length === 3 && sum.includes('<b class="dsn">') && sum.includes('<span class="dsv">') && css.includes(".dev2 .dsum { margin-top:6px; display:flex; flex-wrap:wrap;") && css.includes("max-height:calc(2 * 1.5em)") && !css.includes(".dev2 .dsum { margin-top:6px; display:flex; gap:2px 12px; white-space:nowrap") && css.includes(".dev2 .dsi { display:inline-flex"));
}
{
  // a card on screen is never forgotten, however many others come and go
  const { hook, els } = sandbox("en");
  const mkdoc = (tag) => doc([res("local", { kind: "pc" }), ...Array.from({ length: 8 }, (_, i) => Array.from({ length: 24 }, (_, j) => res("s" + i + ":" + tag + j))).flat()],
    [{ id: "local", kind: "local", ok: true }, ...Array.from({ length: 8 }, (_, i) => fresh("s" + i))]);
  hook.set(mkdoc("a")); hook.view("c");
  const lk = hook.cardKey({ id: "local" }, { id: "local" });
  hook.toggleCard(lk);
  const isOpen = () => hook.cards().get(lk)?.open === true;
  check("1 local + 8x24 remote cards: the local card opens", isOpen());
  hook.set(mkdoc("b")); hook.set(mkdoc("c"));
  check("after re-renders with different remote ids the local card is still open", isOpen() && els.now.innerHTML.includes('data-open="true"'));
  check("cards that left the screen with no state are forgotten (only the 193 drawn ones remain)", hook.cards().size === 193, String(hook.cards().size));
  for (let n = 0; n < 5; n++) { hook.set(mkdoc("x" + n)); hook.toggleCard(hook.cardKey({ id: "s0:x" + n + "0" }, { id: "s0" })); }
  hook.set(mkdoc("final"));
  check("remembered pins of vanished cards are capped (at most 50 beyond the drawn ones)", hook.cards().size <= 193 + 50 && isOpen());
}
{
  const { hook, els } = sandbox("en");
  hook.set(doc([res("a:g", { memory: mem })], [fresh("a")])); hook.view("c");
  const key = hook.cardKey({ id: "a:g" }, { id: "a" });
  check("pixel shop: the card is open (memory)", hook.cards().get(key).open === true);
  hook.view("list");
  check("Esc in the list view (no card drawn) does nothing", hook.escCards() === false && hook.cards().get(key).open === true);
  hook.view("a");
  check("view A: the same card is drawn, still open", hook.cards().get(key).open === true && els.now.innerHTML.includes('data-open="true"'));
  check("Esc in view A closes it", hook.escCards() === true && hook.cards().get(key).open === false);
  hook.toggleCard(key);
  hook.view("c"); check("Esc in the pixel-shop view closes it", hook.escCards() === true && hook.cards().get(key).open === false);
}

// ---- review round 2: value never clipped, Esc and tooltips, Esc only on drawn cards, scroll per scene
{
  const css = page.slice(page.indexOf("<style>"), page.indexOf("</style>"));
  check("css: the name shrinks with an ellipsis first (chip name, summary name, meter-row label)", css.includes(".dev2 .dcn, .dev2 .dsn, .dev2 .dm2 .dml { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }"));
  check("css: the value and level pill never shrink or clip (chip value, summary value, meter value)", css.includes(".dev2 .dcv, .dev2 .dsv, .dev2 .dmvw { flex:none; white-space:nowrap; }") && css.includes(".dev2 .dmvw .dmv { max-width:none; overflow:visible; }"));
  check("css: meter rows use minmax(0,1fr) var(--spk) auto", css.includes("grid-template-columns:minmax(0,1fr) var(--spk,72px) auto"));
  const { hook, els } = sandbox("en");
  const hot = { label: "GPU temp", value: 95, unit: "°C", warn: 60, crit: 90 };
  const h = one(hook, els, res("a:g", { meters: [hot, { label: "Net", value: 800, max: 1000, unit: "Mbit/s" }] }), [fresh("a")]);
  check("chip: name span and value span are separate", h.includes('<span class="dcn">Warning: GPU temp</span> <span class="dcv">95°C</span>'), h);
  check("meter row: the value cell is its own auto cell with the full text", h.includes('<span class="dmv" title="800/1000Mbit/s">800/1000Mbit/s</span>'), h);
  check("--spk is 0px when no meter of this card has hist", h.includes('style="--spk:0px"'));
  const h2 = one(hook, els, res("a:g", { meters: [{ ...hot, hist: hist([1, 2, 3]) }, { label: "Net", value: 800, max: 1000, unit: "Mbit/s" }] }), [fresh("a")]);
  check("--spk is 72px when at least one meter of this card has hist", h2.includes('style="--spk:72px"'));
  const co = one(hook, els, res("a:g", { state: "down", meters: [{ label: "A very long meter name that cannot fit", value: 75, unit: "%" }] }), [fresh("a")]);
  check("collapsed item: the value is a span of its own", co.includes('<span class="dsv">75%</span>'));
}
{
  // Esc only touches cards that are drawn now
  const { hook } = sandbox("en");
  const key = hook.cardKey({ id: "a:g" }, { id: "a" });
  hook.set(doc([res("a:g", { memory: mem }), res("b:g", {})], [fresh("a"), fresh("b")])); hook.view("c");
  check("a card with memory is open", hook.cards().get(key).open === true);
  hook.set(doc([res("b:g", {})], [fresh("b")])); // a:g is removed from the response
  hook.escCards();
  hook.set(doc([res("a:g", { memory: mem }), res("b:g", {})], [fresh("a"), fresh("b")]));
  check("card opened, removed from the response, Esc, card returns: still open", hook.cards().get(key).open === true);
  hook.escCards();
  check("Esc on a drawn card still closes it", hook.cards().get(key).open === false);
}

// ---- review round 3: ONE Esc closes ONE layer; narrow meter rows; scroll keys per container type
{
  const mkEl = () => { const e = { hidden: true, style: {}, offsetHeight: 40, classList: { add() {}, remove() {} }, setAttribute() {}, set innerHTML(v) { this._h = v; }, get innerHTML() { return this._h || ""; } }; return e; };
  const popNode = mkEl(), htmlEl = { classList: { cls: new Set(), contains(c) { return this.cls.has(c); } } };
  const { hook, els, sb } = sandbox("en", {});
  sb.document.createElement = () => popNode;
  sb.document.body = { appendChild() {} };
  sb.document.documentElement = htmlEl;
  sb.window.innerWidth = 1920; sb.window.innerHeight = 1000;
  hook.set(doc([res("a:g", { memory: mem })], [fresh("a")], [{ id: "i1", resource: "a:g", state: "running", title: "t", kind: "session", startedAt: iso(30) }])); hook.view("c");
  const key = hook.cardKey({ id: "a:g" }, { id: "a" });
  const open = () => hook.cards().get(key).open === true;
  const item = { getAttribute: (a) => (a === "data-id" ? "i1" : null), getBoundingClientRect: () => ({ left: 10, top: 10, bottom: 30, width: 20 }), classList: { add() {}, remove() {} } };
  const esc = (extra = {}) => hook.onEscape({ key: "Escape", defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra });
  check("layer 3 alone: nothing else is open, Esc collapses the open card", open() && esc() === "cards" && !open());
  hook.toggleCard(key); // open it again
  hook.showTip(item);
  check("a tooltip is visible (hover or focus, not pinned)", hook.tipVisible());
  check("layer 2: Esc closes only the tooltip; the card stays open", esc() === "tip" && !hook.tipVisible() && open());
  check("one more Esc then closes the card (second layer, second press)", esc() === "cards" && !open());
  hook.toggleCard(key);
  htmlEl.classList.cls.add("vx-menu-open");
  hook.showTip(item);
  check("layer 1: with a menu open Esc touches neither the tooltip nor the card", esc() === "menu" && hook.tipVisible() && open());
  htmlEl.classList.cls.delete("vx-menu-open");
  check("an event the menu already handled (defaultPrevented) is left alone", esc({ defaultPrevented: true }) === "menu" && hook.tipVisible() && open());
  check("other keys do nothing", hook.onEscape({ key: "a" }) === "none");
  esc(); // clears the tooltip left by the menu check
  hook.view("list");
  check("list view (no card drawn, no tooltip): Esc closes no card", esc() === "none" && hook.cards().get(key).open === true);
  hook.view("b");
  check("view B (the same row cards): Esc collapses the open card", esc() === "cards" && !open());
  hook.toggleCard(key);
  hook.view("c");
  // a closed tooltip is not shown again by the next hover or focus event of the same item, until the pointer leaves it
  const ev = els.now.ev, over = (g) => ev.mouseover({ target: { closest: () => g } }), out = (g) => ev.mouseout({ target: { closest: () => g }, relatedTarget: null });
  item.contains = () => false;
  hook.escCards(); out(item); over(item);
  check("hover shows the tooltip", hook.tipVisible());
  check("Esc closes it (layer 2)", esc() === "tip" && !hook.tipVisible());
  over(item); ev.focusin({ target: { closest: () => item } });
  check("hover and focus events of the same item do not show it again", !hook.tipVisible());
  out(item); over(item);
  check("after the pointer left and came back it shows again", hook.tipVisible());
  // a PINNED tooltip closed by Esc while the pointer is elsewhere: no suppression, the next hover shows it
  out(item); hook.showTip(item);
  check("pointer away: the tooltip is shown (as by a pin) and Esc closes it", hook.tipVisible() && esc() === "tip" && !hook.tipVisible());
  over(item);
  check("pointer away at Esc time: the next hover shows the tooltip", hook.tipVisible());
  // pointer ON the item at Esc time: suppressed until the pointer leaves
  esc(); over(item);
  check("pointer on the item at Esc time: hover does not bring it back", !hook.tipVisible());
  out(item); over(item);
  check("... until the pointer leaves and comes back", hook.tipVisible());
  // focus on the item at Esc time suppresses the focus re-show
  out(item); hook.showTip(item); sb.document.activeElement = item; esc(); ev.focusin({ target: { closest: () => item } });
  check("item focused at Esc time: focus events do not bring it back", !hook.tipVisible());
  sb.document.activeElement = null;
}
{
  const css = page.slice(page.indexOf("<style>"), page.indexOf("</style>"));
  check("css: narrow cards use a container query with a two-line meter row (name, then graph + value)", css.includes(".dev2 { container-type:inline-size; }") && css.includes("@container (max-width:299px)") && css.includes('grid-template-areas:"n n" "g v"') && !css.includes("max-width:520px) { .dev2"));
  check("css: the wide one-line grid is kept", css.includes("grid-template-columns:minmax(0,1fr) var(--spk,72px) auto"));
  const menu = readFileSync(fileURLToPath(new URL("../dashboard/menu.js", import.meta.url)), "utf8");
  check("menu.js: Esc closes the menu only when open and marks the event handled", menu.includes('e.key === "Escape" && document.documentElement.classList.contains("vx-menu-open")') && menu.includes("e.preventDefault(); setOpen(false)"));
}
{
  // scroll keys are namespaced per container type
  const { hook, els } = sandbox("en");
  const mkEl = (key, left) => ({ key, scrollLeft: left, getAttribute(a) { return a === "data-scroll" ? this.key : null; } });
  const A = mkEl("shop|a|a:g", 120), B = mkEl("shop|b|b:g", 30);
  const nA = mkEl("shop|a|a:g", 0), nB = mkEl("shop|b|b:g", 0), nC = mkEl("shop|c|c:g", 0);
  let calls = 0, olds = [A, B], news = [nC, nB, nA];
  els.now.querySelectorAll = () => (calls++ % 2 === 0 ? olds : news);
  hook.set(doc([res("a:g")], [fresh("a")]));
  check("scroll: restored per shop|source|resource key although the scene count and order changed", nA.scrollLeft === 120 && nB.scrollLeft === 30 && nC.scrollLeft === 0, [nA.scrollLeft, nB.scrollLeft, nC.scrollLeft].join(","));
  const scene = mkEl("scene|b|a|a:g", 200), tbl = mkEl("list|table", 0), tblShop = mkEl("shop|a|a:g", 0);
  calls = 0; olds = [scene]; news = [tbl, tblShop];
  hook.set(doc([res("a:g")], [fresh("a")]));
  check("scroll: the list table never inherits a scene's scroll, nor does a shop row inherit a view B row's", tbl.scrollLeft === 0 && tblShop.scrollLeft === 0);
  const t = sandbox("en"); t.hook.set(doc([res("a:g")], [fresh("a")])); t.hook.view("c");
  check("scroll: pixel-shop scenes carry shop|source|resource", t.els.now.innerHTML.includes('data-scroll="shop|a|a:g"'));
  for (const v of ["a", "b"]) { t.hook.view(v); check(`scroll: view ${v} row scenes carry scene|${v}|source|resource`, t.els.now.innerHTML.includes(`data-scroll="scene|${v}|a|a:g"`)); }
  t.hook.view("list"); check("scroll: the list carries list|table", t.els.now.innerHTML.includes('data-scroll="list|table"') || !t.els.now.innerHTML.includes("nowtbl"));
}

// ---- review round 5: tooltip suppression is simple and only follows the pointer or a user's focus move
{
  const popNode = { hidden: true, style: {}, offsetHeight: 40, classList: { add() {}, remove() {} }, setAttribute() {}, set innerHTML(v) { this._h = v; }, get innerHTML() { return this._h || ""; } };
  const mkSb = () => {
    const t = sandbox("en", {});
    t.sb.document.createElement = () => popNode; t.sb.document.body = { appendChild() {} }; t.sb.document.documentElement = { classList: { contains: () => false } };
    t.sb.window.innerWidth = 1920; t.sb.window.innerHeight = 1000;
    return t;
  };
  const mkItem = (id, sb, ev) => ({ id, getAttribute(a) { return a === "data-id" ? id : null; }, getBoundingClientRect: () => ({ left: 10, top: 10, bottom: 30, width: 20 }), classList: { add() {}, remove() {} }, contains: () => false,
    focus() { sb.document.activeElement = this; ev.focusin({ target: { closest: () => this } }); } });
  const items = [{ id: "i1", resource: "a:g", state: "running", title: "A", kind: "session", startedAt: iso(30) }, { id: "i2", resource: "a:g", state: "running", title: "B", kind: "session", startedAt: iso(30) }];
  const esc = (hook) => hook.onEscape({ key: "Escape", defaultPrevented: false, preventDefault() {} });
  { // (a) pointer on A, A pinned, Tab to a card button, refresh pushes A away, Esc: the next hover on A shows
    const { hook, els, sb } = mkSb(); const ev = els.now.ev;
    const A = mkItem("i1", sb, ev), btn = { getAttribute: () => null, closest: () => null };
    els.now.contains = (n) => n === A || n === btn;
    els.now.querySelector = (sel) => (sel.includes('data-id="i1"') ? A : null);
    hook.set(doc([res("a:g")], [fresh("a")], items)); hook.view("c");
    const target = (sel) => (sel === "[data-view]" || sel === "[data-card]" ? null : A);
    ev.mouseover({ target: { closest: target } }); ev.click({ target: { closest: target } });
    check("(a) pinned by click while the pointer is on A", hook.tipVisible());
    sb.document.activeElement = btn; ev.focusin({ target: { closest: () => null } });
    hook.set(doc([res("a:g")], [fresh("a")], items)); // refresh: the DOM is replaced, hover is forgotten
    check("(a) the pinned tooltip survives the refresh", hook.tipVisible());
    check("(a) Esc closes it", esc(hook) === "tip" && !hook.tipVisible());
    ev.mouseover({ target: { closest: () => A } });
    check("(a) the pointer is not known to be on A after the refresh, so the next hover on A shows", hook.tipVisible());
  }
  { // (b) focus on B, pointer on A, Esc closes A's tooltip, the refresh restores the focus to B: A stays closed until the pointer leaves
    const { hook, els, sb } = mkSb(); const ev = els.now.ev;
    const A = mkItem("i1", sb, ev), B = mkItem("i2", sb, ev);
    els.now.contains = (n) => n === A || n === B;
    els.now.querySelector = (sel) => (sel.includes('data-id="i2"') ? B : sel.includes('data-id="i1"') ? A : null);
    hook.set(doc([res("a:g")], [fresh("a")], items)); hook.view("c");
    sb.document.activeElement = B;
    ev.mouseover({ target: { closest: () => A } }); ev.pointermove({ target: { closest: () => A } });
    check("(b) hover shows A's tooltip", hook.tipVisible());
    check("(b) Esc closes it", esc(hook) === "tip" && !hook.tipVisible());
    hook.set(doc([res("a:g")], [fresh("a")], items)); // the refresh restores the focus to B (programmatic)
    check("(b) the programmatic focus restore shows no tooltip", !hook.tipVisible());
    ev.pointermove({ target: { closest: () => A } }); ev.mouseover({ target: { closest: () => A } });
    check("(b) A's tooltip stays closed while the pointer stays on A", !hook.tipVisible());
    ev.mouseout({ target: { closest: () => A }, relatedTarget: null }); ev.mouseover({ target: { closest: () => A } });
    check("(b) after the pointer left A and came back it shows", hook.tipVisible());
    // a user's focus move to a DIFFERENT item clears the suppression
    esc(hook); ev.focusin({ target: { closest: () => B } });
    check("(b) the user focusing another item shows that item's tooltip (and clears the mark)", hook.tipVisible());
  }
}

// ---- status-only resources (node, cluster, gitops, checks): a card in one Status area, never a work scene
{
  const homelab = () => doc([
    res("h:gb10", { label: "GB10", kind: "gpu", slots: 2 }),
    res("h:bot", { label: "Bot bench", kind: "bot", slots: 1 }),
    res("h:master", { label: "A6 master", kind: "node", slots: undefined, meters: [{ label: "CPU", value: 7, unit: "%" }] }),
    res("h:cluster", { label: "Cluster", kind: "cluster", slots: undefined }),
    res("h:flux", { label: "Flux", kind: "gitops", slots: undefined }),
    res("h:chk", { label: "Checks <x>", kind: "checks", slots: undefined, counts: [{ label: "passing", value: 12, level: "ok" }, { label: "fail<b>", value: 1, level: "bad" }, { label: "odd", value: 2, level: "<x>" }] }),
  ], [fresh("h")]);
  const statusPart = (h) => { const i = h.indexOf('<section class="nowstat"'); return i < 0 ? "" : h.slice(i, h.indexOf("</section>", h.lastIndexOf("statgrid")) + 10); };
  const scenePart = (h) => { const i = h.indexOf('<section class="nowstat"'); return i < 0 ? h : h.slice(0, i); };
  const { hook, els, wide } = sandbox("en");
  hook.set(homelab()); hook.view("c");
  let h = els.now.innerHTML;
  const rowsOf = (x) => [...x.matchAll(/<section class="devrow[^"]*" data-res="([^"]+)"/g)].map((m) => m[1]);
  check("pixel shop: only the work-taking resources (gpu, bot) get a row with a scene", JSON.stringify(rowsOf(h)) === JSON.stringify(["h:gb10", "h:bot"]) && (h.match(/<svg viewBox/g) || []).length === 2, JSON.stringify(rowsOf(h)));
  const st = statusPart(h);
  check("pixel shop: the four status resources are cards in ONE Status area (titled), after the rows", (h.match(/class="nowstat"/g) || []).length === 1 && st.includes('<h3 class="stath">Status</h3>') && (st.match(/<article class="devcard dev2/g) || []).length === 4 && h.indexOf("nowstat") > h.lastIndexOf("devrow"), st.slice(0, 300));
  check("pixel shop: a status card is not inside a scene row (no empty scene column)", !/<section class="devrow[^"]*" data-res="h:(master|cluster|flux|chk)"/.test(h) && !st.includes("devscene") && !st.includes("<svg viewBox"));
  check("status card: label, state word, meter summary", st.includes(">A6 master<") && st.includes(">ok<") && plain(st).includes("CPU 7%"));
  check("status card: counts as chips, level kept only when known, text escaped", st.includes('class="dcnt c-ok">passing <b>12</b>') && st.includes('class="dcnt c-bad">fail&lt;b&gt; <b>1</b>') && st.includes('class="dcnt c-info">odd') && st.includes("Checks &lt;x&gt;") && !st.includes("<x>"), st);
  check("a work card (gpu) does not get the counts chips (its scene sign has them)", !scenePart(h).includes('class="dcnts"'));
  for (const v of ["a", "b"]) {
    hook.view(v); h = els.now.innerHTML;
    const sc = scenePart(h), stv = statusPart(h);
    check(`view ${v}: the scene draws gpu and bot only`, sc.includes("GB10") && sc.includes("Bot bench") && !sc.includes("A6 master") && !sc.includes("Flux") && !sc.includes("Cluster"), sc.slice(0, 300));
    check(`view ${v}: the status resources are cards in the Status area`, (stv.match(/<article class="devcard dev2/g) || []).length === 4 && stv.includes(">A6 master<") && stv.includes(">Flux<"));
    check(`view ${v}: the work cards sit in the same rows as the pixel shop (gpu, bot), no devices column`, JSON.stringify(rowsOf(h)) === JSON.stringify(["h:gb10", "h:bot"]) && (sc.match(/<article class="devcard dev2/g) || []).length === 2 && els.devices.innerHTML === "" && wide.classes.has("rows"), JSON.stringify(rowsOf(h)));
    check(`view ${v}: no card twice (each resource's card is drawn once)`, ["GB10", "Bot bench", "A6 master", "Flux"].every((n) => h.split(`<b class="dn" title="${n}">${n}</b>`).length === 2), h.slice(0, 300));
    check(`view ${v}: the summary line names no status resource`, !(h.match(/<div class="nowsum">[\s\S]*?<\/div>/) || [""])[0].includes("A6 master"));
  }
  hook.view("list"); h = els.now.innerHTML;
  check("list view: no Status area; #devices shows every card there", !h.includes("nowstat") && els.devices.innerHTML.includes("A6 master") && els.devices.innerHTML.includes("GB10"));
  // Esc closes an open status card in view A too (cards are on screen there now)
  hook.view("a");
  const key = hook.cardKey({ id: "h:master" }, { id: "h" });
  hook.toggleCard(key);
  check("view A: a status card opens with its toggle", hook.cards().get(key)?.open === true && els.now.innerHTML.includes('data-open="true"'));
  check("view A: Esc closes the open status card", hook.onEscape({ key: "Escape", preventDefault() {} }) === "cards" && hook.cards().get(key)?.open === false);
}
{
  const { hook, els } = sandbox("ko");
  hook.set(doc([res("h:n1", { label: "worker1", kind: "node", slots: undefined })], [fresh("h")])); hook.view("a");
  const h = els.now.innerHTML;
  check("ko: the area title reads 상태; only status resources: no empty scene drawn", h.includes('<h3 class="stath">상태</h3>') && !h.includes("<svg viewBox") && !h.includes('class="nowscene"'), h.slice(0, 400));
  check("only status resources, view A: no scene row and no devices column", !h.includes('<section class="devrow') && els.devices.innerHTML === "", els.devices.innerHTML);
  hook.view("c");
  check("pixel shop, only status resources: no row, the card in the Status area", !els.now.innerHTML.includes('<section class="devrow') && els.now.innerHTML.includes("nowstat"));
}
{
  // a status kind that still has work keeps its scene, so the work is never hidden
  const { hook, els } = sandbox("en");
  hook.set(doc([res("h:n2", { label: "worker2", kind: "node", slots: undefined })], [fresh("h")], [{ id: "j1", resource: "h:n2", state: "running", kind: "shell", title: "drain", startedAt: iso(30) }]));
  hook.view("c");
  check("a node with an item keeps its scene row (no Status area)", els.now.innerHTML.includes('data-res="h:n2"') && !els.now.innerHTML.includes("nowstat"));
  hook.view("a");
  check("view A: the same node is drawn in its scene row", els.now.innerHTML.includes('data-res="h:n2"') && els.now.innerHTML.includes("drain") && !els.now.innerHTML.includes("nowstat"));
}
{
  const nowSrc = nowJs.match(/const STATUS_KINDS = (\[[^\]]*\]);/);
  const kinds = nowSrc ? JSON.parse(nowSrc[1]) : [];
  const readme = readFileSync(fileURLToPath(new URL("../dashboard/README.md", import.meta.url)), "utf8");
  check("STATUS_KINDS is node, cluster, gitops, checks", JSON.stringify(kinds) === JSON.stringify(["node", "cluster", "gitops", "checks"]), String(nowSrc && nowSrc[1]));
  check("README documents every status-only kind", kinds.length > 0 && kinds.every((k) => readme.includes("`" + k + "`")) && /status cards?/i.test(readme));
  const css = page.slice(page.indexOf("<style>"), page.indexOf("</style>"));
  check("css: the Status area is one responsive grid of cards", /#now \.statgrid \{[^}]*repeat\(auto-fill,minmax\(min\(320px,100%\),1fr\)\)/.test(css));
}
console.log(fails ? `\n${fails} FAIL` : "\nall PASS");
process.exitCode = fails ? 1 : 0;
