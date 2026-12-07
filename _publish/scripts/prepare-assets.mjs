#!/usr/bin/env node
// Copy the CLI assets that `@vortex-os/base` ships into the published package
// tree so they sit at the path the bundled code resolves them from.
//
// `vortex init` resolves `templates/` relative to the bundle file
// (`dist/index.js` → `../templates`). The canonical templates live in the
// `session-rituals` plugin; this step mirrors them into `_publish/templates/`
// at build time so `npm pack` includes them and an npm-installed instance gets
// the slash-command prompts, the neutral per-agent routers (including the
// `AGENTS.md` Codex CLI auto-loads), and the instance config template — without
// bundling them into the JS.
//
// It then writes `templates/manifest.json` — the **template index**: the
// shipped base version plus, for every template file, its path and sha256.
// This is the source of truth the update lifecycle reads to know which files
// are framework-owned and whether an instance's copy is pristine (matches the
// recorded hash) or user-edited (diverged) — see docs/STATUS.md "Update
// lifecycle". The index itself is NOT a template (the init/update copy steps
// take routers/, commands/, config/ — never this top-level file).

import { cp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)); // _publish/scripts
const publishRoot = join(here, ".."); // _publish
const repoRoot = join(publishRoot, ".."); // vortex
const src = join(repoRoot, "plugins", "session-rituals", "templates");
const dest = join(publishRoot, "templates");

await rm(dest, { recursive: true, force: true });
await cp(src, dest, { recursive: true });
process.stdout.write(`[prepare-assets] copied templates -> ${dest}\n`);

// --- template index (manifest.json) ---
const MANIFEST_NAME = "manifest.json";
// `history.json` (hashes of every earlier version of each template — see
// update-template-history.mjs) ships beside the index. Like the index it is NOT
// a template: it is copied with the folder above but never listed in the index.
const HISTORY_NAME = "history.json";

/** Walk `dir` and return `{ path, sha256 }` for every file (forward-slash paths, sorted). */
async function indexFiles(dir, rel = "") {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const relPath = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      out.push(...(await indexFiles(join(dir, e.name), relPath)));
    } else if (e.isFile() && relPath !== MANIFEST_NAME && relPath !== HISTORY_NAME) {
      const buf = await readFile(join(dir, e.name));
      // Hash CONTENT, not line-ending encoding, so the shipped index agrees with
      // the runtime guard's EOL-normalized hashing (all templates are text).
      // Keep in sync with normalizeEol() in session-rituals/src/update.ts.
      const normalized = buf.toString("utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      out.push({ path: relPath, sha256: createHash("sha256").update(normalized).digest("hex") });
    }
  }
  return out;
}

const pkg = JSON.parse(await readFile(join(publishRoot, "package.json"), "utf8"));
const files = (await indexFiles(dest)).sort((a, b) => a.path.localeCompare(b.path));
const manifest = {
  // Identifies the file + its purpose for humans reading it.
  schema: "vortex-template-index/1",
  baseVersion: pkg.version,
  // Each file's `path` is relative to `templates/`; `sha256` is the shipped
  // (source) hash. `templateId` is the path for now — stable as long as a
  // template isn't moved; a dedicated stable-id map is a documented follow-up.
  files: files.map((f) => ({ templateId: f.path, path: f.path, sha256: f.sha256 })),
};
await writeFile(join(dest, MANIFEST_NAME), JSON.stringify(manifest, null, 2) + "\n", "utf8");
process.stdout.write(
  `[prepare-assets] wrote template index ${join(dest, MANIFEST_NAME)} — ${files.length} files @ base ${pkg.version}\n`,
);

// --- status dashboard (dashboard/ → _publish/dashboard/) ---
// Ships INSIDE the package and runs from node_modules via `vortex dashboard` — it is NOT a
// template (never copied into instances, no manifest entry, not part of the update
// lifecycle; updates arrive with the package itself). Clean-copy (rm first) so a file
// deleted at the source can never linger in the published tarball.
const dashSrc = join(repoRoot, "dashboard");
const dashDest = join(publishRoot, "dashboard");
await rm(dashDest, { recursive: true, force: true });
await cp(dashSrc, dashDest, { recursive: true });
process.stdout.write(`[prepare-assets] copied dashboard -> ${dashDest}\n`);

// --- CHANGELOG.md (repo root → _publish/CHANGELOG.md) ---
// Ships inside the package so `vortex upgrade` can show "what changed since your
// version" offline, right after the install (upgrade.ts → changelogDigest).
await cp(join(repoRoot, "CHANGELOG.md"), join(publishRoot, "CHANGELOG.md"));
process.stdout.write(`[prepare-assets] copied CHANGELOG.md -> ${join(publishRoot, "CHANGELOG.md")}\n`);
