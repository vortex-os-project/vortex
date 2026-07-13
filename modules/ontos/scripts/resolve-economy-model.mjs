#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { delimiter, join } from "node:path";
import { resolveEconomyModel } from "../dist/enrich/model-policy.js";

const MAX_JSON_BYTES = 8 * 1024 * 1024;
const POLICY_PATH = new URL("../model-policy.json", import.meta.url);

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : "";
}

function readBoundedJson(path, label) {
  if (statSync(path).size > MAX_JSON_BYTES) throw new Error(`${label} exceeds ${MAX_JSON_BYTES} bytes`);
  return JSON.parse(readFileSync(path, "utf8"));
}

function codexInvocation() {
  if (process.platform !== "win32") return { command: "codex", prefix: [] };
  for (const dir of String(process.env.PATH || "").split(delimiter).filter(Boolean)) {
    const native = join(dir, "codex.exe");
    if (existsSync(native)) return { command: realpathSync(native), prefix: [] };
    // npm's Windows shim is a .cmd file, which Node cannot spawn without a shell.
    // Invoke the installed package entry with this trusted Node executable instead.
    const npmEntry = join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
    if (existsSync(npmEntry)) return { command: process.execPath, prefix: [realpathSync(npmEntry)] };
  }
  throw new Error("Codex executable not found on PATH");
}

function liveCodexCatalog() {
  const opts = { encoding: "utf8", windowsHide: true, timeout: 15_000, maxBuffer: MAX_JSON_BYTES };
  const invocation = codexInvocation();
  const result = spawnSync(invocation.command, [...invocation.prefix, "debug", "models"], opts);
  if (result.error) throw new Error(`Codex model catalog command failed: ${result.error.message}`);
  if (result.status !== 0 || !String(result.stdout || "").trim()) {
    throw new Error("Codex model catalog command failed");
  }
  return JSON.parse(String(result.stdout));
}

function main() {
  const backend = argValue("--backend");
  if (backend !== "claude" && backend !== "codex") {
    throw new Error("usage: resolve-ontos-model --backend claude|codex [--json]");
  }
  const policy = readBoundedJson(POLICY_PATH, "model policy");
  const catalog = backend === "codex" ? liveCodexCatalog() : undefined;
  const model = resolveEconomyModel(backend, policy, catalog);
  process.stdout.write(process.argv.includes("--json")
    ? `${JSON.stringify({ backend, model, policy: "economy" })}\n`
    : `${model}\n`);
}

try {
  main();
} catch (error) {
  console.error(`[resolve-ontos-model] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
