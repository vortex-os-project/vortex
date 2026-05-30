#!/usr/bin/env node
// `vortex` — the CLI shipped by @vortex-os/base.
//
// `npm i @vortex-os/base` puts this on the instance's path (node_modules/.bin),
// so `npx vortex init` / `npx vortex session-start` / `npx vortex --list` work
// without any monorepo checkout. It is a thin wrapper over the canonical
// dispatch (`runVortexCli`), which is bundled into base from
// `@vortex-os/session-rituals` — exactly one source of truth for the CLI logic.
//
// The dispatch lazily probes the optional `@vortex-os/memory-extended` add-on:
// when it is installed alongside base, `/recall` lights up; on a lean base-only
// install the probe is caught and the CLI runs with every other command.

import { sessionRituals } from "../dist/index.js";

const code = await sessionRituals.runVortexCli(process.argv.slice(2));
process.exitCode = code;
