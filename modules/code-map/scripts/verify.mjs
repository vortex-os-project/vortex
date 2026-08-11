#!/usr/bin/env node
// Release gate for @vortex-os/code-map (design §8.1): every claim the package
// makes is exercised end-to-end against a REAL fixture project in a temp dir —
// grammar loads (ABI gate), full index, alias-chain caller attribution, barrel
// reexport fixpoint, self-method resolution, and the incremental
// demote/re-promote cycle for export-cardinality changes. Any drift in grammar
// versions, extraction queries or resolver semantics fails the publish here.

import { mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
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
mkdirSync(join(lab, "proj2", "src"), { recursive: true });
mkdirSync(join(lab, "proj", "src", "lib"), { recursive: true });
mkdirSync(join(lab, "proj", "pkg"), { recursive: true });
mkdirSync(join(lab, "proj", "php", "lib"), { recursive: true });
writeFileSync(
  join(lab, ".agent", "vortex.json"),
  JSON.stringify({ codeMap: { targets: [{ solution: "fixture", root: "proj" }, { solution: "fixture2", root: "proj2" }] } }),
);
const W = (rel, content) => writeFileSync(join(lab, "proj", rel), content);
const W2 = (rel, content) => writeFileSync(join(lab, "proj2", rel), content);
// method receiver-count project isolation (Codex P0 round-1 #5): the SAME
// unresolved receiver method name exists once per project — the METHOD note on
// fixture's Widget.frob must count only fixture's site, never fixture2's.
W("src/widget.ts", "export class Widget {\n  frob(): void {\n    return;\n  }\n}\n");
W("src/thingmod.js", "export const thing = {};\n");
W("src/widgetuser.js", "import { thing } from './thingmod.js';\nthing.frob();\n");
W2("src/other-thing.js", "export const gadget = {};\n");
W2("src/other-user.js", "import { gadget } from './other-thing.js';\ngadget.frob();\n");
// P1a declared-type receiver fixtures — one per language/typing form
W("src/engine.js", "export class Engine {\n  start() {\n    return 1;\n  }\n}\n");
W(
  "src/euser.js",
  "import { Engine } from './engine.js';\n" + //           L1
    "const e = new Engine();\n" + //                        L2 module-level new binding
    "e.start();\n" + //                                     L3 -> receiver-typed
    "const g = getEngine();\n" + //                         L4 not a class
    "g.start();\n" + //                                     L5 -> falls through untyped
    "e.stop();\n" + //                                      L6 -> typed-method-not-found
    "let r = new Engine();\n" + //                          L7 inferred…
    "r = getEngine();\n" + //                               L8 …then REASSIGNED — poisoned
    "r.start();\n" + //                                     L9 -> must NOT be receiver-typed
    "export function sh(Engine) {\n" + //                   L10 param SHADOWS the class
    "  const s = new Engine();\n" + //                      L11 constructs the param
    "  return s.start();\n" + //                            L12 -> must NOT be receiver-typed
    "}\n",
);
W(
  "src/euser2.ts",
  "import { Engine } from './engine.js';\n" +
    "export function boot(e: Engine) {\n  return e.start();\n}\n" + // param annotation
    "export class Holder {\n  private eng: Engine;\n  constructor(eng: Engine) {\n    this.eng = eng;\n  }\n  go() {\n    return this.eng.start();\n  }\n}\n" + // typed field via this.eng
    "export class ReadonlyHolder {\n  constructor(readonly eng2: Engine) {}\n  go2() {\n    return this.eng2.start();\n  }\n}\n" + // readonly parameter property
    "export class Box<Engine> {\n  constructor(readonly value: Engine) {}\n  run() {\n    return this.value.start();\n  }\n}\n" + // CLASS type param shadows the class
    "export class Multi {\n  eng3 = new Engine();\n  reset() {\n    this.eng3 = getSomething();\n  }\n  use() {\n    return this.eng3.start();\n  }\n}\n" + // second write in ANOTHER method kills the inference
    "export class ArrowKill {\n  eng4 = new Engine();\n  m() {\n    const f = () => {\n      this.eng4 = getX();\n    };\n    return f;\n  }\n  use4() {\n    return this.eng4.start();\n  }\n}\n", // a write inside an ARROW inherits the method's `this` — counts
);
W("py/engine.py", "class Engine:\n    def start(self):\n        return 1\n");
W(
  "py/euser.py",
  "from .engine import Engine\n\ndef run():\n    e = Engine()\n    return e.start()\n\ndef run2(e2: Engine):\n    return e2.start()\n\ndef run3():\n    z = Engine()\n    z = object()\n    return z.start()\n\ndef run4(e3: Engine):\n    e3 = object()\n    return e3.start()\n\ng1 = Engine()\n\ndef wg():\n    global g1\n    g1 = object()\n\ng1.start()\n",
);
// ── P1b fixtures: package/absolute import resolution ─────────────────────────────
W("tsconfig.json", JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["src/lib/*"] } } }));
W("composer.json", JSON.stringify({ autoload: { "psr-4": { "Fix\\": "php/lib/" } } }));
W("src/lib/al.ts", "export class AL {\n  spin(): number {\n    return 1;\n  }\n}\n");
W("src/aluser.ts", "import { AL } from '@lib/al';\nexport function useAl(a: AL) {\n  return a.spin();\n}\n"); // tsconfig paths alias
W("src/burl.ts", "import { AL } from 'src/lib/al';\nexport function useB(b: AL) {\n  return b.spin();\n}\n"); // baseUrl bare specifier
W("pkg/__init__.py", "");
W("pkg/mod.py", "class PM:\n    def whirl(self):\n        return 1\n");
W("py/absuser.py", "from pkg.mod import PM\n\ndef use(p: PM):\n    return p.whirl()\n"); // python ABSOLUTE import from the project root
W("php/lib/Widget.php", "<?php\nnamespace Fix;\nclass Widget {\n    public function spin() {\n        return 1;\n    }\n}\n");
W("php/psruser.php", "<?php\nuse Fix\\Widget;\nfunction useW(Widget $w) {\n    return $w->spin();\n}\n"); // PSR-4 namespace use
mkdirSync(join(lab, "proj", "sub"), { recursive: true });
W("sub/tsconfig.json", JSON.stringify({ extends: "../tsconfig.json" }));
W("sub/subuser.ts", "import { AL } from '@lib/al';\nexport function useSub(s: AL) {\n  return s.spin();\n}\n"); // inherited paths must resolve against the ORIGINATING config's dir
// round-2 regression file: module-level rebinding + block-nested reassignment
W(
  "src/euser3.js",
  "class Local {\n  hit() {\n    return 1;\n  }\n}\n" + //          L1-5
    "let m = new Local();\n" + //                                  L6
    "{\n  const inner = 1;\n  m = whatever();\n}\n" + //           L7-10 write inside a BLOCK
    "m.hit();\n" + //                                              L11 -> must NOT be typed
    "class Re {\n  go() {\n    return 1;\n  }\n}\n" + //           L12-16
    "Re = other();\n" + //                                         L17 class name REBOUND
    "const rr = new Re();\n" + //                                  L18
    "rr.go();\n", //                                               L19 -> must NOT be typed
);
W(
  "php/engine.php",
  "<?php\nclass PhpEngine {\n    public function start() {\n        return 1;\n    }\n    public static function create() {\n        return new PhpEngine();\n    }\n}\n" +
    "class PhpHolder {\n    private PhpEngine $eng;\n    public function __construct(private PhpEngine $eng3) {\n        $this->eng = new PhpEngine();\n    }\n    public function go() {\n        return $this->eng->start();\n    }\n    public function go2() {\n        return $this->eng3->start();\n    }\n}\n" +
    "function phpBoot(PhpEngine $e) {\n    $h = fn($e) => $e->start();\n    return $e->start();\n}\n" + // arrow param SHADOWS the typed $e even in a transparent frame

    "function phpRun() {\n    $x = new PhpEngine();\n    $x->start();\n    PhpEngine::create();\n    $f = function ($e) {\n        return $e->start();\n    };\n}\n" + // closure param SHADOWS phpBoot's typed $e — must stay untyped
    "function phpCase(phpengine $p) {\n    return $p->START();\n}\n", // PHP names are case-insensitive
);
W("src/util.js", "// Adds one to the given number.\nexport function helper(x) {\n  return x + 1;\n}\nexport function twice(x) {\n  return helper(helper(x));\n}\n");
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
// v3 scope/classification fixtures
W(
  "src/scopes.js",
  "import { join } from 'node:path';\n" +
    "export function calc(alpha) {\n" +
    "  const beta = alpha + 1;\n" +
    "  console.log(JSON.stringify(beta));\n" +
    "  return join('a', String(beta));\n" +
    "}\n" +
    "export function run(cb) {\n" +
    "  return cb();\n" +
    "}\n",
);
W(
  "py/scopes.py",
  "def tally(items):\n" +
    '    """Sums the given items."""\n' +
    "    total = 0\n" +
    "    for it in items:\n" +
    "        total += it\n" +
    "    print(total)\n" +
    "    return total\n",
);
// Codex round-1 boundary fixtures — over-suppression is silent data loss:
// block-scoped shadowing must NOT swallow the function-level import call,
// and a parameter named like a builtin must NOT classify as the platform.
W(
  "src/scopes2.js",
  "import { helper } from './util.js';\n" + //                          L1
    "export function g() {\n" + //                                      L2
    "  helper(1);\n" + //                                               L3
    "  { const helper = 0; void helper; }\n" + //                       L4
    "  return helper(2);\n" + //                                        L5
    "}\n" +
    "export function h(console) {\n" + //                               L7
    "  console.log('shadowed');\n" + //                                 L8
    "}\n" +
    "export function k() {\n" + //                                      L10 strict block fn decl
    "  helper(3);\n" + //                                               L11
    "  { function helper() {} }\n" + //                                 L12
    "  return helper(4);\n" + //                                        L13
    "}\n" +
    "const console2 = { log() { return 1; } };\n" + //                  L15 module-local receiver
    "export function m() {\n" + //                                      L16
    "  console2.log('module-local');\n" + //                            L17
    "}\n",
);
// a RELATIVE receiver import that does not resolve must stay BROKEN, not needs-type
W("src/consumer4.js", "import * as api from './missing2.js';\napi.run();\n");
// TS ESM idiom: import path names the COMPILED .js while the source is .ts
W("src/tsuser.ts", "import { Greeter } from './greeter.js';\nexport function make(): Greeter {\n  return new Greeter();\n}\n");
W(
  "py/scopes2.py",
  "from .lib import process\n" + //                                     L1
    "\n" +
    "def comp(rows):\n" + //                                            L3
    "    vals = [process for process in rows]\n" + //                   L4
    "    return process(1)\n" + //                                      L5
    "\n" +
    "def comp2():\n" + //                                               L7 leftmost iterable = enclosing scope
    "    return [process for process in process()]\n" + //              L8
    "\n" +
    "def outer():\n" + //                                               L10
    "    process = 5\n" + //                                            L11
    "    def inner():\n" + //                                           L12
    "        global process\n" + //                                     L13
    "        return process(2)\n" + //                                  L14
    "    return inner\n" + //                                           L15
    "\n" +
    "def outer2():\n" + //                                              L17 nonlocal = closure-local
    "    callback = process\n" + //                                     L18
    "    def inner2():\n" + //                                          L19
    "        nonlocal callback\n" + //                                  L20
    "        return callback(3)\n" + //                                 L21
    "    return inner2\n",
);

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
  const fx = full.projects.find((p) => p.solution === "fixture");
  check("full index parses all files", fx.files === 37 && fx.parsed === 37, JSON.stringify(fx));
  check("reexport fixpoint converged", fx.fixpointConverged);

  // ── scope BOUNDARIES (Codex round-1) — over-suppression = silent data loss ──
  // block-scoped shadowing: both function-level helper() calls must stay
  // resolved; only the block's own `void helper` reference is suppressed
  const blockShadow = await q(
    `SELECT e.resolution, e.kind FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE f.path_key LIKE '%scopes2.js' AND e.dst_name = 'helper'`,
  );
  check(
    "block shadowing (const AND strict block fn decl) does not swallow function-level import calls",
    blockShadow.length === 4 && blockShadow.every((r) => r.kind === "call" && r.resolution === "resolved"),
    JSON.stringify(blockShadow),
  );
  // a module-level binding named like a builtin is the project's, not the platform's
  const moduleRecv = await q(
    `SELECT e.resolution_reason FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE f.path_key LIKE '%scopes2.js' AND e.receiver = 'console2' AND e.kind = 'call'`,
  );
  check("module-local receiver classified receiver-unknown (not builtin)", moduleRecv.length === 1 && moduleRecv[0].resolution_reason === "receiver-unknown", JSON.stringify(moduleRecv));
  // broken RELATIVE receiver import stays in the broken bucket
  const brokenRecv = await q(
    `SELECT e.resolution_reason FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE f.path_key LIKE '%consumer4.js' AND e.dst_name = 'run' AND e.kind = 'call'`,
  );
  check("unresolved relative receiver import graded module-unresolved", brokenRecv.length === 1 && brokenRecv[0].resolution_reason === "module-unresolved", JSON.stringify(brokenRecv));
  // a parameter named `console` is NOT the platform console
  const shadowedBuiltin = await q(
    `SELECT e.resolution_reason FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE f.path_key LIKE '%scopes2.js' AND e.dst_name = 'log' AND e.receiver = 'console'`,
  );
  check("locally-bound builtin-name receiver classified receiver-local", shadowedBuiltin.length === 1 && shadowedBuiltin[0].resolution_reason === "receiver-local", JSON.stringify(shadowedBuiltin));
  // comprehension targets do not leak into the function scope
  const compLeak = await q(
    `SELECT e.resolution FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE f.path_key LIKE '%scopes2.py' AND e.dst_name = 'process' AND e.kind = 'call' AND e.src_line = 5`,
  );
  check("comprehension target does not swallow later import call", compLeak.length === 1 && compLeak[0].resolution === "resolved", JSON.stringify(compLeak));
  // PEP: the LEFTMOST iterable evaluates in the ENCLOSING scope — even when it
  // calls the very name the comprehension target shadows
  const leftmostIter = await q(
    `SELECT e.resolution FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE f.path_key LIKE '%scopes2.py' AND e.dst_name = 'process' AND e.kind = 'call' AND e.src_line = 8`,
  );
  check("leftmost comprehension iterable resolves in enclosing scope", leftmostIter.length === 1 && leftmostIter[0].resolution === "resolved", JSON.stringify(leftmostIter));
  // nonlocal is CLOSURE-local, not module-global
  const nonlocalCall = await q(
    `SELECT e.resolution_reason FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE f.path_key LIKE '%scopes2.py' AND e.dst_name = 'callback' AND e.kind = 'call' AND e.src_line = 21`,
  );
  check("nonlocal call graded local-binding (closure-local)", nonlocalCall.length === 1 && nonlocalCall[0].resolution_reason === "local-binding", JSON.stringify(nonlocalCall));
  // doc extraction: leading comment (JS) and docstring (Python) land in symbols.doc
  const docs = await q(
    `SELECT s.name, s.doc FROM symbols s JOIN files f ON f.id = s.file_id
     WHERE s.name IN ('helper','tally') AND (f.path_key LIKE '%util.js' OR f.path_key LIKE '%scopes.py')`,
  );
  const docBy = Object.fromEntries(docs.map((d) => [d.name, d.doc]));
  check(
    "leading comment + docstring extracted into symbols.doc",
    docBy.helper === "Adds one to the given number." && docBy.tally === "Sums the given items.",
    JSON.stringify(docBy),
  );

  // run history log: one JSON line per index run, OUTSIDE the sqlite (survives rebuilds)
  {
    const runsPath = join(lab, "data", "_indexes", "code-map.runs.jsonl");
    let runs = [];
    try {
      runs = (await import("node:fs")).readFileSync(runsPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch { /* missing = fail below */ }
    check(
      "index run appends to the runs log",
      runs.length >= 1 && runs[0].projects?.[0]?.solution === "fixture" && typeof runs[0].ms === "number",
      JSON.stringify(runs[0] ?? null),
    );
  }

  // TS ESM idiom: `./greeter.js` in source must resolve to greeter.ts on disk
  const tsEsm = await q(
    `SELECT e.resolution, (SELECT path FROM files WHERE id = e.dst_file_id) AS dst
     FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE f.path_key LIKE '%tsuser.ts' AND e.dst_name = 'Greeter' AND e.kind = 'call'`,
  );
  check(
    "TS .js import specifier resolves to the .ts source",
    tsEsm.length === 1 && tsEsm[0].resolution === "resolved" && /greeter\.ts$/.test(tsEsm[0].dst ?? ""),
    JSON.stringify(tsEsm),
  );
  // nested `global` bypasses an enclosing function's same-name local
  const nestedGlobal = await q(
    `SELECT e.resolution FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE f.path_key LIKE '%scopes2.py' AND e.dst_name = 'process' AND e.kind = 'call' AND e.src_line = 14`,
  );
  check("nested global reaches module scope through enclosing local", nestedGlobal.length === 1 && nestedGlobal[0].resolution === "resolved", JSON.stringify(nestedGlobal));

  // ── v3: scope-aware extraction + external/builtin classification ─────────────
  // function-local bindings (params, locals, loop vars) must produce NO
  // reference edges — they were the dominant noise source (measured 2026-08-09:
  // 26,834 of 28,491 no-candidate rows were locals like `e`, `p`, `r`).
  const localRefs = await q(
    `SELECT e.dst_name, e.kind FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE f.path_key LIKE '%scopes.js' AND e.dst_name IN ('alpha','beta')
     UNION ALL
     SELECT e.dst_name, e.kind FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE f.path_key LIKE '%scopes.py' AND e.dst_name IN ('items','total','it')`,
  );
  check("local bindings produce no edges (js+py)", localRefs.length === 0, JSON.stringify(localRefs));

  // a CALL to a local binding is kept but graded local-binding, not no-candidate
  const cbCall = await q(
    `SELECT e.resolution, e.resolution_reason FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE f.path_key LIKE '%scopes.js' AND e.dst_name = 'cb' AND e.kind = 'call'`,
  );
  check("local callback call graded local-binding", cbCall.length === 1 && cbCall[0].resolution_reason === "local-binding", JSON.stringify(cbCall));

  // console.log / JSON.stringify → receiver-builtin; join (node:path) → external-module
  const builtinRecv = await q(
    `SELECT e.dst_name, e.resolution_reason FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE f.path_key LIKE '%scopes.js' AND e.kind = 'call' AND e.receiver IN ('console','JSON')`,
  );
  check(
    "builtin receivers classified (console/JSON)",
    builtinRecv.length === 2 && builtinRecv.every((r) => r.resolution_reason === "receiver-builtin"),
    JSON.stringify(builtinRecv),
  );
  const extModule = await q(
    `SELECT e.resolution_reason FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE f.path_key LIKE '%scopes.js' AND e.kind = 'call' AND e.dst_name = 'join'`,
  );
  check("package import call classified external-module", extModule.length === 1 && extModule[0].resolution_reason === "external-module", JSON.stringify(extModule));
  const jsBuiltinCall = await q(
    `SELECT e.resolution_reason FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE f.path_key LIKE '%scopes.js' AND e.kind = 'call' AND e.dst_name = 'String'`,
  );
  check("global builtin call classified (String)", jsBuiltinCall.length === 1 && jsBuiltinCall[0].resolution_reason === "global-builtin", JSON.stringify(jsBuiltinCall));
  const pyBuiltinCall = await q(
    `SELECT e.resolution_reason FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE f.path_key LIKE '%scopes.py' AND e.kind = 'call' AND e.dst_name = 'print'`,
  );
  check("python builtin call classified (print)", pyBuiltinCall.length === 1 && pyBuiltinCall[0].resolution_reason === "global-builtin", JSON.stringify(pyBuiltinCall));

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

  // ── P0 data contract: status --json carries the reproducibility stamp ────────
  const { runCodeMapCli } = await import(dist("cli.js"));
  const jsonLines = [];
  await runCodeMapCli(["status", "--json"], lab, (l) => jsonLines.push(l), (l) => jsonLines.push(l));
  let stat = null;
  try {
    stat = JSON.parse(jsonLines.join("\n"));
  } catch {
    /* the checks below fail with the raw output as detail */
  }
  // full-string semver incl. prerelease/build — "1.2.3garbage" must FAIL (round-3 #2)
  const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
  check(
    "status --json parses and carries the reproducibility stamp (analyzer version must be REAL, not 'unknown')",
    stat?.schemaVersion === 1 && typeof stat?.generation === "number" && typeof stat?.codeMapVersion === "number" && SEMVER.test(stat?.analyzerVersion ?? ""),
    jsonLines.join("").slice(0, 200),
  );
  const proj = stat?.projects?.[0];
  check(
    "status --json project rows carry parseStatus/langs/freshness",
    !!proj && typeof proj.parseStatus === "object" && Array.isArray(proj.langs) && typeof proj.freshness?.verdict === "string",
    JSON.stringify(proj ?? null)?.slice(0, 200),
  );
  check(
    "non-git fixture verdict is unverifiable (a git failure must never read as verified)",
    proj?.freshness?.verdict === "unverifiable",
    JSON.stringify(proj?.freshness),
  );

  // ── P0 data contract: export mirrors the stamp + per-project freshness ───────
  const expFile = join(lab, "export.json");
  await runCodeMapCli(["export", "--json", expFile], lab, () => {}, () => {});
  let exp = null;
  try {
    exp = JSON.parse(readFileSync(expFile, "utf8"));
  } catch {
    /* the check below fails */
  }
  check(
    "export carries the reproducibility stamp + per-project freshness + symbols",
    exp?.schemaVersion === 1 && typeof exp?.codeMapVersion === "number" && SEMVER.test(exp?.analyzerVersion ?? "") &&
      typeof exp?.projects?.[0]?.freshness?.verdict === "string" && Array.isArray(exp?.projects?.[0]?.exportedSymbols),
    JSON.stringify(exp ?? null)?.slice(0, 200),
  );

  // ── P0: method receiver-count is PROJECT-scoped (Codex round-1 #5) ────────────
  const callersOut = [];
  await runCodeMapCli(["callers", "widget.ts:2"], lab, (l) => callersOut.push(l), (l) => callersOut.push(l));
  const methodNote = callersOut.find((l) => l.includes("METHOD"));
  check(
    "method same-name receiver count is project-scoped (fixture2's site not counted)",
    !!methodNote && methodNote.includes("1 unresolved receiver call site(s)"),
    methodNote ?? callersOut.join(" | ").slice(0, 300),
  );
  check(
    "callers always ends with a freshness note",
    callersOut.some((l) => l.includes("freshness:")),
    callersOut.join(" | ").slice(0, 300),
  );

  // ── P1a: declared-type receiver resolution ────────────────────────────────────
  const grades = async (fileLike, name) =>
    await q(
      `SELECT e.resolution, e.resolution_reason FROM edges e JOIN files f ON f.id = e.src_file_id
       WHERE f.path_key LIKE ? AND e.dst_name = ? AND e.kind = 'call' ORDER BY e.src_line`,
      fileLike,
      name,
    );
  const jsStart = await grades("%euser.js", "start");
  check(
    "js: module-level `new` binding types the receiver (e.start -> Engine.start)",
    jsStart[0]?.resolution === "resolved" && jsStart[0]?.resolution_reason === "receiver-typed",
    JSON.stringify(jsStart[0]),
  );
  check(
    "js: non-class capture falls through untyped (g = getEngine(); g.start())",
    jsStart[1]?.resolution === "unresolved" && jsStart[1]?.resolution_reason === "receiver-unknown",
    JSON.stringify(jsStart[1]),
  );
  check(
    "js: REASSIGNED inference is poisoned (r = new Engine(); r = getEngine(); r.start())",
    jsStart[2]?.resolution === "unresolved" && jsStart[2]?.resolution_reason !== "receiver-typed",
    JSON.stringify(jsStart[2]),
  );
  check(
    "js: shadowing param kills the type (function sh(Engine) { new Engine() })",
    jsStart[3]?.resolution === "unresolved" && jsStart[3]?.resolution_reason === "receiver-local",
    JSON.stringify(jsStart[3]),
  );
  const jsStop = await grades("%euser.js", "stop");
  check(
    "js: method absent on the known class => typed-method-not-found (not receiver-unknown)",
    jsStop[0]?.resolution === "unresolved" && jsStop[0]?.resolution_reason === "typed-method-not-found",
    JSON.stringify(jsStop[0]),
  );
  const tsStart = await grades("%euser2.ts", "start");
  check(
    "ts: param annotation, typed `this.field` AND readonly param property all resolve",
    tsStart.length === 6 && tsStart.slice(0, 3).every((r) => r.resolution === "resolved" && r.resolution_reason === "receiver-typed"),
    JSON.stringify(tsStart),
  );
  check(
    "ts: CLASS type parameter shadows the class (Box<Engine>) — not typed",
    tsStart[3]?.resolution_reason !== "receiver-typed",
    JSON.stringify(tsStart[3]),
  );
  check(
    "ts: field written in a SECOND method (Multi.reset) kills the inference",
    tsStart[4]?.resolution_reason !== "receiver-typed",
    JSON.stringify(tsStart[4]),
  );
  check(
    "ts: a write inside an ARROW counts as a field write (ArrowKill)",
    tsStart[5]?.resolution_reason !== "receiver-typed",
    JSON.stringify(tsStart[5]),
  );
  const jsExtra = await grades("%euser3.js", "hit");
  const jsRebound = await grades("%euser3.js", "go");
  check(
    "js: block-nested reassignment poisons the module binding (m.hit)",
    jsExtra[0]?.resolution_reason !== "receiver-typed",
    JSON.stringify(jsExtra[0]),
  );
  check(
    "js: module-level class-name rebinding kills trust (Re = other(); new Re())",
    jsRebound[0]?.resolution_reason !== "receiver-typed",
    JSON.stringify(jsRebound[0]),
  );
  const pyStart = await grades("%euser.py", "start");
  check(
    "py: `e = Engine()` and `e2: Engine` both resolve through the relative import",
    pyStart.length === 5 && pyStart.slice(0, 2).every((r) => r.resolution === "resolved" && r.resolution_reason === "receiver-typed"),
    JSON.stringify(pyStart),
  );
  check(
    "py: reassigned inference is poisoned (z = Engine(); z = object(); z.start())",
    pyStart[2]?.resolution === "unresolved" && pyStart[2]?.resolution_reason !== "receiver-typed",
    JSON.stringify(pyStart[2]),
  );
  check(
    "py: PARAM reassignment kills its annotation (e3: Engine; e3 = object())",
    pyStart[3]?.resolution === "unresolved" && pyStart[3]?.resolution_reason !== "receiver-typed",
    JSON.stringify(pyStart[3]),
  );
  check(
    "py: a `global` write inside a function kills the module type (wg/g1)",
    pyStart[4]?.resolution_reason !== "receiver-typed",
    JSON.stringify(pyStart[4]),
  );
  const phpStart = await grades("%engine.php", "start");
  check(
    "php: typed property, promoted ctor param, typed param and `new` binding all resolve",
    phpStart.length === 6 && [0, 1, 3, 4].every((i) => phpStart[i]?.resolution === "resolved" && phpStart[i]?.resolution_reason === "receiver-typed"),
    JSON.stringify(phpStart),
  );
  check(
    "php: ARROW param shadows the outer typed $e even in a transparent frame",
    phpStart[2]?.resolution_reason !== "receiver-typed",
    JSON.stringify(phpStart[2]),
  );
  check(
    "php: closure param shadows the outer typed $e — stays untyped (frame isolation)",
    phpStart[5]?.resolution_reason !== "receiver-typed",
    JSON.stringify(phpStart[5]),
  );
  const phpCreate = await grades("%engine.php", "create");
  check(
    "php: static scope call resolves (PhpEngine::create)",
    phpCreate[0]?.resolution === "resolved" && phpCreate[0]?.resolution_reason === "receiver-typed",
    JSON.stringify(phpCreate[0]),
  );
  const phpCase = await grades("%engine.php", "START");
  check(
    "php: case-insensitive class+method names resolve (phpengine $p; $p->START())",
    phpCase[0]?.resolution === "resolved" && phpCase[0]?.resolution_reason === "receiver-typed",
    JSON.stringify(phpCase[0]),
  );
  // renaming the CLASS must de-grade typed edges in OTHER files. The decisive
  // probe is e.stop(): dst_symbol is already NULL and unresolved, its dst_name
  // ('stop') never enters dirty_names and its file is unchanged — ONLY the
  // `receiver_type IN dirty_names` condition can re-grade it (Codex P1a #10).
  W("src/engine.js", "export class EngineX {\n  start() {\n    return 1;\n  }\n}\n");
  await runIndex(lab, {});
  const renamed = await grades("%euser.js", "start");
  check(
    "class rename DE-GRADES typed receiver edges in other files",
    renamed[0]?.resolution === "unresolved",
    JSON.stringify(renamed[0]),
  );
  const renamedStop = await grades("%euser.js", "stop");
  check(
    "class rename re-grades the typed-method-not-found edge too (receiver_type invalidation proper)",
    renamedStop[0]?.resolution === "unresolved" && renamedStop[0]?.resolution_reason !== "typed-method-not-found",
    JSON.stringify(renamedStop[0]),
  );

  // ── P1b: package/absolute import resolution ──────────────────────────────────
  const tsAlias = await grades("%aluser.ts", "spin");
  check(
    "P1b ts: tsconfig paths alias resolves the import AND the typed receiver (@lib/al)",
    tsAlias[0]?.resolution === "resolved" && tsAlias[0]?.resolution_reason === "receiver-typed",
    JSON.stringify(tsAlias[0]),
  );
  const tsSub = await grades("%subuser.ts", "spin");
  check(
    "P1b ts: extends-inherited paths resolve against the ORIGINATING config dir (sub/tsconfig)",
    tsSub[0]?.resolution === "resolved" && tsSub[0]?.resolution_reason === "receiver-typed",
    JSON.stringify(tsSub[0]),
  );
  const tsBurl = await grades("%burl.ts", "spin");
  check(
    "P1b ts: baseUrl bare specifier resolves (src/lib/al)",
    tsBurl[0]?.resolution === "resolved" && tsBurl[0]?.resolution_reason === "receiver-typed",
    JSON.stringify(tsBurl[0]),
  );
  const pyAbs = await grades("%absuser.py", "whirl");
  check(
    "P1b py: ABSOLUTE import resolves from the project root (from pkg.mod import PM)",
    pyAbs[0]?.resolution === "resolved" && pyAbs[0]?.resolution_reason === "receiver-typed",
    JSON.stringify(pyAbs[0]),
  );
  const phpPsr = await grades("%psruser.php", "spin");
  check(
    "P1b php: PSR-4 `use` resolves through composer.json (Fix\\Widget)",
    phpPsr[0]?.resolution === "resolved" && phpPsr[0]?.resolution_reason === "receiver-typed",
    JSON.stringify(phpPsr[0]),
  );
  // editing the resolve CONFIG must re-resolve the whole project on the next
  // INCREMENTAL run (config_hash carries the resolve config)
  W("tsconfig.json", JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["src/lib2/*"] } } }));
  await runIndex(lab, {});
  const tsAliasAfter = await grades("%aluser.ts", "spin");
  check(
    "P1b: tsconfig edit re-resolves on an incremental run (alias retargeted -> de-graded)",
    tsAliasAfter[0]?.resolution_reason !== "receiver-typed",
    JSON.stringify(tsAliasAfter[0]),
  );
  // a LATE-created file satisfying the retargeted alias must pull the importer
  // back to resolved on the next incremental run (new-file invalidation hooks)
  mkdirSync(join(lab, "proj", "src", "lib2"), { recursive: true });
  W("src/lib2/al.ts", "export class AL {\n  spin(): number {\n    return 2;\n  }\n}\n");
  await runIndex(lab, {});
  const tsAliasLate = await grades("%aluser.ts", "spin");
  check(
    "P1b: late-created alias target re-resolves the importer back to typed",
    tsAliasLate[0]?.resolution === "resolved" && tsAliasLate[0]?.resolution_reason === "receiver-typed",
    JSON.stringify(tsAliasLate[0]),
  );
  // composer.json is part of the resolve config too
  W("composer.json", JSON.stringify({ autoload: { "psr-4": { "Fix\\": "php/elsewhere/" } } }));
  await runIndex(lab, {});
  const phpPsrAfter = await grades("%psruser.php", "spin");
  check(
    "P1b: composer.json edit re-resolves on an incremental run (PSR-4 retargeted -> de-graded)",
    phpPsrAfter[0]?.resolution_reason !== "receiver-typed",
    JSON.stringify(phpPsrAfter[0]),
  );

  // ── P0 E2E: verified freshness against a REAL git repo (Codex round-2 #5) ────
  let gitOk = true;
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
  } catch {
    gitOk = false;
    console.log("  (git unavailable — freshness E2E skipped)");
  }
  if (gitOk) {
    const g = (args, cwd) => execFileSync("git", ["-c", "user.name=v", "-c", "user.email=v@x", ...args], { cwd, stdio: "pipe" });
    const proj3 = join(lab, "proj3");
    mkdirSync(proj3, { recursive: true });
    writeFileSync(join(proj3, "a.js"), "export function ga() {\n  return 1;\n}\n");
    g(["init", "-q"], proj3);
    g(["add", "-A"], proj3);
    g(["commit", "-q", "-m", "init"], proj3);
    const { addTarget } = await import(dist("scan.js"));
    addTarget(lab, { solution: "gitfix", root: proj3 });
    await runIndex(lab, { solution: "gitfix" });
    const verdictOf = async () => {
      const lines = [];
      await runCodeMapCli(["status", "--json"], lab, (l) => lines.push(l), (l) => lines.push(l));
      return JSON.parse(lines.join("\n")).projects.find((p) => p.solution === "gitfix")?.freshness?.verdict;
    };
    let v = await verdictOf();
    check("git E2E: clean indexed repo => verified", v === "verified", v);
    writeFileSync(join(proj3, "a.js"), "export function ga() {\n  return 2;\n}\n");
    v = await verdictOf();
    check("git E2E: uncommitted change => working-tree-ahead", v === "working-tree-ahead", v);
    await runIndex(lab, { solution: "gitfix" }); // index the DIRTY tree
    g(["checkout", "--", "a.js"], proj3);
    v = await verdictOf();
    check("git E2E: indexed-dirty then restored => index-from-uncommitted", v === "index-from-uncommitted", v);
    writeFileSync(join(proj3, "a.js"), "export function ga() {\n  return 3;\n}\n");
    g(["add", "-A"], proj3);
    g(["commit", "-q", "-m", "move"], proj3);
    v = await verdictOf();
    check("git E2E: repo head moved => stale", v === "stale", v);
  }
} finally {
  try {
    rmSync(lab, { recursive: true, force: true });
  } catch {
    /* Windows: WAL handles may briefly linger — temp dir is self-cleaning */
  }
}

// ── P0: freshness verdict matrix (pure — Codex round-1 #2/#3: stale=false must
// not overclaim; a boolean dirty flag cannot prove two dirty trees equal) ─────────
console.log("[verify] freshness verdict matrix");
const { freshnessVerdict } = await import(dist("cli.js"));
const V = (ih, di, ch, cd) => freshnessVerdict(ih, di, ch, cd).verdict;
check("head moved => stale (dirty flags irrelevant)", V("a", false, "b", false) === "stale" && V("a", true, "b", true) === "stale");
check("same head, both clean => verified", V("a", false, "a", false) === "verified");
check("same head, dirty now only => working-tree-ahead", V("a", false, "a", true) === "working-tree-ahead");
check("same head, dirty at index only => index-from-uncommitted", V("a", true, "a", false) === "index-from-uncommitted");
check("same head, both dirty => unverifiable", V("a", true, "a", true) === "unverifiable");
check(
  "non-git / git failure => unverifiable (never silent, never verified)",
  V(null, false, "a", false) === "unverifiable" && V("a", false, null, null) === "unverifiable" && V(null, false, null, null) === "unverifiable",
);

if (failures) {
  console.error(`[verify] ${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("[verify] all checks passed");
