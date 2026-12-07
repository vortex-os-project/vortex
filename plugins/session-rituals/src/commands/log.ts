import type { Command, CommandInput } from "@vortex-os/slash-commands";
import { WorklogStore, appendSection } from "@vortex-os/worklog";
import { ensureWorklogEntry } from "../worklog-write.js";

export interface WorklogAppendResult {
  readonly path: string;
  readonly date: string;
  readonly keyword: string;
  readonly sectionTitle: string;
  /** True when this call had to create today's worklog file first. */
  readonly createdEntry: boolean;
  /**
   * Characters of section BODY actually written. Always reported — including the
   * `0` of a title-only call — so a caller that meant to record content can SEE
   * that none landed instead of trusting a bare success. This is the guard
   * against the silent-loss failure this command had: on Windows a multi-line
   * argument is truncated before node ever runs (see `bodySource`), and the old
   * result shape gave no way to notice.
   */
  readonly bodyChars: number;
  /** Where the body came from: piped stdin, split off the title, or none. */
  readonly bodySource: "stdin" | "title-remainder" | "none";
}

/**
 * Strip one layer of wrapping quotes a shell/dispatch round-trip may have added.
 *
 * The CLI reassembles argv into a command string via `argvToSlash`, which quotes
 * any whitespace-containing token, while `runSlash` splits on whitespace and is
 * NOT quote-aware — so the quotes used to survive into the heading and produce
 * `## "My title"`. Only a matched outer pair is removed.
 */
function unquote(s: string): string {
  if (s.length < 2) return s;
  const first = s[0];
  const last = s[s.length - 1];
  if ((first === '"' || first === "'") && last === first) return s.slice(1, -1);
  return s;
}

/**
 * Normalize a section title: drop wrapping quotes and any leading markdown
 * heading marker. `appendSection` adds its own `## `, so a title that already
 * carried one produced the doubled `## ## …` heading seen in the wild.
 */
function normalizeTitle(s: string): string {
  return unquote(s.trim()).replace(/^#{1,6}\s+/u, "").trim();
}

/**
 * `/log <section-title>` — Append a `## <section-title>` section to today's
 * worklog entry, creating the entry first when none exists yet (via
 * `ensureWorklogEntry`, the same create primitive the auto-worklog paths use —
 * so the documented "creates it if needed" contract holds on a fresh day).
 *
 * The section BODY is optional and comes from one of two places:
 *   1. piped stdin  — `cat note.md | vortex log "My title"`
 *   2. the remainder of a multi-line title — first line is the heading, the rest
 *      becomes the body
 *
 * Prefer (1). Passing multi-line content as an ARGUMENT is not reliable on
 * Windows: `vortex`/`npx` resolve to a `.cmd` batch wrapper and cmd.exe's `%*`
 * forwarding truncates the argument at its first newline — silently, before node
 * starts, so nothing downstream can recover or even detect it. That is exactly
 * how a full worklog section was once reduced to its heading. Piping bypasses
 * argv entirely and is safe everywhere; `bodyChars` in the result lets a caller
 * confirm what actually landed.
 *
 * Still a deliberately small command — "add a note to today's worklog" in one
 * step, not a replacement for editing the file directly.
 */
export const logCommand: Command<WorklogAppendResult> = {
  name: "log",
  description:
    "Append a `## <section-title>` section to today's worklog entry (creates the entry first if none exists yet today). " +
    "Optional body: pipe it in on stdin (safe on every platform) or put it after a newline in the title.",
  args: [
    {
      name: "section",
      description: "Title for the new `## ` section (rest of the input).",
      required: true,
    },
  ],
  handler: async (input: CommandInput): Promise<WorklogAppendResult> => {
    const raw = input.rest.trim();
    if (!raw) {
      throw new Error("`npx vortex log` requires a section title.");
    }
    // A help flag (or any bare `-…`/`--…` token) is NOT a section title — earlier
    // it was taken literally and created a junk `## --help` entry. Reject it with
    // usage and write NOTHING, so `vortex log --help` behaves like a help request
    // instead of silently polluting today's worklog.
    // Split a multi-line input: first line is the heading, the remainder is body.
    // Without this, a pasted section became one absurd heading with its content
    // inlined (or, on Windows, was truncated to the heading and lost outright).
    const firstBreak = raw.search(/\r?\n/u);
    const titleRaw = firstBreak === -1 ? raw : raw.slice(0, firstBreak);
    const titleRemainder = firstBreak === -1 ? "" : raw.slice(firstBreak).trim();

    const sectionTitle = normalizeTitle(titleRaw);
    if (!sectionTitle) {
      throw new Error("`npx vortex log` requires a section title.");
    }
    // A help flag (or any bare `-…`/`--…` token) is NOT a section title — earlier
    // it was taken literally and created a junk `## --help` entry. Reject it with
    // usage and write NOTHING, so `vortex log --help` behaves like a help request
    // instead of silently polluting today's worklog.
    if (/^(--help|-h|-\?|help)$/i.test(sectionTitle) || /^-{1,2}[^\s]*$/.test(sectionTitle)) {
      throw new Error(
        "Usage: vortex log <section-title> — appends a `## <section-title>` section to today's " +
          "worklog (creating today's entry if needed). A flag like `--help` is not a section title, " +
          "so nothing was written. Pipe a body in on stdin to fill the section.",
      );
    }

    // stdin wins over the title remainder: it is the lossless channel, so when a
    // caller supplies both they meant the piped payload to be the content.
    const piped = input.stdin?.trim() ?? "";
    const body = piped || titleRemainder;
    const bodySource: WorklogAppendResult["bodySource"] = piped
      ? "stdin"
      : titleRemainder
        ? "title-remainder"
        : "none";

    // When this has to CREATE today's worklog, name it after the section topic — so a
    // new day's file is `…_HHMM-<topic>.md`, never the generic `…-worklog.md` (which
    // broke the naming convention; recurred 2026-06). The keyword is ignored when an
    // entry already exists for the day. ensureWorklogEntry slugifies + guards it.
    const ensured = await ensureWorklogEntry(input.context, { keyword: sectionTitle });
    // Re-read through the store for the full WorklogEntry shape appendSection
    // takes (frontmatter + body) — ensureWorklogEntry returns only the pointer.
    const store = new WorklogStore(`${input.context.dataDir}/worklog`);
    const todayEntry = await store.get(ensured.date);
    if (!todayEntry) {
      // ensureWorklogEntry just wrote it — only a racing delete gets here.
      throw new Error(`Could not read back today's worklog at ${ensured.path}.`);
    }

    await appendSection(todayEntry, sectionTitle, body);
    return {
      path: todayEntry.path,
      date: todayEntry.date,
      keyword: todayEntry.keyword,
      sectionTitle,
      createdEntry: ensured.created,
      bodyChars: body.length,
      bodySource,
    };
  },
};
