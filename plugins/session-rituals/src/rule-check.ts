import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { parseFrontmatter, type ModuleContext } from "@vortex-os/core";
import { memoryFrontmatter, requireFrontmatter } from "@vortex-os/data-lint";

export const ROLE_NAME_RE = /^[a-z0-9-]{1,30}$/;
export function validRoles(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every(r => typeof r === "string" && ROLE_NAME_RE.test(r));
}

export interface Proposal {
  path: string;
  content: string;
}

type Placement = "full" | "truncated" | "demoted" | "role-excluded" | "listed" | "omitted" | "index-only" | "coding" | "inactive-pack";
type Level = "error" | "review" | "info";
export interface Finding {
  level: Level;
  reason: string;
  file: string;
  other?: string;
}
interface Document {
  path: string;
  body: string;
  fm: Record<string, unknown>;
  personal: boolean;
}

// No rule text, metadata values or host paths in diagnostics. Only the local
// command reports filenames. Session-start gets a bounded count.
const typeRules = [requireFrontmatter({ required: ["type"] }), memoryFrontmatter()];
const ruleKey = (d: Document) => typeof d.fm.rule_key === "string" ? d.fm.rule_key.trim() : "";
const normalized = (s: string) => s.normalize("NFC").toLowerCase().replace(/\s+/gu, " ").trim();

function prose(body: string): string {
  let fence = "";
  return body.split(/\r?\n/).filter(line => {
    const marker = line.trimStart().match(/^(?:`{3,}|~{3,})/)?.[0];
    if (fence) {
      if (marker?.startsWith(fence)) fence = "";
      return false;
    }
    if (marker) { fence = marker; return false; }
    return !/^\s*>/.test(line);
  }).join("\n");
}

// Rank matching clauses, not whole documents. A short policy in a long guide
// should not lose to a short, unrelated note. Two-character stems also catch
// inflected words in scripts such as Hangul without a language-specific model.
function termsOf(text: string): Set<string> {
  const parts = new Set<string>();
  for (const word of normalized(text).match(/[\p{L}\p{N}]{2,}/gu) ?? []) {
    if (word.length > 2 && /[^\x00-\x7f]/.test(word)) parts.add(word.slice(0, 2));
    if (!/^(the|and|for|not|never|always|when|must|should|this|that|with|from|only|its|to|of|in|on|is|it|if|or|an|as|be)$/i.test(word)) parts.add(word);
  }
  return parts;
}

function relevance(terms: Set<string>, text: string): number {
  let best = 0;
  for (const line of text.split(/\r?\n/)) {
    const words = termsOf(line);
    let common = 0;
    for (const word of words) if (terms.has(word)) common++;
    if (common >= 2) best = Math.max(best, common / Math.sqrt(8 + words.size));
  }
  return best;
}

// Index a short directive by its opening clause. Near-identical clauses
// with different endings can disagree even when neither declares a key.
function clause(body: string): string {
  if (/^\s*[#|]/.test(body) || body.length > 240) return "";
  const line = normalized(body).replace(/^(?:[-*]+|\d+[.)])\s+/, "");
  const subject = line.replace(/\b(?:always|never|must|should|do not|not)\b\s*/g, "");
  return subject.length < 10 ? "" : subject.slice(0, 14);
}

function overridden(user: Document, base: Document): boolean {
  return user.path.startsWith("data/_guides/") && !base.personal &&
    base.path.startsWith(".agent/guides/") &&
    user.fm.overrides === base.path.slice(".agent/guides/".length);
}

export class RuleAudit {
  private readonly docs = new Map<string, Document>();
  private readonly findings: Finding[] = [];
  private readonly placement = new Map<string, Placement>();

  constructor(readonly proposal?: Proposal, private readonly requireDefaults = false) {}

  // Overlay a new or edited rule in memory only. Never resolve the caller's
  // path on disk. Names from directory listings are the only read targets.
  names(names: string[], parent: string): string[] {
    if (!this.proposal?.path.startsWith(parent + "/")) return names;
    if (this.proposal.path.startsWith("data/_guides/coding/") && this.proposal.path.split("/").length === 5) return names;
    const name = this.proposal.path.slice(parent.length + 1).split("/")[0]!;
    if (!names.includes(name)) names.push(name);
    return names.sort();
  }

  async load(path: string, location: string, personal = true) {
    const content = this.proposal?.path === path ? this.proposal.content : await readFile(location, "utf8");
    const { frontmatter: fm, body } = parseFrontmatter<Record<string, unknown>>(content);
    const doc = { path, fm, body: prose(body), personal };
    this.docs.set(path, doc);
    if (personal) {
      this.placement.set(path, "index-only");
      if (path.startsWith("data/_memory/")) {
        const problems = await Promise.all(typeRules.map(r => r.check({ file: path, content })));
        if (problems.some(p => p.length > 0) ||
            typeof fm.type !== "string" || !fm.type.trim()) this.add("error", "invalid-memory-type-or-header", path);
      } else if (/^\uFEFF?---\s*\r?\n/.test(content) && Object.keys(fm).length === 0) {
        if (!/^\uFEFF?---[ \t]*\r?\n(?:[ \t]*(?:#[^\n]*)?\r?\n)*---[ \t]*(?:\r?\n|$)/.test(content)) {
          this.add("error", "invalid-guide-header", path);
        }
      }
      if (fm.roles !== undefined && !validRoles(fm.roles)) this.add("error", "invalid-roles", path);
      if (path.startsWith("data/_memory/") && fm.scope !== undefined &&
          (typeof fm.scope !== "string" || !/^(always|on-demand)$/i.test(fm.scope.trim()))) {
        this.add("error", "invalid-scope", path);
      }
      if (path.startsWith("data/_memory/") && fm.load_policy !== undefined &&
          (typeof fm.load_policy !== "string" || !/^(action-trigger|topic)$/i.test(fm.load_policy.trim()))) {
        this.add("error", "invalid-load-policy", path);
      }
      if (fm.overrides !== undefined && (typeof fm.overrides !== "string" || !fm.overrides.trim())) {
        this.add("error", "invalid-override", path);
      }
      if (!body.trim()) this.add("error", "empty-body", path);
      if (fm.description !== undefined && (typeof fm.description !== "string" || !fm.description.trim())) {
        this.add("error", "invalid-description", path);
      }
      if (fm.when !== undefined && (typeof fm.when !== "string" || !fm.when.trim())) {
        this.add("error", "invalid-when", path);
      }
      if (fm.rule_key !== undefined || fm.rule_value !== undefined) {
        if (!ruleKey(doc) || typeof fm.rule_value !== "string" || !fm.rule_value.trim()) {
          this.add("error", "invalid-rule-key-or-value", path);
        }
      }
    }
    return { frontmatter: fm, body };
  }

  mark(path: string, placement: Placement) {
    this.placement.set(path, placement);
  }

  add(level: Level, reason: string, file: string, other?: string) {
    this.findings.push({ level, reason, file, ...(other ? { other } : {}) });
  }

  private async defaults(ctx: ModuleContext) {
    const guideRoot = ".agent/guides";
    const walk = async (path: string, dir: string) => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
        const file = path + "/" + entry.name;
        const absolute = join(dir, entry.name);
        if (entry.isDirectory()) await walk(file, absolute);
        else if (entry.isFile() && entry.name.endsWith(".md")) await this.load(file, absolute, false);
      }
    };
    for (const [file, read] of [
      ["AI-RULES.md", () => this.load("AI-RULES.md", join(ctx.repoRoot, "AI-RULES.md"), false)],
      [guideRoot, () => walk(guideRoot, join(ctx.agentDir, "guides"))],
    ] as const) {
      try { await read(); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT" || this.requireDefaults) this.add("review", "incomplete-defaults", file);
      }
    }
  }
  async finish(ctx: ModuleContext) {
    const personal = [...this.docs.values()];
    if (personal.length || this.requireDefaults) await this.defaults(ctx);
    const bodies = new Map<string, Document[]>();
    const keys = new Map<string, Document[]>();
    const clauses = new Map<string, Map<Document, Set<string>>>();
    const focus = this.proposal && this.docs.get(this.proposal.path);
    const all = [...this.docs.values()];
    // Compare the draft last, including when replacing a file early in sort order.
    const ordered = [...all.filter(d => !d.personal), ...personal.filter(d => d !== focus)];
    if (focus) ordered.push(focus);
    const related: { file: string; score: number }[] = [];
    const terms = focus && termsOf(focus.body);
    for (const doc of ordered) {
      const { path, body, fm } = doc;
      const key = ruleKey(doc);
      const value = typeof fm.rule_value === "string" ? fm.rule_value.trim() : "";
      const digest = createHash("sha256").update(body.trim()).digest("hex");
      const copies = bodies.get(digest) ?? [];
      const same = copies.find(other => !overridden(doc, other));
      const prior = keys.get(key) ?? [];
      const compared = new Set<string>();
      for (const line of body.split("\n")) {
        const start = clause(line);
        if (!start) continue;
        const previous = clauses.get(start) ?? new Map<Document, Set<string>>();
        const text = normalized(line);
        if (doc.personal && (body.length <= 240 || /\b(?:always|never|must|should|do not)\b/i.test(line))) {
          for (const [other, lines] of previous) {
            if (other === doc || other === same || overridden(doc, other) || compared.has(other.path)) continue;
            if (lines.size === 1 && lines.has(text)) continue;
            this.add("review", "compare-clause", path, other.path);
            compared.add(other.path);
          }
        }
        const lines = previous.get(doc) ?? new Set<string>();
        previous.set(doc, lines.add(text));
        clauses.set(start, previous);
      }
      if (doc.personal) {
        if (same && body.trim() && !overridden(doc, same)) this.add("review", "same-body", path, same.path);
        for (const other of prior) {
          if (value && !overridden(doc, other)) {
            this.add("review", value === String(other.fm.rule_value).trim() ? "same-setting" : "different-setting", path, other.path);
          }
        }
        if (path.startsWith("data/_guides/") && typeof fm.overrides === "string" && fm.overrides) {
          if (!this.docs.has(".agent/guides/" + fm.overrides)) this.add("review", "unknown-override", path);
          if (this.placement.get(path) === "omitted") this.add("review", "override-not-listed", path);
        }
        // Bare wiki links may refer to project notes. Only diagnose explicitly
        // rule-scoped links here. The full vault link check belongs to doctor.
        for (const m of body.matchAll(/\[\[((?:data\/)?_(?:memory|guides)\/[^\]|#\n]+)/g)) {
          const target = m[1]!.replace(/^data\//, "").replace(/\.md$/, "");
          if (!this.docs.has("data/" + target + ".md")) {
            this.add("review", "unresolved-rule-link", path);
            break;
          }
        }
      }
      if (body.trim()) bodies.set(digest, [...copies, doc]);
      if (key && value) {
        prior.push(doc);
        keys.set(key, prior);
      }
      if (focus && terms?.size && doc !== focus && !overridden(focus, doc)) {
        const score = relevance(terms, body);
        if (score) related.push({ file: path, score });
      }
    }
    if (focus) {
      for (const item of related.sort((a,b) => b.score - a.score).slice(0, 8)) {
        this.add("review", "compare-meaning", focus.path, item.file);
      }
    }
    return {
      framework: all.length - personal.length,
      personal: personal.length,
      findings: this.findings,
      placement: Object.fromEntries(this.placement),
    };
  }
}
