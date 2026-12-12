// Dashboard usage strip: end-to-end checks of /api/usage against a temporary instance and a fake home.
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import vm from "node:vm";
import { statSync } from "node:fs";
const readSize = (p) => statSync(p).size;
import { createUsage, isNetworkOrDevicePath } from "../dashboard/usage.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const base = mkdtempSync(join(tmpdir(), "vx-usage-"));
const server = fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url));
let fails = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  " + detail}`); if (!ok) fails++; };

const nowMs = Date.now();
const d0 = new Date(nowMs); d0.setHours(0, 0, 0, 0);
const dayStart = d0.getTime();
const iso = (ms) => new Date(ms).toISOString();
// "today" instants that are certainly >= local midnight and not in the future
const today = (n) => dayStart + 1000 * (n + 1);
const jl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const pad = (n) => String(n).padStart(2, "0");

function makeInstance(name, cfg) {
  const root = join(base, name);
  mkdirSync(join(root, ".agent"), { recursive: true });
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(join(root, ".agent", "vortex.json"), JSON.stringify(cfg));
  return root;
}
const usageRow = (id, req, ts, u) => ({ type: "assistant", timestamp: iso(ts), requestId: req, message: { id, usage: u } });

async function run(name, { cfg = {}, home, env = {} }) {
  const root = makeInstance(name, cfg);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const proc = spawn(process.execPath, [server, "--port", String(port), "--data-dir", join(root, "data")], { stdio: "ignore", env: { ...process.env, VORTEX_USAGE_HOME: home, ...env } });
  let exited = false; proc.on("exit", () => { exited = true; });
  const get = async (p) => (await fetch(`http://127.0.0.1:${port}${p}`, { signal: AbortSignal.timeout(3000) }));
  for (let i = 0; ; i++) {
    if (exited || i > 100) throw new Error("dashboard did not start");
    try {
      const id = await (await get("/api/server")).json();
      if (id?.server?.pid !== proc.pid) throw new Error(`port ${port} is answered by another process`);
      break;
    } catch (e) { if (String(e?.message).includes("another process")) throw e; await new Promise((r) => setTimeout(r, 200)); }
  }
  return { get, port, stop: () => proc.kill() };
}

try {
  // ---- fake home with Claude and Codex logs ----
  const home = join(base, "home");
  const proj = join(home, ".claude", "projects", "p1");
  mkdirSync(join(proj, "sub", "subagents"), { recursive: true });
  writeFileSync(join(proj, "a.jsonl"), jl([
    usageRow("m1", "r1", today(1), { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 }),
    usageRow("m1", "r1", today(2), { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 }), // duplicate row
    usageRow("m2", "r2", dayStart - 3600_000, { input_tokens: 1000, output_tokens: 1000 }), // yesterday
    usageRow("m3", "r3", nowMs + 10 * 60_000, { input_tokens: 7000, output_tokens: 7000 }), // 10 min in the future
    { type: "user", timestamp: iso(today(3)), message: { content: "hi" } },
  ]) + "{ not json\n");
  writeFileSync(join(proj, "sub", "subagents", "b.jsonl"), jl([
    usageRow("m4", "r4", today(4), { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 }),
  ]));
  const cdir = join(home, ".codex", "sessions", String(d0.getFullYear()), pad(d0.getMonth() + 1), pad(d0.getDate()));
  mkdirSync(cdir, { recursive: true });
  const tc = (ts, tot, pct, reset) => ({ timestamp: iso(ts), type: "event_msg", payload: { type: "token_count",
    info: { total_token_usage: { input_tokens: tot.i, cached_input_tokens: tot.c, output_tokens: tot.o, reasoning_output_tokens: 0, total_tokens: tot.i + tot.o } },
    rate_limits: { primary: { used_percent: pct, window_minutes: 10080, resets_at: reset }, secondary: { used_percent: 1, window_minutes: 300, resets_at: 1 } } } });
  const resetSec = Math.floor((nowMs + 2 * 86400_000) / 1000);
  writeFileSync(join(cdir, "rollout-1.jsonl"), jl([
    tc(dayStart - 60_000, { i: 1000, c: 400, o: 100 }, 50, resetSec),   // before midnight
    tc(today(1), { i: 1500, c: 600, o: 150 }, 60, resetSec),
    tc(today(2), { i: 2000, c: 800, o: 250 }, 70, resetSec),
  ]));
  const limits = join(base, "limits.json");
  const claudeReset = Math.floor((nowMs + 86400_000) / 1000);
  writeFileSync(limits, JSON.stringify({ at: nowMs - 1000, rate_limits: { five_hour: { used_percentage: 16, resets_at: Math.floor(nowMs / 1000) + 3600 }, seven_day: { used_percentage: 87, resets_at: claudeReset } } }));

  // ---- 1, 2, 3 (configured limits file), 5 ----
  const s1 = await run("i1", { home, cfg: { dashboard: { usage: { claudeLimitsFile: limits } } } });
  try {
    const u = await (await s1.get("/api/usage")).json();
    const c = u.providers.find((p) => p.id === "claude"), x = u.providers.find((p) => p.id === "codex");
    check("usage reports the local midnight as dayStart", u.dayStart === dayStart, String(u.dayStart));
    check("claude: duplicate message counted once, yesterday and future rows excluded, subagent folder included",
      c.tokensStatus === "ok" && c.tokensToday.input === 11 && c.tokensToday.output === 22 && c.tokensToday.cacheRead === 103 && c.tokensToday.cacheWrite === 9 && c.tokensToday.total === 145, JSON.stringify(c.tokensToday));
    check("codex: today's delta over the last pre-midnight total", x.tokensStatus === "ok"
      && x.tokensToday.input === (2000 - 800) - (1000 - 400) && x.tokensToday.cacheRead === 400 && x.tokensToday.output === 150 && x.tokensToday.cacheWrite === 0 && x.tokensToday.total === 1150, JSON.stringify(x.tokensToday));
    check("codex quota: weekly window, resets_at seconds become ms, newest event wins",
      x.quota && x.quota.weekUsedPct === 70 && x.quota.weekResetAt === resetSec * 1000 && x.quota.observedAt === today(2), JSON.stringify(x.quota));
    check("claude quota from the configured limits file (seconds to ms, five-hour included)",
      c.quota && c.quota.weekUsedPct === 87 && c.quota.weekResetAt === claudeReset * 1000 && c.quota.fiveHourUsedPct === 16, JSON.stringify(c.quota));
    const html = await (await s1.get("/")).text();
    check("page has the usage strip container", /<div id="usage"/.test(html));
    const missing = [];
    for (const lang of ["en", "ko", "ja", "zh"]) {
      const block = html.slice(html.indexOf(`\n  ${lang}: {`));
      const end = block.indexOf("\n  },");
      const part = end > 0 ? block.slice(0, end) : block;
      for (const k of ["usage.today", "usage.weekLeft", "usage.resets", "usage.unknown"]) if (!part.includes(`"${k}"`)) missing.push(`${lang}:${k}`);
    }
    check("all four i18n keys exist in en, ko, ja and zh", missing.length === 0, missing.join(","));
    check("ko unknown text", html.includes('"usage.unknown":"확인 불가"'));
  } finally { s1.stop(); }

  // ---- 5: /api/status while a scan is really in progress (test hook: the scan sleeps 2.5 s) ----
  const s5 = await run("i5", { home, env: { VORTEX_USAGE_TEST_DELAY_MS: "2500" } });
  try {
    let usageDone = false;
    const slow = fetch(`http://127.0.0.1:${s5.port}/api/usage`, { signal: AbortSignal.timeout(10000) }).then((r) => r.json()).then((j) => { usageDone = true; return j; });
    await new Promise((r) => setTimeout(r, 150));
    const t0 = Date.now();
    const st = await s5.get("/api/status");
    const took = Date.now() - t0;
    check("/api/status answers 200 within 2 s while a /api/usage scan is still running", st.status === 200 && took < 2000 && !usageDone, `${st.status} ${took}ms usageDone=${usageDone}`);
    check("the delayed /api/usage still completes", (await slow).providers?.length === 2);
  } finally { s5.stop(); }

  // ---- 3 (unset / stale config) ----
  const s2 = await run("i2", { home });
  try {
    const u = await (await s2.get("/api/usage")).json();
    check("claude quota is null when no limits file is configured", u.providers[0].quota === null);
  } finally { s2.stop(); }
  const staleFile = join(base, "stale.json");
  writeFileSync(staleFile, JSON.stringify({ at: nowMs, rate_limits: { seven_day: { used_percentage: 10, resets_at: Math.floor(nowMs / 1000) - 60 } } }));
  const s3 = await run("i3", { home, cfg: { dashboard: { usage: { claudeLimitsFile: staleFile } } } });
  try {
    const u = await (await s3.get("/api/usage")).json();
    check("claude quota is null once its reset time has passed", u.providers[0].quota === null);
  } finally { s3.stop(); }

  // ---- 4 (no .codex dir; no .claude dir) ----
  const home2 = join(base, "home2");
  mkdirSync(join(home2, ".claude", "projects", "p"), { recursive: true });
  const s4 = await run("i4", { home: home2 });
  try {
    const u = await (await s4.get("/api/usage")).json();
    const c = u.providers[0], x = u.providers[1];
    check("missing .codex: tokensStatus unknown and tokensToday null (not zero)", x.tokensStatus === "unknown" && x.tokensToday === null && x.quota === null, JSON.stringify(x));
    check("existing .claude with no events today: ok with zeros", c.tokensStatus === "ok" && c.tokensToday.total === 0, JSON.stringify(c));
  } finally { s4.stop(); }

  // ---- unit tests of the scanner with an injected clock and small limits ----
  const touch = (p, ms) => utimesSync(p, new Date(ms), new Date(ms));
  const mkHome = (name) => { const h = join(base, name); mkdirSync(join(h, ".claude", "projects", "p"), { recursive: true }); return h; };
  const claudeFile = (h, f, rows, at) => { const p = join(h, ".claude", "projects", "p", f); writeFileSync(p, jl(rows)); touch(p, at); return p; };
  const dayD = new Date(nowMs);
  const at = (h, m, sec, plusDays = 0) => new Date(dayD.getFullYear(), dayD.getMonth(), dayD.getDate() + plusDays, h, m, sec).getTime();
  const cl = async (u) => (await u()).providers[0];
  const cx = async (u) => (await u()).providers[1];

  // 3: a cache built at 23:59:50 is not served after midnight, and tomorrow's rows are not counted today
  {
    const h = mkHome("u3"); let clock = at(23, 59, 50);
    claudeFile(h, "a.jsonl", [usageRow("e1", "q1", at(23, 59, 0), { input_tokens: 100 }), usageRow("e2", "q2", at(0, 2, 0, 1), { input_tokens: 5 })], clock);
    const u = createUsage({ home: h, now: () => clock });
    check("day boundary: before midnight only the rows of that day count (a row 2 min after midnight is outside the day)", (await cl(u)).tokensToday.input === 100);
    clock = at(0, 0, 10, 1);
    touch(join(h, ".claude", "projects", "p", "a.jsonl"), clock);
    const after = await cl(u);
    check("day boundary: the cache of the previous day is not served after midnight", after.tokensToday.input === 5, JSON.stringify(after.tokensToday));
  }
  // 4: dedupe is provider-wide; rows without message.id do not share a key
  {
    const h = mkHome("u4"); const clock = at(12, 0, 0);
    const same = usageRow("d1", "z1", at(11, 0, 0), { input_tokens: 10 });
    claudeFile(h, "a.jsonl", [same], clock); claudeFile(h, "b.jsonl", [same], clock);
    const noId = (ts, n) => ({ type: "assistant", timestamp: iso(ts), message: { usage: { input_tokens: n } } });
    claudeFile(h, "c.jsonl", [noId(at(11, 1, 0), 1), noId(at(11, 2, 0), 2)], clock);
    const c = await cl(createUsage({ home: h, now: () => clock }));
    check("claude dedupe works across files, and rows without an id each count", c.tokensToday.input === 13, JSON.stringify(c.tokensToday));
  }
  // 39: one row whose timestamp (or id) is an object that throws on string conversion must not abort the read
  {
    const h = mkHome("u39"); const clock = at(12, 0, 0);
    const bad = { type: "assistant", timestamp: { toString: null }, requestId: "q2", message: { id: "e2", usage: { input_tokens: 99 } } };
    const badId = { type: "assistant", timestamp: iso(at(11, 1, 30)), requestId: { toString: null }, message: { id: { toString: null }, usage: { input_tokens: 5 } } };
    claudeFile(h, "a.jsonl", [usageRow("e1", "q1", at(11, 0, 0), { input_tokens: 1 }), bad, badId, usageRow("e3", "q3", at(11, 2, 0), { input_tokens: 9 })], clock);
    const u = createUsage({ home: h, now: () => clock });
    const c = await cl(u);
    check("a row with a throwing timestamp is skipped and later rows still count (object ids fall back to the row key)", c.tokensStatus === "ok" && c.tokensToday.input === 15, `${c.tokensStatus} ${JSON.stringify(c.tokensToday)}`);
  }
  // 5: a file truncated and regrown past its old size is re-read from the start
  {
    const h = mkHome("u5"); let clock = at(12, 0, 0);
    const p = claudeFile(h, "a.jsonl", [usageRow("t1", "y1", at(10, 0, 0), { input_tokens: 7 })], clock);
    const u = createUsage({ home: h, now: () => clock });
    const first = (await cl(u)).tokensToday.input;
    writeFileSync(p, jl([usageRow("t2", "y2", at(10, 5, 0), { input_tokens: 40 }), usageRow("t3", "y3", at(10, 6, 0), { input_tokens: 2 })])); touch(p, clock);
    clock += 61_000;
    const second = (await cl(u)).tokensToday.input;
    check("a truncated and regrown file is detected (first bytes changed) and re-read", first === 7 && second === 42, `${first} then ${second}`);
  }
  // mtime slack: a file's mtime can lag its last line's timestamp by a filesystem tick, so a file whose
  // mtime is 1 ms before midnight may still hold a line written at midnight
  {
    const h = mkHome("uslack"); const midnight = at(0, 0, 0, 1); const clock = midnight + 10_000;
    claudeFile(h, "a.jsonl", [usageRow("m1", "n1", midnight, { input_tokens: 9 })], midnight - 1);
    const c = await cl(createUsage({ home: h, now: () => clock }));
    check("mtime slack: a file with mtime 1 ms before midnight is still read for a line at midnight", c.tokensToday.input === 9, JSON.stringify(c.tokensToday));
  }
  // 1: a Codex session started days ago keeps writing into its old date folder
  {
    const h = join(base, "u1"); const clock = at(12, 0, 0);
    const old = new Date(dayD.getFullYear(), dayD.getMonth(), dayD.getDate() - 3);
    const dir = join(h, ".codex", "sessions", String(old.getFullYear()), pad(old.getMonth() + 1), pad(old.getDate())); mkdirSync(dir, { recursive: true });
    const p = join(dir, "rollout-old.jsonl");
    writeFileSync(p, jl([tc(at(23, 0, 0, -1), { i: 1000, c: 0, o: 100 }, 5, 4e9), tc(at(9, 0, 0), { i: 1300, c: 100, o: 150 }, 6, 4e9), tc(at(10, 0, 0), { i: 1600, c: 200, o: 250 }, 7, 4e9)])); touch(p, clock);
    const stale = join(dir, "rollout-stale.jsonl"); writeFileSync(stale, jl([tc(at(9, 0, 0, -2), { i: 1, c: 0, o: 1 }, 99, 4e9)])); touch(stale, at(9, 0, 0, -2));
    const x = await cx(createUsage({ home: h, now: () => clock }));
    check("codex: a session in an older date folder that wrote today is counted (delta over the pre-midnight snapshot)",
      x.tokensStatus === "ok" && x.tokensToday.total === (1600 + 250) - (1000 + 100) && x.quota?.weekUsedPct === 7, JSON.stringify(x));
  }
  // 2: an endless line without a newline is bounded: dropped, later lines still count, provider reported partial
  {
    const h = mkHome("u2"); const clock = at(12, 0, 0);
    const p = join(h, ".claude", "projects", "p", "a.jsonl");
    writeFileSync(p, jl([usageRow("l1", "k1", at(10, 0, 0), { input_tokens: 3 })]) + "x".repeat(5 * 1024 * 1024) + "\n" + jl([usageRow("l2", "k2", at(10, 1, 0), { input_tokens: 4 })]));
    touch(p, clock);
    const c = await cl(createUsage({ home: h, now: () => clock }));
    check("an over-long line is dropped, later rows still count, status is partial", c.tokensToday.input === 7 && c.tokensStatus === "partial", JSON.stringify(c));
  }
  // 6: weekly window may be the secondary one; an exhausted read budget gives no codex quota
  {
    const h = join(base, "u6"); const clock = at(12, 0, 0);
    const dir = join(h, ".codex", "sessions", String(dayD.getFullYear()), pad(dayD.getMonth() + 1), pad(dayD.getDate())); mkdirSync(dir, { recursive: true });
    const ev = tc(at(10, 0, 0), { i: 10, c: 0, o: 1 }, 1, 4e9);
    ev.payload.rate_limits = { primary: { used_percent: 3, window_minutes: 300, resets_at: 4e9 }, secondary: { used_percent: 42, window_minutes: 10080, resets_at: 4e9 } };
    const p = join(dir, "rollout-a.jsonl"); writeFileSync(p, jl([ev])); touch(p, clock);
    const x = await cx(createUsage({ home: h, now: () => clock }));
    check("codex quota is found in the secondary slot too", x.quota?.weekUsedPct === 42, JSON.stringify(x.quota));
    // two files: the newest (with a quota) fits the budget, the older one does not, so a newer quota could be hiding in it
    const p2 = join(dir, "rollout-b.jsonl"); writeFileSync(p2, jl([tc(at(9, 0, 0), { i: 5, c: 0, o: 1 }, 1, 4e9), { pad: "x".repeat(5000) }])); touch(p2, clock - 5000);
    const partialRead = await cx(createUsage({ home: h, now: () => clock, maxReadBytes: readSize(p) + 100 }));
    check("codex quota is null when an older file stayed unread (it might hold a newer quota)", partialRead.quota === null && partialRead.tokensStatus === "partial", JSON.stringify(partialRead));
    const limited = await cx(createUsage({ home: h, now: () => clock, maxReadBytes: 20 }));
    check("codex quota is null (and tokens partial) when the read budget ran out", limited.quota === null && limited.tokensStatus === "partial", JSON.stringify(limited));
  }
  // 7: limits file path rules
  {
    const h = mkHome("u7"); const clock = at(12, 0, 0); const root = join(base, "u7root"); mkdirSync(root, { recursive: true });
    const good = JSON.stringify({ at: clock, rate_limits: { seven_day: { used_percentage: 30, resets_at: Math.floor(clock / 1000) + 3600 } } });
    writeFileSync(join(root, "lim.json"), good);
    writeFileSync(join(root, "big.json"), good + " ".repeat(70 * 1024));
    mkdirSync(join(root, "dir.json"));
    const q = async (p) => (await cl(createUsage({ home: h, root, now: () => clock, getConfig: async () => ({ claudeLimitsFile: p }) }))).quota;
    check("limits file: a relative path is resolved against the instance root", (await q("lim.json"))?.weekUsedPct === 30);
    writeFileSync(join(root, "bom.json"), String.fromCharCode(0xfeff) + good);
    check("limits file: a leading UTF-8 BOM (PowerShell 5.1) is accepted", (await q("bom.json"))?.weekUsedPct === 30);
    check("limits file: larger than 64 KB, a directory, a UNC path and a device path are all refused",
      (await q("big.json")) === null && (await q("dir.json")) === null && (await q("\\\\server\\share\\lim.json")) === null && (await q("//server/share/lim.json")) === null && (await q("\\\\?\\C:\\x.json")) === null);
  }
  // round 2, 1: a Codex session far older than any fixed lookback that still writes today is found
  {
    const h = join(base, "r1"); const clock = at(12, 0, 0);
    const old = new Date(dayD.getFullYear(), dayD.getMonth(), dayD.getDate() - 40);
    const dir = join(h, ".codex", "sessions", String(old.getFullYear()), pad(old.getMonth() + 1), pad(old.getDate())); mkdirSync(dir, { recursive: true });
    const p = join(dir, "rollout-ancient.jsonl");
    writeFileSync(p, jl([tc(at(22, 0, 0, -1), { i: 500, c: 0, o: 50 }, 5, 4e9), tc(at(9, 0, 0), { i: 800, c: 0, o: 90 }, 6, 4e9)])); touch(p, clock);
    const x = await cx(createUsage({ home: h, now: () => clock }));
    check("codex: a 40-day-old session folder that wrote today is still counted", x.tokensToday?.total === (800 + 90) - (500 + 50), JSON.stringify(x));
  }
  // round 2, 2 and 4: a dropped over-long line keeps the provider partial on later refreshes; a codex read problem hides the quota
  {
    const h = join(base, "r2"); let clock = at(12, 0, 0);
    const dir = join(h, ".codex", "sessions", String(dayD.getFullYear()), pad(dayD.getMonth() + 1), pad(dayD.getDate())); mkdirSync(dir, { recursive: true });
    const good = join(dir, "rollout-good.jsonl"); writeFileSync(good, jl([tc(at(10, 0, 0), { i: 10, c: 0, o: 1 }, 8, 4e9)])); touch(good, clock);
    const u = createUsage({ home: h, now: () => clock });
    check("codex quota present while every file reads cleanly", (await cx(u)).quota?.weekUsedPct === 8);
    const bad = join(dir, "rollout-bad.jsonl"); writeFileSync(bad, "y".repeat(5 * 1024 * 1024) + "\n" + jl([tc(at(10, 1, 0), { i: 20, c: 0, o: 2 }, 9, 4e9)])); touch(bad, clock - 1000);
    clock += 61_000;
    const first = await cx(u);
    check("codex quota is null in a refresh where a file had a problem (dropped line)", first.quota === null && first.tokensStatus === "partial", JSON.stringify(first));
    clock += 61_000;
    const later = await cx(u);
    check("a dropped line keeps the provider partial on later refreshes of the same day", later.tokensStatus === "partial", JSON.stringify(later));
  }
  // round 2, 3a: a refresh started before midnight is not returned to a request made after midnight
  {
    const h = mkHome("r3"); let clock = at(23, 59, 50);
    claudeFile(h, "a.jsonl", [usageRow("n1", "w1", at(23, 59, 0), { input_tokens: 9 })], clock);
    const u = createUsage({ home: h, now: () => clock, testDelayMs: 300 });
    const before = u();
    clock = at(0, 0, 5, 1);
    touch(join(h, ".claude", "projects", "p", "a.jsonl"), clock);
    const after = await u();
    await before;
    check("a request after midnight does not get the refresh that started before it", after.dayStart === at(0, 0, 0, 1) && after.providers[0].tokensToday.input === 0, JSON.stringify(after));
  }
  // PR review 1: one bad limits source cannot stall the refresh (bounded wait), and a non-regular file is refused
  {
    const h = mkHome("p1"); const clock = at(12, 0, 0); const root = join(base, "p1root"); mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "lim.json"), JSON.stringify({ at: clock, rate_limits: { seven_day: { used_percentage: 30, resets_at: Math.floor(clock / 1000) + 3600 } } }));
    const slow = createUsage({ home: h, root, now: () => clock, getConfig: async () => ({ claudeLimitsFile: "lim.json" }), limitsDelayMs: 1500, limitsTimeoutMs: 100 });
    const t0 = Date.now(); const c = await cl(slow);
    check("a limits file that takes too long is given up on after the timeout (quota null, refresh not stalled)", c.quota === null && Date.now() - t0 < 1000, `${Date.now() - t0}ms ${JSON.stringify(c.quota)}`);
    const fifo = join(root, "pipe.json");
    let made = false; try { execFileSync("mkfifo", [fifo], { stdio: "ignore" }); made = true; } catch { /* no mkfifo here */ }
    if (made) {
      const u = createUsage({ home: h, root, now: () => clock, getConfig: async () => ({ claudeLimitsFile: "pipe.json" }), limitsTimeoutMs: 60_000 });
      const res = await Promise.race([cl(u).then((x) => x.quota), new Promise((r) => setTimeout(() => r("HUNG"), 3000))]);
      check("a FIFO as limits file is refused without opening it (no hang)", res === null, String(res));
    } else console.log("SKIP  FIFO case (no mkfifo on this platform)");
  }
  // PR review 2: three requests across midnight start at most 2 scans and never run 2 at once
  {
    const h = mkHome("p2"); let clock = at(23, 59, 50);
    claudeFile(h, "a.jsonl", [usageRow("c1", "v1", at(23, 59, 0), { input_tokens: 1 })], clock);
    let running = 0, maxRunning = 0, starts = 0;
    const u = createUsage({ home: h, now: () => clock, testDelayMs: 200, onScan: (e) => { if (e === "start") { starts++; running++; maxRunning = Math.max(maxRunning, running); } else running--; } });
    const r1 = u();
    clock = at(0, 0, 5, 1);
    const r2 = u();
    await r1; // the pre-midnight scan is done, the chained one is still running
    const r3 = u();
    const out = await Promise.all([r1, r2, r3]);
    check("three requests across midnight: at most 2 scans, never 2 at once, later ones share the newest", starts === 2 && maxRunning === 1 && out[1] === out[2], `starts=${starts} max=${maxRunning}`);
  }
  // PR review 3: Codex not used today, the newest session file overall still gives the quota (not the tokens)
  {
    const h = join(base, "p3"); const clock = at(12, 0, 0);
    const old = new Date(dayD.getFullYear(), dayD.getMonth(), dayD.getDate() - 4);
    const dir = join(h, ".codex", "sessions", String(old.getFullYear()), pad(old.getMonth() + 1), pad(old.getDate())); mkdirSync(dir, { recursive: true });
    const p = join(dir, "rollout-q.jsonl"); writeFileSync(p, jl([tc(at(10, 0, 0, -4), { i: 100, c: 0, o: 10 }, 55, Math.floor(clock / 1000) + 86400)])); touch(p, at(10, 0, 0, -4));
    const x = await cx(createUsage({ home: h, now: () => clock }));
    check("codex quota is found in the newest older session file when Codex was not used today (tokens stay zero)", x.quota?.weekUsedPct === 55 && x.tokensToday.total === 0 && x.tokensStatus === "ok", JSON.stringify(x));
  }
  // PR review 4: the server cache is shorter than the 60 s browser poll
  {
    const h = mkHome("p4"); let clock = at(12, 0, 0); let starts = 0;
    const u = createUsage({ home: h, now: () => clock, onScan: (e) => { if (e === "start") starts++; } });
    await u(); clock += 40_000; await u();
    const afterFortySeconds = starts;
    clock += 50_000; await u();
    check("cache: a request 40 s later is served from the cache, one 50 s after that scans again", afterFortySeconds === 1 && starts === 2, `${afterFortySeconds}/${starts}`);
    clock += 50_000; await u();
    check("cache: requests 50 s apart each trigger a fresh scan (a 60 s poll never hits the cache)", starts === 3, String(starts));
  }
  // bot round 2, A: Codex quota lookup
  const codexDirFor = (h, daysAgo) => { const o = new Date(dayD.getFullYear(), dayD.getMonth(), dayD.getDate() - daysAgo); const d = join(h, ".codex", "sessions", String(o.getFullYear()), pad(o.getMonth() + 1), pad(o.getDate())); mkdirSync(d, { recursive: true }); return d; };
  {
    // (a) today's session has no token_count; the quota comes from an older file within 7 days
    const h = join(base, "q1"); const clock = at(12, 0, 0); const reset = Math.floor(clock / 1000) + 86400;
    const f0 = join(codexDirFor(h, 0), "rollout-today.jsonl"); writeFileSync(f0, jl([{ timestamp: iso(at(9, 0, 0)), type: "event_msg", payload: { type: "agent_message" } }])); touch(f0, clock);
    const f2 = join(codexDirFor(h, 2), "rollout-two.jsonl"); writeFileSync(f2, jl([tc(at(10, 0, 0, -2), { i: 10, c: 0, o: 1 }, 61, reset)])); touch(f2, at(10, 0, 0, -2));
    const x = await cx(createUsage({ home: h, now: () => clock }));
    check("codex quota: today's session without token_count, the quota comes from a file of 2 days ago (tokens stay zero, status ok)", x.quota?.weekUsedPct === 61 && x.tokensToday.total === 0 && x.tokensStatus === "ok", JSON.stringify(x));
  }
  {
    // (b) the newest older file has no quota, an older one within 7 days does; a file older than 7 days is not searched
    const h = join(base, "q2"); const clock = at(12, 0, 0); const reset = Math.floor(clock / 1000) + 86400;
    const newer = join(codexDirFor(h, 1), "rollout-n.jsonl"); writeFileSync(newer, jl([{ timestamp: iso(at(9, 0, 0, -1)), type: "event_msg", payload: { type: "agent_message" } }])); touch(newer, at(9, 0, 0, -3));
    const older = join(codexDirFor(h, 5), "rollout-o.jsonl"); writeFileSync(older, jl([tc(at(9, 0, 0, -5), { i: 5, c: 0, o: 1 }, 33, reset)])); touch(older, at(9, 0, 0, -5));
    const x = await cx(createUsage({ home: h, now: () => clock }));
    check("codex quota: skips a newer file without a quota and finds one in an older file", x.quota?.weekUsedPct === 33, JSON.stringify(x.quota));
    const h2 = join(base, "q2b"); const ancient = join(codexDirFor(h2, 12), "rollout-a.jsonl"); writeFileSync(ancient, jl([tc(at(9, 0, 0, -12), { i: 5, c: 0, o: 1 }, 77, reset)])); touch(ancient, at(9, 0, 0, -12));
    check("codex quota: a file older than 7 days is not searched", (await cx(createUsage({ home: h2, now: () => clock }))).quota === null);
  }
  {
    // (c) a file larger than the per-refresh budget gives its quota after several refreshes; tokens never turn partial
    const h = join(base, "q3"); let clock = at(12, 0, 0); const reset = Math.floor(clock / 1000) + 86400;
    const rows = []; for (let k = 1; k <= 30; k++) rows.push(tc(at(8, k, 0, -2), { i: 10 * k, c: 0, o: k }, k, reset));
    const big = join(codexDirFor(h, 2), "rollout-big.jsonl"); writeFileSync(big, jl(rows)); touch(big, at(9, 0, 0, -2));
    const u = createUsage({ home: h, now: () => clock, maxReadBytes: 2500 });
    const seen = [];
    for (let k = 0; k < 8; k++) { const x = await cx(u); seen.push([x.quota?.weekUsedPct ?? null, x.tokensStatus]); clock += 46_000; }
    const first = seen.findIndex(([q]) => q !== null);
    check("codex quota: a file bigger than the read budget is continued over several refreshes (null until finished, then the last value); tokens stay ok",
      seen[0][0] === null && first > 1 && seen[first][0] === 30 && seen.every(([, st]) => st === "ok"), JSON.stringify(seen));
  }
  {
    // midnight keeps the read position of Codex files: after midnight only new bytes are read, the sums restart from the last snapshot
    const h = join(base, "q4"); let clock = at(23, 50, 0);
    const dir = codexDirFor(h, 0); const p = join(dir, "rollout-m.jsonl");
    const part1 = jl([tc(at(23, 0, 0), { i: 100, c: 0, o: 10 }, 5, 4e9), tc(at(23, 40, 0), { i: 300, c: 0, o: 30 }, 6, 4e9)]);
    writeFileSync(p, part1); touch(p, clock);
    const reads = [];
    const u = createUsage({ home: h, now: () => clock, onScan: (e, used) => { if (e === "end") reads.push(used); } });
    const before = await cx(u);
    const part2 = jl([tc(at(0, 10, 0, 1), { i: 450, c: 0, o: 50 }, 7, 4e9)]);
    writeFileSync(p, part1 + part2); clock = at(0, 20, 0, 1); touch(p, clock);
    const after = await cx(u);
    check("codex midnight: the old read position is kept (only the appended bytes are read) and today's sum starts from the last snapshot",
      before.tokensToday.total === 330 && after.tokensToday.total === (500) - (330) && reads[1] === Buffer.byteLength(part2), `${JSON.stringify(after.tokensToday)} reads=${reads}`);
  }
  // bot round 2, C: the cache age counts from the START of a scan, so a 60 s poll still gets a fresh scan after a 16 s scan
  {
    const h = mkHome("c1"); let clock = at(12, 0, 0); let starts = 0;
    const u = createUsage({ home: h, now: () => clock, onScan: (e) => { if (e === "start") starts++; else clock += 16_000; } });
    await u();            // starts at T, ends at T+16 s
    clock = at(12, 1, 0); // the next poll, 60 s after the first request
    await u();
    check("cache age counts from the scan start: with a 16 s scan, a poll 60 s after the previous request scans again", starts === 2, String(starts));
  }
  // bot round 2, B: finished files do not keep their read chunks alive (needs gc; run in a child with --expose-gc)
  {
    const dirB = join(base, "gc"); mkdirSync(join(dirB, ".claude", "projects", "p"), { recursive: true });
    const line = JSON.stringify({ pad: "z".repeat(1000) }) + "\n";
    const body = line.repeat(2060); // about 2.08 MB: the last 1 MiB-chunk read is large, and the file ends with a newline
    for (let k = 0; k < 40; k++) writeFileSync(join(dirB, ".claude", "projects", "p", `f${k}.jsonl`), body);
    const child = join(base, "gc-child.mjs");
    writeFileSync(child, `import { createUsage } from ${JSON.stringify(new URL("../dashboard/usage.mjs", import.meta.url).href)};
const u = createUsage({ home: ${JSON.stringify(dirB)} });
await u(); globalThis.gc(); await new Promise((r) => setTimeout(r, 50)); globalThis.gc();
console.log(JSON.stringify({ ab: process.memoryUsage().arrayBuffers }));`);
    let out = "";
    try { out = execFileSync(process.execPath, ["--expose-gc", child], { encoding: "utf8", timeout: 60000 }); } catch (e) { out = String(e.stdout || ""); }
    const ab = Number((out.match(/"ab":(\d+)/) || [])[1]);
    if (!Number.isFinite(ab)) console.log("SKIP  chunk retention (gc child did not report)");
    else check("40 finished 2 MB files keep no read chunks alive (arrayBuffers stays small)", ab < 12 * 1024 * 1024, `${(ab / 1048576).toFixed(1)} MiB`);
  }
  // bot round 3: the quota shown is the valid one with the newest observedAt among the files changed in the last 7 days
  {
    // (1) file A has the later mtime but an older quota event; file B has the earlier mtime but the newer event
    const h = join(base, "r31"); const clock = at(12, 0, 0); const reset = Math.floor(clock / 1000) + 86400;
    const dir = codexDirFor(h, 2);
    const A = join(dir, "rollout-A.jsonl"); writeFileSync(A, jl([tc(at(9, 0, 0, -2), { i: 5, c: 0, o: 1 }, 60, reset)])); touch(A, at(12, 0, 0, -2));
    const B = join(dir, "rollout-B.jsonl"); writeFileSync(B, jl([tc(at(11, 0, 0, -2), { i: 5, c: 0, o: 1 }, 70, reset)])); touch(B, at(11, 0, 0, -2));
    const x = await cx(createUsage({ home: h, now: () => clock }));
    check("codex quota: the newest observedAt wins even when its file has the earlier mtime", x.quota?.weekUsedPct === 70, JSON.stringify(x.quota));
  }
  {
    // (2) the quota changed in a file just before midnight: the new value shows after midnight
    const h = join(base, "r32"); let clock = at(23, 50, 0);
    const p = join(codexDirFor(h, 2), "rollout-n.jsonl"); // an old folder: after midnight the file is no longer in "today or yesterday"
    const first = jl([tc(at(23, 0, 0), { i: 10, c: 0, o: 1 }, 40, 4e9)]);
    writeFileSync(p, first); touch(p, clock);
    const u = createUsage({ home: h, now: () => clock });
    const before = await cx(u);
    writeFileSync(p, first + jl([tc(at(23, 58, 0), { i: 20, c: 0, o: 2 }, 45, 4e9)])); touch(p, at(23, 58, 0));
    clock = at(0, 20, 0, 1);
    const after = await cx(u);
    check("codex quota: a quota that changed just before midnight shows its new value after midnight", before.quota?.weekUsedPct === 40 && after.quota?.weekUsedPct === 45, `${before.quota?.weekUsedPct} then ${after.quota?.weekUsedPct}`);
  }
  check("UNC and device paths are recognised, ordinary ones are not",
    ["\\\\server\\share\\x", "//server/x", "\\\\?\\C:\\x", "\\\\.\\pipe\\x"].every(isNetworkOrDevicePath)
    && ["C:\\x\\y.json", "rel/x.json", "/abs/x.json", "%LOCALAPPDATA%/x.json"].every((x) => !isNetworkOrDevicePath(x)));
  // 8: the strip's headline leaves out cache reads, and a tooltip with a double quote stays inside its attribute
  {
    const s8 = await run("i8", { home });
    const html = await (await s8.get("/")).text();
    s8.stop();
    const block = html.slice(html.indexOf("// <usage-tokens>"), html.indexOf("// </usage-tokens>"));
    const escSrc = html.match(/const esc = [^\n]*/)[0].replace(/^const /, "");
    const ctx = { LOCALE: "en-US", t: (k, ...a) => k === "usage.breakdown" ? 'a "b" <c> ' + a.join("|") : k };
    vm.runInNewContext(escSrc + ";" + block, ctx);
    const out = ctx.usageTokensHtml({ tokensStatus: "ok", tokensToday: { input: 1, output: 2, cacheWrite: 4, cacheRead: 1000 } }, false, "?");
    const title = (out.match(/title="([^"]*)"/) || [])[1] || "";
    check("headline = input + output + cache writes (cache reads only in the tooltip)", />7<\/span>/.test(out) && title.includes("1,000") && !/>1,007</.test(out), out);
    check("a double quote in the tooltip is escaped, so it cannot end the attribute", title.includes("&quot;b&quot;") && title.includes("&lt;c&gt;") && !out.replace(/title="[^"]*"/, "").includes('a "b"'), out);
    // round 2, 3b: data for another local day is shown as unknown, also in the keep-last-values path
    const staleCtx = { USAGE_STALE_MS: 600000 };
    vm.runInNewContext(html.match(/const USAGE_STALE_MS = [^;\n]*;/)[0] + ";" + block, staleCtx);
    const midnightMs = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const nowX = Date.now(), nowD = new Date(nowX);
    check("browser: data of today is fresh; data of yesterday (past midnight) or older than 10 min is unknown",
      staleCtx.usageIsStale({ dayStart: midnightMs(nowD) }, nowX - 1000, nowX) === false
      && staleCtx.usageIsStale({ dayStart: midnightMs(nowD) - 86400000 }, nowX - 1000, nowX) === true
      && staleCtx.usageIsStale({ dayStart: midnightMs(nowD) }, nowX - 11 * 60000, nowX) === true && staleCtx.usageIsStale(null, 0, nowX) === true);
    // PR review 5 and 6: the strip re-renders on its own timer, and a quota past its reset time is unknown
    check("the strip re-renders on its own 60 s timer (while the tab is shown)", /setInterval\(\(\) => \{ if \(!document\.hidden\) renderUsage\(\); \},\s*60_000\)/.test(html));
    const nowQ = Date.now();
    check("a quota whose reset time has passed is not shown (unknown), one in the future is",
      staleCtx.usageQuotaOf({ quota: { weekUsedPct: 10, weekResetAt: nowQ - 1000 } }, false, nowQ) === null
      && staleCtx.usageQuotaOf({ quota: { weekUsedPct: 10, weekResetAt: nowQ + 1000 } }, false, nowQ)?.weekUsedPct === 10
      && staleCtx.usageQuotaOf({ quota: { weekUsedPct: 10, weekResetAt: nowQ + 1000 } }, true, nowQ) === null);
  }
} finally {
  rmSync(base, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAIL` : "\nall PASS");
// exitCode, not process.exit(): exiting while fetch sockets are still closing aborts Node on Windows (libuv assertion)
process.exitCode = fails ? 1 : 0;
