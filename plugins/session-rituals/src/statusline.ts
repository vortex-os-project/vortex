/**
 * `vortex statusline` — a Claude Code statusLine renderer.
 *
 * Claude Code pipes a JSON snapshot of the session (model, context window,
 * cost, rate limits, workspace) to the configured statusLine command on every
 * refresh and renders whatever the command prints. This module turns that
 * snapshot into a colored status bar:
 *
 *   full (default, 3 lines + a VortEX line inside an instance):
 *     🧠 Fable 5 │ █ max │ █░░░░░░░░░ 12% · 120K/1M │ 🕐 22:25 │ 💰 $9.22
 *     5h ██████░░ 75%(2h13m) │ 7d ███████░ 96%(0d8h) │ 📦 cache 98%
 *     📁 my-project │ ⎇ main 2b0949d │ ⏱ 1h19m │ +78 -38 │ ⧉ 1
 *     🌀 VortEX v0.11.0 │ last: 2026-06-10_0452-….md
 *
 *   lite (1 line):
 *     📁 my-project │ ⎇ main │ 🧠 Fable 5 │ █ max │ ░░░░░░░░ 12% · 120K/1M │ 5h 75% · 7d 96% │ ⧉ 1 │ 🌀 v0.11.0 │ 🕐 22:25
 *
 * Design notes:
 *  - Rendering is PURE (`renderStatusline(data, probes, mode)`) — every
 *    environment lookup (git, process list, clock, VortEX instance files) is
 *    collected separately in `collectStatuslineProbes`, so the composition is
 *    unit-testable without a repo or a terminal.
 *  - Reasoning effort is shown as one bar whose height + color encode the
 *    level. Claude Code reports `ultracode` as plain `xhigh` (ultracode is
 *    "xhigh + workflow orchestration"), so when the level reads `xhigh` we
 *    additionally sniff the session transcript for the last `/effort` change
 *    notice — a best-effort heuristic that degrades to showing `xhigh`.
 *  - Every probe is wrapped: a statusline must NEVER throw or block the bar —
 *    on any failure a segment silently falls back to a neutral value.
 *  - When the TeamClaude multi-account proxy is running on this machine, the
 *    session line additionally shows the ACTIVE account (`🔑 user@host`) — the
 *    proxy switches accounts silently near quota, so which one is being spent
 *    is exactly what a bar should surface. Detection is config-file-first and
 *    the lookup is abort-bounded; machines without TeamClaude never pay a
 *    network attempt and render the bar unchanged.
 */

import { execFileSync } from "node:child_process";
import { closeSync, existsSync, openSync, readSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseSettings, serializeSettings, type ClaudeSettings } from "./ensure-hooks.js";
import { computeUpdateBadge, readUpdateStatus, type UpdateBadge } from "./update-status.js";

// --- ANSI palette (kept as raw escapes so the bar renders in any ANSI terminal) ---
const RST = "\x1b[0m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const WHITE = "\x1b[37m";
const MAGENTA = "\x1b[35m";
const BLUE = "\x1b[34m";
const GREY = "\x1b[38;5;242m";
const ORANGE = "\x1b[38;5;208m";

const SEP = ` ${DIM}│${RST} `;

/** The slice of Claude Code's statusLine input JSON this renderer consumes. */
export interface StatuslineData {
  readonly modelName: string;
  /** Reasoning effort level as reported (`effort.level`), or null. */
  readonly effortLevel: string | null;
  readonly transcriptPath: string | null;
  /**
   * Project ROOT directory. `workspace.project_dir` first — `current_dir` and
   * `cwd` FOLLOW the session shell as it `cd`s (measured), which made the bar
   * show a sibling repo and lose the VortEX line mid-session. The bar's
   * identity (project name, git, instance line) stays pinned to the project.
   */
  readonly dir: string | null;
  readonly contextWindowSize: number;
  /** Context used, percent — kept as reported (may be fractional). */
  readonly usedPercentage: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly costUsd: number;
  readonly durationMs: number;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly fiveHourUsedPct: number;
  readonly fiveHourResetsAt: number;
  readonly sevenDayUsedPct: number;
  readonly sevenDayResetsAt: number;
}

/** Environment lookups the renderer composes in — collected impurely, injected purely. */
export interface StatuslineProbes {
  readonly gitBranch: string;
  readonly gitHash: string;
  readonly sessionCount: number;
  /**
   * Claude-related processes that are NOT human sessions (win32 only): the
   * background daemon, its pty host, daemon-spawned helpers, extraction
   * workers. Rendered as a dim `+N` suffix so the main count stays "sessions
   * the user is actually running" (2026-07-08 ask — ⧉ 4 with one real session
   * read as four human conversations). Absent/0 → no suffix.
   */
  readonly bgSessionCount?: number;
  /** Set when `dir` is a VortEX instance root; lastWorklog is the newest worklog file name; addons are installed @vortex-os/* add-ons (label + version). */
  readonly vortex: {
    readonly version: string | null;
    readonly lastWorklog: string | null;
    readonly addons: readonly { readonly label: string; readonly version: string | null }[];
    /** "Newer version available" badge from the recorded session-start check (no network here). */
    readonly update?: UpdateBadge | null;
  } | null;
  /** Effort level after the ultracode transcript sniff (null → use data.effortLevel). */
  readonly effortLevel: string | null;
  /**
   * Active TeamClaude account (`probeTeamclaudeAccount`), or null/absent when
   * the proxy isn't in use. Optional so existing probe literals stay valid —
   * the CLI entry collects it separately (it is the one async probe).
   */
  readonly teamclaudeAccount?: string | null;
  readonly now: Date;
}

function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}
/** Non-negative numeric field (counters, costs, sizes — a negative is sender garbage). */
function nonneg(v: unknown, fallback = 0): number {
  return Math.max(0, num(v, fallback));
}
/** Clamp a reported percentage into the displayable 0..100 range. */
function clampPct(v: number): number {
  return Math.min(100, Math.max(0, v));
}
/**
 * Make a dynamic string safe to put in a single-line ANSI bar: drop control
 * chars (incl. ESC — no injected sequences/newlines), collapse whitespace, and
 * truncate long values. The bar must render intact whatever a branch name,
 * model name, or worklog filename contains.
 */
export function safeSegment(s: string, max = 60): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > max ? cleaned.slice(0, max - 1) + "…" : cleaned;
}
function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}
function obj(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

/** Parse Claude Code's statusLine stdin JSON into the fields the bar uses. Never throws on shape — only on non-JSON. */
export function parseStatuslineInput(text: string): StatuslineData {
  const root = obj(JSON.parse(text));
  const model = obj(root.model);
  const effort = obj(root.effort);
  const workspace = obj(root.workspace);
  const cost = obj(root.cost);
  const ctx = obj(root.context_window);
  const usage = obj(ctx.current_usage);
  const limits = obj(root.rate_limits);
  const five = obj(limits.five_hour);
  const seven = obj(limits.seven_day);

  const rawName = str(model.display_name) ?? "Claude";
  const windowSize = nonneg(ctx.context_window_size, 200_000);
  return {
    modelName: rawName.replace(/^Claude\s+/, ""),
    effortLevel: str(effort.level),
    transcriptPath: str(root.transcript_path),
    dir: str(workspace.project_dir) ?? str(workspace.current_dir) ?? str(root.cwd),
    contextWindowSize: windowSize > 0 ? windowSize : 200_000,
    usedPercentage: clampPct(num(ctx.used_percentage)),
    cacheReadTokens: nonneg(usage.cache_read_input_tokens),
    cacheCreationTokens: nonneg(usage.cache_creation_input_tokens),
    costUsd: nonneg(cost.total_cost_usd),
    durationMs: nonneg(cost.total_duration_ms),
    linesAdded: nonneg(cost.total_lines_added),
    linesRemoved: nonneg(cost.total_lines_removed),
    fiveHourUsedPct: clampPct(num(five.used_percentage)),
    fiveHourResetsAt: nonneg(five.resets_at),
    sevenDayUsedPct: clampPct(num(seven.used_percentage)),
    sevenDayResetsAt: nonneg(seven.resets_at),
  };
}

/** One-character effort meter: height + color encode the level (`█✦` for ultracode). */
export function effortMeter(level: string | null): { meter: string; color: string } | null {
  switch (level) {
    case "low":
      return { meter: "▂", color: GREY };
    case "medium":
      return { meter: "▄", color: GREEN };
    case "high":
      return { meter: "▆", color: YELLOW };
    case "xhigh":
      return { meter: "▇", color: ORANGE };
    case "max":
      return { meter: "█", color: RED };
    case "ultracode":
      return { meter: "█✦", color: MAGENTA };
    default:
      return null;
  }
}

/** `7` → `7`, `70_000` → `70K`, `1_200_000` → `1.2M` (token quantities). */
export function formatTokens(t: number): string {
  if (t >= 1_000_000) return `${Math.floor(t / 1_000_000)}.${Math.floor((t % 1_000_000) / 100_000)}M`;
  if (t >= 1_000) return `${Math.floor(t / 1_000)}K`;
  return String(Math.floor(t));
}

/** Window sizes render without a decimal: `200_000` → `200K`, `1_000_000` → `1M`. */
export function formatWindow(t: number): string {
  if (t >= 1_000_000) return `${Math.floor(t / 1_000_000)}M`;
  if (t >= 1_000) return `${Math.floor(t / 1_000)}K`;
  return String(Math.floor(t));
}

/** `█`-filled gauge, `width` cells, floor-scaled so 100% and only 100% fills it. */
export function makeBar(pct: number, width: number): string {
  const filled = Math.min(width, Math.max(0, Math.floor((pct * width) / 100)));
  return "█".repeat(filled) + "░".repeat(width - filled);
}

/** Both hosts show context used (high is bad) and allowance left (low is bad). */
export function usageTone(pct: number) {
  return pct >= 80 ? "red" : pct >= 50 ? "yellow" : "green";
}

export function healthTone(remaining: number) {
  return remaining <= 30 ? "red" : remaining <= 60 ? "yellow" : "green";
}

const ansiTone = { green: GREEN, yellow: YELLOW, red: RED };

export function formatDuration(ms: number): string {
  const totalMin = Math.floor(ms / 60_000);
  if (totalMin >= 60) return `${Math.floor(totalMin / 60)}h${totalMin % 60}m`;
  return `${totalMin}m${Math.floor(ms / 1000) % 60}s`;
}

/** `(2h13m)` until an epoch-seconds reset, or "" when absent/past. */
export function untilReset(resetsAtSec: number, now: Date): string {
  if (resetsAtSec <= 0) return "";
  const diffSec = resetsAtSec - Math.floor(now.getTime() / 1000);
  if (diffSec <= 0) return "";
  if (diffSec >= 86_400) return `${Math.floor(diffSec / 86_400)}d${Math.floor((diffSec % 86_400) / 3600)}h`;
  return `${Math.floor(diffSec / 3600)}h${Math.floor((diffSec % 3600) / 60)}m`;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Compose the status bar. Pure — see `collectStatuslineProbes` for the impure half. */
export function renderStatusline(
  d: StatuslineData,
  p: StatuslineProbes,
  mode: "full" | "lite" = "full",
): string {
  const usedPctDisplay = Math.round(d.usedPercentage);
  const ctxColor = ansiTone[usageTone(usedPctDisplay)];
  const ctxUsedTokens = Math.round((d.usedPercentage * d.contextWindowSize) / 100);
  const ctxText = `${WHITE}${formatTokens(ctxUsedTokens)}/${formatWindow(d.contextWindowSize)}${RST}`;
  const clock = `🕐 ${WHITE}${pad2(p.now.getHours())}:${pad2(p.now.getMinutes())}${RST}`;

  const level = p.effortLevel ?? d.effortLevel;
  const effort = effortMeter(level);
  const effortSeg = effort
    ? `${effort.color}${effort.meter}${RST} ${GREY}${safeSegment(level ?? "")}${RST}`
    : null;
  const modelSeg = `🧠 ${BOLD}${CYAN}${safeSegment(d.modelName, 30)}${RST}`;

  const fiveRemain = Math.max(0, 100 - Math.round(d.fiveHourUsedPct));
  const sevenRemain = Math.max(0, 100 - Math.round(d.sevenDayUsedPct));
  const fiveColor = ansiTone[healthTone(fiveRemain)];
  const sevenColor = ansiTone[healthTone(sevenRemain)];
  const bgSessions = Math.max(0, Math.floor(p.bgSessionCount ?? 0));
  const sessionSeg =
    `${WHITE}⧉ ${Math.max(1, Math.floor(p.sessionCount))}${RST}` +
    (bgSessions > 0 ? `${GREY}+${bgSessions}${RST}` : "");
  // The account name crosses a process boundary (local proxy) — treat it as
  // untrusted. safeSegment drops control chars; format chars (bidi overrides,
  // zero-width) are stripped first so nothing can reorder or invisibly pad the bar.
  const tcAccount = p.teamclaudeAccount ? safeSegment(p.teamclaudeAccount.replace(/\p{Cf}/gu, ""), 40) : "";
  const tcSeg = tcAccount ? `🔑 ${CYAN}${tcAccount}${RST}` : null;

  const project = safeSegment(
    p.vortex || d.dir ? (d.dir ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "?" : "?",
    40,
  );
  const gitBranch = safeSegment(p.gitBranch, 40);
  const gitHash = safeSegment(p.gitHash, 16);

  if (mode === "lite") {
    const parts = [
      `📁 ${BLUE}${project}${RST}`,
      `${WHITE}⎇${RST} ${YELLOW}${gitBranch}${RST}`,
      effortSeg ? `${modelSeg}${SEP}${effortSeg}` : modelSeg,
      `${ctxColor}${makeBar(usedPctDisplay, 8)} ${usedPctDisplay}%${RST} ${DIM}·${RST} ${ctxText}`,
      `${GREY}5h${RST} ${fiveColor}${fiveRemain}%${RST} ${DIM}·${RST} ${GREY}7d${RST} ${sevenColor}${sevenRemain}%${RST}`,
      sessionSeg,
      ...(tcSeg ? [tcSeg] : []),
      // The badge shows even when the installed base version could not be read.
      ...(p.vortex && (p.vortex.version || updateBadgeText(p.vortex.update))
        ? [`🌀${p.vortex.version ? ` ${MAGENTA}v${safeSegment(p.vortex.version, 20)}${RST}` : ""}${updateBadgeText(p.vortex.update)}`]
        : []),
      clock,
    ];
    return parts.join(SEP);
  }

  const l1 = [
    effortSeg ? `${modelSeg}${SEP}${effortSeg}` : modelSeg,
    `${ctxColor}${makeBar(usedPctDisplay, 10)} ${usedPctDisplay}%${RST} ${DIM}·${RST} ${ctxText}`,
    clock,
    `💰 ${BOLD}${YELLOW}$${d.costUsd.toFixed(2)}${RST}`,
  ].join(SEP);

  const cacheTotal = d.cacheReadTokens + d.cacheCreationTokens;
  const cachePct = cacheTotal > 0 ? Math.floor((d.cacheReadTokens * 100) / cacheTotal) : 0;
  const fiveReset = untilReset(d.fiveHourResetsAt, p.now);
  const sevenReset = untilReset(d.sevenDayResetsAt, p.now);
  const l2 = [
    `${GREY}5h${RST} ${fiveColor}${makeBar(fiveRemain, 8)} ${fiveRemain}%${RST}` +
      (fiveReset ? `${GREY}(${fiveReset})${RST}` : ""),
    `${GREY}7d${RST} ${sevenColor}${makeBar(sevenRemain, 8)} ${sevenRemain}%${RST}` +
      (sevenReset ? `${GREY}(${sevenReset})${RST}` : ""),
    `📦 ${GREEN}cache ${cachePct}%${RST}`,
  ].join(SEP);

  const l3 = [
    `📁 ${BLUE}${project}${RST}`,
    `${WHITE}⎇${RST} ${YELLOW}${gitBranch}${RST} ${GREY}${gitHash}${RST}`,
    `⏱ ${MAGENTA}${formatDuration(d.durationMs)}${RST}`,
    `${GREEN}+${d.linesAdded}${RST} ${RED}-${d.linesRemoved}${RST}`,
    sessionSeg,
    ...(tcSeg ? [tcSeg] : []),
  ].join(SEP);

  const lines = [l1, l2, l3];
  if (p.vortex) {
    let vx = `🌀 ${BOLD}${MAGENTA}VortEX${RST}`;
    if (p.vortex.version) vx += ` ${GREY}v${safeSegment(p.vortex.version, 20)}${RST}`;
    vx += updateBadgeText(p.vortex.update);
    // Installed add-ons (with versions) sit next to the version — together they read as "the installed stack".
    if (p.vortex.addons?.length) {
      const seg = p.vortex.addons.map((a) => (a.version ? `${a.label} ${a.version}` : a.label)).join("·");
      vx += `${SEP}🧩 ${CYAN}${safeSegment(seg, 48)}${RST}`;
    }
    if (p.vortex.lastWorklog) vx += `${SEP}${GREY}last:${RST} ${safeSegment(p.vortex.lastWorklog, 70)}`;
    lines.push(vx);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Impure probes — every lookup is individually guarded; a failure falls back.
// ---------------------------------------------------------------------------

function gitOut(dir: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

/**
 * Claude Code reports `ultracode` as `xhigh`; the transcript keeps the last
 * `/effort` change notice. Read the transcript tail and return the level named
 * by the LAST such notice, or null. Best-effort by design — a format change
 * simply degrades the display to `xhigh`.
 */
export function sniffEffortFromTranscript(transcriptPath: string, maxBytes = 4_000_000): string | null {
  try {
    const size = statSync(transcriptPath).size;
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    if (length <= 0) return null;
    const buf = Buffer.alloc(length);
    const fd = openSync(transcriptPath, "r");
    try {
      readSync(fd, buf, 0, length, start);
    } finally {
      closeSync(fd);
    }
    const text = buf.toString("utf8");
    const matches = text.match(/Set effort level to [a-z]+/g);
    if (!matches || matches.length === 0) return null;
    return matches[matches.length - 1]!.slice("Set effort level to ".length);
  } catch {
    return null;
  }
}

/** How long a Windows session count may be served from the temp-dir cache. */
const CLAUDE_COUNT_TTL_MS = 30_000;

/**
 * Windows session count. A bare name count is wrong here: Claude DESKTOP's
 * executable is also `claude.exe`, and as an Electron app ONE window runs
 * 6–12 same-named processes (main + renderer/GPU/network children) — counting
 * tasklist matches showed ⧉ 10 with zero CLI sessions (user report,
 * 2026-06-11). So filter by process identity instead: anything installed
 * under `AnthropicClaude` (the Desktop app's install dir) or carrying an
 * Electron child marker (`--type=`) is not a Claude Code session. That
 * identity query (CIM via PowerShell) costs ~0.5–1s — too slow for the
 * per-refresh hot path — so the result is cached in the user temp dir for
 * CLAUDE_COUNT_TTL_MS: most refreshes read a tiny JSON file, and the real
 * query runs at most ~2×/minute.
 */
function countClaudeSessionsWin32(): { human: number; background: number } {
  const cachePath = join(tmpdir(), "vortex-statusline-claude-count.json");
  let lastKnown: { human: number; background: number } | null = null;
  try {
    const cached = JSON.parse(readFileSync(cachePath, "utf8")) as {
      count?: unknown;
      human?: unknown;
      background?: unknown;
      at?: unknown;
    };
    // New shape carries {human, background}; a legacy {count}-only cache (older
    // bundle still running elsewhere) is served as human-only until its TTL expires.
    const human =
      typeof cached.human === "number" && Number.isFinite(cached.human) && cached.human >= 1
        ? Math.floor(cached.human)
        : typeof cached.count === "number" && Number.isFinite(cached.count) && cached.count >= 1
          ? Math.floor(cached.count)
          : null;
    const background =
      typeof cached.background === "number" && Number.isFinite(cached.background) && cached.background >= 0
        ? Math.floor(cached.background)
        : 0;
    if (human != null && typeof cached.at === "number") {
      if (
        Date.now() >= cached.at && // a clock that moved backwards invalidates, never pins
        Date.now() - cached.at < CLAUDE_COUNT_TTL_MS
      ) {
        return { human, background };
      }
      lastKnown = { human, background }; // stale but servable while we revalidate
    }
  } catch {
    // no/torn cache — first render serves the floor and kicks off a refresh
  }

  // Stale or missing — refresh now, ONCE per TTL window, with a hard time
  // bound. (0.14.0 tried a detached background PowerShell here so the render
  // path never waited at all; measured 2026-06-11, the detached child is
  // killed when the bar process exits — under Claude Code's statusLine host
  // too — so the refresh never landed and a stale count pinned forever.)
  // Bumping the cache timestamp BEFORE the query is both the stampede lock
  // (concurrent sessions hitting the same expiry see a fresh cache) and the
  // failure backoff (a failed query retries no sooner than the next TTL).
  // Cost honestly stated: at most ONE render per TTL window blocks ≤1.5s
  // (a warm CIM query measures ~0.3–0.7s); every other render reads the file.
  const fallback = lastKnown ?? { human: 1, background: 0 };
  try {
    writeFileSync(
      cachePath,
      JSON.stringify({ count: fallback.human, ...fallback, at: Date.now() }),
      "utf8",
    );
  } catch {
    // cache write failure — fall through; worst case the query runs per render
  }
  let counts = fallback;
  try {
    // Residual known limits (accepted): a Desktop installed OUTSIDE the
    // default `AnthropicClaude` dir keeps its MAIN process counted (children
    // still drop via `--type=`), and an elevated process with unreadable
    // fields counts — `-notmatch` on $null is true, so unreadable rows
    // over-count toward the old behavior, never under-count a real session.
    //
    // HUMAN sessions vs BACKGROUND (2026-07-08): Claude Code also runs its own
    // infrastructure as `claude.exe` — a background daemon (`daemon run`), its
    // pty host (`--bg-pty-host`), daemon-spawned helpers (their PARENT is
    // another claude.exe; a human session's parent is a terminal shell), and
    // VortEX extraction workers (VORTEX_ONTOS_WORKER marker). Counting those
    // as sessions read "⧉ 4" with ONE real conversation open. One query
    // returns both: human count, then everything-else as background.
    const script =
      "$cl=@(Get-CimInstance Win32_Process -Filter \"Name='claude.exe'\" | " +
      "Where-Object { $_.ExecutablePath -notmatch 'AnthropicClaude' -and $_.CommandLine -notmatch '--type=' }); " +
      "$ids=@($cl|ForEach-Object ProcessId); " +
      "$h=@($cl|Where-Object { $ids -notcontains $_.ParentProcessId -and " +
      "$_.CommandLine -notmatch 'VORTEX_ONTOS_WORKER' -and " +
      "$_.CommandLine -notmatch '\\sdaemon\\s+run|--bg-pty-host' }).Count; " +
      "Write-Output \"$h,$($cl.Count - $h)\"";
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1_500,
      windowsHide: true,
    });
    const [h, b] = out.trim().split(",").map((s) => Number.parseInt(s, 10));
    // 0 still renders as 1 ("this session"): an npm-installed Claude Code runs
    // under node.exe, not claude.exe, so the current session may match nothing.
    counts = {
      human: Number.isFinite(h) && h! > 0 ? h! : 1,
      background: Number.isFinite(b) && b! > 0 ? b! : 0,
    };
    writeFileSync(cachePath, JSON.stringify({ count: counts.human, ...counts, at: Date.now() }), "utf8");
  } catch {
    // PowerShell unavailable/timed out — serve the fallback; the bump above
    // already deferred the next attempt by one TTL. Never fall back to the
    // bare name count (that is the Desktop ⧉ 10 bug this replaces).
  }
  return counts;
}

/**
 * Count open Claude Code sessions (one `claude` process per session), split
 * into human sessions vs background infrastructure (win32 — see
 * {@link countClaudeSessionsWin32}). Falls back to 1/0. macOS/Linux stay on
 * `pgrep -x claude` with no split: the exact-name match already excludes the
 * Desktop app there (`Claude`, `Claude Helper (…)`), and the daemon/helper
 * classification is not implemented for POSIX (background stays 0).
 */
function countClaudeSessions(): { human: number; background: number } {
  try {
    if (process.platform === "win32") return countClaudeSessionsWin32();
    const out = execFileSync("pgrep", ["-x", "claude"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const n = out.split(/\r?\n/).filter(Boolean).length;
    return { human: n > 0 ? n : 1, background: 0 };
  } catch {
    return { human: 1, background: 0 };
  }
}

/** Newest worklog file name under `data/worklog` — by name, which sorts chronologically. */
export function newestWorklogName(repoRoot: string): string | null {
  try {
    const dir = join(repoRoot, "data", "worklog");
    // Mirror WorklogStore's layout and ordering without opening any note.
    const folders = (path: string, pattern: RegExp) => readdirSync(path, { withFileTypes: true })
      .filter(e => e.isDirectory() && pattern.test(e.name)).map(e => join(path, e.name));
    let best: { name: string; stamp: string; key: string } | null = null;
    for (const year of folders(dir, /^\d{4}$/)) {
      for (const month of folders(year, /^\d{2}$/)) {
        for (const file of readdirSync(month, { withFileTypes: true })) {
          if (!file.isFile() || file.name.endsWith("_INDEX.md")) continue;
          const m = /^(\d{4}-\d{2}-\d{2})(?:_(\d{4}))?-(.+)\.md$/.exec(file.name);
          if (!m) continue;
          const stamp = m[1]! + (m[2] ?? "");
          const key = m[3]!;
          if (!best || stamp > best.stamp || (stamp === best.stamp && key.localeCompare(best.key) > 0)) {
            best = { name: file.name, stamp, key };
          }
        }
      }
    }
    return best?.name ?? null;
  } catch {
    return null;
  }
}

/** Canonical short nicknames for known add-ons; unknown ones fall back to the initials of their hyphen parts. */
const ADDON_ALIASES: Readonly<Record<string, string>> = { "memory-extended": "mx", "computer-use": "cu", ontos: "ot" };
function addonLabel(name: string): string {
  if (ADDON_ALIASES[name]) return ADDON_ALIASES[name]!;
  const initials = name.split("-").map((p) => p[0] ?? "").join("");
  return initials.length >= 2 ? initials : name;
}

/**
 * Installed `@vortex-os/*` ADD-ONS as `{label, version}` — everything under the scope except the
 * framework itself (`base`) and its internal core (`core`). Sorted by package name, de-duplicated.
 * These are the independently-published packages a user layers on (memory-extended, computer-use,
 * …); the bundled internal modules ship inside `base` and are not present as separate scope entries.
 * `version` is read from each add-on's package.json (null if unreadable).
 */
export function detectAddons(dir: string): { label: string; version: string | null }[] | null {
  try {
    const scope = join(dir, "node_modules", "@vortex-os");
    const names = (readdirSync(scope, { withFileTypes: true }) as import("node:fs").Dirent[])
      .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && e.name !== "base" && e.name !== "core")
      .map((e) => e.name)
      .filter((n) => existsSync(join(scope, n, "package.json")));
    const out: { label: string; version: string | null }[] = [];
    for (const n of [...new Set(names)].sort()) {
      let version: string | null = null;
      try {
        const v = (JSON.parse(readFileSync(join(scope, n, "package.json"), "utf8")) as { version?: unknown }).version;
        version = typeof v === "string" ? v : null;
      } catch {
        // unreadable package.json — show the label without a version
      }
      out.push({ label: addonLabel(n), version });
    }
    return out;
  } catch {
    // Couldn't read the scope (e.g. a transient I/O failure under heavy load) — return null to mark it
    // UNKNOWN, distinct from a genuine empty `[]`. The caller serves the last-known list rather than blanking.
    return null;
  }
}

/** How long a detected add-on list may be served from the temp-dir cache before re-detecting. */
const ADDONS_CACHE_TTL_MS = 30_000;

/**
 * Cached add-on detection. `detectAddons` reads `node_modules` on EVERY statusline render, and under heavy
 * disk load that read can transiently fail — which would blink the 🧩 add-on chip out (user report,
 * 2026-06-14). Cache the result per `dir` in a temp file with a short TTL, and on a transient read failure
 * (detectAddons → null) SERVE THE LAST-KNOWN list instead of blanking. A genuine result — including `[]`
 * after a real uninstall — is authoritative and replaces the cache. (Mirrors the session-count cache.)
 */
function detectAddonsCached(dir: string): { label: string; version: string | null }[] {
  const cachePath = join(tmpdir(), "vortex-statusline-addons.json");
  let store: Record<string, { addons: { label: string; version: string | null }[]; at: number }> = {};
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object") store = parsed as typeof store;
  } catch {
    // no/torn cache — re-detect below
  }
  const entry = store[dir];
  const now = Date.now();
  if (entry && typeof entry.at === "number" && Array.isArray(entry.addons) && now >= entry.at && now - entry.at < ADDONS_CACHE_TTL_MS) {
    return entry.addons; // fresh cache hit
  }
  const fresh = detectAddons(dir); // null = couldn't read (transient); array = authoritative
  if (fresh === null) {
    return entry && Array.isArray(entry.addons) ? entry.addons : []; // serve last-known; never blank on a hiccup
  }
  store[dir] = { addons: fresh, at: now };
  const keys = Object.keys(store);
  if (keys.length > 16) {
    for (const k of keys.sort((a, b) => store[a]!.at - store[b]!.at).slice(0, keys.length - 16)) delete store[k];
  }
  try {
    writeFileSync(cachePath, JSON.stringify(store), "utf8");
  } catch {
    // cache write failure — fine, just re-detect next render
  }
  return fresh;
}

// ---------------------------------------------------------------------------
// TeamClaude (optional multi-account proxy) — active-account probe.
// ---------------------------------------------------------------------------

/**
 * TeamClaude (github.com/KarpelesLab/teamclaude) is a local proxy that pools
 * several Claude accounts behind one endpoint, switching silently as an
 * account nears its quota. It exposes the active account at
 * `GET http://127.0.0.1:<port>/teamclaude/status` (localhost is auth-exempt).
 *
 * The probe is DOUBLE-gated: (1) the CONFIG FILE must exist — no teamclaude
 * config on this machine → return null without any network attempt, so the
 * (overwhelmingly common) non-TeamClaude install renders the bar at zero extra
 * cost; (2) THIS session's env must actually route through the proxy
 * (`sessionUsesTeamclaudeProxy`) — a machine merely running the proxy shows no
 * account for a direct-connect session. With both gates passed, the lookup is
 * bounded by a short abort — a dead or wedged proxy must never stall the bar,
 * it just omits the segment.
 */
const TEAMCLAUDE_DEFAULT_PORT = 3456;
const TEAMCLAUDE_FETCH_TIMEOUT_MS = 300;

/** TeamClaude's own config resolution: $TEAMCLAUDE_CONFIG, else XDG config dir. */
export function teamclaudeConfigPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return env.TEAMCLAUDE_CONFIG || join(env.XDG_CONFIG_HOME || join(home, ".config"), "teamclaude.json");
}

/** Proxy port from a teamclaude config's `proxy.port`; malformed/absent → default. */
export function teamclaudePortFromConfig(text: string): number {
  try {
    const p = obj(obj(JSON.parse(text)).proxy).port;
    if (typeof p === "number" && Number.isInteger(p) && p >= 1 && p <= 65535) return p;
  } catch {
    // malformed config — the proxy itself falls back to the default port too
  }
  return TEAMCLAUDE_DEFAULT_PORT;
}

/**
 * True when THIS session's traffic actually flows through the local TeamClaude
 * proxy: the statusline process inherits the Claude Code process's env, and a
 * `teamclaude run`-launched session carries an http(s)_proxy pointing at
 * loopback on the teamclaude port. Without this gate the bar showed the
 * proxy's active account merely because a proxy was RUNNING on the machine —
 * a direct-connect session burning account A was labeled 🔑 account B
 * (observed 2026-07-04). A proxy env naming any OTHER host/port (e.g. a
 * corporate proxy) does not count.
 */
export function sessionUsesTeamclaudeProxy(port: number, env: NodeJS.ProcessEnv = process.env): boolean {
  const loopbackOnPort = (value: string | undefined): boolean => {
    if (!value) return false;
    try {
      const u = new URL(value.includes("://") ? value : `http://${value}`);
      const loopback =
        u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]" || u.hostname === "::1";
      const envPort = Number(u.port || (u.protocol === "https:" ? 443 : 80));
      return loopback && envPort === port;
    } catch {
      return false; // unparseable value — not ours
    }
  };
  // Base-URL launch mode (`teamclaude run --no-mitm`): Anthropic traffic goes
  // to the proxy as the API ORIGIN — no proxy env involved.
  if (loopbackOnPort(env.ANTHROPIC_BASE_URL)) return true;
  // Forward-proxy (default/MITM) mode. The API is https, so the EFFECTIVE var
  // is https_proxy/HTTPS_PROXY when set — a mismatching https var means the
  // session's Anthropic traffic goes elsewhere even if http_proxy matches.
  // And a NO_PROXY exemption covering the API host defeats the routing
  // entirely (Codex 2026-07-04, findings 1-2).
  if (noProxyCoversAnthropic(env)) return false;
  // Empty-string vars are ABSENT (matches undici's falsy coalescing — an empty
  // lowercase var must not mask its uppercase twin or block the http fallback).
  const httpsVar = env.https_proxy || env.HTTPS_PROXY;
  if (httpsVar) return loopbackOnPort(httpsVar);
  return loopbackOnPort(env.http_proxy || env.HTTP_PROXY);
}

/** True when NO_PROXY exempts the Anthropic API host (so proxy env is moot).
 *  `localhost`/`127.0.0.1` entries — the common case — do NOT count, and a
 *  port-qualified token exempts only the API's effective port (443). */
function noProxyCoversAnthropic(env: NodeJS.ProcessEnv): boolean {
  const raw = env.no_proxy || env.NO_PROXY;
  if (!raw) return false;
  const host = "api.anthropic.com";
  return raw
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean)
    .some((t) => {
      if (t === "*") return true;
      const noDot = t.startsWith(".") ? t.slice(1) : t;
      const [bare, tokenPort] = noDot.split(":");
      if (tokenPort && tokenPort !== "443") return false; // https effective port only
      return host === bare || host.endsWith(`.${bare}`);
    });
}

/**
 * Active TeamClaude account name, or null (no config / proxy down / bad response).
 *
 * Returns the value AS RECEIVED from the proxy — raw and untrusted. The
 * renderer is the sanitization boundary (`renderStatusline` strips format and
 * control chars before display); any other consumer must do its own.
 *
 * Cost envelope, honestly stated: without a config file this is one
 * `existsSync` (the common case — no network attempt, no exception path).
 * With a config, a dead proxy refuses the loopback connect in ~1 ms; only an
 * up-but-wedged proxy costs the full abort bound of ≤300 ms per render —
 * within the module's accepted bounded-cost precedent (the Windows session
 * count accepts ≤1.5 s once per 30 s window).
 */
export async function probeTeamclaudeAccount(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): Promise<string | null> {
  let port: number;
  try {
    const cfgPath = teamclaudeConfigPath(env, home);
    if (!existsSync(cfgPath)) return null; // no teamclaude on this machine — the common, zero-cost case
    port = teamclaudePortFromConfig(readFileSync(cfgPath, "utf8"));
  } catch {
    return null; // config unreadable — treat as "not in use"
  }
  // Show the account only for a session that actually ROUTES through the proxy
  // (env gate) — a machine merely running the proxy stays unlabeled, and the
  // direct-connect common case skips the network probe entirely.
  if (!sessionUsesTeamclaudeProxy(port, env)) return null;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TEAMCLAUDE_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/teamclaude/status`, { signal: ac.signal });
    if (!res.ok) {
      // Dispose the body — an unconsumed stream can hold the socket (and the
      // short-lived CLI process) open past the abort bound.
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const account = obj(await res.json()).currentAccount;
    // Raw pass-through by design — sanitization happens at the render boundary.
    return typeof account === "string" && account.length > 0 ? account : null;
  } catch {
    return null; // proxy not running / slow — the bar just omits the segment
  } finally {
    clearTimeout(timer);
  }
}

/** Collect every environment lookup the renderer needs for this input. */
export function collectStatuslineProbes(d: StatuslineData, now = new Date()): StatuslineProbes {
  const dir = d.dir ?? process.cwd();

  let gitBranch = "-";
  let gitHash = "-";
  try {
    const branch = gitOut(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    gitBranch = branch === "HEAD" ? "detached" : branch || "-";
    gitHash = gitOut(dir, ["rev-parse", "--short", "HEAD"]) || "-";
  } catch {
    // not a git repo / git absent — keep "-"
  }

  let vortex: StatuslineProbes["vortex"] = null;
  try {
    if (existsSync(join(dir, ".agent", "vortex.json"))) {
      let version: string | null = null;
      try {
        const pkg = JSON.parse(
          readFileSync(join(dir, "node_modules", "@vortex-os", "base", "package.json"), "utf8"),
        ) as { version?: string };
        version = typeof pkg.version === "string" ? pkg.version : null;
      } catch {
        // base not installed locally — show the VortEX line without a version
      }
      vortex = { version, lastWorklog: newestWorklogName(dir), addons: detectAddonsCached(dir), update: probeUpdateBadge(dir, version, now) };
    }
  } catch {
    vortex = null;
  }

  let effortLevel: string | null = null;
  if (d.effortLevel === "xhigh" && d.transcriptPath) {
    const sniffed = sniffEffortFromTranscript(d.transcriptPath);
    if (sniffed === "ultracode") effortLevel = "ultracode";
  }

  const sessions = countClaudeSessions();
  return {
    gitBranch,
    gitHash,
    sessionCount: sessions.human,
    bgSessionCount: sessions.background,
    vortex,
    effortLevel,
    now,
  };
}

/**
 * The "newer version" badge next to the VortEX version. Bold yellow so it is
 * noticed without reading the session report; a failed check is a dim hint so
 * a blocked network (e.g. a corporate proxy) does not stay silent forever.
 * English on purpose: the bar is shared by every user whatever their language.
 */
export function updateBadgeText(u: UpdateBadge | null | undefined): string {
  if (!u) return "";
  const parts: string[] = [];
  if (u.baseLatest) parts.push(`${safeSegment(u.baseLatest, 20)} available`);
  if (u.addonsBehind > 0) parts.push(`${u.addonsBehind} add-on${u.addonsBehind === 1 ? "" : "s"}`);
  if (parts.length) return ` ${BOLD}${YELLOW}⬆ ${parts.join(" · ")}${RST}`;
  return u.checkFailed ? ` ${DIM}? update check failed${RST}` : "";
}

/**
 * Read the session-start check result and compare it with what is installed
 * NOW (so updating clears the badge at once). Local files only — never the
 * network. Any failure → no badge.
 */
function probeUpdateBadge(dir: string, baseVersion: string | null, now: Date): UpdateBadge | null {
  try {
    const status = readUpdateStatus(join(dir, "data"));
    if (!status) return null;
    const installed = new Map<string, string | null>();
    for (const a of status.addons) {
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(a.name)) continue; // a plain package name only
      let v: string | null = null;
      try {
        const pv = (JSON.parse(readFileSync(join(dir, "node_modules", "@vortex-os", a.name, "package.json"), "utf8")) as { version?: unknown }).version;
        v = typeof pv === "string" ? pv : null;
      } catch {
        // not installed (any more) — nothing to compare
      }
      installed.set(a.name, v);
    }
    return computeUpdateBadge(status, baseVersion, installed, now.getTime());
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// `vortex statusline install [--lite]` — merge-safe settings wiring.
// ---------------------------------------------------------------------------

/**
 * The statusLine command written by `install`. Must satisfy BOTH constraints
 * that previously fought each other:
 *  - MACHINE-NEUTRAL — `.claude/settings.json` is git-synced across an
 *    instance's machines, so NO machine-specific absolute path may be embedded.
 *    (0.14.0 embedded one; the bar vanished on every OTHER machine after a pull
 *    — measured 2026-06-11.)
 *  - CWD-INDEPENDENT — the host runs the statusLine command in the session's
 *    CURRENT directory, which follows the agent shell as it `cd`s; a cwd-RELATIVE
 *    path blanks the bar once the shell leaves the project (0.14.2's "accepted
 *    residual" — reported in use as the bar disappearing mid-session).
 * Both are met by reading the project root from the stdin JSON
 * (`workspace.project_dir`, which Claude Code supplies and which — unlike `cwd`
 * — does NOT follow the shell) and resolving the bin under it AT RUNTIME: no
 * machine path is written into the command, and cwd is irrelevant. `node` is on
 * PATH (cwd-independent), and the `-e` script uses ONLY backtick string literals
 * so the single-quoted argument is byte-identical and unescaped in bash, Git
 * Bash, and PowerShell — and needs no escaping inside settings.json. The
 * bootstrap consumes stdin, so it FORWARDS the JSON to the resolved bin via
 * `input` (a chained `|| node …` cannot — stdin is gone); a (rare) absent
 * project_dir falls through to the cwd-relative path in-process. Self-silencing.
 * Global-only installs (no local bin) keep the npx form — there is no project-
 * local bin to resolve.
 */
export function statuslineCommand(lite: boolean, directRoot?: string): string {
  const sub = `statusline${lite ? " lite" : ""}`;
  const npxForm = `npx --no-install vortex ${sub}`;
  if (!directRoot) return `${npxForm} || exit 0`;
  // The args array passed to the resolved bin — backtick literals only.
  const args = lite ? "[p,`statusline`,`lite`]" : "[p,`statusline`]";
  const boot =
    "let b=``;process.stdin.on(`data`,c=>b+=c).on(`end`,()=>{" +
    "let cp=require(`child_process`);let w;try{w=JSON.parse(b).workspace||{}}catch(e){w={}}" +
    "let r=w.project_dir||w.current_dir||`.`;" +
    "let go=p=>cp.execFileSync(process.execPath," +
    args +
    ",{input:b,stdio:[`pipe`,`inherit`,`ignore`]});" +
    "try{go(r+`/node_modules/@vortex-os/base/bin/vortex.mjs`)}" +
    "catch(e){try{go(`node_modules/@vortex-os/base/bin/vortex.mjs`)}catch(e2){}}});";
  return `node -e '${boot}' || exit 0`;
}

/** Relative path of the locally-installed bin, probed by `install` to pick the direct form. */
export const LOCAL_BIN_RELPATH = ["node_modules", "@vortex-os", "base", "bin", "vortex.mjs"] as const;

/**
 * Is this `statusLine.command` one of OURS — the current relative direct form,
 * any machine's LEGACY absolute direct form (≤0.14.1 — recognizing those is
 * what lets `install` migrate them to the machine-neutral form in place), or
 * the plain npx form; each full or lite? Used so `install` updates our own
 * bar but never clobbers a foreign one.
 */
export function isOurStatuslineCommand(cmd: string | undefined): boolean {
  if (typeof cmd !== "string") return false;
  // Current forms — exact match against the deterministic generator. The
  // bootstrap (local-install) form does not embed the `directRoot` VALUE, so
  // any truthy signal reproduces it; the npx (global) form takes none.
  if (
    cmd === statuslineCommand(false, "x") ||
    cmd === statuslineCommand(true, "x") ||
    cmd === statuslineCommand(false) ||
    cmd === statuslineCommand(true)
  ) {
    return true;
  }
  // LEGACY forms (≤0.18.x): the cwd-relative/absolute direct-node form and the
  // plain npx form, full or lite — recognizing these is what lets `install`
  // and `update` MIGRATE an existing bar to the current cwd-safe bootstrap in
  // place. `[^"]*` (not `.*`): the optional path prefix must stay inside the
  // quoted argument — `.*` could cross quotes and claim a wrapper as ours.
  // `[\\/]` (not just `/`): a legacy Windows ABSOLUTE form embedded backslash
  // separators (`C:\…\node_modules\@vortex-os\…`); accepting both is what lets
  // those instances migrate too (a forward-slash-only regex left them stranded).
  return /^(?:node "(?:[^"]*[\\/])?node_modules[\\/]@vortex-os[\\/]base[\\/]bin[\\/]vortex\.mjs" statusline(?: lite)? \|\| )?npx --no-install vortex statusline(?: lite)? \|\| exit 0$/.test(
    cmd,
  );
}

/**
 * Whether `cmd` (already known to be one of OURS) is the LITE form — so
 * `update`'s in-place migration preserves the user's full/lite choice. Matches
 * the current lite bootstrap/npx exactly, or the legacy " statusline lite " arg.
 */
export function statuslineCommandIsLite(cmd: string): boolean {
  return (
    cmd === statuslineCommand(true, "x") ||
    cmd === statuslineCommand(true) ||
    / statusline lite /.test(` ${cmd} `)
  );
}

export interface StatuslineInstallResult {
  readonly status: "installed" | "already-ours" | "kept-existing";
  readonly settingsPath: string;
  readonly command?: string;
  /** Present when status is "kept-existing": the command we refused to overwrite. */
  readonly existing?: string;
}

/**
 * Merge `statusLine` into a settings object. NON-DESTRUCTIVE: an existing
 * statusLine that is not ours is kept (the user owns their bar) unless `force`.
 * Switching full↔lite of our own command counts as ours and is updated.
 */
export function ensureStatusline(
  existing: ClaudeSettings,
  lite: boolean,
  force = false,
  directRoot?: string,
): { settings: ClaudeSettings; status: StatuslineInstallResult["status"]; existing?: string } {
  const command = statuslineCommand(lite, directRoot);
  const current = existing.statusLine as { type?: string; command?: string } | undefined;
  const currentCmd = typeof current?.command === "string" ? current.command : undefined;
  // Ours = any of our shapes (full/lite × npx/any-machine-direct) — switching
  // between them (incl. the npx→direct upgrade) is an update, never a "foreign bar".
  const isOurs = isOurStatuslineCommand(currentCmd);
  // `already-ours` requires the whole entry to be well-formed — a matching
  // command under a wrong/missing `type` is rewritten (repaired) below.
  if (currentCmd === command && current?.type === "command") {
    return { settings: existing, status: "already-ours" };
  }
  if (current && !isOurs && !force) {
    return { settings: existing, status: "kept-existing", existing: currentCmd ?? JSON.stringify(current) };
  }
  return {
    settings: { ...existing, statusLine: { type: "command", command } },
    status: "installed",
  };
}

// ---------------------------------------------------------------------------
// CLI entry — `vortex statusline [lite] [install [--lite] [--force]]`
// ---------------------------------------------------------------------------

/**
 * Run the statusline CLI. `install` wires `.claude/settings.json` (at
 * `repoRoot`); anything else renders the bar from stdin JSON. A render must
 * never break the bar: bad/absent input prints nothing and exits 0.
 */
export async function runStatuslineCli(
  argv: readonly string[],
  repoRoot: string,
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  if (argv[0] === "codex" || argv.includes("--codex")) {
    if (argv.length === 1 && argv[0] === "codex") {
      const { serveCodexStatusline } = await import("./codex-statusline.js");
      return serveCodexStatusline(process.cwd(), out);
    }
    if (argv.length === 2 && argv[0] === "install" && argv[1] === "--codex") {
      const { installCodexStatusline } = await import("./codex-statusline-install.js");
      return installCodexStatusline(repoRoot, out, err);
    }
    err("Usage: vortex statusline install --codex\n");
    return 1;
  }
  if (argv[0] === "install") {
    const lite = argv.includes("--lite");
    const force = argv.includes("--force");
    // Prefer the cwd-relative direct-node form when the package is installed
    // locally — machine-neutral (settings.json is git-synced) and ~0.5s faster
    // per refresh than npx. Global-only installs keep npx.
    const directRoot = existsSync(join(repoRoot, ...LOCAL_BIN_RELPATH)) ? repoRoot : undefined;
    const settingsPath = join(repoRoot, ".claude", "settings.json");
    const existingText = existsSync(settingsPath) ? readFileSync(settingsPath, "utf8") : null;
    const parsed = parseSettings(existingText);
    const result = ensureStatusline(parsed, lite, force, directRoot);
    if (result.status === "installed") {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      mkdirSync(join(repoRoot, ".claude"), { recursive: true });
      writeFileSync(settingsPath, serializeSettings(result.settings), "utf8");
    }
    const payload: StatuslineInstallResult = {
      status: result.status,
      settingsPath,
      ...(result.status !== "kept-existing" ? { command: statuslineCommand(lite, directRoot) } : {}),
      ...(result.existing !== undefined ? { existing: result.existing } : {}),
    };
    out(JSON.stringify(payload, null, 2) + "\n");
    if (result.status === "kept-existing") {
      err(
        "[vortex] statusLine already configured with a different command — kept it. Re-run with --force to replace.\n",
      );
    }
    return 0;
  }

  const mode: "full" | "lite" = argv[0] === "lite" ? "lite" : "full";
  if (process.stdin.isTTY) {
    // Typed by hand with no piped JSON — don't block waiting on stdin.
    err(
      "[vortex] statusline renders Claude Code's statusLine stdin JSON — pipe it in, " +
        "or wire it up with `vortex statusline install [--lite]`.\n",
    );
    return 0;
  }
  let raw = "";
  try {
    raw = readFileSync(0, "utf8");
  } catch {
    raw = "";
  }
  if (!raw.trim()) return 0; // no input — print nothing, never an error in the bar
  let data: StatuslineData;
  try {
    data = parseStatuslineInput(raw);
  } catch {
    return 0; // malformed input — keep the bar blank rather than erroring
  }
  // The TeamClaude lookup is the one async probe — collected here so
  // `collectStatuslineProbes` stays synchronous (and trivially testable).
  const teamclaudeAccount = await probeTeamclaudeAccount();
  out(renderStatusline(data, { ...collectStatuslineProbes(data), teamclaudeAccount }, mode));
  return 0;
}
