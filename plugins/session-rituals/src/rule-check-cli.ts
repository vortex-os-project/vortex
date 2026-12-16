import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { type ModuleContext } from "@vortex-os/core";
import { buildAlwaysOnBundle, CODING_KINDS, isPackName } from "./always-on-bundle.js";
import { type Proposal } from "./rule-check.js";

const limit = 256 * 1024;

// A partial draft cannot be validated. Reject a stalled pipe or oversized
// draft instead of silently checking its prefix.
async function readDraft(): Promise<string> {
  if (process.stdin.isTTY) throw new Error("missing input");
  const parts: Buffer[] = [];
  let bytes = 0;
  const timeout = setTimeout(() => process.stdin.destroy(new Error("input timeout")), 5000);
  try {
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > limit) throw new Error("too large");
      parts.push(chunk);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
  } finally {
    clearTimeout(timeout);
  }
}

function validPath(path: string) {
  const parts = path.split("/");
  if (parts[0] !== "data" || parts.some(s => !s || /^\./.test(s) || /[\\:\x00-\x1f]/.test(s))) return false;
  const name = parts.at(-1)!;
  if (!name.endsWith(".md") || name === "_INDEX.md") return false;
  if (parts[1] === "_memory") return parts.length === 3 && name !== "MEMORY.md";
  if (parts[1] === "_guides" && parts[2] === "coding" && parts.length === 5) {
    return isPackName(parts[3]!) && CODING_KINDS.some(kind => name === kind + ".md");
  }
  return parts[1] === "_guides" && parts.length === 4 && name !== "README.md" &&
    !name.startsWith("_") && !parts[2]!.startsWith("_");
}

// Preserve the spelling returned by the filesystem when the typed name is
// an alias. A case-sensitive filesystem can keep both names independently.
async function existingSpelling(ctx: ModuleContext, path: string) {
  if (!validPath(path)) throw new Error("invalid rule path");
  const parts = path.split("/");
  let parent = ctx.dataDir;
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]!;
    const entries = await readdir(parent, { withFileTypes: true }).catch(e => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    let entry = entries.find(e => e.name === part);
    if (!entry) {
      const folded = part.normalize("NFC").toLowerCase();
      const aliases = entries.filter(e => e.name.normalize("NFC").toLowerCase() === folded);
      if (!aliases.length) break;
      const id = await lstat(join(parent, part), { bigint: true }).catch(e => {
        if (e.code === "ENOENT") return undefined;
        throw e;
      });
      if (!id) break;
      for (const alias of aliases) {
        const found = await lstat(join(parent, alias.name), { bigint: true });
        if (found.dev === id.dev && found.ino === id.ino) { entry = alias; break; }
      }
      if (!entry) throw new Error("ambiguous draft path");
    }
    if (i === parts.length - 1 ? !entry.isFile() : !entry.isDirectory()) throw new Error("invalid rule target");
    parts[i] = entry.name;
    parent = join(parent, entry.name);
  }
  const canonical = parts.join("/");
  if (!validPath(canonical)) throw new Error("unlisted rule path");
  return canonical;
}

export async function checkRules(ctx: ModuleContext, proposal?: Proposal, env: NodeJS.ProcessEnv = process.env) {
  if (proposal) proposal = { ...proposal, path: await existingSpelling(ctx, proposal.path) };
  const baseline = await buildAlwaysOnBundle(ctx, env, undefined, true);
  const next = proposal ? await buildAlwaysOnBundle(ctx, env, proposal, true) : baseline;
  if (proposal && !next.audit.placement[proposal.path]) throw new Error("draft not checked");
  const { findings, placement } = next.audit;
  const displaced = Object.keys(baseline.audit.placement).filter(path => {
    const from = baseline.audit.placement[path], to = placement[path];
    if (path === proposal?.path) return false;
    if (from === "coding") return to !== "coding";
    if (from === "full") return to !== "full";
    if (from === "truncated") return to !== "full" && to !== "truncated";
    return (from === "listed" || from === "demoted") && to === "omitted";
  });
  const incomplete = [baseline, next].some(b => b.audit.findings.some(f =>
    f.reason === "unreadable" || f.reason === "incomplete-defaults"));
  const blocked = incomplete || findings.some(f => f.level === "error" && (!proposal || f.file === proposal.path));
  return {
    ...next.audit,
    role: next.role,
    characters: next.content.length,
    delta: next.content.length - baseline.content.length,
    budget: next.budget,
    displaced,
    incomplete,
    blocked,
    ...(proposal && { candidate: { path: proposal.path, placement: placement[proposal.path] } }),
  };
}

export async function runRuleCheckCli(
  args: readonly string[], ctx: ModuleContext, out: (s: string) => void, err: (s: string) => void,
): Promise<number> {
  if (args.length && (args.length !== 2 || args[0] !== "--candidate" || !validPath(args[1]!))) {
    err("Usage: vortex check-rules [--candidate data/_memory/name.md < draft.md]\n");
    return 2;
  }
  try {
    const proposal = args.length ? { path: args[1]!, content: await readDraft() } : undefined;
    const result = await checkRules(ctx, proposal);
    out(JSON.stringify(result, null, 2) + "\n");
    return result.incomplete ? 2 : result.blocked ? 1 : 0;
  } catch {
    err("Rule check incomplete. Use a readable instance and a complete UTF-8 draft of at most 256 KiB.\n");
    return 2;
  }
}
