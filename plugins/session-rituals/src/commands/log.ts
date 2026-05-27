import type { Command, CommandInput } from "@vortex-os/slash-commands";
import { WorklogStore, appendSection } from "@vortex-os/worklog";

export interface WorklogAppendResult {
  readonly path: string;
  readonly date: string;
  readonly keyword: string;
  readonly sectionTitle: string;
}

/**
 * `/log <section-title>` — Append a `## <section-title>` section to today's
 * worklog entry. If no worklog exists for today, the command errors (entry
 * creation with frontmatter is left to the host so it can apply
 * project-specific conventions). The body of the new section is left empty
 * for the caller to fill in.
 *
 * This is a deliberately small command — the goal is to make "add a quick
 * note to today's worklog" a one-liner, not to replace a real editor.
 */
export const logCommand: Command<WorklogAppendResult> = {
  name: "log",
  description: "Append a `## <section-title>` section to today's worklog entry. Throws if today's worklog does not exist (run `/vortex init` once to bootstrap).",
  args: [
    {
      name: "section",
      description: "Title for the new `## ` section (rest of the input).",
      required: true,
    },
  ],
  handler: async (input: CommandInput): Promise<WorklogAppendResult> => {
    const sectionTitle = input.rest.trim();
    if (!sectionTitle) {
      throw new Error("`/log` requires a section title.");
    }

    const date = todayIso();
    const store = new WorklogStore(`${input.context.dataDir}/worklog`);
    const todayEntry = await store.get(date);
    if (!todayEntry) {
      throw new Error(
        `No worklog entry exists for ${date}. Create one first; this command only appends sections.`,
      );
    }

    await appendSection(todayEntry, sectionTitle, "");
    return {
      path: todayEntry.path,
      date: todayEntry.date,
      keyword: todayEntry.keyword,
      sectionTitle,
    };
  },
};

function todayIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
