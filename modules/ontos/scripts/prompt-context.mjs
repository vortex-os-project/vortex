#!/usr/bin/env node
// UserPromptSubmit hook — look the user's prompt up in the ontology and hand the facts over.
//
// The graph used to be consulted only when the agent remembered to; a standing instruction
// loses against task focus (this instance's ledger says so repeatedly). The base prompt router
// already fires on every prompt but only injects DIRECTIVES ("go look"); this injects the
// ANSWER. Owner objection that prompted it (2026-08-23): "언제 온톨로지를 들여다보는지 알 수 없다".
//
// Contract: stdin = the hook payload JSON, stdout = {hookSpecificOutput:{...additionalContext}}
// when there is something to say, nothing otherwise. ALWAYS exits 0 — a lookup helper must never
// block a turn, so every failure path is silent.
import { readFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

async function main() {
  let payload = {};
  try {
    payload = JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    return;
  }
  const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
  if (!prompt.trim() || /^\s*\//.test(prompt)) return; // slash-commands aren't questions

  // The instance root: the same resolver the rebuild uses, so the hook works from any cwd.
  let dataDir;
  try {
    const ir = await import(pathToFileURL(join(HERE, "instance-root.mjs")).href);
    dataDir = ir.resolveInstanceDataDir(resolve(process.cwd(), "data"));
  } catch {
    dataDir = resolve(process.cwd(), "data");
  }
  const db = join(dataDir, "_indexes", "ontos.sqlite");
  if (!existsSync(db)) return;

  let store;
  try {
    const { OntosStore } = await import(pathToFileURL(join(HERE, "..", "dist", "sqlite", "index.js")).href);
    const { ontologyPromptContext } = await import(pathToFileURL(join(HERE, "..", "dist", "index.js")).href);
    store = OntosStore.openReadonly(db);
    const ctx = ontologyPromptContext(store, prompt);
    if (ctx) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: ctx },
      }) + "\n");
    }
  } catch {
    /* addon shape changed, db locked, anything — stay silent */
  } finally {
    try { store?.close(); } catch { /* ignore */ }
  }
}

await main();
process.exit(0);
