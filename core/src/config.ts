import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ModuleContext } from "./types.js";

/**
 * Instance configuration for VortEX, read from `<agentDir>/vortex.json`.
 *
 * The config exists to give the user control over the **auto-maintained**
 * operational behaviors (see `AI-RULES.md` → "Default behaviors") without
 * touching code: toggle any auto-record off, and declare how this machine's
 * environment is detected. A fresh instance has no config file — everything
 * is on, no environment — so the framework works out of the box and the file
 * is purely opt-in tuning.
 */

/** Which auto-maintained operational records are enabled. Default: all on. */
export interface AutoRecordConfig {
  readonly sessionStart: boolean;
  readonly worklog: boolean;
  readonly decision: boolean;
  readonly ambientRecall: boolean;
  /**
   * Catch-up: at session start, ingest conversation transcripts that have not
   * been archived yet (the host's own machine only). Text is stored
   * immediately; vectorization is deferred to recall/rebuild so start stays
   * fast. Off → no automatic ingest; the archive only grows when explicitly
   * rebuilt.
   */
  readonly archive: boolean;
  /**
   * Auto-commit the conversation archive. After catch-up writes new transcripts
   * into `data/_session-archive/`, commit exactly that pathspec — and nothing
   * else in the working tree — so archived conversations never linger as the
   * "N uncommitted change(s)" noise in the next session-start report. Runs at
   * session start, session end, and `vortex catch-up`; gated additionally on a
   * healthy repo (no in-progress merge/rebase/lock, not a detached HEAD).
   * Best-effort: any git failure is a silent skip. On by default; off → the
   * archive still grows but you commit it yourself.
   */
  readonly archiveCommit: boolean;
  /**
   * Run catch-up (ingest + the auto-commit above) at session END too, not only
   * at start. The ending session itself is usually still skipped (its
   * transcript was just written, so the live-session guard catches it; if it
   * is ingested after a long idle pause, later transcript writes advance the
   * source mtime and the next catch-up re-ingests — the archive self-heals),
   * but every OTHER session closed earlier lands in the archive the moment you
   * wrap up, instead of waiting for the next session start. Crash-safe: if the
   * end hook never fires, the next start catches up as before. On by default.
   */
  readonly archiveAtEnd: boolean;
  /**
   * Mid-session archive streaming ("tick"): when > 0, a Stop-hook tick runs
   * the archive sync at most once per this many minutes WHILE a session is
   * alive — so the day's conversations reach the archive (and, with
   * `sync.autoPush`, the remote) continuously instead of only at session
   * boundaries. The tick is the stricter autonomous actor: it commits ONLY
   * the archive subtrees (as every auto-commit does), and it auto-pushes ONLY
   * when every unpushed commit is archive-only — one human-made commit in the
   * range and the tick holds its push and says so. 0 (the default) disables
   * the tick entirely; the Stop hook is wired/unwired by `vortex init` /
   * `vortex update` based on this value. Trade-offs the user opts into:
   * more (uniform, filterable) sync commits in history, and a shorter window
   * to retract something said mid-conversation.
   */
  readonly archiveTickMinutes: number;
  /**
   * Days to keep the RAW transcript copies (`_session-archive/raw/`) before the
   * sweep deletes them from the local working tree. Raw files are byte-for-byte
   * duplicates kept for debugging/fidelity; recall, reindex, and cross-machine
   * sync all use only the NORMALIZED files (which are kept forever), so this
   * deletion loses nothing. Default 30; `0` disables the sweep entirely. A
   * malformed value falls back to the default.
   */
  readonly archiveRawRetentionDays: number;
  /**
   * Auto-vectorize: at session start (after catch-up), embed any
   * newly-archived sessions and memories so semantic recall — including the
   * ambient "did we discuss this?" path — stays current without a manual
   * rebuild. **Gated on the recall index already existing** (`_indexes/
   * memory.sqlite`): until the user has set recall up once (which downloads the
   * embedding model), this is a silent no-op, so it never triggers a download
   * on its own. On by default; off → vectors only update on an explicit
   * `/recall` / rebuild.
   */
  readonly vectorize: boolean;
  /**
   * Auto-download the embedding model the FIRST time recall is set up. When
   * `@vortex-os/memory-extended` is installed but the recall index does not
   * exist yet, session start kicks off a **background** worker that downloads
   * the model (~470 MB, once) and builds the index — so installing the add-on
   * is itself the opt-in and search turns on without a manual `/recall`. The
   * download never blocks session start (it runs detached). On by default; set
   * `false` — or env `VORTEX_VECTORIZE_AUTO_DOWNLOAD=0` — to keep the first
   * download manual (metered connections, CI). Independent of `vectorize`: if
   * `vectorize` is off, nothing runs regardless.
   */
  readonly vectorizeAutoDownload: boolean;
  /**
   * Auto-download the computer-use neural-TTS voice model the FIRST time the
   * `@vortex-os/computer-use` add-on is installed. When that add-on is present
   * but the Supertonic model is not yet in the local cache, session start kicks
   * off a **background** worker that downloads it (~380 MB, once) — so the
   * higher-quality neural voice becomes the default without the user knowing the
   * fetch command, exactly like `vectorizeAutoDownload` does for recall. The
   * download never blocks session start (it runs detached) and the voice falls
   * back to the built-in Windows voice until it lands. On by default; set
   * `false` — or env `VORTEX_CU_TTS_AUTO_DOWNLOAD=0` — to keep the download
   * manual (metered connections, CI, machines that never use voice).
   */
  readonly ttsAutoDownload: boolean;
  /**
   * Auto-commit framework bookkeeping. When `vortex update` refreshes
   * framework-owned files it also rewrites the ownership manifest
   * (`data/.vortex/ownership.json`); on its own that leaves an uncommitted
   * "trail" that the next session reports as carried-over work, even though it
   * is plumbing the user never touched. With this on, `vortex update` commits
   * exactly the framework files it changed (the manifest + the templates it
   * refreshed) — and nothing else in the working tree — so an update leaves a
   * clean tree. Best-effort: a non-git folder, or any git failure, is a silent
   * no-op (the command still succeeds). On by default; set `false` to keep the
   * commit manual (e.g. you prefer to review and commit framework changes
   * yourself). Conflicts (`<file>.new`) are never auto-committed — those still
   * wait for you to merge.
   */
  readonly commitFrameworkChanges: boolean;
  /**
   * Record the first-steps coach's effectiveness events (the coded `events` log
   * in `data/.vortex/first-steps.json` — the offer→engage→complete funnel, which
   * starter tasks get picked/completed, and friction points). Local only, never
   * transmitted, and self-capping (60-day window + 200-event backstop; see the
   * onboarding guide). On by default; set `false` to keep only the minimal state
   * the coach signal/cadence needs (`declined` + `deferred` events) and skip the
   * richer review fields.
   */
  readonly coachMetrics: boolean;
  /**
   * Use the dedicated session hand-off store (`data/_handoff/`) — a forward-
   * looking baton kept separate from the worklog. On by default. When off,
   * hand-offs fall back to the legacy `## 다음 작업` worklog section and no
   * auto-archiving runs.
   */
  readonly handoff: boolean;
  /**
   * Days a hand-off stays "active" before session start sweeps it to
   * `_handoff/_archive/` (deterministic, age-based — git keeps the history).
   * Default 7 (covers a week-long absence); set lower to tidy faster, higher to
   * keep more around. A non-positive / malformed value falls back to the default.
   */
  readonly handoffRetentionDays: number;
  /**
   * Auto-reindex the on-demand memory index (`_memory/_INDEX.md`) at session
   * start when it looks stale (a memory file is newer than the index).
   * Mechanical and idempotent — it only rewrites `_INDEX.md` from each memory's
   * frontmatter, never a memory's content, and writes only when the rendered
   * index actually changes (then refreshes the index's mtime so the stale flag
   * clears). On by default; off → the start report just flags the stale index
   * for the agent to fix instead of fixing it automatically.
   */
  readonly reindex: boolean;
  /**
   * Auto-rebuild the ontos trusted knowledge graph at session start when a
   * curated record (decision-log, failure ledger, memory, runbook) is newer
   * than the last rebuild. Deterministic, idempotent and fast (seconds): the
   * rebuild re-derives objects/relations wholly from the records — mined
   * proposals are untouched — so running it can never lose anything. Without
   * it, records written during the day never reach the graph until someone
   * remembers to run `rebuild-ontos` (2026-07-08 gap). Requires the optional
   * `@vortex-os/ontos` add-on; silently skipped otherwise. On by default;
   * off → the graph refreshes only when the agent/user rebuilds explicitly.
   */
  readonly ontosRebuild: boolean;
  /**
   * Auto-backfill a missed worklog. When a past day had commits but no worklog,
   * the in-session agent reconstructs and writes it at the next session start
   * (zero-worklog days only, capped, labeled as reconstructed — see AI-RULES.md
   * "Default behaviors"). Gated by `worklog` as well: turning `worklog` off
   * suppresses backfill too. On by default; off → the start report still flags
   * the gap but the agent leaves it for you.
   */
  readonly backfill: boolean;
  /**
   * The failure ledger (`data/_failures/`) — the self-improvement loop's
   * evidence store. With this on, the agent records noticed failures
   * (append-only, one file per occurrence) and the session-start report
   * surfaces recurring keys with their escalation-ladder stage (2nd occurrence
   * → the covering rule's gate is mandatory; 3rd+ → propose a deterministic
   * guard — always a proposal, never auto-installed). On by default; off → no
   * recording ritual and no report section ( `vortex failure` still works when
   * invoked explicitly).
   */
  readonly failures: boolean;
}

/**
 * One environment label plus the signal that selects it. Rules are evaluated
 * in order; the first match wins. Generalizes the operator's home/work
 * `Test-Path` pattern into a portable, declarative form.
 */
export interface EnvironmentRule {
  readonly label: string;
  /** Match when this absolute path exists on the machine. */
  readonly pathExists?: string;
  /** Match when the OS hostname equals this (case-insensitive). */
  readonly hostname?: string;
  /**
   * Match when an environment variable is set. A bare string matches on
   * presence; the object form additionally requires a specific value.
   */
  readonly envVar?: string | { readonly name: string; readonly equals?: string };
}

/**
 * Update-awareness behavior. `check` controls the once-per-session check for a
 * newer published `@vortex-os/base`:
 *  - `"session"` (default): check the npm registry once at session start and,
 *    when a newer version exists, surface it (the agent then asks before any
 *    install — nothing is installed automatically). Offline → silent skip.
 *  - `"off"`: no automatic check, no network contact for updates.
 * On either setting the local "templates not yet applied" notice (no network)
 * and the on-demand `vortex check-updates` still work.
 */
export interface UpdatesConfig {
  readonly check: "session" | "off";
}

/**
 * Git-sync behavior. `autoPush` is the ONE exception to the "push stays
 * explicit" default, and only when you opt in: after an archive auto-commit
 * (session start/end, `vortex catch-up`), fast-forward-pull then `git push`.
 * IMPORTANT semantics: git cannot push a single commit — a push sends EVERY
 * unpushed commit on the current branch, including your own manual ones. Off
 * by default; only an explicit `true` enables it (fail-closed: any other
 * value, typo included, keeps push manual).
 */
export interface SyncConfig {
  readonly autoPush: boolean;
}

/**
 * Secrets policy. `trackInGit` records a DELIBERATE choice to keep operating
 * secrets (`data/secrets/`) under version control — sensible only when the
 * instance's git remote is a private, self-hosted server you control (for
 * example a home Gitea). The shipped `.gitignore` excludes `data/secrets/`; to
 * opt in you set this flag AND add `!data/secrets/` + `!data/secrets/**` to
 * your own `.gitignore`. The session-start report warns when tracked secret
 * files and this flag disagree, and when secrets are tracked while a remote
 * points at a public hosting service. Off by default; only an explicit `true`
 * turns it on (fail-closed).
 */
export interface SecretsConfig {
  readonly trackInGit: boolean;
}

export interface VortexConfig {
  readonly autoRecord: AutoRecordConfig;
  readonly updates: UpdatesConfig;
  readonly sync: SyncConfig;
  readonly secrets: SecretsConfig;
  readonly environments: readonly EnvironmentRule[];
}

const DEFAULT_CONFIG: VortexConfig = {
  autoRecord: { sessionStart: true, worklog: true, decision: true, ambientRecall: true, archive: true, archiveCommit: true, archiveAtEnd: true, archiveTickMinutes: 0, archiveRawRetentionDays: 30, vectorize: true, vectorizeAutoDownload: true, ttsAutoDownload: true, commitFrameworkChanges: true, coachMetrics: true, handoff: true, handoffRetentionDays: 7, reindex: true, ontosRebuild: true, backfill: true, failures: true },
  updates: { check: "session" },
  sync: { autoPush: false },
  secrets: { trackInGit: false },
  environments: [],
};

/** Path of the instance config file: `<agentDir>/vortex.json`. */
export function vortexConfigPath(ctx: ModuleContext): string {
  return join(ctx.agentDir, "vortex.json");
}

/**
 * Validate one raw environment rule, returning a clean `EnvironmentRule` or
 * `null` when it is unusable. A rule must be a plain object with a string
 * `label`; `hostname`/`pathExists` are accepted only as strings (dropped
 * otherwise) and `envVar` only as a string or an object with a string `name`
 * (with an optional string `equals`). Dropping malformed rules keeps a bad
 * config from throwing later in `resolveEnvironment`.
 */
function parseEnvironmentRule(raw: unknown): EnvironmentRule | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.label !== "string") return null;
  const rule: { -readonly [K in keyof EnvironmentRule]: EnvironmentRule[K] } = {
    label: candidate.label,
  };
  if (typeof candidate.pathExists === "string") rule.pathExists = candidate.pathExists;
  if (typeof candidate.hostname === "string") rule.hostname = candidate.hostname;
  if (typeof candidate.envVar === "string") {
    rule.envVar = candidate.envVar;
  } else if (typeof candidate.envVar === "object" && candidate.envVar !== null) {
    const ev = candidate.envVar as Record<string, unknown>;
    if (typeof ev.name === "string") {
      rule.envVar =
        typeof ev.equals === "string" ? { name: ev.name, equals: ev.equals } : { name: ev.name };
    }
  }
  return rule;
}

/**
 * Load the instance config, merged over defaults. A missing, unreadable, or
 * invalid file yields defaults (everything on, no environments) rather than
 * throwing — config is opt-in tuning, never a prerequisite. Environment rules
 * are validated individually; malformed ones are dropped so that a partly bad
 * config still resolves rather than throwing in `resolveEnvironment`.
 */
export function loadVortexConfig(ctx: ModuleContext): VortexConfig {
  const path = vortexConfigPath(ctx);
  if (!existsSync(path)) return DEFAULT_CONFIG;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<VortexConfig>;
    const environments = Array.isArray(raw.environments)
      ? raw.environments
          .map(parseEnvironmentRule)
          .filter((rule): rule is EnvironmentRule => rule !== null)
      : [];
    // Resolve `updates.check`, normalizing and FAILING CLOSED toward no network:
    //  - missing / a malformed `updates` shape → the default ("session", on);
    //  - an explicit "session" (any case/whitespace) stays on;
    //  - ANY other explicit value (incl. "off", "OFF", " off ", a typo, or a
    //    non-string) DISABLES the check — the only reason to set a non-default
    //    value is to turn it off, so a mistyped opt-out must not silently keep
    //    phoning home.
    const rawUpdates =
      raw.updates && typeof raw.updates === "object" && !Array.isArray(raw.updates)
        ? (raw.updates as unknown as Record<string, unknown>)
        : {};
    const rawCheck = rawUpdates.check;
    const check: UpdatesConfig["check"] =
      rawCheck === undefined
        ? "session"
        : typeof rawCheck === "string" && rawCheck.trim().toLowerCase() === "session"
          ? "session"
          : "off";
    // `vectorizeAutoDownload` fails CLOSED toward NOT downloading: absent → on
    // (the default opt-in); explicit `true` → on; ANY other explicit value
    // (false, "off", a typo, a non-boolean) → off, so a mistyped opt-out never
    // silently keeps the ~470 MB auto-download on.
    const rawAuto =
      raw.autoRecord && typeof raw.autoRecord === "object" && !Array.isArray(raw.autoRecord)
        ? (raw.autoRecord as unknown as Record<string, unknown>)
        : {};
    const vectorizeAutoDownload =
      rawAuto.vectorizeAutoDownload === undefined ? true : rawAuto.vectorizeAutoDownload === true;
    // `ttsAutoDownload` fails CLOSED toward NOT downloading, same shape as
    // `vectorizeAutoDownload`: absent → on (the default opt-in), explicit `true`
    // → on, ANY other explicit value → off, so a mistyped opt-out never silently
    // keeps the ~380 MB neural-voice auto-download on.
    const ttsAutoDownload =
      rawAuto.ttsAutoDownload === undefined ? true : rawAuto.ttsAutoDownload === true;
    // `commitFrameworkChanges` fails CLOSED toward NOT committing: absent → on
    // (the default), explicit `true` → on, ANY other explicit value (false,
    // "off", a typo, a non-boolean) → off — so a mistyped opt-out never leaves
    // the framework silently committing into the user's repo.
    const commitFrameworkChanges =
      rawAuto.commitFrameworkChanges === undefined ? true : rawAuto.commitFrameworkChanges === true;
    // `coachMetrics` fails CLOSED toward NOT recording the richer review events:
    // absent → on (the default), explicit `true` → on, ANY other explicit value
    // (false, "off", a typo, a non-boolean) → off.
    const coachMetrics = rawAuto.coachMetrics === undefined ? true : rawAuto.coachMetrics === true;
    // `handoff` fails CLOSED toward the legacy worklog-section behavior: absent →
    // on (the default), explicit `true` → on, ANY other explicit value → off.
    const handoff = rawAuto.handoff === undefined ? true : rawAuto.handoff === true;
    // `reindex` / `backfill` fail CLOSED toward NOT auto-writing: absent → on
    // (the default), explicit `true` → on, ANY other explicit value (false,
    // "off", a typo, a non-boolean) → off — so a mistyped opt-out never leaves
    // the framework auto-writing the memory index or a backfilled worklog.
    const reindex = rawAuto.reindex === undefined ? true : rawAuto.reindex === true;
    const backfill = rawAuto.backfill === undefined ? true : rawAuto.backfill === true;
    // `ontosRebuild` fails CLOSED the same way (absent → on, only explicit true → on):
    // the rebuild writes only the disposable machine-local index, never user markdown.
    const ontosRebuild = rawAuto.ontosRebuild === undefined ? true : rawAuto.ontosRebuild === true;
    // `failures` (the failure ledger) fails CLOSED toward NOT auto-writing,
    // same shape as reindex/backfill: absent → on, explicit `true` → on, ANY
    // other explicit value → off.
    const failures = rawAuto.failures === undefined ? true : rawAuto.failures === true;
    // `archiveCommit` / `archiveAtEnd` fail CLOSED toward NOT auto-writing into
    // the user's git history / NOT running work at session end: absent → on
    // (the default), explicit `true` → on, ANY other explicit value → off.
    const archiveCommit =
      rawAuto.archiveCommit === undefined ? true : rawAuto.archiveCommit === true;
    const archiveAtEnd = rawAuto.archiveAtEnd === undefined ? true : rawAuto.archiveAtEnd === true;
    // `archiveRawRetentionDays`: a finite number ≥ 0 is honored (floored; 0 =
    // sweep off). Anything else falls back to the default — EXCEPT explicit
    // `false`, which reads as "don't delete" and maps to 0, because the risky
    // side of this option is deletion, so an opt-out spelled as a boolean must
    // not silently fall back to the deleting default.
    // `archiveTickMinutes`: opt-in streaming — fails CLOSED toward OFF. Only a
    // finite number > 0 enables it (floored); 0, negatives, booleans, typos,
    // and absence all read as disabled.
    const rawTick = rawAuto.archiveTickMinutes;
    const archiveTickMinutes =
      typeof rawTick === "number" && Number.isFinite(rawTick) && rawTick > 0
        ? Math.floor(rawTick)
        : 0;
    const rawRetention = rawAuto.archiveRawRetentionDays;
    const archiveRawRetentionDays =
      typeof rawRetention === "number" && Number.isFinite(rawRetention) && rawRetention >= 0
        ? Math.floor(rawRetention)
        : rawRetention === false
          ? 0
          : DEFAULT_CONFIG.autoRecord.archiveRawRetentionDays;
    // `sync.autoPush` fails CLOSED toward NOT pushing (the network-visible,
    // hardest-to-undo action here): only an explicit `true` enables it.
    const rawSync =
      raw.sync && typeof raw.sync === "object" && !Array.isArray(raw.sync)
        ? (raw.sync as unknown as Record<string, unknown>)
        : {};
    const autoPush = rawSync.autoPush === true;
    // `secrets.trackInGit` fails CLOSED toward NOT tracking secrets: only an
    // explicit `true` records the opt-in.
    const rawSecrets =
      raw.secrets && typeof raw.secrets === "object" && !Array.isArray(raw.secrets)
        ? (raw.secrets as unknown as Record<string, unknown>)
        : {};
    const trackInGit = rawSecrets.trackInGit === true;
    // `handoffRetentionDays`: a positive finite number is honored (floored);
    // anything else falls back to the default, so a typo never disables pruning
    // silently or sets a nonsensical window.
    const rawDays = rawAuto.handoffRetentionDays;
    const handoffRetentionDays =
      typeof rawDays === "number" && Number.isFinite(rawDays) && rawDays > 0
        ? Math.floor(rawDays)
        : DEFAULT_CONFIG.autoRecord.handoffRetentionDays;
    return {
      autoRecord: {
        ...DEFAULT_CONFIG.autoRecord,
        ...(raw.autoRecord ?? {}),
        vectorizeAutoDownload,
        ttsAutoDownload,
        commitFrameworkChanges,
        coachMetrics,
        handoff,
        handoffRetentionDays,
        reindex,
        ontosRebuild,
        backfill,
        failures,
        archiveCommit,
        archiveAtEnd,
        archiveTickMinutes,
        archiveRawRetentionDays,
      },
      updates: { check },
      sync: { autoPush },
      secrets: { trackInGit },
      environments,
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

/**
 * Resolve the active environment label from the config rules (first match
 * wins), or null when none match. Pure — the caller injects the signals
 * (hostname, env vars, a path-existence probe) so this stays testable and
 * free of direct OS access.
 */
export function resolveEnvironment(
  config: VortexConfig,
  signals: {
    readonly hostname?: string;
    readonly env?: Record<string, string | undefined>;
    readonly pathExists?: (p: string) => boolean;
  },
): string | null {
  const host = signals.hostname?.toLowerCase();
  const env = signals.env ?? {};
  const pathExists = signals.pathExists ?? (() => false);
  for (const rule of config.environments) {
    if (rule.pathExists && pathExists(rule.pathExists)) return rule.label;
    if (rule.hostname && host && rule.hostname.toLowerCase() === host) return rule.label;
    if (rule.envVar) {
      if (typeof rule.envVar === "string") {
        if (env[rule.envVar] !== undefined) return rule.label;
      } else {
        const v = env[rule.envVar.name];
        if (v !== undefined && (rule.envVar.equals === undefined || v === rule.envVar.equals)) {
          return rule.label;
        }
      }
    }
  }
  return null;
}
