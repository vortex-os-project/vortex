// Per-language extraction: tree-sitter AST -> raw symbols / imports / calls / refs.
//
// tree-sitter is an error-RECOVERING parser: a tree with errors still yields
// partial extraction (parse_status='partial', error count recorded) rather than
// discarding the file. Extraction here is deliberately an "honest 80%": it
// records WHAT it saw plus enough raw material (import bindings, receivers,
// candidate paths) for the resolver to grade every edge — it never guesses.

import type { Node } from "web-tree-sitter";
import type { LangId } from "./languages.js";

export interface RawSymbol {
  name: string;
  kind: string;
  startByte: number;
  endByte: number;
  line: number; // 1-based
  col: number; // 1-based
  endLine: number;
  exported: boolean;
  signature: string | null;
  /** leading doc comment / Python docstring, cleaned to one line (or null) */
  doc: string | null;
  /** index into the result's symbols array, -1 for top-level */
  containerIdx: number;
}

export interface RawImport {
  kind: "import" | "export" | "reexport";
  moduleSpecifier: string | null;
  importedName: string | null; // '*' = wildcard, 'default'
  localAlias: string | null;
  exportedName: string | null;
  line: number;
}

export interface RawEdge {
  kind: "call" | "reference";
  name: string;
  receiver: string | null;
  line: number;
  col: number;
  byte: number;
  containerIdx: number;
  provenance: string;
}

export interface ExtractResult {
  symbols: RawSymbol[];
  imports: RawImport[];
  edges: RawEdge[];
  errorCount: number;
}

const MAX_RECEIVER_CHARS = 60;
const MAX_SIGNATURE_CHARS = 160;

function pos(n: Node): { line: number; col: number } {
  return { line: n.startPosition.row + 1, col: n.startPosition.column + 1 };
}

function firstLineSignature(n: Node): string {
  const text = n.text;
  const nl = text.indexOf("\n");
  return (nl >= 0 ? text.slice(0, nl) : text).trim().slice(0, MAX_SIGNATURE_CHARS);
}

function countErrors(root: Node): number {
  let count = 0;
  const walk = (n: Node): void => {
    if (n.type === "ERROR" || n.isMissing) count++;
    for (const c of n.children) if (c) walk(c);
  };
  if (root.hasError) walk(root);
  return count;
}

/** One lexical scope frame. `globals` (Python only) lists names a `global`
 *  statement rebinds to module scope — lookup must STOP there and report
 *  "not local" even when an enclosing function binds the same name. */
interface ScopeFrame {
  bound: Set<string>;
  globals: Set<string> | null;
}

interface Ctx {
  lang: LangId;
  result: ExtractResult;
  containerStack: number[];
  /** Lexical scopes BELOW module level: function frames (params + hoisted
   *  `var`/function declarations) and block frames (`let`/`const`/class/
   *  catch/for-of bindings at their actual block, per JS semantics — hoisting
   *  them to the function would silently swallow references to same-name
   *  imports used elsewhere in the function; Codex round-1 #2). References to
   *  locally-bound names are suppressed at extraction; CALLS to them are kept
   *  tagged `+local` so the resolver grades them `local-binding` instead of a
   *  fake `no-candidate` failure. */
  scopeStack: ScopeFrame[];
}

function currentContainer(ctx: Ctx): number {
  return ctx.containerStack.length ? ctx.containerStack[ctx.containerStack.length - 1] : -1;
}

function isLocallyBound(ctx: Ctx, name: string): boolean {
  for (let i = ctx.scopeStack.length - 1; i >= 0; i--) {
    const frame = ctx.scopeStack[i];
    if (frame.globals?.has(name)) return false; // `global x` — module scope, cross-file relevant
    if (frame.bound.has(name)) return true;
  }
  return false;
}

// ── doc comments ─────────────────────────────────────────────────────────────────
// The one-line "what is this" a UI can show next to a symbol: the comment block
// directly above the definition (//, /* */, #) or — for Python — the docstring.
// Honest 80%: adjacency is strict (a blank line breaks attachment), text is
// flattened to one cleaned line and capped.

const DOC_MAX = 220;

function cleanDocText(raw: string): string | null {
  const text = raw
    .split(/\r?\n/)
    .map((l) =>
      l
        .replace(/^\s*\/\*\*?/, "")
        .replace(/\*\/\s*$/, "")
        .replace(/^\s*\*\s?/, "")
        .replace(/^\s*\/\/\/?\s?/, "")
        .replace(/^\s*#\s?/, "")
        .trim(),
    )
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > DOC_MAX ? text.slice(0, DOC_MAX - 1) + "…" : text;
}

/** Wrappers whose PRECEDING comment belongs to the inner definition. */
const DOC_ANCHOR_WRAPPERS = new Set(["export_statement", "lexical_declaration", "variable_declaration", "decorated_definition"]);

function leadingCommentDoc(defNode: Node): string | null {
  let anchor: Node = defNode;
  for (let i = 0; i < 3 && anchor.parent && DOC_ANCHOR_WRAPPERS.has(anchor.parent.type); i++) anchor = anchor.parent;
  const parts: string[] = [];
  let expectRow = anchor.startPosition.row - 1;
  let cur = anchor.previousNamedSibling;
  while (cur && cur.type === "comment" && cur.endPosition.row === expectRow) {
    parts.unshift(cur.text);
    expectRow = cur.startPosition.row - 1;
    cur = cur.previousNamedSibling;
  }
  return parts.length ? cleanDocText(parts.join("\n")) : null;
}

function pyDocstring(defNode: Node): string | null {
  const body = defNode.childForFieldName("body");
  const first = body?.namedChildren?.[0];
  if (first && first.type === "expression_statement") {
    const str = first.namedChildren.find((c) => c !== null && c.type === "string");
    if (str) {
      return cleanDocText(str.text.replace(/^[rbufRBUF]{0,2}("""|'''|"|')/, "").replace(/("""|'''|"|')\s*$/, ""));
    }
  }
  return leadingCommentDoc(defNode); // 독스트링이 없으면 위쪽 # 주석
}

function docFor(ctx: Ctx, defNode: Node): string | null {
  if (ctx.lang === "python" && (defNode.type === "function_definition" || defNode.type === "class_definition")) {
    return pyDocstring(defNode);
  }
  return leadingCommentDoc(defNode);
}

function addSymbol(ctx: Ctx, nameNode: Node, defNode: Node, kind: string, exported: boolean): number {
  const p = pos(defNode);
  ctx.result.symbols.push({
    name: nameNode.text,
    kind,
    startByte: defNode.startIndex,
    endByte: defNode.endIndex,
    line: p.line,
    col: p.col,
    endLine: defNode.endPosition.row + 1,
    exported,
    signature: firstLineSignature(defNode),
    doc: docFor(ctx, defNode),
    containerIdx: currentContainer(ctx),
  });
  return ctx.result.symbols.length - 1;
}

function addEdge(ctx: Ctx, kind: "call" | "reference", nameNode: Node, receiver: string | null, provenance: string): void {
  const p = pos(nameNode);
  ctx.result.edges.push({
    kind,
    name: nameNode.text,
    receiver: receiver ? receiver.slice(0, MAX_RECEIVER_CHARS) : null,
    line: p.line,
    col: p.col,
    byte: nameNode.startIndex,
    containerIdx: currentContainer(ctx),
    provenance,
  });
}

function stripQuotes(s: string): string {
  return s.replace(/^['"`]|['"`]$/g, "");
}

// ── lexical scope collection (JS family + Python) ────────────────────────────────
//
// Two-pass per function: bindings are collected UP FRONT (pre-scan of the body,
// stopping at nested function scopes) because both languages hoist — a name
// assigned anywhere in the function is local to the WHOLE function, including
// lines above the assignment. Walk-order collection would leak early references.

const JS_FN_SCOPE_TYPES = new Set([
  "function_declaration",
  "generator_function_declaration",
  "function_expression",
  "generator_function",
  "arrow_function",
  "method_definition",
  "function_signature",
]);

/** Collect the names a JS destructuring pattern binds (left sides only —
 *  default values and computed keys are expressions, not bindings). */
function collectJsPatternNames(n: Node, out: Set<string>): void {
  switch (n.type) {
    case "identifier":
    case "shorthand_property_identifier_pattern":
      out.add(n.text);
      return;
    // TypeScript wraps every parameter: (required|optional)_parameter with a
    // `pattern` field (the binding) plus type/value fields (expressions — skip)
    case "required_parameter":
    case "optional_parameter": {
      const pattern = n.childForFieldName("pattern");
      if (pattern) collectJsPatternNames(pattern, out);
      return;
    }
    case "assignment_pattern":
    case "object_assignment_pattern": {
      // `{ callback = fallback }` — the object form is its own node type
      const left = n.childForFieldName("left");
      if (left) collectJsPatternNames(left, out);
      return;
    }
    case "pair_pattern": {
      const value = n.childForFieldName("value");
      if (value) collectJsPatternNames(value, out);
      return;
    }
    case "object_pattern":
    case "array_pattern":
    case "rest_pattern":
      for (const c of n.namedChildren) if (c) collectJsPatternNames(c, out);
      return;
  }
}

/** FUNCTION-frame bindings: parameters + what actually hoists to function
 *  scope in JS — `var` declarators (any depth below, stopping at nested
 *  functions) and function declarations that sit DIRECTLY in the function
 *  body. Block-nested function declarations are block-scoped in strict mode
 *  (ES modules/TS are always strict — Codex round-2 #1), so those are
 *  collected by the block frame instead, as are `let`/`const`/`class`/catch/
 *  for-of bindings (round-1 #2). Descent stops at nested function scopes and
 *  class bodies.
 *
 *  Known residual (round-2 #3, accepted): default-parameter expressions are
 *  visited under this frame, so `function f(a = load()) { var load; }` would
 *  suppress the default's outer `load` — a same-name collision between a
 *  default expression and a body `var`/body-level function declaration.
 *  Splitting into a params-frame + body-frame requires re-ordering the child
 *  traversal around the container stack (symbol containment would break if
 *  the body is visited outside its definition's container push); the
 *  collision is vanishingly rare in real code, so v1 keeps one frame. */
function collectJsFunctionBindings(fnNode: Node): ScopeFrame {
  const out = new Set<string>();
  // a NAMED function expression binds its own name inside itself —
  // `const x = function foo() { return foo(); }` must not let the recursive
  // call falsely resolve to an unrelated module `foo` (Codex round-3; the
  // named class-EXPRESSION analogue is a documented residual: class bodies
  // are not frames)
  if (fnNode.type === "function_expression" || fnNode.type === "generator_function") {
    const own = fnNode.childForFieldName("name");
    if (own) out.add(own.text);
  }
  const params = fnNode.childForFieldName("parameters") ?? fnNode.childForFieldName("parameter");
  if (params) {
    if (params.type === "identifier") out.add(params.text); // arrow single-param form
    else for (const c of params.namedChildren) if (c) collectJsPatternNames(c, out);
  }
  const body = fnNode.childForFieldName("body");
  if (!body) return { bound: out, globals: null };
  // function declarations DIRECTLY in the body block hoist to function scope
  if (body.type === "statement_block") {
    for (const c of body.namedChildren) {
      if (c && (c.type === "function_declaration" || c.type === "generator_function_declaration")) {
        const nm = c.childForFieldName("name");
        if (nm) out.add(nm.text);
      }
    }
  }
  const scan = (n: Node): void => {
    if (JS_FN_SCOPE_TYPES.has(n.type)) return; // nested scope — its own world
    if (n.type === "class_declaration" || n.type === "class_expression") return;
    if (n.type === "variable_declaration") {
      // `var` — the one declaration form that IS function-scoped at any depth
      for (const d of n.namedChildren) {
        if (!d || d.type !== "variable_declarator") continue;
        const nm = d.childForFieldName("name");
        if (nm) collectJsPatternNames(nm, out);
      }
    }
    for (const c of n.namedChildren) if (c) scan(c);
  };
  scan(body);
  return { bound: out, globals: null };
}

const JS_BLOCK_SCOPE_TYPES = new Set(["statement_block", "for_statement", "for_in_statement", "catch_clause", "switch_body"]);

/** BLOCK-frame bindings — only what THIS node itself declares (nested blocks
 *  collect their own when visited): direct `let`/`const` declarators, direct
 *  class declarations, a for-of/for-in DECLARED left pattern, a for(;;)
 *  lexical initializer, a catch parameter. */
function collectJsBlockBindings(n: Node): Set<string> {
  const out = new Set<string>();
  const declarators = (decl: Node): void => {
    for (const d of decl.namedChildren) {
      if (!d || d.type !== "variable_declarator") continue;
      const nm = d.childForFieldName("name");
      if (nm) collectJsPatternNames(nm, out);
    }
  };
  // strict-mode block-scoped declarations a block owns directly: let/const
  // (+`using`), class declarations, and — in modules, which are always strict —
  // function declarations too (Codex round-2 #1)
  const direct = (c: Node): void => {
    if (c.type === "lexical_declaration" || c.type === "using_declaration") declarators(c);
    else if (c.type === "class_declaration" || c.type === "function_declaration" || c.type === "generator_function_declaration") {
      const nm = c.childForFieldName("name");
      if (nm) out.add(nm.text);
    }
  };
  switch (n.type) {
    case "statement_block":
      for (const c of n.namedChildren) if (c) direct(c);
      break;
    case "switch_body":
      // `case A: const y = …` declares directly under switch_case — no
      // statement_block wrapper — and JS scopes it to the whole switch body
      for (const sc of n.namedChildren) {
        if (!sc || (sc.type !== "switch_case" && sc.type !== "switch_default")) continue;
        for (const c of sc.namedChildren) if (c) direct(c);
      }
      break;
    case "for_statement": {
      const init = n.childForFieldName("initializer");
      if (init && init.type === "lexical_declaration") declarators(init);
      break;
    }
    case "for_in_statement": {
      // binds ONLY when declared — `for (x of y)` assigns an OUTER x
      const declared = n.children.some((c) => c && (c.type === "const" || c.type === "let" || c.type === "var" || c.type === "using"));
      const left = n.childForFieldName("left");
      if (declared && left) collectJsPatternNames(left, out);
      break;
    }
    case "catch_clause": {
      const p = n.childForFieldName("parameter");
      if (p) collectJsPatternNames(p, out);
      break;
    }
  }
  return out;
}

/** Names a Python parameter list binds (names only, never default values). */
function collectPyParamNames(params: Node, out: Set<string>): void {
  for (const c of params.namedChildren) {
    if (!c) continue;
    switch (c.type) {
      case "identifier":
        out.add(c.text);
        break;
      case "default_parameter":
      case "typed_default_parameter": {
        const nm = c.childForFieldName("name");
        if (nm) out.add(nm.text);
        break;
      }
      case "typed_parameter": {
        const id = c.namedChildren.find((x) => x && x.type === "identifier");
        if (id) out.add(id.text);
        break;
      }
      case "list_splat_pattern":
      case "dictionary_splat_pattern": {
        const id = c.namedChildren.find((x) => x && x.type === "identifier");
        if (id) out.add(id.text);
        break;
      }
    }
  }
}

/** Identifiers a Python assignment-target–like node binds. */
function collectPyTargetNames(n: Node, out: Set<string>): void {
  switch (n.type) {
    case "identifier":
      out.add(n.text);
      return;
    case "pattern_list":
    case "tuple_pattern":
    case "list_pattern":
      for (const c of n.namedChildren) if (c) collectPyTargetNames(c, out);
      return;
    case "list_splat_pattern": {
      // starred target:  a, *rest = values  (Codex round-3)
      for (const c of n.namedChildren) if (c) collectPyTargetNames(c, out);
      return;
    }
    case "as_pattern": {
      const alias = n.childForFieldName("alias");
      if (alias) collectPyTargetNames(alias, out);
      return;
    }
    // attribute (self.x) / subscript (d[k]) mutate objects, they bind no name
  }
}

const PY_COMPREHENSION_TYPES = new Set(["list_comprehension", "set_comprehension", "dictionary_comprehension", "generator_expression"]);

/** Bindings of one Python FUNCTION scope. `global`/`nonlocal` names go into
 *  the frame's `globals` set — lookup stops there so a nested `global x`
 *  reaches module scope even when an ENCLOSING function binds `x` (Codex
 *  round-1 #5; nonlocal names stay resolvable to the enclosing frame, which
 *  is still function-local — correct for suppression purposes).
 *  Comprehension targets are NOT collected here: py3 gives comprehensions
 *  their own scope, so folding their targets into the function would swallow
 *  same-name module references used elsewhere in the function (Codex #4) —
 *  they get their own frame at the comprehension node instead. */
function collectPyScopeBindings(fnNode: Node): ScopeFrame {
  const out = new Set<string>();
  const globals = new Set<string>();
  const nonlocals = new Set<string>();
  const params = fnNode.childForFieldName("parameters");
  if (params) collectPyParamNames(params, out);
  const body = fnNode.childForFieldName("body");
  if (!body) return { bound: out, globals };
  const scan = (n: Node): void => {
    if (PY_COMPREHENSION_TYPES.has(n.type)) {
      // own scope — but iterables/conditions INSIDE it may contain walrus
      // assignments that (per PEP 572) bind in the enclosing function; the
      // honest 80% skips that corner and stops here.
      return;
    }
    switch (n.type) {
      case "function_definition":
      case "lambda": {
        // nested scope: only its NAME binds here
        const nm = n.childForFieldName("name");
        if (nm) out.add(nm.text);
        return;
      }
      case "class_definition": {
        const nm = n.childForFieldName("name");
        if (nm) out.add(nm.text);
        return;
      }
      case "global_statement":
        // rebinds to MODULE scope — lookup must stop and report "not local"
        for (const c of n.namedChildren) if (c && c.type === "identifier") globals.add(c.text);
        return;
      case "nonlocal_statement":
        // rebinds to the nearest ENCLOSING function — still function-local
        // for suppression purposes: drop from THIS frame, let the lookup
        // continue into enclosing frames (round-2 #4: treating it like
        // `global` wrongly re-emitted closure locals as module references)
        for (const c of n.namedChildren) if (c && c.type === "identifier") nonlocals.add(c.text);
        return;
      case "assignment":
      case "augmented_assignment": {
        const left = n.childForFieldName("left");
        if (left) collectPyTargetNames(left, out);
        break; // right side may contain walrus
      }
      case "named_expression": {
        // walrus  x := ...
        const nm = n.childForFieldName("name");
        if (nm) collectPyTargetNames(nm, out);
        break;
      }
      case "for_statement": {
        const left = n.childForFieldName("left");
        if (left) collectPyTargetNames(left, out);
        break;
      }
      case "as_pattern": {
        // with open(f) as fh / except E as e
        const alias = n.childForFieldName("alias");
        if (alias) collectPyTargetNames(alias, out);
        break;
      }
    }
    for (const c of n.namedChildren) if (c) scan(c);
  };
  scan(body);
  for (const name of globals) out.delete(name);
  for (const name of nonlocals) out.delete(name);
  return { bound: out, globals };
}

/** Bindings of one comprehension frame: its own for_in_clause targets
 *  (nested comprehensions collect their own when visited). */
function collectPyComprehensionBindings(compNode: Node): Set<string> {
  const out = new Set<string>();
  const scan = (n: Node): void => {
    if (n !== compNode && (PY_COMPREHENSION_TYPES.has(n.type) || n.type === "lambda" || n.type === "function_definition")) return;
    if (n.type === "for_in_clause") {
      const left = n.childForFieldName("left");
      if (left) collectPyTargetNames(left, out);
    }
    for (const c of n.namedChildren) if (c) scan(c);
  };
  scan(compNode);
  return out;
}

// ── JavaScript / TypeScript / TSX ────────────────────────────────────────────────

const JS_DEF_KINDS: Record<string, string> = {
  function_declaration: "function",
  generator_function_declaration: "function",
  class_declaration: "class",
  abstract_class_declaration: "class",
  interface_declaration: "interface",
  type_alias_declaration: "type",
  enum_declaration: "enum",
  function_signature: "function",
};

function jsIsExported(n: Node): boolean {
  let p = n.parent;
  while (p) {
    if (p.type === "export_statement") return true;
    if (p.type === "program" || p.type === "statement_block") return false;
    p = p.parent;
  }
  return false;
}

function extractJsFamily(root: Node, ctx: Ctx): void {
  const visit = (n: Node): void => {
    if (JS_FN_SCOPE_TYPES.has(n.type)) {
      ctx.scopeStack.push(collectJsFunctionBindings(n));
    } else if (JS_BLOCK_SCOPE_TYPES.has(n.type)) {
      const bound = collectJsBlockBindings(n);
      if (!bound.size) {
        visitInner(n);
        return;
      }
      ctx.scopeStack.push({ bound, globals: null });
    } else {
      visitInner(n);
      return;
    }
    try {
      visitInner(n);
    } finally {
      ctx.scopeStack.pop();
    }
  };
  const visitInner = (n: Node): void => {
    const defKind = JS_DEF_KINDS[n.type];
    if (defKind) {
      const nameNode = n.childForFieldName("name");
      if (nameNode) {
        const idx = addSymbol(ctx, nameNode, n, defKind, jsIsExported(n));
        ctx.containerStack.push(idx);
        for (const c of n.namedChildren) if (c && c !== nameNode) visit(c);
        ctx.containerStack.pop();
        return;
      }
    }
    switch (n.type) {
      case "method_definition": {
        const nameNode = n.childForFieldName("name");
        if (nameNode) {
          const idx = addSymbol(ctx, nameNode, n, "method", false);
          ctx.containerStack.push(idx);
          for (const c of n.namedChildren) if (c && c !== nameNode) visit(c);
          ctx.containerStack.pop();
          return;
        }
        break;
      }
      case "variable_declarator": {
        const nameNode = n.childForFieldName("name");
        const value = n.childForFieldName("value");
        if (nameNode && nameNode.type === "identifier") {
          const isFn = value !== null && (value.type === "arrow_function" || value.type === "function_expression" || value.type === "generator_function");
          const idx = addSymbol(ctx, nameNode, n, isFn ? "function" : "variable", jsIsExported(n));
          if (isFn && value) {
            // CommonJS require binding: const x = require('./y')
            ctx.containerStack.push(idx);
            visit(value);
            ctx.containerStack.pop();
            return;
          }
          if (value && value.type === "call_expression") {
            const fn = value.childForFieldName("function");
            const arg = value.childForFieldName("arguments")?.namedChildren.find((c) => c && c.type === "string");
            if (fn?.text === "require" && arg) {
              ctx.result.imports.push({
                kind: "import",
                moduleSpecifier: stripQuotes(arg.text),
                importedName: "*",
                localAlias: nameNode.text,
                exportedName: null,
                line: pos(n).line,
              });
            }
          }
          if (value) visit(value);
          return;
        }
        break;
      }
      case "import_statement": {
        const source = n.childForFieldName("source");
        const spec = source ? stripQuotes(source.text) : null;
        const line = pos(n).line;
        const clause = n.namedChildren.find((c) => c && c.type === "import_clause");
        if (clause) {
          for (const c of clause.namedChildren) {
            if (!c) continue;
            if (c.type === "identifier") {
              ctx.result.imports.push({ kind: "import", moduleSpecifier: spec, importedName: "default", localAlias: c.text, exportedName: null, line });
            } else if (c.type === "namespace_import") {
              const alias = c.namedChildren.find((x) => x && x.type === "identifier");
              ctx.result.imports.push({ kind: "import", moduleSpecifier: spec, importedName: "*", localAlias: alias?.text ?? null, exportedName: null, line });
            } else if (c.type === "named_imports") {
              for (const s of c.namedChildren) {
                if (!s || s.type !== "import_specifier") continue;
                const name = s.childForFieldName("name");
                const alias = s.childForFieldName("alias");
                ctx.result.imports.push({
                  kind: "import",
                  moduleSpecifier: spec,
                  importedName: name?.text ?? null,
                  localAlias: (alias ?? name)?.text ?? null,
                  exportedName: null,
                  line,
                });
              }
            }
          }
        } else if (spec) {
          // bare `import './x'` — side-effect import still creates a file dependency
          ctx.result.imports.push({ kind: "import", moduleSpecifier: spec, importedName: null, localAlias: null, exportedName: null, line });
        }
        return;
      }
      case "export_statement": {
        const source = n.childForFieldName("source");
        const spec = source ? stripQuotes(source.text) : null;
        const line = pos(n).line;
        const clause = n.namedChildren.find((c) => c && c.type === "export_clause");
        if (clause) {
          for (const s of clause.namedChildren) {
            if (!s || s.type !== "export_specifier") continue;
            const name = s.childForFieldName("name");
            const alias = s.childForFieldName("alias");
            ctx.result.imports.push({
              kind: spec ? "reexport" : "export",
              moduleSpecifier: spec,
              importedName: name?.text ?? null,
              localAlias: null,
              exportedName: (alias ?? name)?.text ?? null,
              line,
            });
          }
          return;
        }
        if (spec) {
          // export * from './x'
          ctx.result.imports.push({ kind: "reexport", moduleSpecifier: spec, importedName: "*", localAlias: null, exportedName: "*", line });
          return;
        }
        const decl = n.childForFieldName("declaration");
        if (decl) {
          visit(decl); // symbols inside detect export via jsIsExported
          // also record export rows for named declarations
          const nameNode = decl.childForFieldName("name");
          if (nameNode) {
            ctx.result.imports.push({ kind: "export", moduleSpecifier: null, importedName: null, localAlias: null, exportedName: nameNode.text, line });
          } else if (decl.type === "lexical_declaration" || decl.type === "variable_declaration") {
            for (const d of decl.namedChildren) {
              if (!d || d.type !== "variable_declarator") continue;
              const dn = d.childForFieldName("name");
              if (dn && dn.type === "identifier") {
                ctx.result.imports.push({ kind: "export", moduleSpecifier: null, importedName: null, localAlias: null, exportedName: dn.text, line });
              }
            }
          }
          return;
        }
        // export default <expr>
        const isDefault = n.children.some((c) => c && c.type === "default");
        if (isDefault) {
          ctx.result.imports.push({ kind: "export", moduleSpecifier: null, importedName: null, localAlias: null, exportedName: "default", line });
        }
        break;
      }
      case "call_expression": {
        const fn = n.childForFieldName("function");
        if (fn) {
          if (fn.type === "identifier") {
            addEdge(ctx, "call", fn, null, isLocallyBound(ctx, fn.text) ? `js:call+local` : `js:call`);
          } else if (fn.type === "member_expression") {
            const prop = fn.childForFieldName("property");
            const obj = fn.childForFieldName("object");
            // a call on a locally-bound receiver can never be classified from
            // globals (e.g. a parameter named `console` is NOT the platform
            // console — Codex round-1 #6): tag it for the resolver
            const rlocal = obj?.type === "identifier" && isLocallyBound(ctx, obj.text) ? "+rlocal" : "";
            if (prop && prop.type === "property_identifier") addEdge(ctx, "call", prop, obj?.text ?? null, `js:method-call${rlocal}`);
            if (obj) visit(obj);
          } else {
            visit(fn);
          }
        }
        const args = n.childForFieldName("arguments");
        if (args) visit(args);
        return;
      }
      case "new_expression": {
        const ctor = n.childForFieldName("constructor");
        if (ctor && ctor.type === "identifier") addEdge(ctx, "call", ctor, null, isLocallyBound(ctx, ctor.text) ? `js:new+local` : `js:new`);
        const args = n.childForFieldName("arguments");
        if (args) visit(args);
        return;
      }
      case "identifier": {
        // references to function-local bindings are intra-function noise — skip
        if (!isLocallyBound(ctx, n.text)) addEdge(ctx, "reference", n, null, `js:ref`);
        return;
      }
      case "assignment_expression": {
        // CommonJS exports: exports.foo = / module.exports.foo = / module.exports =
        const left = n.childForFieldName("left");
        if (left && left.type === "member_expression") {
          const t = left.text;
          const prop = left.childForFieldName("property");
          if (/^(module\.)?exports$/.test(left.childForFieldName("object")?.text ?? "") && prop) {
            ctx.result.imports.push({ kind: "export", moduleSpecifier: null, importedName: null, localAlias: null, exportedName: prop.text, line: pos(n).line });
          } else if (t === "module.exports") {
            ctx.result.imports.push({ kind: "export", moduleSpecifier: null, importedName: null, localAlias: null, exportedName: "default", line: pos(n).line });
          }
        }
        break;
      }
    }
    for (const c of n.namedChildren) if (c) visit(c);
  };
  visit(root);
}

// ── Python ───────────────────────────────────────────────────────────────────────

function extractPython(root: Node, ctx: Ctx): void {
  const visit = (n: Node): void => {
    if (n.type === "function_definition" || n.type === "lambda") {
      ctx.scopeStack.push(collectPyScopeBindings(n));
      try {
        visitInner(n);
      } finally {
        ctx.scopeStack.pop();
      }
      return;
    }
    if (PY_COMPREHENSION_TYPES.has(n.type)) {
      // PEP semantics: the LEFTMOST iterable is evaluated in the ENCLOSING
      // scope — visit it before the comprehension frame exists (round-2 #2),
      // then everything else (targets, body, later clauses) inside the frame.
      const children = n.namedChildren.filter((c): c is Node => c !== null);
      const firstFor = children.find((c) => c.type === "for_in_clause");
      const firstIter = firstFor?.childForFieldName("right") ?? null;
      if (firstIter) visit(firstIter);
      ctx.scopeStack.push({ bound: collectPyComprehensionBindings(n), globals: null });
      try {
        for (const c of children) {
          if (firstFor && c.id === firstFor.id) {
            for (const cc of firstFor.namedChildren) {
              if (cc && (!firstIter || cc.id !== firstIter.id)) visit(cc);
            }
          } else {
            visit(c);
          }
        }
      } finally {
        ctx.scopeStack.pop();
      }
      return;
    }
    visitInner(n);
  };
  const visitInner = (n: Node): void => {
    switch (n.type) {
      case "function_definition":
      case "class_definition": {
        const nameNode = n.childForFieldName("name");
        if (nameNode) {
          const topLevel = currentContainer(ctx) === -1;
          const exported = topLevel && !nameNode.text.startsWith("_"); // Python convention
          const kind = n.type === "class_definition" ? "class" : currentContainer(ctx) !== -1 ? "method" : "function";
          const idx = addSymbol(ctx, nameNode, n, kind, exported);
          ctx.containerStack.push(idx);
          const body = n.childForFieldName("body");
          if (body) visit(body);
          ctx.containerStack.pop();
          return;
        }
        break;
      }
      case "import_statement": {
        const line = pos(n).line;
        for (const c of n.namedChildren) {
          if (!c) continue;
          if (c.type === "dotted_name") {
            ctx.result.imports.push({ kind: "import", moduleSpecifier: c.text, importedName: "*", localAlias: c.text.split(".")[0], exportedName: null, line });
          } else if (c.type === "aliased_import") {
            const name = c.childForFieldName("name");
            const alias = c.childForFieldName("alias");
            ctx.result.imports.push({ kind: "import", moduleSpecifier: name?.text ?? null, importedName: "*", localAlias: alias?.text ?? null, exportedName: null, line });
          }
        }
        return;
      }
      case "import_from_statement": {
        const line = pos(n).line;
        const mod = n.childForFieldName("module_name");
        const spec = mod?.text ?? null;
        for (const c of n.namedChildren) {
          if (!c || c === mod) continue;
          if (c.type === "dotted_name" || c.type === "identifier") {
            ctx.result.imports.push({ kind: "import", moduleSpecifier: spec, importedName: c.text, localAlias: c.text, exportedName: null, line });
          } else if (c.type === "aliased_import") {
            const name = c.childForFieldName("name");
            const alias = c.childForFieldName("alias");
            ctx.result.imports.push({ kind: "import", moduleSpecifier: spec, importedName: name?.text ?? null, localAlias: alias?.text ?? null, exportedName: null, line });
          } else if (c.type === "wildcard_import") {
            ctx.result.imports.push({ kind: "import", moduleSpecifier: spec, importedName: "*", localAlias: null, exportedName: null, line });
          }
        }
        return;
      }
      case "call": {
        const fn = n.childForFieldName("function");
        if (fn) {
          if (fn.type === "identifier") {
            addEdge(ctx, "call", fn, null, isLocallyBound(ctx, fn.text) ? "py:call+local" : "py:call");
          } else if (fn.type === "attribute") {
            const attr = fn.childForFieldName("attribute");
            const obj = fn.childForFieldName("object");
            const rlocal = obj?.type === "identifier" && isLocallyBound(ctx, obj.text) ? "+rlocal" : "";
            if (attr) addEdge(ctx, "call", attr, obj?.text ?? null, `py:method-call${rlocal}`);
            if (obj) visit(obj);
          } else {
            visit(fn);
          }
        }
        const args = n.childForFieldName("arguments");
        if (args) visit(args);
        return;
      }
      case "identifier": {
        if (!isLocallyBound(ctx, n.text)) addEdge(ctx, "reference", n, null, "py:ref");
        return;
      }
    }
    for (const c of n.namedChildren) if (c) visit(c);
  };
  visit(root);
}

// ── PHP ──────────────────────────────────────────────────────────────────────────

function extractPhp(root: Node, ctx: Ctx): void {
  const visit = (n: Node): void => {
    switch (n.type) {
      case "function_definition":
      case "method_declaration": {
        const nameNode = n.childForFieldName("name");
        if (nameNode) {
          const kind = n.type === "method_declaration" ? "method" : "function";
          const idx = addSymbol(ctx, nameNode, n, kind, currentContainer(ctx) === -1);
          ctx.containerStack.push(idx);
          const body = n.childForFieldName("body");
          if (body) visit(body);
          ctx.containerStack.pop();
          return;
        }
        break;
      }
      case "class_declaration":
      case "interface_declaration":
      case "trait_declaration":
      case "enum_declaration": {
        const nameNode = n.childForFieldName("name");
        if (nameNode) {
          const idx = addSymbol(ctx, nameNode, n, n.type.replace("_declaration", ""), true);
          ctx.containerStack.push(idx);
          const body = n.childForFieldName("body");
          if (body) visit(body);
          ctx.containerStack.pop();
          return;
        }
        break;
      }
      case "namespace_use_declaration": {
        const line = pos(n).line;
        for (const c of n.namedChildren) {
          if (!c || c.type !== "namespace_use_clause") continue;
          const qn = c.namedChildren.find((x) => x && (x.type === "qualified_name" || x.type === "name"));
          const alias = c.childForFieldName("alias") ?? c.namedChildren.find((x) => x && x.type === "namespace_aliasing_clause")?.namedChildren[0];
          const full = qn?.text ?? null;
          const last = full ? full.split("\\").pop() ?? null : null;
          ctx.result.imports.push({ kind: "import", moduleSpecifier: full, importedName: last, localAlias: alias?.text ?? last, exportedName: null, line });
        }
        return;
      }
      case "require_expression":
      case "require_once_expression":
      case "include_expression":
      case "include_once_expression": {
        const str = n.namedChildren.find((c) => c && (c.type === "string" || c.type === "encapsed_string"));
        if (str) {
          ctx.result.imports.push({ kind: "import", moduleSpecifier: stripQuotes(str.text), importedName: "*", localAlias: null, exportedName: null, line: pos(n).line });
        }
        break;
      }
      case "function_call_expression": {
        const fn = n.childForFieldName("function");
        if (fn && (fn.type === "name" || fn.type === "qualified_name")) {
          addEdge(ctx, "call", fn, null, "php:call");
        } else if (fn) {
          visit(fn);
        }
        const args = n.childForFieldName("arguments");
        if (args) visit(args);
        return;
      }
      case "member_call_expression":
      case "nullsafe_member_call_expression": {
        const nameNode = n.childForFieldName("name");
        const obj = n.childForFieldName("object");
        if (nameNode) addEdge(ctx, "call", nameNode, obj?.text ?? null, "php:method-call");
        if (obj) visit(obj);
        const args = n.childForFieldName("arguments");
        if (args) visit(args);
        return;
      }
      case "scoped_call_expression": {
        const nameNode = n.childForFieldName("name");
        const scope = n.childForFieldName("scope");
        if (nameNode) addEdge(ctx, "call", nameNode, scope?.text ?? null, "php:static-call");
        const args = n.childForFieldName("arguments");
        if (args) visit(args);
        return;
      }
      case "object_creation_expression": {
        const cls = n.namedChildren.find((c) => c && (c.type === "name" || c.type === "qualified_name"));
        if (cls) addEdge(ctx, "call", cls, null, "php:new");
        break;
      }
      case "name": {
        addEdge(ctx, "reference", n, null, "php:ref");
        return;
      }
    }
    for (const c of n.namedChildren) if (c) visit(c);
  };
  visit(root);
}

// ── Java ─────────────────────────────────────────────────────────────────────────

function javaIsPublic(n: Node): boolean {
  const mods = n.namedChildren.find((c) => c && c.type === "modifiers");
  return mods ? /\bpublic\b/.test(mods.text) : false;
}

function extractJava(root: Node, ctx: Ctx): void {
  const visit = (n: Node): void => {
    switch (n.type) {
      case "class_declaration":
      case "interface_declaration":
      case "enum_declaration":
      case "record_declaration":
      case "annotation_type_declaration": {
        const nameNode = n.childForFieldName("name");
        if (nameNode) {
          const idx = addSymbol(ctx, nameNode, n, n.type.replace("_declaration", ""), javaIsPublic(n));
          ctx.containerStack.push(idx);
          const body = n.childForFieldName("body");
          if (body) visit(body);
          ctx.containerStack.pop();
          return;
        }
        break;
      }
      case "method_declaration":
      case "constructor_declaration": {
        const nameNode = n.childForFieldName("name");
        if (nameNode) {
          const idx = addSymbol(ctx, nameNode, n, "method", javaIsPublic(n));
          ctx.containerStack.push(idx);
          const body = n.childForFieldName("body");
          if (body) visit(body);
          ctx.containerStack.pop();
          return;
        }
        break;
      }
      case "import_declaration": {
        const qn = n.namedChildren.find((c) => c && (c.type === "scoped_identifier" || c.type === "identifier"));
        const isWildcard = n.children.some((c) => c && c.type === "asterisk");
        if (qn) {
          const full = qn.text;
          const last = full.split(".").pop() ?? full;
          ctx.result.imports.push({
            kind: "import",
            moduleSpecifier: full,
            importedName: isWildcard ? "*" : last,
            localAlias: isWildcard ? null : last,
            exportedName: null,
            line: pos(n).line,
          });
        }
        return;
      }
      case "method_invocation": {
        const nameNode = n.childForFieldName("name");
        const obj = n.childForFieldName("object");
        if (nameNode) addEdge(ctx, "call", nameNode, obj?.text ?? null, "java:call");
        if (obj) visit(obj);
        const args = n.childForFieldName("arguments");
        if (args) visit(args);
        return;
      }
      case "object_creation_expression": {
        const type = n.childForFieldName("type");
        if (type && type.type === "type_identifier") addEdge(ctx, "call", type, null, "java:new");
        const args = n.childForFieldName("arguments");
        if (args) visit(args);
        return;
      }
      case "identifier":
      case "type_identifier": {
        addEdge(ctx, "reference", n, null, "java:ref");
        return;
      }
    }
    for (const c of n.namedChildren) if (c) visit(c);
  };
  visit(root);
}

// ── Go ───────────────────────────────────────────────────────────────────────────

function goExported(name: string): boolean {
  return /^[A-Z]/.test(name); // Go semantics: uppercase initial = exported
}

function extractGo(root: Node, ctx: Ctx): void {
  const visit = (n: Node): void => {
    switch (n.type) {
      case "function_declaration":
      case "method_declaration": {
        const nameNode = n.childForFieldName("name");
        if (nameNode) {
          const idx = addSymbol(ctx, nameNode, n, n.type === "method_declaration" ? "method" : "function", goExported(nameNode.text));
          ctx.containerStack.push(idx);
          const body = n.childForFieldName("body");
          if (body) visit(body);
          ctx.containerStack.pop();
          return;
        }
        break;
      }
      case "type_spec": {
        const nameNode = n.childForFieldName("name");
        if (nameNode) {
          addSymbol(ctx, nameNode, n, "type", goExported(nameNode.text));
        }
        break;
      }
      case "import_spec": {
        const path = n.childForFieldName("path");
        const alias = n.childForFieldName("name");
        if (path) {
          const spec = stripQuotes(path.text);
          const base = spec.split("/").pop() ?? spec;
          ctx.result.imports.push({
            kind: "import",
            moduleSpecifier: spec,
            importedName: "*",
            localAlias: alias?.text ?? base,
            exportedName: null,
            line: pos(n).line,
          });
        }
        return;
      }
      case "call_expression": {
        const fn = n.childForFieldName("function");
        if (fn) {
          if (fn.type === "identifier") {
            addEdge(ctx, "call", fn, null, "go:call");
          } else if (fn.type === "selector_expression") {
            const field = fn.childForFieldName("field");
            const operand = fn.childForFieldName("operand");
            if (field) addEdge(ctx, "call", field, operand?.text ?? null, "go:method-call");
            if (operand) visit(operand);
          } else {
            visit(fn);
          }
        }
        const args = n.childForFieldName("arguments");
        if (args) visit(args);
        return;
      }
      case "identifier":
      case "type_identifier": {
        addEdge(ctx, "reference", n, null, "go:ref");
        return;
      }
    }
    for (const c of n.namedChildren) if (c) visit(c);
  };
  visit(root);
}

// ── entry ────────────────────────────────────────────────────────────────────────

export function extract(root: Node, lang: LangId): ExtractResult {
  const result: ExtractResult = { symbols: [], imports: [], edges: [], errorCount: 0 };
  const ctx: Ctx = { lang, result, containerStack: [], scopeStack: [] };
  switch (lang) {
    case "javascript":
    case "typescript":
    case "tsx":
      extractJsFamily(root, ctx);
      break;
    case "python":
      extractPython(root, ctx);
      break;
    case "php":
      extractPhp(root, ctx);
      break;
    case "java":
      extractJava(root, ctx);
      break;
    case "go":
      extractGo(root, ctx);
      break;
  }
  result.errorCount = countErrors(root);
  return result;
}
