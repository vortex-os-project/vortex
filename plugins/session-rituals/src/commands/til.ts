import type { Command, CommandInput } from "@vortex-os/slash-commands";
import { TilStore, appendSection } from "@vortex-os/til";

export interface TilAppendResult {
  readonly path: string;
  readonly date: string;
  readonly keyword: string;
  readonly sectionTitle: string;
}

/**
 * `/til <section-title>` — Append a `## <section-title>` section to today's
 * TIL entry. If no TIL exists for today, the command errors (entry creation
 * with frontmatter is left to the host so it can apply project-specific
 * conventions). The body of the new section is left empty for the caller
 * to fill in.
 *
 * This is a deliberately small command — the goal is to make "add a quick
 * note to today's TIL" a one-liner, not to replace a real editor.
 */
export const tilCommand: Command<TilAppendResult> = {
  name: "til",
  description: "Append a section to today's TIL entry.",
  args: [
    {
      name: "section",
      description: "Title for the new `## ` section (rest of the input).",
      required: true,
    },
  ],
  handler: async (input: CommandInput): Promise<TilAppendResult> => {
    const sectionTitle = input.rest.trim();
    if (!sectionTitle) {
      throw new Error("`/til` requires a section title.");
    }

    const date = todayIso();
    const store = new TilStore(`${input.context.dataDir}/til`);
    const todayEntry = await store.get(date);
    if (!todayEntry) {
      throw new Error(
        `No TIL entry exists for ${date}. Create one first; this command only appends sections.`,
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
