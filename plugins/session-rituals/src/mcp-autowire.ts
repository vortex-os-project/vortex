// MCP add-on auto-wiring (stage 2) — wire an installed add-on's declared MCP server into the
// instance `.mcp.json` automatically, ONCE, on `vortex update`.
//
// The contract (so base never needs to KNOW its add-ons): an add-on declares its server in its
// own package.json under `vortex.mcpServers` — the shape an MCP host's `.mcp.json` uses:
//   "vortex": { "mcpServers": { "vortex-computer-use": { "command": "node", "args": ["node_modules/@vortex-os/computer-use/scripts/mcp-stdio.mjs"] } } }
// base reads that from every installed `@vortex-os/*` add-on and merges into the instance
// `.mcp.json`. base hardcodes NOTHING about any add-on.
//
// Because what gets wired is EXECUTED by the agent host, the wiring is deliberately NARROW — an
// add-on may only auto-wire "run MY OWN script with node":
//   - `command` MUST be exactly `node` (no arbitrary executables — a compromised package can't
//     wire `curl|sh`; installing the package already trusts its postinstall, but auto-wiring must
//     not WIDEN that into a persistent host-executed command);
//   - `args[0]` MUST be a relative path UNDER `node_modules/@vortex-os/<declaring-addon>/` (the
//     add-on can only point at its own shipped scripts), no `..` segment, not absolute;
//   - no other arg may be absolute or contain a `..` segment; `env` is dropped (never wired).
// Anything outside this shape is REFUSED (reported as skippedUnsafe) — the user can still register
// it by hand. This keeps "install + update wires it" safe by construction.
//
// Other safety rules:
//  - ONE-SHOT, like the statusline offer: a key is wired at most once (state file
//    `data/.vortex/mcp-autowire.json`). User removal is a deliberate opt-out, never refilled.
//  - ADD-ONLY: a key already present in `.mcp.json` is left exactly as-is (never clobbered).
//  - RESERVED-NAME GUARD: keys whose `trim().toLowerCase()` is host-reserved (`computer-use`) are
//    refused; keys must match a strict charset and never be `__proto__`/`constructor`/`prototype`.
//  - `.mcp.json` is the USER's project config — written but NEVER auto-committed (caller reports it).
//  - A malformed/unreadable `.mcp.json` (or a non-object `mcpServers`) is REPORTED, never clobbered.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile, type ModuleContext } from "@vortex-os/core";

/** MCP server keys the agent host reserves — writing them is a silent no-load, so we refuse (normalized compare). */
export const RESERVED_MCP_KEYS: ReadonlySet<string> = new Set(["computer-use"]);
/** Object keys that would pollute a prototype if used as a server key — never accepted. */
const PROTO_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
/** A legitimate MCP server key: starts alphanumeric, then alphanumerics / dot / dash / underscore. */
const KEY_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

const STATE_SCHEMA = "vortex-mcp-autowire/1";

export interface DeclaredMcpServer {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface AddonMcpDeclaration {
  readonly addon: string; // package dir name under @vortex-os (e.g. "computer-use")
  readonly key: string; // server key as declared (e.g. "vortex-computer-use")
  readonly entry: DeclaredMcpServer;
}

/** A `.mcp.json`-shaped config (only the part we touch). */
export type McpConfig = { mcpServers?: Record<string, DeclaredMcpServer>; [k: string]: unknown };

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Basic shape check for a declared entry — command:string + args:string[] (env optional string map). */
function validShape(v: unknown): v is DeclaredMcpServer {
  if (!isObj(v)) return false;
  if (typeof v.command !== "string") return false;
  if (!Array.isArray(v.args) || !v.args.every((a) => typeof a === "string")) return false;
  if (v.env !== undefined && (!isObj(v.env) || !Object.values(v.env).every((x) => typeof x === "string"))) return false;
  return true;
}

/** A server KEY we are willing to write: strict charset, not a prototype name, not host-reserved. */
export function isSafeServerKey(key: string): boolean {
  return typeof key === "string" && KEY_RE.test(key) && !PROTO_KEYS.has(key) && !RESERVED_MCP_KEYS.has(key.trim().toLowerCase());
}

function hasUnsafeSegment(p: string): boolean {
  const n = p.replace(/\\/g, "/");
  if (n.startsWith("/") || /^[a-zA-Z]:/.test(n)) return true; // absolute (posix or windows drive)
  return n.split("/").some((seg) => seg === "..");
}

/**
 * Constrain a declared entry to the safe shape: `node <relative script under the DECLARING add-on's
 * own dir>`, no `..`/absolute args, env dropped. Returns the narrowed entry, or null to REFUSE.
 */
export function sanitizeAddonEntry(addon: string, entry: DeclaredMcpServer): DeclaredMcpServer | null {
  if (!validShape(entry)) return null;
  if (entry.command !== "node") return null;
  if (entry.args.length === 0) return null;
  const prefix = `node_modules/@vortex-os/${addon}/`;
  const first = entry.args[0].replace(/\\/g, "/");
  if (!first.startsWith(prefix)) return null;
  if (entry.args.some((a) => hasUnsafeSegment(a))) return null;
  return { command: "node", args: [...entry.args] }; // env deliberately dropped
}

/**
 * Read `vortex.mcpServers` declarations from every installed `@vortex-os/*` add-on (skip
 * `base`/`core`). Pure read; never throws (a bad package.json is skipped). Deterministic order.
 */
export function readAddonMcpDeclarations(repoRoot: string): AddonMcpDeclaration[] {
  const scope = join(repoRoot, "node_modules", "@vortex-os");
  let names: string[];
  try {
    names = (readdirSync(scope, { withFileTypes: true }) as import("node:fs").Dirent[])
      .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && e.name !== "base" && e.name !== "core")
      .map((e) => e.name);
  } catch {
    return [];
  }
  const out: AddonMcpDeclaration[] = [];
  for (const addon of [...new Set(names)].sort()) {
    try {
      const pkg = JSON.parse(readFileSync(join(scope, addon, "package.json"), "utf8")) as { vortex?: { mcpServers?: unknown } };
      const decl = pkg?.vortex?.mcpServers;
      if (!isObj(decl)) continue;
      for (const key of Object.keys(decl).sort()) {
        const entry = (decl as Record<string, unknown>)[key];
        if (validShape(entry)) out.push({ addon, key, entry });
      }
    } catch {
      // unreadable / non-JSON package.json — skip this add-on
    }
  }
  return out;
}

export interface McpWirePlan {
  readonly config: McpConfig;
  readonly added: readonly { addon: string; key: string }[];
  /** Refused: reserved/invalid key. */
  readonly skippedReserved: readonly { addon: string; key: string }[];
  /** Refused: entry is not the safe `node <own script>` shape (possible injection). */
  readonly skippedUnsafe: readonly { addon: string; key: string }[];
  /** Key already in `.mcp.json` — left as-is. */
  readonly skippedPresent: readonly { addon: string; key: string }[];
  /** Key already wired once before (in state) — not re-added even if since removed. */
  readonly skippedAlreadyWired: readonly { addon: string; key: string }[];
  readonly newlyWiredKeys: readonly string[];
  readonly changed: boolean;
}

/**
 * PURE merge planner. Decides what to add given declarations, the existing `.mcp.json`, and the
 * keys already wired once. Does not mutate inputs. Servers map is null-prototype so a `__proto__`
 * key in either side can never pollute. The caller has already established that
 * `existing.mcpServers` (if present) is a plain object — see `wireAddonMcpServers`.
 */
export function planMcpWiring(
  declarations: readonly AddonMcpDeclaration[],
  existing: McpConfig | null,
  wiredBefore: ReadonlySet<string>,
): McpWirePlan {
  const base: McpConfig = isObj(existing) ? existing : {};
  const existingServers = isObj(base.mcpServers) ? (base.mcpServers as Record<string, DeclaredMcpServer>) : {};
  const servers: Record<string, DeclaredMcpServer> = Object.assign(Object.create(null), existingServers);
  const added: { addon: string; key: string }[] = [];
  const skippedReserved: { addon: string; key: string }[] = [];
  const skippedUnsafe: { addon: string; key: string }[] = [];
  const skippedPresent: { addon: string; key: string }[] = [];
  const skippedAlreadyWired: { addon: string; key: string }[] = [];

  for (const d of declarations) {
    const tag = { addon: d.addon, key: d.key };
    if (!isSafeServerKey(d.key)) { skippedReserved.push(tag); continue; }
    if (Object.prototype.hasOwnProperty.call(servers, d.key)) { skippedPresent.push(tag); continue; }
    if (wiredBefore.has(d.key)) { skippedAlreadyWired.push(tag); continue; }
    const safe = sanitizeAddonEntry(d.addon, d.entry);
    if (!safe) { skippedUnsafe.push(tag); continue; }
    servers[d.key] = safe;
    added.push(tag);
  }

  const changed = added.length > 0;
  // Re-materialize as a plain object for JSON output (null-proto stringifies fine, but a plain
  // object is what every reader expects); key insertion order is preserved.
  const config: McpConfig = changed ? { ...base, mcpServers: { ...servers } } : base;
  return {
    config,
    added,
    skippedReserved,
    skippedUnsafe,
    skippedPresent,
    skippedAlreadyWired,
    newlyWiredKeys: added.map((a) => a.key),
    changed,
  };
}

export function mcpAutowireStatePath(ctx: ModuleContext): string {
  return join(ctx.dataDir, ".vortex", "mcp-autowire.json");
}

function instanceMcpJsonPath(ctx: ModuleContext): string {
  return join(ctx.repoRoot, ".mcp.json");
}

interface AutowireState {
  schema: string;
  wiredKeys: string[];
}

function readWiredKeys(ctx: ModuleContext): Set<string> {
  try {
    const raw = JSON.parse(readFileSync(mcpAutowireStatePath(ctx), "utf8")) as AutowireState;
    if (raw && raw.schema === STATE_SCHEMA && Array.isArray(raw.wiredKeys)) {
      return new Set(raw.wiredKeys.filter((k) => typeof k === "string"));
    }
  } catch {
    // missing / malformed — treat as nothing wired yet
  }
  return new Set();
}

export interface WireAddonMcpResult {
  readonly status: "wired" | "nothing-to-wire" | "skipped-dry-run" | "malformed-config" | "no-addons";
  readonly path: string;
  readonly added: readonly { addon: string; key: string }[];
  readonly skippedReserved: readonly { addon: string; key: string }[];
  readonly skippedUnsafe: readonly { addon: string; key: string }[];
  readonly notes: readonly string[];
}

/**
 * Wire installed add-ons' declared MCP servers into `.mcp.json`, one-shot, add-only, narrowly
 * constrained (see header). Never throws — a malformed/unreadable `.mcp.json`, or one whose
 * `mcpServers` is not a plain object, is reported and left untouched.
 */
export async function wireAddonMcpServers(
  ctx: ModuleContext,
  options: { dryRun?: boolean } = {},
): Promise<WireAddonMcpResult> {
  const dryRun = options.dryRun ?? false;
  const path = instanceMcpJsonPath(ctx);
  const declarations = readAddonMcpDeclarations(ctx.repoRoot);
  const none = { added: [] as { addon: string; key: string }[], skippedReserved: [] as { addon: string; key: string }[], skippedUnsafe: [] as { addon: string; key: string }[] };
  if (declarations.length === 0) {
    return { status: "no-addons", path, ...none, notes: [] };
  }

  // Parse existing `.mcp.json`; on malformed/unreadable, or a non-object `mcpServers`, REPORT and
  // leave it untouched (never clobber a file the user may have hand-edited).
  let existing: McpConfig | null = null;
  if (existsSync(path)) {
    let text: string;
    try {
      text = readFileSync(path, "utf8").trim();
    } catch {
      return { status: "malformed-config", path, ...none, notes: [`${path} could not be read — left untouched.`] };
    }
    if (text) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { status: "malformed-config", path, ...none, notes: [`${path} is not valid JSON — left untouched. Fix it, then re-run \`vortex update\`.`] };
      }
      if (!isObj(parsed)) {
        return { status: "malformed-config", path, ...none, notes: [`${path} is not a JSON object — left untouched.`] };
      }
      if (parsed.mcpServers !== undefined && !isObj(parsed.mcpServers)) {
        return { status: "malformed-config", path, ...none, notes: [`${path} has a non-object "mcpServers" — left untouched. Fix it, then re-run \`vortex update\`.`] };
      }
      existing = parsed as McpConfig;
    }
  }

  const wiredBefore = readWiredKeys(ctx);
  const plan = planMcpWiring(declarations, existing, wiredBefore);

  const notes: string[] = [];
  for (const r of plan.skippedReserved) notes.push(`Add-on "${r.addon}" declares an unusable/reserved MCP key "${r.key}" — refused (a reserved or malformed key silently won't load).`);
  for (const r of plan.skippedUnsafe) notes.push(`Add-on "${r.addon}" MCP server "${r.key}" is not the safe \`node <own script>\` shape — refused (auto-wiring only runs an add-on's own bundled script). Register it by hand if you trust it.`);

  // Record in the one-shot state EVERY safe declared key that is now present in `.mcp.json` — the
  // ones we just added AND the ones already present (`skippedPresent`, which are safe keys, present
  // via a prior wire / stage-1 install / the user). Recording present keys is what makes a LATER
  // removal a permanent opt-out: without it, removing a present-but-unrecorded key would re-wire it
  // on the next update (codex r2 HIGH). State can therefore advance even when `.mcp.json` is unchanged.
  const presentSafeKeys = plan.skippedPresent.map((s) => s.key);
  const nextWired = [...new Set([...wiredBefore, ...plan.newlyWiredKeys, ...presentSafeKeys])].sort();
  const stateChanged = nextWired.length !== wiredBefore.size || nextWired.some((k) => !wiredBefore.has(k));

  if (dryRun) {
    if (plan.changed) notes.push(`Would wire ${plan.added.length} add-on MCP server(s) into ${path}: ${plan.added.map((a) => a.key).join(", ")}.`);
    return {
      status: plan.changed ? "skipped-dry-run" : "nothing-to-wire",
      path, added: plan.added, skippedReserved: plan.skippedReserved, skippedUnsafe: plan.skippedUnsafe, notes,
    };
  }

  // STATE FIRST, then config: if the state write succeeds but the config write fails, the keys are
  // marked wired (we under-wire — the user can register by hand) rather than risk re-adding a key
  // the user removed. The reverse order could lose the one-shot opt-out marker on a partial failure.
  if (stateChanged || plan.changed) await mkdir(join(ctx.dataDir, ".vortex"), { recursive: true });
  if (stateChanged) {
    await atomicWriteFile(mcpAutowireStatePath(ctx), JSON.stringify({ schema: STATE_SCHEMA, wiredKeys: nextWired } satisfies AutowireState, null, 2) + "\n");
  }
  if (!plan.changed) {
    // Nothing to add to `.mcp.json` (all declared servers already present / already wired / refused),
    // but we may have advanced the one-shot state above to lock in the opt-out for present keys.
    return { status: "nothing-to-wire", path, added: [], skippedReserved: plan.skippedReserved, skippedUnsafe: plan.skippedUnsafe, notes };
  }
  await atomicWriteFile(path, JSON.stringify(plan.config, null, 2) + "\n");

  notes.push(
    `Wired ${plan.added.length} add-on MCP server(s) into ${path}: ${plan.added.map((a) => a.key).join(", ")}. ` +
      `Restart the agent (or approve the new server when prompted) to load the tools. ` +
      `(.mcp.json is your project config — review and commit it yourself.)`,
  );
  return { status: "wired", path, added: plan.added, skippedReserved: plan.skippedReserved, skippedUnsafe: plan.skippedUnsafe, notes };
}
