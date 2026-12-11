// Dashboard wide layout + device cards: checks the page and now.js a user actually gets from the server.
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import http from "node:http";

const root = mkdtempSync(join(tmpdir(), "vx-layout-"));
mkdirSync(join(root, ".agent"), { recursive: true });
mkdirSync(join(root, "data"), { recursive: true });
// a fake remote source: one resource reporting the "maintenance" alias, one item on it
const hits = { local: 0, lab: 0 };
const fake = http.createServer((req, res) => {
  const which = req.url.startsWith("/local") ? "local" : "lab";
  hits[which]++;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ schema: "vortex-now/1", generatedAt: new Date().toISOString(), resources: [{ id: "gpu", label: "GPU", state: "maintenance" }], items: [{ id: "j1", resource: "gpu", state: "running", title: "Job" }] }));
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
const FAKE = fake.address().port;
writeFileSync(join(root, ".agent", "vortex.json"), JSON.stringify({ dashboard: { now: { sources: [
  { id: "local", label: "Impostor", url: `http://127.0.0.1:${FAKE}/local` },
  { id: ["local"], label: "ArrayImpostor", url: `http://127.0.0.1:${FAKE}/local` },
  { id: 7, label: "NumId", url: `http://127.0.0.1:${FAKE}/local` },
  { id: "lab", label: "Lab", url: `http://127.0.0.1:${FAKE}/lab` },
  // one id namespace: an id used twice rejects every entry with it (never fetched)
  { id: "dup", label: "Dup1", url: `http://127.0.0.1:${FAKE}/local` },
  { id: "dup", label: "Dup2", url: `http://127.0.0.1:${FAKE}/local` },
] } } }));
// A random high port, so an older dashboard already listening on a fixed port cannot answer for this one.
const PORT = 20000 + Math.floor(Math.random() * 20000);
const server = fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url));
const proc = spawn(process.execPath, [server, "--port", String(PORT), "--data-dir", join(root, "data")], { stdio: "ignore" });
let exited = false;
proc.on("exit", () => { exited = true; });

let fails = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  " + detail}`); if (!ok) fails++; };

async function get(path) {
  for (let i = 0; i < 50; i++) {
    if (exited) throw new Error("dashboard process exited before it answered");
    try {
      const id = await (await fetch(`http://127.0.0.1:${PORT}/api/server`, { signal: AbortSignal.timeout(3000) })).json();
      if (id?.server?.pid !== proc.pid) throw new Error(`port ${PORT} is answered by another process`);
      const r = await fetch(`http://127.0.0.1:${PORT}${path}`, { signal: AbortSignal.timeout(3000) });
      if (r.ok) return await r.text();
    } catch (e) { if (String(e?.message).includes("another process")) throw e; /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("dashboard did not start");
}

// Loads now.js into a page-less sandbox (no #now element, so it only defines its functions) and returns its test hook.
function loadNow(src, lang) {
  const sandbox = {
    document: { getElementById: () => null, createElement: () => { throw new Error("no canvas"); }, readyState: "complete", addEventListener() {} },
    location: { hash: "" }, navigator: { language: lang }, localStorage: { getItem: () => null, setItem() {} },
    window: {}, Date, setInterval() {}, clearInterval() {},
  };
  sandbox.window = sandbox;
  vm.runInNewContext(src, sandbox);
  return sandbox.__vxNowTest;
}

try {
  const html = await get("/");
  check("page has the devices section next to Active Workloads", /<div class="wide">[\s\S]*id="now"[\s\S]*data-i18n="sec\.devices"[\s\S]*id="devices"/.test(html));
  for (const [lang, word] of [["en", "Devices"], ["ko", "장비"], ["ja", "デバイス"], ["zh", "设备"]]) {
    check(`sec.devices in ${lang}`, html.includes(`"sec.devices":"${word}"`));
  }
  const css = html.slice(html.indexOf("<style>"), html.indexOf("</style>"));
  check("one page width for every section: .rest uses --page-max (1180px by default)", /:root \{ --page-max:1180px; \}/.test(css) && /\.rest \{[^}]*max-width:var\(--page-max\)/.test(css) && !/\bmain \{[^}]*max-width/.test(css));
  const mainHtml = html.slice(html.indexOf("<main>"), html.indexOf("</main>"));
  check("the work-status panel and devices are inside <main>", html.includes("<main>") && mainHtml.includes('id="now"') && mainHtml.includes('id="devices"') && mainHtml.includes('id="activity"'));
  check("the top block shares the page width; at 1700px+ the page width is 1760px and no section has its own wider cap", /\.wide \{[^}]*max-width:var\(--page-max\)/.test(css) && /@media \(min-width:1700px\)\s*\{\s*:root \{ --page-max:1760px; \}/.test(css) && !/\.wide[^{]*\{[^}]*max-width:(2000|2200)px/.test(css));
  // the LAST rule that sets .wide columns must be the 68/32 one inside the 1700px query (nothing later overrides it)
  const wideCols = [...css.matchAll(/\.wide \{[^}]*grid-template-columns:([^;}]+)/g)];
  const mediaAt = css.indexOf("@media (min-width:1700px)");
  check("effective .wide columns at >=1700px are 68fr 32fr (not overridden later)", wideCols.length > 0 && wideCols.at(-1)[1].trim() === "68fr 32fr" && wideCols.at(-1).index > mediaAt);
  check("below 1700px .wide is not a grid", mediaAt > 0 && !/\.wide \{[^}]*display:grid/.test(css.slice(0, mediaAt)));
  check("device cards: a grid below the wide layout, one column in it", /#devices \{ display:grid; grid-template-columns:repeat\(auto-fill/.test(css) && /@media \(min-width:1700px\)[\s\S]*#devices \{ grid-template-columns:1fr; \}/.test(css));
  check("the meter value cell can shrink and clips with an ellipsis inside the card", /.devcard .dmv {[^}]*min-width:0[^}]*overflow:hidden[^}]*text-overflow:ellipsis/.test(css) && /.devcard {[^}]*overflow:hidden/.test(css));
  check("a stale card is dimmed with the dim color, not opacity", /\.devcard\.stale \.dn, \.devcard\.stale \.dmv \{ color:var\(--dim\)/.test(css) && !/\.devcard[^{]*\{[^}]*opacity/.test(css));

  const nowJs = await get("/now.js");
  const hook = loadNow(nowJs, "en");
  const hookKo = loadNow(nowJs, "ko");
  check("now.js exposes the device card renderer", typeof hook?.devices === "function");
  const NOW = Date.parse("2026-12-09T10:00:00Z");
  const sources = [
    { id: "local", kind: "local", ok: true },
    { id: "gb10", kind: "http", ok: true, stale: false, generatedAt: "2026-12-09T09:59:30Z" },
    { id: "old", kind: "http", ok: true, stale: true, generatedAt: "2026-12-09T09:00:00Z" },
  ];
  const four = { id: "gb10:gpu", label: "GPU box", state: "busy", meters: [
    { label: "CPU", value: 12, unit: "%" }, { label: "GPU", value: 88, unit: "%" },
    { label: "Memory", value: 61, max: 128, unit: "GiB" }, { label: "Temp", value: 71, unit: "℃" },
    { label: "Disk", value: 9, unit: "%" }] };
  // only the sources a resource belongs to: a configured source with no resource gets its own placeholder card
  const sc = (list, srcs) => srcs.filter((x) => list.some((r) => r && (r.id === x.id || String(r.id).startsWith(x.id + ":"))));
  const card = (r, h = hook) => h.devices([r], sc([r], sources), NOW);
  const huge = hook.devices([{ id: "gb10:gpu", label: "Big", state: "busy", meters: [{ label: "Disk", value: 12000000000000, max: 16000000000000, unit: "bytes" }, { label: "Small", value: 82, max: 122, unit: "GiB" }] }], sc([{ id: "gb10:gpu" }], sources), NOW);
  check("a huge meter value is shortened (12T/16Tbytes), small ones unchanged", huge.includes(">12T/16Tbytes<") && huge.includes(">82/122GiB<") && !huge.includes(">12000000000000"), huge);
  check("compact text for 12e12/16e12 keeps the full value in the tooltip", huge.includes(">12T/16Tbytes<") && huge.includes('title="12000000000000/16000000000000bytes"'));
  check("the full huge value stays in a title tooltip", huge.includes('title="12000000000000/16000000000000bytes"'));

  const h4 = card(four);
  check("a fresh resource shows its name, state, 4 meters (the 5th is dropped) and the observed time",
    h4.includes("GPU box") && h4.includes("busy") && h4.includes("61/128GiB") && h4.includes("71℃") && !h4.includes("Disk") && h4.includes("30s ago") && !h4.includes("stale"), h4);
  const labelsOf = (h) => [...h.matchAll(/<span class="dml">([^<]*)<[/]span>/g)].map((m) => m[1]);
  check("meters are exactly the first four, in the order the source gave", JSON.stringify(labelsOf(h4)) === JSON.stringify(["CPU", "GPU", "Memory", "Temp"]), labelsOf(h4).join(","));

  const hs = card({ id: "old:box", label: "Old box", state: "ok", meters: [{ label: "CPU", value: 40, unit: "%" }] });
  check("a stale resource shows the stale text and the stale look, not its ok state",
    hs.includes("devcard stale") && hs.includes(">stale<") && !hs.includes(">ok<") && hs.includes('data-state="stale"') && hs.includes("1h ago"), hs);

  const hd = card({ id: "gb10:x", label: "Down box", state: "down" });
  check("a down resource shows the down text and the down dot", hd.includes(">down<") && hd.includes("d-down") && !hd.includes("devcard stale"), hd);

  const hu = card({ id: "gb10:y", label: "Quiet box", state: "unknown", meters: [] });
  check("a resource without data shows unknown and no meter block (no fake zero)", hu.includes(">unknown<") && !hu.includes("dmv") && !hu.includes("dms") && !hu.includes(">0"), hu);
  check("unknown state text is localized (ko)", card({ id: "gb10:y", label: "Q", state: "unknown" }, hookKo).includes("확인 안 됨"));
  check("an unrecognised state is treated as unknown", card({ id: "gb10:y", label: "Q", state: "weird" }).includes(">unknown<"));

  const he = card({ id: "gb10:z", label: 'a"><script>alert(1)</script>', state: "ok", meters: [{ label: '<img onerror=x>', value: 1, unit: '"' }] });
  check("a label with a double quote and <script> is escaped", !he.includes("<script") && !he.includes("<img") && he.includes("&lt;script&gt;") && he.includes("&quot;"), he);

  // source matching: the longest "<source id>:" prefix wins; no source means freshness unknown
  const srcs2 = [{ id: "lab", ok: true, stale: true, generatedAt: "2026-12-09T09:00:00Z" }, { id: "lab:gpu", ok: true, stale: false, generatedAt: "2026-12-09T09:59:00Z" }];
  const lg = hook.devices([{ id: "lab:gpu:a", label: "A", state: "ok" }], srcs2, NOW);
  const ll = hook.devices([{ id: "lab:b", label: "B", state: "ok" }], srcs2, NOW);
  check("source \"lab:gpu\" and \"lab\" do not steal each other's resources", lg.includes(">ok<") && lg.includes("1m ago") && ll.includes(">stale<") && ll.includes("1h ago"), lg + ll);
  const hn = hook.devices([{ id: "nowhere:x", label: "N", state: "ok", meters: [{ label: "CPU", value: 5, unit: "%" }] }], [], NOW);
  check("a resource with no matching source is unknown, not ok, and dimmed", hn.includes(">unknown<") && !hn.includes(">ok<") && hn.includes("devcard stale") && !hn.includes('class="dt"'), hn);
  check("a source id never matches a resource that only starts with the same letters", hook.devices([{ id: "gb10x:y", label: "N", state: "ok" }], [sources[1]], NOW).includes(">unknown<"));
  const hl = (src) => hook.devices([{ id: "local", label: "", state: "ok" }], [src], NOW);
  check("the local source follows the stale rule too (stale flag and ok=false)", hl({ id: "local", kind: "local", stale: true }).includes(">stale<") && hl({ id: "local", kind: "local", ok: false }).includes(">stale<") && hl({ id: "local", kind: "local", ok: true }).includes(">ok<"));
  check("maintenance and maint are the same state", ["maint", "maintenance"].every((st) => { const h = card({ id: "gb10:m", label: "M", state: st }); return h.includes(">maintenance<") && h.includes("d-maint"); }));
  const hm = card({ id: "gb10:g", label: "G", state: "ok", meters: [null, 5, "x", { label: "CPU", value: 7, unit: "%" }, { label: "bad", value: "9" }] });
  check("null / non-object / non-numeric meter items are skipped", JSON.stringify(labelsOf(hm)) === '["CPU"]', hm);
  check("non-array meters and null resources do not throw", card({ id: "gb10:g", label: "G", state: "ok", meters: "oops" }).includes("devcard") && hook.devices([null, { id: "gb10:g", label: "G", state: "ok" }], [sources[1]], NOW).includes("devcard"));
  const ft = (src) => hook.devices([{ id: "gb10:t", label: "T", state: "ok" }], [{ id: "gb10", ...src }], NOW);
  check("observed time: a bad generatedAt falls back to a valid fetchedAt", ft({ generatedAt: "garbage", fetchedAt: "2026-12-09T09:59:00Z" }).includes("1m ago") && !ft({ generatedAt: "garbage", fetchedAt: "nope" }).includes('class="dt"'));


  // finding 1: every card is drawn on its own
  const mixed = hook.devices([{ id: undefined, state: "ok" }, { id: "gb10:a", label: "Good box", state: "ok" }], [sources[1]], NOW);
  check("a broken entry becomes a placeholder and the valid card still renders", mixed.includes("unavailable") && mixed.includes("Good box") && (mixed.match(/class="devcard/g) || []).length === 2, mixed);
  // finding 2: no connection to the server -> every card is stale
  const off = hook.devices([{ id: "gb10:a", label: "A", state: "ok", meters: [{ label: "CPU", value: 5, unit: "%" }] }], [sources[1]], NOW, [], true);
  check("when the browser cannot reach the server, cards show the disconnected state, not ok", off.includes("devcard stale") && off.includes('data-state="stale"') && off.includes(">unreachable<") && !off.includes(">ok<"), off);
  check("offline text is localized (ko)", hookKo.devices([{ id: "gb10:a", label: "A", state: "ok" }], [sources[1]], NOW, [], true).includes("연결 안 됨"));
  // finding 3: a configured source with no resources still gets a card
  const nores = hook.devices([], [{ id: "gb10", label: "GB10 box", ok: false, stale: true, error: "x" }, { id: "quiet", ok: true, generatedAt: "2026-12-09T09:59:50Z" }], NOW);
  check("a source that failed its first fetch (ok:false, no resources) shows no report, dimmed", nores.includes("GB10 box") && nores.includes(">no report<") && !nores.includes(">stale<") && nores.includes("devcard stale"), nores);
  check("a healthy source that reported nothing gets a no-report card, never ok", nores.includes(">no report<") && !nores.includes(">ok<"), nores);
  const nst = hook.devices([], [{ id: "emp", label: "Empty box", ok: true, stale: true }], NOW);
  check("a stale source with no resources shows no report, not stale", nst.includes(">no report<") && !nst.includes(">stale<"), nst);
  check("no-report text is localized (ko)", hookKo.devices([], [{ id: "emp", label: "E", ok: false }], NOW).includes("보고 없음"));
  const nog = hook.devices([], [{ id: "emp", label: "Empty box", ok: false }], NOW, [], true);
  check("global ERR keeps unreachable on a placeholder card", nog.includes(">unreachable<") && !nog.includes(">no report<"), nog);
  // main's rule: the level is judged on the number fmtNum shows (89.6 with crit 90 reads 90, so high)
  const l90 = hook.devices([{ id: "gb10:l", label: "L", state: "ok", meters: [{ label: "Temp", value: 89.6, unit: "℃", crit: 90 }] }], [sources[1]], NOW);
  check("89.6 with crit 90 shows high on a card (main rule)", l90.includes("pill bad") && l90.includes(">90℃<"), l90);
  // finding 17: a huge value must still get its level (fmtNum never shortens, so no NaN)
  const lvl = (v) => hook.devices([{ id: "gb10:l", label: "L", state: "ok", meters: [{ label: "Disk", value: v, max: 20e12, unit: "bytes", warn: 12e12, crit: 14e12 }] }], [sources[1]], NOW);
  check("a huge value over crit shows high, over warn shows warn, below shows neither", lvl(15e12).includes("pill bad") && lvl(13e12).includes("pill warn") && !lvl(13e12).includes("pill bad") && !lvl(1e12).includes("pill"), lvl(15e12) + lvl(13e12));
  // finding 4: running items that name the resource are shown, at most two
  const its = [1, 2, 3].map((n) => ({ id: "i" + n, resource: "gb10:a", state: "running", title: "Job " + n })).concat([{ id: "q", resource: "gb10:a", state: "queued", title: "Queued job" }, { id: "o", resource: "gb10:b", state: "running", title: "Other job" }]);
  const wk = hook.devices([{ id: "gb10:a", label: "A", state: "busy" }], [sources[1]], NOW, its);
  check("a card shows up to two running items of its own resource", wk.includes("Job 1") && wk.includes("Job 2") && !wk.includes("Job 3") && !wk.includes("Queued job") && !wk.includes("Other job"), wk);

  // render() really draws the cards, and a failing card renderer cannot stop the workloads render
  const mkEl = () => ({ innerHTML: "", className: "", contains: () => false, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, getAttribute: () => null });
  const els = { now: mkEl(), devices: mkEl(), lang: mkEl() };
  const errs = [];
  const sb = {
    document: { getElementById: (id) => els[id] ?? null, createElement: () => { throw new Error("no canvas"); }, readyState: "complete", addEventListener() {}, activeElement: null, querySelectorAll: () => [] },
    location: { hash: "" }, navigator: { language: "en" }, localStorage: { getItem: () => null, setItem() {} }, console: { error: (...a) => errs.push(a) },
    Date, AbortController, setTimeout, clearTimeout, addEventListener() {}, setInterval() {}, clearInterval() {}, fetch: () => new Promise(() => {}),
  };
  sb.window = sb;
  vm.runInNewContext(nowJs, sb);
  const doc = { resources: [{ id: "gb10:gpu", label: "GPU box", kind: "gpu", state: "busy", meters: [{ label: "CPU", value: 12, unit: "%" }] }], items: [], sources: [{ id: "gb10", ok: true, generatedAt: new Date().toISOString() }], notices: [] };
  sb.__vxNowTest.set(doc);
  check("render() draws the device card into the resource's row (view A), not into #devices", /<section class="devrow[^"]*" data-res="gb10:gpu">[\s\S]*class="devside"[\s\S]*GPU box[\s\S]*12%/.test(els.now.innerHTML) && els.devices.innerHTML === "", els.now.innerHTML.slice(0, 600));
  check("render() also draws the workloads panel", els.now.innerHTML.includes("nowhead"));
  sb.__vxNowTest.view("list");
  check("list view: render() draws the device cards into #devices", els.devices.innerHTML.includes("GPU box") && els.devices.innerHTML.includes("12%"), els.devices.innerHTML);
  sb.__vxNowTest.view("a");
  // findings 20/21: the work-status SVG tiles keep main's number formatting and level rule (the scene rows leave the
  // tiles out because the row's card has the meters; a scene drawn on its own still has them)
  sb.__vxNowTest.set({ ...doc, resources: [{ id: "gb10:gpu", label: "GPU box", kind: "gpu", state: "busy", meters: [{ label: "Temp", value: 89.6, unit: "℃", crit: 90 }, { label: "Bytes", value: 1000001, max: 1049999, unit: "B" }] }] });
  const tilesSvg = sb.__vxNowTest.sceneC();
  check("an existing tile still judges the displayed number (89.6 with crit 90 shows 90 and high)", tilesSvg.includes(">90℃<") && tilesSvg.includes(">high<"), tilesSvg.slice(0, 600));
  check("an existing tile text is unchanged for 1000001/1049999 (no M/G/T/P shortening)", tilesSvg.includes(">1000001/1049999B<") && !tilesSvg.includes("1M/1M"), tilesSvg.slice(0, 600));
  check("view A rows leave the meter tiles out (the card has them)", !els.now.innerHTML.includes('class="mtile'));
  sb.__vxNowTest.view("list"); // the first read of sources below is the list view's device column (renderDevices)
  els.devices.innerHTML = ""; els.now.innerHTML = "";
  let n = 0;
  // the first read of sources (renderDevices runs first) throws outside any single card
  const badDoc = () => ({ ...doc, get sources() { if (n++ === 0) throw new Error("boom"); return []; } });
  sb.__vxNowTest.set(badDoc());
  check("a throwing card renderer does not stop the workloads render (logged once)", els.now.innerHTML.includes("nowhead") && errs.length === 1, String(errs.length));
  n = 0; sb.__vxNowTest.set(badDoc());
  check("the card failure is logged only once", errs.length === 1);

  check("no resources: a text, not an empty hole", hook.devices([], [], NOW).includes("No devices"));
  // the server path: findings 5 and 7
  const nowDoc = JSON.parse(await get("/api/now"));
  const gpu = nowDoc.resources.find((r) => r.id === "lab:gpu");
  check("the maintenance alias reaches the client as maint (server path)", gpu?.state === "maint", JSON.stringify(gpu));
  check("a remote source with the reserved id local is rejected: one local source, never fetched", nowDoc.sources.filter((x) => x.id === "local").length === 1 && nowDoc.sources.find((x) => x.id === "local").kind === "local" && hits.local === 0 && !nowDoc.sources.some((x) => x.label === "Impostor"), JSON.stringify(nowDoc.sources) + " hits=" + hits.local);
  check("array and number ids are rejected (reserved-id check cannot be bypassed)", !nowDoc.sources.some((x) => x.label === "ArrayImpostor" || x.label === "NumId") && !nowDoc.resources.some((r) => /ArrayImpostor/.test(r.label || "")) && hits.local === 0, JSON.stringify(nowDoc.sources));
  check("two sources with the same id are both rejected: one refused entry, never fetched", nowDoc.sources.filter((x) => x.id === "dup").length === 1 && nowDoc.sources.find((x) => x.id === "dup").error === "duplicate id" && !nowDoc.sources.some((x) => /^Dup/.test(x.label)) && hits.local === 0, JSON.stringify(nowDoc.sources));
  check("the other remote source still works", hits.lab > 0 && nowDoc.sources.some((x) => x.id === "lab" && x.ok === true));
} finally {
  fake.close();
  proc.kill();
  rmSync(root, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAIL` : "\nall PASS");
process.exitCode = fails ? 1 : 0;
