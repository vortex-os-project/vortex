// Dashboard wide layout + device cards: checks the page and now.js a user actually gets from the server.
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = mkdtempSync(join(tmpdir(), "vx-layout-"));
mkdirSync(join(root, ".agent"), { recursive: true });
mkdirSync(join(root, "data"), { recursive: true });
writeFileSync(join(root, ".agent", "vortex.json"), "{}");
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
  check("the rest of the page (main) keeps its 1180px width", /\bmain \{[^}]*max-width:1180px/.test(css) && !/\bmain \{[^}]*2200/.test(css));
  check("the top block is 1180px below 1700px and widens to 2200px only with its two columns", /\.wide \{[^}]*max-width:1180px/.test(css) && /@media \(min-width:1700px\)\s*\{[^@]*\.wide \{[^}]*max-width:2200px/.test(css));
  // the LAST rule that sets .wide columns must be the 68/32 one inside the 1700px query (nothing later overrides it)
  const wideCols = [...css.matchAll(/\.wide \{[^}]*grid-template-columns:([^;}]+)/g)];
  const mediaAt = css.indexOf("@media (min-width:1700px)");
  check("effective .wide columns at >=1700px are 68fr 32fr (not overridden later)", wideCols.length > 0 && wideCols.at(-1)[1].trim() === "68fr 32fr" && wideCols.at(-1).index > mediaAt);
  check("below 1700px .wide is not a grid", mediaAt > 0 && !/\.wide \{[^}]*display:grid/.test(css.slice(0, mediaAt)));
  check("device cards: a grid below the wide layout, one column in it", /#devices \{ display:grid; grid-template-columns:repeat\(auto-fill/.test(css) && /@media \(min-width:1700px\)[\s\S]*#devices \{ grid-template-columns:1fr; \}/.test(css));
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
  const card = (r, h = hook) => h.devices([r], sources, NOW);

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
  const hn = hook.devices([{ id: "nowhere:x", label: "N", state: "ok", meters: [{ label: "CPU", value: 5, unit: "%" }] }], sources, NOW);
  check("a resource with no matching source is unknown, not ok, and dimmed", hn.includes(">unknown<") && !hn.includes(">ok<") && hn.includes("devcard stale") && !hn.includes('class="dt"'), hn);
  check("a source id never matches a resource that only starts with the same letters", hook.devices([{ id: "gb10x:y", label: "N", state: "ok" }], sources, NOW).includes(">unknown<"));
  const hl = (src) => hook.devices([{ id: "local", label: "", state: "ok" }], [src], NOW);
  check("the local source follows the stale rule too (stale flag and ok=false)", hl({ id: "local", kind: "local", stale: true }).includes(">stale<") && hl({ id: "local", kind: "local", ok: false }).includes(">stale<") && hl({ id: "local", kind: "local", ok: true }).includes(">ok<"));
  check("maintenance and maint are the same state", ["maint", "maintenance"].every((st) => { const h = card({ id: "gb10:m", label: "M", state: st }); return h.includes(">maintenance<") && h.includes("d-maint"); }));
  const hm = card({ id: "gb10:g", label: "G", state: "ok", meters: [null, 5, "x", { label: "CPU", value: 7, unit: "%" }, { label: "bad", value: "9" }] });
  check("null / non-object / non-numeric meter items are skipped", JSON.stringify(labelsOf(hm)) === '["CPU"]', hm);
  check("non-array meters and null resources do not throw", card({ id: "gb10:g", label: "G", state: "ok", meters: "oops" }).includes("devcard") && hook.devices([null, { id: "gb10:g", label: "G", state: "ok" }], sources, NOW).includes("devcard"));
  const ft = (src) => hook.devices([{ id: "gb10:t", label: "T", state: "ok" }], [{ id: "gb10", ...src }], NOW);
  check("observed time: a bad generatedAt falls back to a valid fetchedAt", ft({ generatedAt: "garbage", fetchedAt: "2026-12-09T09:59:00Z" }).includes("1m ago") && !ft({ generatedAt: "garbage", fetchedAt: "nope" }).includes('class="dt"'));

  // render() really draws the cards, and a failing card renderer cannot stop the workloads render
  const mkEl = () => ({ innerHTML: "", className: "", contains: () => false, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, getAttribute: () => null });
  const els = { now: mkEl(), devices: mkEl(), lang: mkEl() };
  const errs = [];
  const sb = {
    document: { getElementById: (id) => els[id] ?? null, createElement: () => { throw new Error("no canvas"); }, readyState: "complete", addEventListener() {}, activeElement: null, querySelectorAll: () => [] },
    location: { hash: "" }, navigator: { language: "en" }, localStorage: { getItem: () => null, setItem() {} }, console: { error: (...a) => errs.push(a) },
    Date, addEventListener() {}, setInterval() {}, clearInterval() {}, fetch: () => new Promise(() => {}),
  };
  sb.window = sb;
  vm.runInNewContext(nowJs, sb);
  const doc = { resources: [{ id: "gb10:gpu", label: "GPU box", kind: "gpu", state: "busy", meters: [{ label: "CPU", value: 12, unit: "%" }] }], items: [], sources: [{ id: "gb10", ok: true, generatedAt: new Date().toISOString() }], notices: [] };
  sb.__vxNowTest.set(doc);
  check("render() draws the device cards into #devices", els.devices.innerHTML.includes("GPU box") && els.devices.innerHTML.includes("12%"), els.devices.innerHTML);
  check("render() also draws the workloads panel", els.now.innerHTML.includes("nowhead"));
  els.devices.innerHTML = ""; els.now.innerHTML = "";
  let n = 0;
  const bad = { id: "gb10:gpu", label: "GPU box", kind: "gpu", state: "busy", get meters() { if (n++ === 0) throw new Error("boom"); return []; } };
  sb.__vxNowTest.set({ ...doc, resources: [bad] });
  check("a throwing card renderer does not stop the workloads render (logged once)", els.now.innerHTML.includes("nowhead") && errs.length === 1, String(errs.length));
  n = 0; sb.__vxNowTest.set({ ...doc, resources: [bad] });
  check("the card failure is logged only once", errs.length === 1);

  check("no resources: a text, not an empty hole", hook.devices([], sources, NOW).includes("No devices"));
} finally {
  proc.kill();
  rmSync(root, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAIL` : "\nall PASS");
process.exitCode = fails ? 1 : 0;
