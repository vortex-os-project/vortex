// Dashboard usage strip: end-to-end checks of /api/usage against a temporary instance and a fake home.
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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

async function run(name, { cfg = {}, home }) {
  const root = makeInstance(name, cfg);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const proc = spawn(process.execPath, [server, "--port", String(port), "--data-dir", join(root, "data")], { stdio: "ignore", env: { ...process.env, VORTEX_USAGE_HOME: home } });
  let exited = false; proc.on("exit", () => { exited = true; });
  const get = async (p) => (await fetch(`http://127.0.0.1:${port}${p}`, { signal: AbortSignal.timeout(3000) }));
  for (let i = 0; ; i++) {
    if (exited || i > 50) throw new Error("dashboard did not start");
    try {
      const id = await (await get("/api/server")).json();
      if (id?.server?.pid !== proc.pid) throw new Error(`port ${port} is answered by another process`);
      break;
    } catch (e) { if (String(e?.message).includes("another process")) throw e; await new Promise((r) => setTimeout(r, 200)); }
  }
  return { get, stop: () => proc.kill() };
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
    const first = s1.get("/api/usage");
    const t0 = Date.now();
    const st = await s1.get("/api/status");
    check("/api/status answers 200 within 2 s while /api/usage is computing", st.status === 200 && Date.now() - t0 < 2000, `${st.status} ${Date.now() - t0}ms`);
    const u = await (await first).json();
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
} finally {
  rmSync(base, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAIL` : "\nall PASS");
// exitCode, not process.exit(): exiting while fetch sockets are still closing aborts Node on Windows (libuv assertion)
process.exitCode = fails ? 1 : 0;
