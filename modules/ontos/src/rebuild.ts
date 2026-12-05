/**
 * The deterministic rebuild core (formerly inline in scripts/rebuild-ontos.mjs), factored
 * out so the extraction-sync reconcile can run rebuild + reset + replay in ONE transaction
 * (design §7.1). The script keeps its CLI behaviour byte-for-byte; it now calls this.
 *
 * Deterministic, no LLM, read-only on the user's files.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { OntosStore } from "./sqlite/store.js";
import { extractDeterministic } from "./extract/deterministic.js";
import type { RecordCategory, RelationDiagnostic } from "./extract/types.js";
import type { OntRelation } from "./types.js";
import { parseFrontmatter } from "./internal/frontmatter.js";

export interface RebuildSource {
  readonly dir: string;
  readonly category: RecordCategory;
}

// The user's document folders, matched CASE-INSENSITIVELY against what is really on disk.
// base names them in lowercase (`projects/`, `reference/`, `reports/`, `personal-records/` —
// reindex, curate and AI-RULES all use that), while this list used to join the capitalised
// spellings literally. Windows and macOS resolve either spelling, so nobody noticed; on a
// case-sensitive filesystem (Linux) an instance that followed base's own layout contributed
// ZERO documents (reproduced 2026-12-06 on ext4: lowercase 0 files, capitalised 4 files).
// Every matching entry is returned, sorted, so a Linux instance holding both `Projects/` and
// `projects/` reads both (a same-slug pair then surfaces in the preflight as a clash instead
// of merging silently). A symlinked root is kept, as the literal join used to follow it.
// When nothing matches, the lowercase base spelling is returned; the walker skips a missing
// root exactly as before.
function docRoots(dataDir: string, name: string): string[] {
  const want = name.toLowerCase();
  let names: string[] = [];
  try {
    names = readdirSync(dataDir, { withFileTypes: true })
      .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && e.name.toLowerCase() === want)
      .map((e) => e.name)
      .sort();
  } catch {
    // data dir unreadable — fall through to the default spelling
  }
  return (names.length ? names : [want]).map((n) => join(dataDir, n));
}

/** The record roots the rebuild walks, in order (objects-first is enforced separately). */
export function rebuildSources(dataDir: string): RebuildSource[] {
  const docs = (name: string, category: RecordCategory): RebuildSource[] =>
    docRoots(dataDir, name).map((dir) => ({ dir, category }));
  return [
    { dir: join(dataDir, "_failures"), category: "failure" },
    { dir: join(dataDir, "decision-log"), category: "decision" },
    { dir: join(dataDir, "_memory"), category: "memory" },
    { dir: join(dataDir, "runbooks"), category: "runbook" },
    // The user's OWN documents (0.4.0). These are NESTED trees — the walker recurses and ids are
    // root-relative, which is what makes them collectable at all (a flat scan found 0 of 223 in
    // Projects). Each category must also carry a privacy default in privacy.ts; personal records
    // and worklogs default to private, so nothing from them can reach a second vendor.
    ...docs("projects", "project"),
    ...docs("reference", "reference"),
    ...docs("reports", "report"),
    ...docs("personal-records", "personal-record"),
    // Worklogs yield NO deterministic objects (extractDeterministic's default branch) — they are
    // walked ONLY so the `ontos:` writeback block survives a rebuild. Worklog enrichment proposals
    // carry the worklog as evidence_path, so confirming one writes the block INTO the worklog;
    // without this root that confirmed relation vanished on the next rebuild (Codex review
    // 2026-10-14).
    { dir: join(dataDir, "worklog"), category: "worklog" },
    // LAST: the ontos-owned record of CONFIRMED conversation knowledge (Phase-2
    // durability). Read last so every deterministic object a confirmed relation might
    // reference already exists before its FK relation is upserted.
    { dir: join(dataDir, "ontos"), category: "ontos" },
  ];
}

// SORTED RECURSIVE listing. It used to be a flat readdir, which meant a nested source
// (Projects/, worklog/) contributed NOTHING: measured 2026-08-23, Projects had 0 files at
// its top level and 223 below it. Two properties make the recursion safe:
//   * SYMLINKS ARE NEVER FOLLOWED — withFileTypes uses lstat semantics, so a symlinked
//     file is not isFile() and a symlinked directory is not isDirectory(). Nothing outside
//     the root can be reached, and a self- or parent-pointing link cannot loop, WITHOUT a
//     realpath containment check (the check would only re-prove what we never do).
//   * IDS STAY STABLE for what already exists — the slug is the path RELATIVE to the source
//     root, so a file sitting directly in the root has a slug equal to its basename, which
//     is byte-identical to the legacy basename id. Only nested files get a path-shaped slug,
//     which is exactly what stops the 12 measured basename collisions from merging records.
// Sorted at every level so a rebuild is deterministic (same input -> same order -> same log).
export function listRecords(root: string): { path: string; slug: string }[] {
  const out: { path: string; slug: string }[] = [];
  const walk = (dir: string, relParts: string[]): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // dir absent / unreadable — skip, same as the old flat behaviour
    }
    for (const e of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        walk(abs, [...relParts, e.name]);
      } else if (e.isFile() && e.name.endsWith(".md") && e.name !== "_INDEX.md") {
        const slug = [...relParts, e.name.slice(0, -3)].join("/");
        out.push({ path: abs, slug });
      }
    }
  };
  walk(root, []);
  return out;
}

// GLOBAL PREFLIGHT — before opening the store, never mid-insert. Two different records
// resolving to one id would MERGE them silently (one object, the other's relations grafted
// on), and the merge is invisible afterwards. Path-relative slugs make a collision within a
// source root impossible by construction, so this exists to catch the case the walker can
// still produce: the SAME file reachable twice, or a category listed twice in SOURCES.
export function rebuildPreflight(sources: readonly RebuildSource[]): {
  total: number;
  clashes: { key: string; first: string; second: string }[];
} {
  const seen = new Map<string, string>(); // `${category}:${slug}` -> first path
  const clashes: { key: string; first: string; second: string }[] = [];
  for (const { dir, category } of sources) {
    for (const { path, slug } of listRecords(dir)) {
      const key = `${category}:${slug}`;
      const first = seen.get(key);
      if (first !== undefined) clashes.push({ key, first, second: path });
      else seen.set(key, path);
    }
  }
  return { total: seen.size, clashes };
}

export interface RebuildOptions {
  /**
   * Extraction-sync mode (design §8): skip the legacy confirmed-knowledge inputs — the
   * category `ontos` records and every record's `ontos:` frontmatter block — so a winning
   * reject can never be undone by a legacy file; and persist the orphan list into
   * `deterministic_orphans` for the post-promotion retry (§7 step 5b).
   */
  readonly syncMode?: boolean;
  /** File reader (the reconcile passes its input ledger so every byte read is re-verified). */
  readonly readText?: (path: string) => string | null;
  /** Directory lister (the reconcile passes its ledger so a record that appears or vanishes
   *  mid-run invalidates the attempt, §15.4). Default: {@link listRecords}. */
  readonly listRecords?: (root: string) => { path: string; slug: string }[];
  /** Clock for the wikilink-candidate stale stamp (default: now). */
  readonly nowISO?: string;
}

export interface RebuildResult {
  files: number;
  skipped: number;
  objects: number;
  relations: number;
  links: number;
  orphanList: OntRelation[];
  diagnostics: RelationDiagnostic[];
  candGeneration: number;
  candSeen: number;
  candStaled: number;
}

/**
 * Clear the trusted graph and re-derive it from the record walk. Does NOT open a
 * transaction — the caller wraps it (the script in its own, the reconcile in the big one).
 */
export function rebuildDeterministic(store: OntosStore, dataDir: string, opts: RebuildOptions = {}): RebuildResult {
  const read = opts.readText ?? ((p: string): string | null => readFileSync(p, "utf8"));
  const res: RebuildResult = {
    files: 0,
    skipped: 0,
    objects: 0,
    relations: 0,
    links: 0,
    orphanList: [],
    diagnostics: [],
    candGeneration: 0,
    candSeen: 0,
    candStaled: 0,
  };
  store.clear();
  // TWO-PASS: extract every file, upsert ALL objects, THEN all relations. A relation's
  // endpoints may live in a DIFFERENT file (cross-file `supersedes`, or a confirmed
  // relation re-derived from a source record's `ontos:` block whose target is elsewhere).
  // FKs are ON, so inserting a relation before its target object exists would abort the
  // whole rebuild — objects-first guarantees both ends are present.
  const allObjects = [];
  const allRelations: OntRelation[] = [];
  const allLinks = []; // untyped [[wikilink]] candidates (0.4.0) — persisted, no longer discarded
  for (const { dir, category } of rebuildSources(dataDir)) {
    if (opts.syncMode && category === "ontos") continue; // §8: legacy confirmed-knowledge file
    for (const { path, slug } of (opts.listRecords ?? listRecords)(dir)) {
      const text = read(path);
      if (text === null) continue; // vanished between listing and reading
      res.files++;
      const parsed = parseFrontmatter(text);
      let frontmatter = parsed.frontmatter as Record<string, unknown>;
      if (opts.syncMode && "ontos" in frontmatter) {
        // §8: the legacy `ontos:` writeback block is not an input in sync mode.
        const { ontos: _legacy, ...rest } = frontmatter;
        void _legacy;
        frontmatter = rest;
      }
      const r = extractDeterministic({ path, slug, category, frontmatter, body: parsed.body });
      if (r.objects.length === 0 && r.relations.length === 0) res.skipped++; // nothing recognizable
      allObjects.push(...r.objects);
      allRelations.push(...r.relations);
      if (r.diagnostics) res.diagnostics.push(...r.diagnostics);
      res.links += r.links.length;
      allLinks.push(...r.links);
    }
  }
  for (const o of allObjects) {
    store.upsertObject(o);
    res.objects++;
  }
  for (const r of allRelations) {
    // Resilient: a relation pointing at an endpoint with no deterministic object (e.g. a
    // confirmed relation to an LLM-only node that has no record) would FK-fail. Skip+count
    // ONLY that orphan case; rethrow anything else (the unconfirmed-llm guard, a schema/
    // programmer error) so a real bug is never silently swallowed. A SQLite FK violation uses
    // ABORT — it backs out just the failed statement and leaves the transaction usable.
    try {
      store.upsertRelation(r);
      res.relations++;
    } catch (e) {
      const code = (e as { code?: string })?.code;
      const msg = (e as Error)?.message ?? "";
      if (code === "SQLITE_CONSTRAINT_FOREIGNKEY" || /FOREIGN KEY constraint failed/i.test(msg)) {
        res.orphanList.push(r);
      } else {
        throw e;
      }
    }
  }
  if (opts.syncMode) store.replaceDeterministicOrphans(res.orphanList);
  // Untyped wikilink candidates (0.4.0). Same transaction as the graph, but a
  // DIFFERENT lifecycle: candidates are never cleared by clear() (they carry human
  // verdicts), so they are reconciled by generation instead — bump once, upsert every
  // sighting, then stamp whatever was not seen this run as stale.
  res.candGeneration = store.nextCandidateGeneration();
  for (const l of allLinks) {
    store.upsertLinkCandidate(
      {
        sourceId: l.sourceId,
        targetRef: l.targetRef,
        evidencePath: l.evidence,
        anchor: l.anchor ?? "",
        occurrences: l.occurrences ?? 1,
      },
      res.candGeneration,
    );
    res.candSeen++;
  }
  res.candStaled = store.markUnseenCandidatesStale(res.candGeneration, opts.nowISO ?? new Date().toISOString());
  return res;
}
