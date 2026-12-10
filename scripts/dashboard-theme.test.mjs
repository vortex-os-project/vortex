// Dashboard theme switch ("classic" / "ucf"): checks the page a user actually gets from the server.
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = mkdtempSync(join(tmpdir(), "vx-theme-"));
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

async function getPage() {
  for (let i = 0; i < 50; i++) {
    if (exited) throw new Error("dashboard process exited before it answered");
    try {
      // answer only from the process this test started (another dashboard may own the port)
      const id = await (await fetch(`http://127.0.0.1:${PORT}/api/server`, { signal: AbortSignal.timeout(3000) })).json();
      if (id?.server?.pid !== proc.pid) throw new Error(`port ${PORT} is answered by another process`);
      const r = await fetch(`http://127.0.0.1:${PORT}/`, { signal: AbortSignal.timeout(3000) });
      if (r.ok) return await r.text();
    } catch (e) { if (String(e?.message).includes("another process")) throw e; /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("dashboard did not start");
}

// Runs the page's head boot script against a fake browser and reports the theme it chose.
function boot(script, { search = "", stored = null, storageThrows = false } = {}) {
  const store = new Map(stored == null ? [] : [["vx_theme", stored]]);
  const attrs = new Map();
  const localStorage = {
    getItem: (k) => { if (storageThrows) throw new Error("blocked"); return store.has(k) ? store.get(k) : null; },
    setItem: (k, v) => { if (storageThrows) throw new Error("blocked"); store.set(k, String(v)); },
  };
  const document = { documentElement: { setAttribute: (k, v) => attrs.set(k, v), removeAttribute: (k) => attrs.delete(k) } };
  vm.runInNewContext(script, { localStorage, document, location: { search }, URLSearchParams });
  return { theme: attrs.get("data-vx-theme") ?? "classic", stored: store.get("vx_theme") ?? null };
}

try {
  const html = await getPage();

  const sel = html.match(/<select id="theme"[^>]*>([\s\S]*?)<\/select>/);
  check("header has a theme picker with classic and ucf", !!sel && /value="classic"/.test(sel[1]) && /value="ucf"/.test(sel[1]));

  const firstStyle = html.indexOf("<style>");
  const bootMatch = html.slice(0, firstStyle).match(/<script>([\s\S]*?)<\/script>/);
  check("theme is chosen by a script that runs before the first stylesheet", !!bootMatch && firstStyle > 0);
  const script = bootMatch ? bootMatch[1] : "";

  check("no saved choice: classic", boot(script).theme === "classic");
  check("saved ucf: ucf", boot(script, { stored: "ucf" }).theme === "ucf");
  check("unknown saved value: classic", boot(script, { stored: "neon" }).theme === "classic");
  const url = boot(script, { search: "?theme=classic", stored: "ucf" });
  check("?theme=classic wins over a saved ucf and is remembered", url.theme === "classic" && url.stored === "classic");
  const urlUcf = boot(script, { search: "?theme=ucf" });
  check("?theme=ucf applies and is remembered", urlUcf.theme === "ucf" && urlUcf.stored === "ucf");
  check("blocked storage: still classic, no crash", boot(script, { storageThrows: true }).theme === "classic");
  check("blocked storage: the URL choice still applies", boot(script, { search: "?theme=ucf", storageThrows: true }).theme === "ucf");

  // The ucf look must never leak into the classic theme: every rule that names the ucf theme is scoped to it,
  // and the page asks for no external font or stylesheet (the dashboard must work offline).
  const css = html.slice(firstStyle, html.indexOf("</style>"));
  // The ucf section starts at its marker comment; from there on, every selector of every rule (also inside
  // @media) must start with the ucf scope. "x, body" would leak; commas inside :is(...) do not split a selector.
  const ucfStart = css.indexOf('/* ── Theme "ucf"');
  const ucfCss = ucfStart >= 0 ? css.slice(ucfStart).replace(/\/\*[\s\S]*?\*\//g, "") : "";
  const topLevelSplit = (sel) => { const out = []; let depth = 0, cur = ""; for (const ch of sel) { if (ch === "(") depth++; if (ch === ")") depth--; if (ch === "," && depth === 0) { out.push(cur); cur = ""; } else cur += ch; } out.push(cur); return out; };
  const unscoped = [];
  for (const m of ucfCss.matchAll(/([^{}]+)\{/g)) {
    const sel = m[1].trim();
    if (!sel || sel.startsWith("@media")) continue;
    for (const s of topLevelSplit(sel)) if (!s.trim().startsWith('html[data-vx-theme="ucf"]')) unscoped.push(s.trim());
  }
  check("every rule in the ucf section is scoped to html[data-vx-theme=ucf] (classic CSS above it is left to review)", ucfStart >= 0 && unscoped.length === 0, unscoped.slice(0, 2).join(" | "));
  check("ucf has a light variant (prefers-color-scheme: light) that sets --bg", /@media\s*\(prefers-color-scheme:\s*light\)\s*\{\s*html\[data-vx-theme="ucf"\]\s*\{[^}]*--bg:/.test(ucfCss));
  check("the running-now SVG time labels keep the classic monospace under ucf", /html\[data-vx-theme="ucf"\] #now svg \.tm,[^{]*\.tm2\s*\{\s*font-family:ui-monospace/.test(ucfCss));
  // Every text/background pair ucf recolors must reach 4.5:1 (WCAG AA for small text) in both modes,
  // computed from the tokens actually served (so a palette edit that breaks contrast fails here).
  const tokens = (block) => Object.fromEntries([...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
  const darkBlock = (ucfCss.match(/html\[data-vx-theme="ucf"\]\s*\{([^}]*)\}/) || [])[1] || "";
  const lightBlock = (ucfCss.match(/@media\s*\(prefers-color-scheme:\s*light\)\s*\{\s*html\[data-vx-theme="ucf"\]\s*\{([^}]*)\}/) || [])[1] || "";
  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const tint = (c, pct, bg) => c.map((v, i) => Math.round(v * pct + bg[i] * (1 - pct)));
  // tokens ucf does not override (e.g. --c1, the reservation gold) come from the classic :root blocks
  const classicCss = css.slice(0, css.indexOf('/* ── Theme "ucf"'));
  const rootTokens = tokens([...classicCss.matchAll(/:root\s*\{([^}]*)\}/g)].map((m) => m[1]).join(";"));
  // meter value text color as served: classic rule in dark ucf, the light-mode override in light ucf
  const meterDark = (classicCss.match(/#now \.mlv\s*\{[^}]*fill:\s*(#[0-9a-fA-F]{6})/) || [])[1];
  const lightMedia = (ucfCss.match(/@media\s*\(prefers-color-scheme:\s*light\)\s*\{([\s\S]*?)\n  \}/) || [])[1] || "";
  const meterLight = (lightMedia.match(/#now \.mlv\s*\{\s*fill:\s*(#[0-9a-fA-F]{3,6})/) || [])[1] || meterDark;
  const hex6 = (h) => (h && h.length === 4 ? "#" + [...h.slice(1)].map((c) => c + c).join("") : h);
  const dark = { ...rootTokens, ...tokens(darkBlock) };
  for (const [mode, tk, meter] of [["dark", dark, meterDark], ["light", { ...dark, ...tokens(lightBlock) }, hex6(meterLight)]]) {
    const T = (k) => rgb(tk[k]); const mix = parseFloat(tk.pillmix) / 100; const panel = T("panel");
    const pairs = [
      ["body text on bg", T("txt"), T("bg")], ["secondary text on panel", T("dim"), panel],
      ["ok badge", T("ok"), tint(T("ok"), mix, panel)], ["warn badge", T("warn"), tint(T("warn"), mix, panel)],
      ["bad badge", T("bad"), tint(T("bad"), mix, panel)], ["info badge", T("acc2"), tint(T("accent"), mix, panel)],
      ["selected tab", T("acc2"), tint(T("accent"), 0.12, T("panel2"))],
    ];
    pairs.push(["meter value on warn fill", rgb(meter || "#000000"), T("warn")], ["meter value on bad fill", rgb(meter || "#000000"), T("bad")],
      ["reservation text (--c1) on window", T("c1"), T("win")], ["reservation text (--c1) on panel", T("c1"), panel],
      // running-now SVG labels (.sm, .lbl) sit on the machine bodies; text also sits on panel2 and the window
      ["text on machine", T("txt"), T("machine")], ["secondary text on machine", T("dim"), T("machine")],
      ["text on machine2", T("txt"), T("machine2")], ["secondary text on machine2", T("dim"), T("machine2")],
      ["text on panel2", T("txt"), T("panel2")], ["secondary text on panel2", T("dim"), T("panel2")], ["text on window", T("txt"), T("win")], ["secondary text on window", T("dim"), T("win")]);
    const low = pairs.map(([n, f, b]) => [n, ratio(f, b)]).filter(([, r]) => !(r >= 4.5));
    check(`ucf ${mode}: every recolored text pair is at least 4.5:1`, Object.keys(tk).length > 5 && low.length === 0, low.map(([n, r]) => `${n} ${r.toFixed(2)}`).join(", "));
  }
  check("the theme picker opts out of form restore (back/forward shows the real theme)", !!sel && /<select id="theme" autocomplete="off">/.test(html));
  // pixel shop: it must draw in the classic theme too, so no robot or desk colour may rely on a variable the
  // classic :root does not define (ucf-only tokens need a fallback), and motion must stop under reduced motion
  const nowJs = await (await fetch(`http://127.0.0.1:${PORT}/now.js`)).text();
  const shopCss = css.slice(css.indexOf("pixel shop: robots at desks"), css.indexOf("@keyframes rbflow"));
  const declared = new Set([...shopCss.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
  const classicDefined = new Set(Object.keys(rootTokens).map((k) => "--" + k));
  const bare = (txt) => [...txt.matchAll(/var\((--[\w-]+)\s*\)/g)].map((m) => m[1]);
  const defsJs = nowJs.slice(nowJs.indexOf("const RS ="), nowJs.indexOf("// geometry (SVG units"));
  const undefinedVars = [...new Set([...bare(shopCss), ...bare(defsJs)])].filter((v) => !declared.has(v) && !classicDefined.has(v));
  check("pixel shop: no colour relies on a variable the classic theme lacks", shopCss.length > 500 && defsJs.length > 500 && undefinedVars.length === 0, undefinedVars.join(", "));
  check("pixel shop: the robot symbols give fallback colours for the variables they use", /var\(--shirt,#[0-9a-f]{6}\)/i.test(defsJs) && /var\(--rbeye,#[0-9a-f]{6}\)/i.test(defsJs));
  check("pixel shop: ucf-only rules stay scoped (none of the shop rules is in the ucf section)", !ucfCss.includes(".rbln") && !ucfCss.includes(".pxq"));
  check("pixel shop: reduced motion stops all animation", /@media \(prefers-reduced-motion: reduce\) \{ #now \* \{ animation:none !important; \} \}/.test(classicCss) && /rbflow/.test(shopCss) && /rbzf/.test(shopCss));
  check("no external fonts or stylesheets", !/<link[^>]+(stylesheet|href\s*=\s*["']?(https?:)?\/\/)|<script[^>]+src\s*=\s*["']?(https?:)?\/\/|@import|url\(\s*['"]?(https?:)?\/\/|@font-face[^}]*https?:/i.test(html));
} finally {
  proc.kill();
  rmSync(root, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAIL` : "\nall PASS");
// exitCode, not process.exit(): exiting while fetch sockets are still closing aborts Node on Windows (libuv assertion)
process.exitCode = fails ? 1 : 0;
