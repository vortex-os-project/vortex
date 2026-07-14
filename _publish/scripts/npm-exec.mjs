// Shared npm runner for the release scripts — no `shell:true`+args (deprecated,
// quoting hazards). npm runs as a JS entry under process.execPath whenever one
// can be located; POSIX falls back to the shebang script with an args ARRAY
// (no shell); only a nonstandard Windows npm layout hits the quoted-string
// last resort, documented below.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** Locate npm's JS entry (npm-cli.js) so npm can run without any shell. */
export function npmCliJs() {
  const fromEnv = process.env.npm_execpath;
  if (fromEnv && /\.[cm]?js$/.test(fromEnv) && existsSync(fromEnv)) return fromEnv;
  const nodeDir = dirname(process.execPath);
  const candidates =
    process.platform === "win32"
      ? [join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js")]
      : [
          join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
          join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
        ];
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

export function runNpm(args, opts = {}) {
  const base = { encoding: "utf8", ...opts };
  const js = npmCliJs();
  if (js) return spawnSync(process.execPath, [js, ...args], base);
  if (process.platform !== "win32") {
    // npm is a shebang script — an args array with no shell is safe on POSIX.
    return spawnSync("npm", args, base);
  }
  // Last resort: nonstandard Windows npm layout (official Node installs ship
  // node_modules/npm beside node.exe, so this branch is normally unreachable).
  // npm.cmd needs a shell; every argument is defensively double-quoted. Note
  // cmd.exe %VAR% expansion cannot be fully escaped on a command line — the
  // release scripts only ever pass fixed literals and local paths here.
  const quote = (s) => `"${String(s).replace(/"/g, '""')}"`;
  return spawnSync(["npm.cmd", ...args].map(quote).join(" "), { ...base, shell: true });
}
