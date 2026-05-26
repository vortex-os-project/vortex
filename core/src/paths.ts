import { resolve, join } from "node:path";
import type { ModuleContext } from "./types.js";

/**
 * Build a `ModuleContext` for the given VortEX repository root. The root is
 * resolved to an absolute path; standard subdirectories are derived by
 * convention and are not guaranteed to exist on disk.
 */
export function makeContext(repoRoot: string): ModuleContext {
  const root = resolve(repoRoot);
  return {
    repoRoot: root,
    agentDir: join(root, ".agent"),
    dataDir: join(root, "data"),
    modulesDir: join(root, "modules"),
    pluginsDir: join(root, "plugins"),
  };
}

/**
 * Resolve the directory of a named module within the repository.
 */
export function moduleDir(ctx: ModuleContext, moduleName: string): string {
  return join(ctx.modulesDir, moduleName);
}
