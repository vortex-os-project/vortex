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


/**
 * The OTHER knowledge store. Two different things live in this instance and the owner asked
 * which one the hook searches (2026-08-23): the ontos graph — which BOTH dashboard views draw
 * from, so "지식 그래프" and "온톨로지 그래프" are two drawings of one store — and the recall
 * index, which holds memory bodies and 19.5k past-conversation chunks and is what /recall
 * searches. The graph knows typed relations; recall knows what was actually said. A hook that
 * covered only the first would still leave "이 작업 이어서 할거야" unanswered.
 *
 * Read here rather than in the ontos library on purpose: the library must not know about a
 * sibling addon's index. This script is the composition point, and it degrades silently when
 * memory-extended is not installed. Measured 13–16ms for the chunk scan, 0ms for the memory
 * FTS, so no index is added for it.
 */
async function recallLines(dataDir, terms) {
  const dbPath = join(dataDir, "_indexes", "memory.sqlite");
  if (!existsSync(dbPath)) return [];
  const out = [];
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      // Longest term first: the most specific one gives the least noise.
      const ordered = [...terms].sort((a, b) => b.length - a.length).slice(0, 2);
      for (const t of ordered) {
        if (out.length >= 2) break;
        if (t.length < 3) continue;
        try {
          const m = db.prepare("SELECT name, description FROM memory_fts WHERE memory_fts MATCH ? LIMIT 1").get(t);
          if (m && !out.some((l) => l.includes(m.name))) {
            out.push("· 규칙 " + m.name + " — " + String(m.description ?? "").replace(/\s+/g, " ").slice(0, 78));
          }
        } catch { /* FTS shape differs → skip */ }
        if (out.length >= 2) break;
        try {
          const c = db
            .prepare("SELECT started_at, excerpt FROM session_chunks WHERE excerpt LIKE ? ORDER BY started_at DESC LIMIT 1")
            .get("%" + t + "%");
          if (c) {
            out.push("· " + String(c.started_at).slice(0, 10) + " 대화: \"" +
              String(c.excerpt).replace(/\s+/g, " ").slice(0, 88) + "…\"");
          }
        } catch { /* table absent → skip */ }
      }
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  } catch { /* node:sqlite unavailable → skip */ }
  return out;
}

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
    // a UserPromptSubmit hook: read the instance the session started in, even after a cd
    dataDir = ir.resolveInstanceDataDir(resolve(process.cwd(), "data"), { preferProjectDir: true });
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
    const { promptTerms } = await import(pathToFileURL(join(HERE, "..", "dist", "index.js")).href);
    let recall = [];
    try { recall = await recallLines(dataDir, promptTerms(prompt)); } catch { recall = []; }
    const merged = [
      ctx,
      recall.length
        ? ["🔎 [회상 — 과거 대화·메모리에서 찾은 단서입니다. 근거가 아니라 확인할 실마리입니다.]", ...recall].join("\n")
        : null,
    ].filter(Boolean).join("\n");
    if (merged) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: merged },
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
