#!/usr/bin/env node
// Release gate for @vortex-os/code-map (design §8.1): every claim the package
// makes is exercised end-to-end against a REAL fixture project in a temp dir —
// grammar loads (ABI gate), full index, alias-chain caller attribution, barrel
// reexport fixpoint, self-method resolution, and the incremental
// demote/re-promote cycle for export-cardinality changes. Any drift in grammar
// versions, extraction queries or resolver semantics fails the publish here.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 5)) {
  console.error(`[verify] code-map needs Node >= 22.5 — current ${process.version}`);
  process.exit(1);
}

const pkgRoot = process.cwd();
const dist = (f) => pathToFileURL(join(pkgRoot, "dist", f)).href;

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) {
    console.log(`  ok: ${name}`);
  } else {
    failures++;
    console.error(`  FAIL: ${name}${detail ? " — " + detail : ""}`);
  }
};

// ── 1. grammar/ABI gate ──────────────────────────────────────────────────────────
console.log("[verify] grammar loads (ABI gate)");
const { allLangIds, parserFor } = await import(dist("languages.js"));
const SNIPPETS = {
  javascript: "function a(){return b(1);}",
  typescript: "export function a(x: number){ return b(x); }",
  tsx: "export const C = () => <div onClick={() => a()}/>;",
  python: "def a():\n    return b()",
  php: "<?php function a() { return b(); }",
  java: "class A { int a() { return b(1); } }",
  go: "package m\nfunc a() int { return b(1) }",
};
for (const id of allLangIds()) {
  try {
    const parser = await parserFor(id);
    const tree = parser.parse(SNIPPETS[id]);
    check(`grammar ${id}`, tree !== null && !tree.rootNode.hasError);
    tree?.delete();
  } catch (e) {
    check(`grammar ${id}`, false, String(e).slice(0, 120));
  }
}

// ── 2. fixture project ───────────────────────────────────────────────────────────
console.log("[verify] fixture project E2E");
const lab = join(tmpdir(), `code-map-verify-${Date.now()}-${Math.random().toString(36).slice(2)}`);
mkdirSync(join(lab, ".agent"), { recursive: true });
mkdirSync(join(lab, "proj", "src"), { recursive: true });
mkdirSync(join(lab, "proj", "py"), { recursive: true });
mkdirSync(join(lab, "proj", "php"), { recursive: true });
writeFileSync(join(lab, ".agent", "vortex.json"), JSON.stringify({ codeMap: { targets: [{ solution: "fixture", root: "proj" }] } }));
const W = (rel, content) => writeFileSync(join(lab, "proj", rel), content);
W("src/util.js", "export function helper(x) {\n  return x + 1;\n}\nexport function twice(x) {\n  return helper(helper(x));\n}\n");
W("src/main.js", "import { helper as h } from './util.js';\nh(1);\n");
W("src/greeter.ts", "export class Greeter {\n  greet(): string {\n    return this.prefix() + 'hi';\n  }\n  prefix(): string {\n    return '> ';\n  }\n}\n");
W("src/barrel.js", "export * from './util.js';\n");
W("src/consumer.js", "import { twice } from './barrel.js';\ntwice(3);\n");
W("src/alias.js", "export { helper as assist } from './util.js';\n");
W("src/consumer2.js", "import { assist } from './alias.js';\nassist(9);\n");
W("src/consumer3.js", "import { late } from './late.js';\nlate();\n");
W("py/lib.py", "def process(data):\n    return data * 2\n");
W("py/app.py", "from .lib import process\n\ndef run():\n    return process(41)\n");
W("php/helper.php", "<?php\nfunction do_work($x) {\n    return $x + 1;\n}\n");
W("php/index.php", "<?php\nrequire './helper.php';\ndo_work(5);\n");

const { runIndex } = await import(dist("indexer.js"));
const { openStore } = await import(dist("store.js"));

const q = async (sql, ...params) => {
  const store = await openStore(lab, { readonly: true });
  try {
    return store.db.prepare(sql).all(...params);
  } finally {
    store.close();
  }
};

try {
  const full = await runIndex(lab, { full: true });
  const fx = full.projects[0];
  check("full index parses all files", fx.files === 12 && fx.parsed === 12, JSON.stringify(fx));
  check("reexport fixpoint converged", fx.fixpointConverged);

  // alias-chain attribution: main.js `h(1)` must pin to util.js helper
  const aliasCallers = await q(
    `SELECT f.path FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE e.kind = 'call' AND e.resolution = 'resolved'
       AND e.dst_symbol_id = (SELECT s.id FROM symbols s JOIN files f2 ON f2.id = s.file_id WHERE s.name = 'helper' AND f2.path_key LIKE '%util.js')
       AND f.path_key LIKE '%main.js'`,
  );
  check("alias import call attributed (h -> helper)", aliasCallers.length === 1);

  // barrel reexport: consumer.js twice() resolves THROUGH barrel.js to util.js
  const viaBarrel = await q(
    `SELECT e.resolution_reason, (SELECT path FROM files WHERE id = e.dst_file_id) AS dst FROM edges e
     JOIN files f ON f.id = e.src_file_id
     WHERE e.dst_name = 'twice' AND e.kind = 'call' AND f.path_key LIKE '%consumer.js'`,
  );
  check(
    "barrel reexport resolved to origin file",
    viaBarrel.length === 1 && viaBarrel[0].resolution_reason === "import-binding" && /util\.js$/.test(viaBarrel[0].dst ?? ""),
    JSON.stringify(viaBarrel),
  );

  // self-method: greet -> this.prefix() resolved with reason self-method
  const selfMethod = await q(
    `SELECT e.resolution, e.resolution_reason FROM edges e WHERE e.dst_name = 'prefix' AND e.kind = 'call'`,
  );
  check(
    "self-method resolved",
    selfMethod.length === 1 && selfMethod[0].resolution === "resolved" && selfMethod[0].resolution_reason === "self-method",
    JSON.stringify(selfMethod),
  );

  // python relative import binding
  const py = await q(
    `SELECT e.resolution FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE e.dst_name = 'process' AND e.kind = 'call' AND f.path_key LIKE '%app.py'`,
  );
  check("python relative import resolved", py.length === 1 && py[0].resolution === "resolved", JSON.stringify(py));

  // ── incremental demote / re-promote cycle (B3) ────────────────────────────────
  const phpGrade = async () =>
    (await q(`SELECT e.resolution, e.resolution_reason FROM edges e JOIN files f ON f.id = e.src_file_id
              WHERE e.dst_name = 'do_work' AND e.kind = 'call' AND f.path_key LIKE '%index.php'`))[0];
  const before = await phpGrade();
  check("php call starts inferred (unique-global)", before?.resolution === "inferred", JSON.stringify(before));

  W("php/other.php", "<?php\nfunction do_work($y) {\n    return $y - 1;\n}\n");
  await runIndex(lab, {});
  const during = await phpGrade();
  check("same-name export DEMOTES existing edge", during?.resolution === "unresolved" && /^ambiguous/.test(during?.resolution_reason ?? ""), JSON.stringify(during));

  rmSync(join(lab, "proj", "php", "other.php"));
  await runIndex(lab, {});
  const after = await phpGrade();
  check("deletion RE-PROMOTES edge to inferred", after?.resolution === "inferred", JSON.stringify(after));

  // ── aliased reexport + incremental re-grade (Codex code-review blocking fix) ─
  const assistGrade = async () =>
    (await q(`SELECT e.resolution, e.resolution_reason,
                     (SELECT path FROM files WHERE id = e.dst_file_id) AS dst
              FROM edges e JOIN files f ON f.id = e.src_file_id
              WHERE e.dst_name = 'assist' AND e.kind = 'call' AND f.path_key LIKE '%consumer2.js'`))[0];
  const aliasBefore = await assistGrade();
  check(
    "aliased reexport resolves to origin (assist -> helper in util.js)",
    aliasBefore?.resolution === "resolved" && /util\.js$/.test(aliasBefore?.dst ?? ""),
    JSON.stringify(aliasBefore),
  );
  // rename the ORIGIN symbol only — the local name `assist` never appears in the
  // changed file, so only the effective-export diff can catch this re-grade
  W("src/util.js", "export function helperX(x) {\n  return x + 1;\n}\nexport function twice(x) {\n  return helperX(helperX(x));\n}\n");
  await runIndex(lab, {});
  const aliasAfter = await assistGrade();
  check(
    "origin rename DE-GRADES aliased reexport edge (ee-diff invalidation)",
    aliasAfter !== undefined && aliasAfter.resolution !== "resolved",
    JSON.stringify(aliasAfter),
  );

  // ── new-file arrival re-resolves a previously dangling import (B3.4) ─────────
  const lateGrade = async () =>
    (await q(`SELECT e.resolution FROM edges e JOIN files f ON f.id = e.src_file_id
              WHERE e.dst_name = 'late' AND e.kind = 'call' AND f.path_key LIKE '%consumer3.js'`))[0];
  const lateBefore = await lateGrade();
  check("dangling import starts unresolved", lateBefore?.resolution === "unresolved", JSON.stringify(lateBefore));
  W("src/late.js", "export function late() {\n  return 1;\n}\n");
  await runIndex(lab, {});
  const lateAfter = await lateGrade();
  check("NEW file arrival resolves the dangling import's edge", lateAfter?.resolution === "resolved", JSON.stringify(lateAfter));
} finally {
  try {
    rmSync(lab, { recursive: true, force: true });
  } catch {
    /* Windows: WAL handles may briefly linger — temp dir is self-cleaning */
  }
}

if (failures) {
  console.error(`[verify] ${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("[verify] all checks passed");
