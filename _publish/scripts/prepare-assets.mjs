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

import { cp, rm } from "node:fs/promises";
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
