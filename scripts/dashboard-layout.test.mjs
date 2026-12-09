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
  check("content is at most 2200px wide", /main \{[^}]*max-width:2200px/.test(html));
  check("two columns (68/32) only from 1700px up", /@media \(min-width:1700px\)\s*\{\s*\.wide \{[^}]*grid-template-columns:68fr 32fr/.test(html));
  check("device cards go single-column in the wide layout, a grid below it", /#devices \{ display:grid; grid-template-columns:repeat\(auto-fill/.test(html) && /@media \(min-width:1700px\)[\s\S]*#devices \{ grid-template-columns:1fr; \}/.test(html));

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
  check("meters keep the order the source gave", h4.indexOf("CPU") < h4.indexOf("GPU</") && h4.indexOf("GPU</") < h4.indexOf("Memory") && h4.indexOf("Memory") < h4.indexOf("Temp"));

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

  check("no resources: a text, not an empty hole", hook.devices([], sources, NOW).includes("No devices"));
} finally {
  proc.kill();
  rmSync(root, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAIL` : "\nall PASS");
process.exitCode = fails ? 1 : 0;
