#!/usr/bin/env node
// Regenerate `plugins/session-rituals/templates/history.json` — the list of
// content hashes every shipped template has ever had.
//
// Why it exists: an instance can hold a framework file with NO record of who
// put it there (the ownership manifest was lost, or the file predates it). The
// update then cannot tell "an old stock copy" from "the user's own file" and
// leaves it alone for good. With this list it can at least RECOGNIZE the first
// case ("byte-for-byte an earlier shipped version") and offer to refresh it —
// see `readTemplateHistory` in plugins/session-rituals/src/update.ts. It only
// ever informs an offer; nothing is replaced on this evidence alone.
//
// The file is committed, and this script is additive: hashes already listed are
// kept, the current content of each template is added, and — when git history
// is available — so is every earlier version git knows (following renames).
// A shallow clone therefore never shrinks the list. The session-rituals verify
// fails when a template's current hash is missing, so a template change cannot
// ship without re-running this:
//
//   node _publish/scripts/update-template-history.mjs
//
// Hashes are EOL-normalized sha256, the same as the template index
// (prepare-assets.mjs) and the runtime (normalizeEol in update.ts).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)); // _publish/scripts
const repoRoot = join(here, "..", ".."); // vortex
const TEMPLATES_REL = "plugins/session-rituals/templates";
const templatesDir = join(repoRoot, ...TEMPLATES_REL.split("/"));
const HISTORY_NAME = "history.json";
const MANIFEST_NAME = "manifest.json";
const SCHEMA = "vortex-template-history/1";

const hashOf = (buf) =>
  createHash("sha256").update(buf.toString("utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n")).digest("hex");

/** Every template file, as a forward-slashed path relative to `templates/`, sorted. */
async function templateFiles(dir, rel = "") {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const relPath = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await templateFiles(join(dir, e.name), relPath)));
    else if (e.isFile() && relPath !== HISTORY_NAME && relPath !== MANIFEST_NAME) out.push(relPath);
  }
  return out.sort();
}

function git(args) {
  const r = spawnSync("git", args, { cwd: repoRoot, encoding: "buffer", maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return r.status === 0 && !r.error ? r.stdout : null;
}

/**
 * Hashes of every version of `repoRelPath` git knows. Two passes, because one
 * git command cannot do both: this branch following renames, then every ref
 * (other branches, remotes — a rewritten history keeps old versions there) at
 * the current path. Empty without git.
 */
function gitHashes(repoRelPath) {
  const out = new Set();
  const seen = new Set();
  for (const scope of [["--follow"], ["--all"]]) {
    const log = git(["log", ...scope, "--format=%x00%H", "--name-only", "--", repoRelPath]);
    if (!log) continue;
    for (const block of log.toString("utf8").split("\0")) {
      const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const [commit, ...paths] = lines;
      if (!commit) continue;
      for (const p of paths) {
        const key = `${commit}:${p}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const blob = git(["show", key]);
        if (blob) out.add(hashOf(blob));
      }
    }
  }
  return out;
}

let existing = {};
const historyPath = join(templatesDir, HISTORY_NAME);
if (existsSync(historyPath)) {
  try {
    const parsed = JSON.parse(await readFile(historyPath, "utf8"));
    if (parsed && parsed.schema === SCHEMA && parsed.files && typeof parsed.files === "object") existing = parsed.files;
  } catch {
    // unreadable — rebuilt from the templates and git
  }
}

const files = {};
let total = 0;
for (const rel of await templateFiles(templatesDir)) {
  // The settings file is the user's own: it is never offered for adoption, so
  // recognizing an old copy of it would serve nothing.
  if (rel.startsWith("config/")) continue;
  const hashes = new Set(Array.isArray(existing[rel]) ? existing[rel].filter((h) => typeof h === "string") : []);
  hashes.add(hashOf(await readFile(join(templatesDir, ...rel.split("/")))));
  for (const h of gitHashes(`${TEMPLATES_REL}/${rel}`)) hashes.add(h);
  files[rel] = [...hashes].sort();
  total += hashes.size;
}

await writeFile(historyPath, JSON.stringify({ schema: SCHEMA, files }, null, 2) + "\n", "utf8");
process.stdout.write(
  `[template-history] wrote ${historyPath} — ${Object.keys(files).length} template(s), ${total} hash(es)\n`,
);
