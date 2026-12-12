// Dashboard idle load: a hidden tab asks nothing, an unchanged section is not rebuilt, the scene stands still when
// nothing runs, and the status build reads only what a transcript gained and walks the archive once.
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const page = readFileSync(fileURLToPath(new URL("../dashboard/index.html", import.meta.url)), "utf8");
const nowJs = readFileSync(fileURLToPath(new URL("../dashboard/now.js", import.meta.url)), "utf8");
const serverPath = fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url));
const serverSrc = readFileSync(serverPath, "utf8");
let fails = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  " + String(detail).slice(0, 400)}`); if (!ok) fails++; };
const block = (src, tag) => {
  const a = src.indexOf(`// <${tag}>`), b = src.indexOf(`// </${tag}>`);
  if (a < 0 || b < 0) throw new Error(`block ${tag} not found`);
  return src.slice(a, b);
};
const base = mkdtempSync(join(tmpdir(), "vx-idle-"));

// An element whose innerHTML write is counted and gives it a new first node (as a real DOM does)
function fakeEl() {
  const el = { writes: 0, firstChild: null, classWrites: 0, _h: "", _c: "" };
  Object.defineProperty(el, "innerHTML", { get() { return this._h; }, set(v) { this._h = v; this.writes++; this.firstChild = v ? { n: this.writes } : null; } });
  Object.defineProperty(el, "className", { get() { return this._c; }, set(v) { this._c = v; this.classWrites++; } });
  return el;
}

try {
  // ---- 1. the page's status poll: not while hidden, once at once on return, never two at a time
  {
    const ticks = [];
    const ctx = {
      document: { hidden: false, documentElement: { cls: new Set(), classList: { toggle(c, on) { if (on) ctx.document.documentElement.cls.add(c); else ctx.document.documentElement.cls.delete(c); } } }, ev: {}, addEventListener(t, f) { this.ev[t] = f; } },
      setInterval: (f, ms) => { ticks.push({ f, ms, live: true }); return ticks.length; },
      clearInterval: (id) => { if (ticks[id - 1]) ticks[id - 1].live = false; },
      polls: 0, usagePolls: 0, timer: null, paused: false, intervalMs: 3000, statusFlight: false,
    };
    ctx.poll = () => { ctx.polls++; };
    ctx.pollUsage = () => { ctx.usagePolls++; };
    vm.runInNewContext(block(page, "poll-timer"), ctx);
    const live = () => ticks.filter((t) => t.live);
    ctx.startTimer();
    check("the timer runs at the chosen interval", live().length === 1 && live()[0].ms === 3000);
    live()[0].f();
    check("a tick on a shown tab asks", ctx.polls === 1);
    ctx.document.hidden = true; ctx.document.ev.visibilitychange();
    live()[0].f(); live()[0].f();
    check("a hidden tab asks nothing on its ticks, and its animations are paused (vx-hidden)", ctx.polls === 1 && ctx.usagePolls === 0 && ctx.document.documentElement.cls.has("vx-hidden"));
    ctx.document.hidden = false; ctx.document.ev.visibilitychange();
    check("back on the tab: one status and one usage request at once, the interval starts over, animations resume",
      ctx.polls === 2 && ctx.usagePolls === 1 && live().length === 1 && ticks.length === 2 && !ctx.document.documentElement.cls.has("vx-hidden"));
    ctx.statusFlight = true; live()[0].f(); ctx.statusFlight = false;
    check("a tick while the last request still runs is skipped", ctx.polls === 2);
    ctx.paused = true; ctx.startTimer(); ctx.document.hidden = true; ctx.document.ev.visibilitychange(); ctx.document.hidden = false; ctx.document.ev.visibilitychange();
    check("paused: no timer and no status request on return (usage still refreshes)", live().length === 0 && ctx.polls === 2 && ctx.usagePolls === 2);
    ctx.paused = false; ctx.intervalMs = 0; ctx.startTimer(); ctx.document.ev.visibilitychange();
    check("manual: no timer and no status request on return", live().length === 0 && ctx.polls === 2);
    check("the usage strip's timers skip a hidden tab", /setInterval\(\(\) => \{ if \(!document\.hidden\) pollUsage\(\); \}, 60_000\)/.test(page) && /setInterval\(\(\) => \{ if \(!document\.hidden\) renderUsage\(\); \}, 60_000\)/.test(page));
    check("poll() keeps one request at a time and runs an asked-for refresh right after", /if \(statusFlight\) \{ statusAgain = true; return; \}/.test(page) && /if \(statusAgain\) \{ statusAgain = false; poll\(\); \}/.test(page));
    // PR #61 round 1: a stalled /api/status answer must not hold the one slot forever (bounded by a timeout)
    check("poll()'s request is bounded by a timeout, so a stalled answer frees the slot",
      /fetch\("\/api\/status", \{ signal: AbortSignal\.timeout\(STATUS_TIMEOUT_MS\) \}\)/.test(page) && /const STATUS_TIMEOUT_MS = \d+;/.test(page));
  }

  // ---- 2. a section is rewritten only when its markup changed
  {
    const els = { a: fakeEl(), b: fakeEl() };
    const ctx = { $: (id) => els[id] ?? null };
    vm.runInNewContext(block(page, "set-html"), ctx);
    ctx.setHtml("a", "<b>1</b>"); ctx.setHtml("a", "<b>1</b>");
    check("the same markup twice: written once", els.a.writes === 1);
    ctx.setHtml("a", "<b>2</b>");
    check("changed markup: written", els.a.writes === 2 && els.a.innerHTML === "<b>2</b>");
    els.a.innerHTML = "<i>from elsewhere</i>";
    ctx.setHtml("a", "<b>2</b>");
    check("a section rewritten from elsewhere is written again even with the same markup", els.a.writes === 4 && els.a.innerHTML === "<b>2</b>");
    ctx.setHtml("b", ""); ctx.setHtml("b", "");
    check("empty markup is always written (nothing to compare against)", els.b.writes === 2);
    check("a missing element is ignored", ctx.setHtml("zz", "x") === false);
    ctx.setClass("a", "attn"); ctx.setClass("a", "attn");
    check("a class is written only when it changes", els.a.classWrites === 1 && els.a.className === "attn");
    const writes = [...page.matchAll(/\$\("(attn|activity|workers|vitals|cards|ministats|ontos|sessions|failures|handoffs|recent|usage)"\)\.innerHTML\s*=/g)].map((m) => m[1]);
    check("every polled section goes through setHtml (no direct innerHTML writes left)", writes.length === 0, writes.join(","));
  }

  // ---- 3. the running-now area: unchanged answers leave the DOM alone, and the scene moves only while work runs
  {
    let clock = Date.parse("2026-12-12T10:00:00Z");
    class FakeDate extends Date { constructor(...a) { if (a.length) super(...a); else super(clock); } static now() { return clock; } }
    const root = fakeEl();
    root.cls = new Set();
    root.classList = { toggle(c, on) { if (on) root.cls.add(c); else root.cls.delete(c); } };
    Object.assign(root, { contains: () => false, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, getAttribute: () => null, closest: () => null });
    const sb = {
      document: { getElementById: (id) => (id === "now" ? root : null), createElement: () => { throw new Error("no canvas"); }, readyState: "complete", addEventListener() {}, activeElement: null, querySelectorAll: () => [] },
      location: { hash: "" }, navigator: { language: "en" }, localStorage: { getItem: () => null, setItem() {} }, console,
      Date: FakeDate, AbortController, setTimeout, clearTimeout, addEventListener() {}, setInterval() {}, clearInterval() {}, fetch: () => new Promise(() => {}), CSS: { escape: (s) => s },
    };
    sb.window = sb;
    vm.runInNewContext(nowJs, sb);
    const hook = sb.__vxNowTest;
    const iso = (s) => new Date(clock - s * 1000).toISOString();
    const doc = (state) => ({ resources: [{ id: "pc", label: "PC", kind: "pc", state: "ok", slots: 2 }], sources: [{ id: "local", kind: "local", ok: true }], notices: [],
      items: [{ id: "i1", resource: "pc", state, title: "job", kind: "session", startedAt: iso(30 * 60) }] });
    hook.view("c");
    hook.set(doc("waiting"));
    const w0 = root.writes;
    check("the pixel shop scene carries its animation phase (--phNN) in the markup", /--ph24:-?[\d.]+s/.test(root.innerHTML));
    clock += 1234; // a later answer: the clock-based phase differs, the picture does not
    hook.set(doc("waiting"));
    check("an answer that changes nothing on screen is not written again (the phase is not a change)", root.writes === w0, `${w0} -> ${root.writes}`);
    check("nothing running: the scene stands still (now-still)", root.cls.has("now-still"));
    hook.set(doc("running"));
    check("a change is written, and the scene moves while something runs", root.writes === w0 + 1 && !root.cls.has("now-still"));
    root.innerHTML = "<p>replaced</p>";
    const w1 = root.writes;
    hook.set(doc("running"));
    check("an area replaced from elsewhere is drawn again", root.writes === w1 + 1 && root.innerHTML.includes("nowhead"));
    const css = page.slice(page.indexOf("<style>"), page.indexOf("</style>"));
    // 2026-12-12 user decision: idle figures keep moving while the tab is visible; only a hidden page pauses
    check("css: idle figures keep their motion; a hidden page pauses; reduced motion still stops all",
      !/#now \.rc-i[^{]*\{ animation:none/.test(css) && !/#now\.now-still \*[^{]*\{ animation:none/.test(css) && /html\.vx-hidden \* \{ animation-play-state:paused !important; \}/.test(css)
      && /@media \(prefers-reduced-motion: reduce\) \{ #now \* \{ animation:none !important; \} \}/.test(css));
  }

  // ---- 4. the token meter reads only what a transcript gained, with the same result as a full read
  {
    const a = serverSrc.indexOf("const _tokCache = new Map();"), b = serverSrc.indexOf("function cleanTokenVal(");
    const c = serverSrc.indexOf("function readTokenTranscript(t) {"), d = serverSrc.indexOf("// A token card claims");
    if ([a, b, c, d].some((x) => x < 0)) throw new Error("token reader not found in server.mjs");
    let bytesRead = 0;
    const countingRead = (fd, buf, off, len, pos) => { const n = readSync(fd, buf, off, len, pos); bytesRead += n; return n; };
    let clock = Date.now();
    const FakeDate = { now: () => clock };
    const load = () => new Function("openSync", "fstatSync", "readSync", "closeSync", "Buffer", "process", "Date",
      serverSrc.slice(a, b) + serverSrc.slice(c, d) + "\nreturn readTokenTranscript;")(openSync, fstatSync, countingRead, closeSync, Buffer, { env: {} }, FakeDate);
    const live = load();
    const fresh = (t) => load()(t); // a new server: no cache, reads the whole file
    const dir = join(base, "tok");
    mkdirSync(dir);
    const p = join(dir, "s.jsonl");
    const row = (i, model = "m") => JSON.stringify({ type: "assistant", message: { model, usage: { input_tokens: i, output_tokens: 2 * i, cache_read_input_tokens: 3 * i, cache_creation_input_tokens: i } } }) + "\n";
    let tick = 1_800_000_000;
    const at = (path) => { tick += 10; utimesSync(path, tick, tick); return { host: "claude-code", path, mtime: statSync(path).mtimeMs }; };
    const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
    writeFileSync(p, Array.from({ length: 2000 }, (_, i) => row(i + 1)).join(""));
    const v1 = live(at(p));
    check("first read: the sums of the whole transcript", v1 && v1.input === 2001000 && v1.output === 4002000 && v1.ctxUsed === 2000 * 5, JSON.stringify(v1));
    appendFileSync(p, row(7, "m2") + row(9, "m3") + row(11).slice(0, 20)); // two records and the start of a third
    bytesRead = 0;
    let t = at(p);
    const v2 = live(t);
    // the new bytes plus two 256-byte marks (before the old and the new stopping point), not the file
    check("an appended transcript: only the new bytes (and two short marks) are read", bytesRead < 2048 && statSync(p).size > 100 * 2048, `${bytesRead} of ${statSync(p).size} bytes`);
    check("... and the result equals a full read (a half-written last line waits)", same(v2, fresh(t)) && v2.input === 2001016 && v2.model === "m3", JSON.stringify(v2));
    appendFileSync(p, row(11).slice(20));
    t = at(p);
    check("the finished line is taken on the next read", same(live(t), fresh(t)) && live(t).input === 2001027);
    check("an unchanged transcript is not read again", (() => { bytesRead = 0; live(t); return bytesRead === 0; })());
    writeFileSync(p, row(1) + row(2));
    t = at(p);
    check("a transcript replaced by a shorter one is read again from the start", same(live(t), fresh(t)) && live(t).input === 3);
    writeFileSync(p, row(5) + row(6) + row(7) + row(8));
    t = at(p);
    check("a transcript replaced by a longer one with other first bytes is read again from the start", same(live(t), fresh(t)) && live(t).input === 26);
    writeFileSync(p, row(5) + row(6) + row(7) + row(9)); // same length, same first bytes, a record already read changed
    t = at(p);
    check("a same-size rewrite that changes the bytes before the stopping point is read again from the start", same(live(t), fresh(t)) && live(t).input === 27, JSON.stringify(live(t)));
    appendFileSync(p, row(4).slice(0, -1)); // a whole record whose line break has not arrived yet
    t = at(p);
    check("a whole last record without its line break counts now (as a full read does)", same(live(t), fresh(t)) && live(t).input === 31, JSON.stringify(live(t)));
    appendFileSync(p, "\n");
    t = at(p);
    check("... and is counted once when its line break arrives", same(live(t), fresh(t)) && live(t).input === 31);
    // an edit inside the part already read, same size, same bytes before the stopping point (no writer does this)
    writeFileSync(p, readFileSync(p, "utf8").replace('"input_tokens":5,', '"input_tokens":8,'));
    t = at(p);
    const staleNow = live(t).input;
    clock += 10 * 60_000;
    check("an edit inside the part already read is caught by the full read every 10 minutes", staleNow === 31 && live(t).input === 34 && same(live(t), fresh(t)), `${staleNow} -> ${live(t).input}`);
    // Codex: the last token_count wins
    const cx = join(dir, "rollout.jsonl");
    const tc = (n) => JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: n, output_tokens: 1, cached_input_tokens: 2, total_tokens: n + 3 }, last_token_usage: { input_tokens: n }, model_context_window: 1000 } } }) + "\n";
    writeFileSync(cx, JSON.stringify({ type: "session_meta", payload: {} }) + "\n" + tc(10));
    const ct = (path) => ({ ...at(path), host: "codex" });
    let u = ct(cx);
    check("codex: first read", live(u)?.input === 10);
    appendFileSync(cx, JSON.stringify({ type: "event_msg", payload: { type: "other" } }) + "\n" + tc(40));
    u = ct(cx);
    check("codex: an appended token count is taken, same as a full read", live(u)?.input === 40 && same(live(u), fresh(u)));
    appendFileSync(cx, JSON.stringify({ type: "event_msg", payload: { type: "other" } }) + "\n");
    u = ct(cx);
    check("codex: lines without a token count keep the last one", live(u)?.input === 40 && same(live(u), fresh(u)));
    appendFileSync(cx, tc(50).slice(0, -1));
    u = ct(cx);
    check("codex: a whole last token count without its line break is taken (as a full read does)", live(u)?.input === 50 && same(live(u), fresh(u)));
    appendFileSync(cx, "\n" + JSON.stringify({ type: "event_msg", payload: { type: "other" } }) + "\n");
    u = ct(cx);
    check("codex: ... and kept once its line break arrives", live(u)?.input === 50 && same(live(u), fresh(u)));
    check("an unreadable transcript gives nothing", live({ host: "claude-code", path: join(dir, "gone.jsonl"), mtime: 1 }) === null);
  }

  // ---- 5. the status build walks the session archive once and still reports the same counts and newest time
  {
    const root = join(base, "inst");
    const norm = join(root, "data", "_session-archive", "normalized");
    mkdirSync(join(root, ".agent"), { recursive: true });
    writeFileSync(join(root, ".agent", "vortex.json"), "{}");
    const files = [["2026/11/claude-code/a1.jsonl", 1_790_000_000], ["2026/12/claude-code/b1.jsonl", 1_795_000_000], ["2026/12/codex/c1.jsonl", 1_793_000_000]];
    for (const [rel, s] of files) { const f = join(norm, ...rel.split("/")); mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, "{}\n"); utimesSync(f, s, s); }
    const home = join(base, "home");
    mkdirSync(home);
    const port = 20000 + Math.floor(Math.random() * 20000);
    const proc = spawn(process.execPath, [serverPath, "--port", String(port), "--data-dir", join(root, "data")], { stdio: "ignore", env: { ...process.env, USERPROFILE: home, HOME: home } });
    let exited = false; proc.on("exit", () => { exited = true; });
    try {
      let st = null;
      for (let i = 0; !st; i++) {
        if (exited || i > 100) throw new Error("dashboard did not start");
        try {
          const id = await (await fetch(`http://127.0.0.1:${port}/api/server`, { signal: AbortSignal.timeout(3000) })).json();
          if (id?.server?.pid !== proc.pid) throw new Error(`port ${port} is answered by another process`);
          st = await (await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(15000) })).json();
        } catch (e) { if (String(e?.message).includes("another process")) throw e; await new Promise((r) => setTimeout(r, 200)); }
      }
      check("archive: total, per month and per host", st.sessions.total === 3 && same3(st.sessions.byHost, { "claude-code": 2, codex: 1 }) && st.sessions.byMonth["2026-12-claude-code"] === 1 && st.sessions.byMonth["2026-11-claude-code"] === 1, JSON.stringify(st.sessions));
      check("archive: the newest session time comes from the same walk", st.freshness.latestSession === new Date(1_795_000_000 * 1000).toISOString(), st.freshness.latestSession);
      check("archive: the transcript ids keep their host", st.sessions.idToHost.c1 === "codex" && st.sessions.idToHost.a1 === "claude-code");
    } finally {
      proc.kill();
      if (!exited) await new Promise((r) => { proc.once("exit", r); setTimeout(r, 3000); });
    }
  }
} finally {
  rmSync(base, { recursive: true, force: true });
}
function same3(x, y) { return JSON.stringify(x) === JSON.stringify(y); }
console.log(fails ? `\n${fails} FAIL` : "\nall PASS");
// exitCode, not process.exit(): exiting while fetch sockets are still closing aborts Node on Windows (libuv assertion)
process.exitCode = fails ? 1 : 0;
