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
  /** Declared/new-bound TYPE of the receiver when extraction could see one
   *  (param annotation, `x = new T()`, typed class field, PHP static scope) —
   *  a NAME, verified against class symbols only at resolve time (a capture
   *  that is not actually a class falls through to the untyped flow). */
  receiverType: string | null;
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
 *  "not local" even when an enclosing function binds the same name.
 *  `types` maps a bound name to its DECLARED type name when the binding form
 *  showed one (annotation / `new T()` initializer) — P1a receiver typing. */
interface ScopeFrame {
  bound: Set<string>;
  globals: Set<string> | null;
  /** name → ANNOTATION-declared type (survives reassignment: the annotation
   *  constrains every later write). */
  types: Map<string, string> | null;
  /** name → type INFERRED from a `new T()` / `T()` initializer — honored only
   *  while un-poisoned (a visible reassignment kills the inference: the second
   *  write may bind anything — Codex P1a #3). */
  inferred: Map<string, string> | null;
  /** names reassigned within this frame's subtree — poisons `inferred` only. */
  poisoned: Set<string> | null;
  /** TS type-parameter names of this function — `function f<T>(x: T)` must not
   *  resolve T against a same-name class elsewhere (Codex P1a #2). */
  typeParams: Set<string> | null;
  /** PHP frames: functions do NOT capture enclosing locals — the typed lookup
   *  stops here instead of walking out (Codex P1a #5). */
  opaque?: boolean;
}

const EMPTY_FRAME_EXTRAS = { types: null, inferred: null, poisoned: null, typeParams: null } as const;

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
  /** Module-level `x = new T()` / annotated bindings (no frame exists there). */
  moduleTypes: Map<string, string>;
  /** Module-level names written MORE than once — inference poisoned. */
  modulePoisoned: Set<string>;
  /** Declared field types of the ENCLOSING class(es) — `this.x` / `self.x` /
   *  `$this->x` receivers look up the innermost map. Pushed per class visit. */
  classFieldTypes: Array<Map<string, string>>;
  /** TS CLASS type parameters (`class Box<T>`) — T is a type variable, never
   *  a project class (round-2 #5). Pushed per class visit alongside fields. */
  classTypeParams: Array<Set<string>>;
  /** JS only: whether `this` in the current function context is the class
   *  instance (instance method, or arrow inheriting one). Static methods and
   *  plain nested functions get `false` — their `this` is NOT the instance,
   *  so class field types must not apply (Codex P1a #6). */
  thisCtx: boolean[];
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

/** A candidate TYPE name is only trustable when no enclosing frame binds that
 *  name as a VALUE or declares it as a TYPE PARAMETER — `new Engine()` under
 *  `function f(Engine)` constructs the parameter, not the imported class, and
 *  `f<Engine>(x: Engine)` names a type variable (Codex P1a #2). Local classes
 *  are top-level-unresolvable anyway, so dropping shadowed names loses nothing. */
function typeNameTrustable(ctx: Ctx, typeName: string): boolean {
  // a module-level REBINDING of the class name (`Engine = other()`) breaks the
  // name→class link for every later `new Engine()` (round-2 #6)
  if (ctx.modulePoisoned.has(typeName)) return false;
  for (const tp of ctx.classTypeParams) if (tp.has(typeName)) return false; // class Box<T> (round-2 #5)
  for (let i = ctx.scopeStack.length - 1; i >= 0; i--) {
    const frame = ctx.scopeStack[i];
    if (frame.typeParams?.has(typeName)) return false;
    if (frame.globals?.has(typeName)) return true; // explicitly module-scoped
    if (frame.bound.has(typeName)) return false;
  }
  return true;
}

/** The receiver's declared type name, if extraction can see one: a field of
 *  the enclosing class (`this.x`/`self.x`/`$this->x`), or a scope binding whose
 *  declaration carried a type. An INNERMOST binding without a type BLOCKS
 *  outer lookups (the name is rebound); a reassigned name keeps only its
 *  ANNOTATION type (inference is poisoned); module-level bindings are the
 *  last resort. Returns a bare name — the resolver verifies it is a class. */
function declaredTypeOf(ctx: Ctx, receiverRaw: string | null): string | null {
  if (!receiverRaw) return null;
  const receiver = receiverRaw.replace(/\s+/g, ""); // `this . x` — identifiers cannot contain spaces
  const field = /^(?:this|self)\.#?(\w+)$/.exec(receiver) ?? /^\$this->(\w+)$/.exec(receiver);
  if (field) {
    // JS: only when `this` is provably the instance (instance method / arrow
    // inside one). Python `self` closes over the method's self (valid in
    // nested defs); PHP closures bind $this — both stay permissive, with the
    // rare own-`self`-param shadow documented as a residual (Codex P1a #6).
    if (ctx.lang !== "python" && ctx.lang !== "php" && !(ctx.thisCtx.length && ctx.thisCtx[ctx.thisCtx.length - 1])) return null;
    const fields = ctx.classFieldTypes.length ? ctx.classFieldTypes[ctx.classFieldTypes.length - 1] : null;
    const t = fields?.get(field[1]) ?? null;
    return t && typeNameTrustable(ctx, t) ? t : null;
  }
  if (!/^\$?\w+$/.test(receiver)) return null; // simple identifiers only ($x for PHP)
  let t: string | null = null;
  let found = false;
  for (let i = ctx.scopeStack.length - 1; i >= 0 && !found; i--) {
    const frame = ctx.scopeStack[i];
    if (frame.globals?.has(receiver)) break; // rebound to module scope
    if (frame.bound.has(receiver) || frame.types?.has(receiver) || frame.inferred?.has(receiver)) {
      t = frame.types?.get(receiver) ?? (frame.poisoned?.has(receiver) ? null : frame.inferred?.get(receiver) ?? null);
      found = true;
      break;
    }
    if (frame.opaque) return null; // PHP: no capture of enclosing locals
  }
  if (!found) t = ctx.modulePoisoned.has(receiver) ? null : ctx.moduleTypes.get(receiver) ?? null;
  return t && typeNameTrustable(ctx, t) ? t : null;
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

function addEdge(ctx: Ctx, kind: "call" | "reference", nameNode: Node, receiver: string | null, provenance: string, receiverType: string | null = null): void {
  const p = pos(nameNode);
  ctx.result.edges.push({
    kind,
    name: nameNode.text,
    receiver: receiver ? receiver.slice(0, MAX_RECEIVER_CHARS) : null,
    receiverType,
    line: p.line,
    col: p.col,
    byte: nameNode.startIndex,
    containerIdx: currentContainer(ctx),
    provenance,
  });
}

/** Bare type name off a JS/TS annotation: unwraps type_annotation and generics
 *  (`Foo<T>` → Foo). Qualified names (`ns.Foo`), unions, arrays etc. are
 *  DROPPED, never shortened — `ns.Foo` cut to `Foo` would resolve against an
 *  unrelated local `Foo` (Codex P1a #1): a wrong single name resolves to a
 *  wrong class, while "no type" just falls through to the untyped flow. */
function jsTypeName(typeNode: Node | null): string | null {
  let t = typeNode;
  if (t && t.type === "type_annotation") t = t.namedChildren[0] ?? null;
  if (t && t.type === "generic_type") t = t.childForFieldName("name") ?? t.namedChildren[0] ?? null;
  if (!t) return null;
  return t.type === "type_identifier" || t.type === "identifier" ? t.text : null;
}

/** Constructor name off a `new T()` initializer — INFERRED (poisonable). */
function jsNewTypeName(value: Node | null): string | null {
  if (value && value.type === "new_expression") {
    const ctor = value.childForFieldName("constructor");
    if (ctor && ctor.type === "identifier") return ctor.text;
  }
  return null;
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
  const types = new Map<string, string>();
  const inferred = new Map<string, string>();
  const poisoned = new Set<string>();
  // TS type parameters: `function f<T>()` — T is a type variable, never a class
  const typeParams = new Set<string>();
  const tp = fnNode.childForFieldName("type_parameters");
  for (const c of tp?.namedChildren ?? []) {
    const nm = c?.childForFieldName("name");
    if (nm) typeParams.add(nm.text);
  }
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
    else {
      for (const c of params.namedChildren) {
        if (!c) continue;
        collectJsPatternNames(c, out);
        // annotated simple parameter → declared receiver type (P1a)
        if (c.type === "required_parameter" || c.type === "optional_parameter") {
          const pattern = c.childForFieldName("pattern");
          const t = jsTypeName(c.childForFieldName("type"));
          if (pattern?.type === "identifier" && t) types.set(pattern.text, t);
        }
      }
    }
  }
  const body = fnNode.childForFieldName("body");
  if (!body) return { bound: out, globals: null, types, inferred, poisoned, typeParams };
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
        if (nm) {
          collectJsPatternNames(nm, out);
          if (nm.type === "identifier") {
            const ann = jsTypeName(d.childForFieldName("type"));
            if (ann) types.set(nm.text, ann);
            else {
              const nw = jsNewTypeName(d.childForFieldName("value"));
              if (nw) inferred.set(nm.text, nw);
            }
          }
        }
      }
    } else if (n.type === "assignment_expression" || n.type === "augmented_assignment_expression") {
      // any visible reassignment kills constructor-INFERRED types — the second
      // write may bind anything (annotations survive: TS enforces them);
      // destructuring assignments write every bound name (round-2 #7)
      const left = n.childForFieldName("left");
      if (left?.type === "identifier") poisoned.add(left.text);
      else if (left && (left.type === "object_pattern" || left.type === "array_pattern")) collectJsPatternNames(left, poisoned);
    } else if (n.type === "update_expression") {
      const arg = n.childForFieldName("argument");
      if (arg?.type === "identifier") poisoned.add(arg.text);
    }
    for (const c of n.namedChildren) if (c) scan(c);
  };
  scan(body);
  return { bound: out, globals: null, types, inferred, poisoned, typeParams };
}

const JS_BLOCK_SCOPE_TYPES = new Set(["statement_block", "for_statement", "for_in_statement", "catch_clause", "switch_body"]);

/** BLOCK-frame bindings — only what THIS node itself declares (nested blocks
 *  collect their own when visited): direct `let`/`const` declarators, direct
 *  class declarations, a for-of/for-in DECLARED left pattern, a for(;;)
 *  lexical initializer, a catch parameter. */
function collectJsBlockBindings(n: Node): ScopeFrame {
  const out = new Set<string>();
  const types = new Map<string, string>();
  const inferred = new Map<string, string>();
  const poisoned = new Set<string>();
  const declarators = (decl: Node): void => {
    for (const d of decl.namedChildren) {
      if (!d || d.type !== "variable_declarator") continue;
      const nm = d.childForFieldName("name");
      if (nm) {
        collectJsPatternNames(nm, out);
        if (nm.type === "identifier") {
          const ann = jsTypeName(d.childForFieldName("type"));
          if (ann) types.set(nm.text, ann);
          else {
            const nw = jsNewTypeName(d.childForFieldName("value"));
            if (nw) inferred.set(nm.text, nw);
          }
        }
      }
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
  if (inferred.size) {
    // reassignments anywhere in the block's subtree (stopping at nested
    // function scopes) poison this block's inferences
    const scan = (c: Node): void => {
      if (JS_FN_SCOPE_TYPES.has(c.type)) return;
      if (c.type === "assignment_expression" || c.type === "augmented_assignment_expression") {
        const left = c.childForFieldName("left");
        if (left?.type === "identifier") poisoned.add(left.text);
        else if (left && (left.type === "object_pattern" || left.type === "array_pattern")) collectJsPatternNames(left, poisoned);
      } else if (c.type === "update_expression") {
        const arg = c.childForFieldName("argument");
        if (arg?.type === "identifier") poisoned.add(arg.text);
      }
      for (const cc of c.namedChildren) if (cc) scan(cc);
    };
    scan(n);
  }
  return { bound: out, globals: null, types, inferred, poisoned, typeParams: null };
}

/** Bare Python type name off a `type` annotation node — identifiers only
 *  (Optional[T]/unions/strings are skipped: no type beats a wrong type). */
function pyTypeName(typeNode: Node | null): string | null {
  if (!typeNode) return null;
  const inner = typeNode.type === "type" ? typeNode.namedChildren[0] ?? null : typeNode;
  return inner && inner.type === "identifier" ? inner.text : null;
}

/** Type of a Python assignment's right side: `T(...)` constructor-style call.
 *  Captured unconditionally — the resolver only honors it when the name really
 *  is a class, so `x = get_foo()` falls through harmlessly. */
function pyCallTypeName(right: Node | null): string | null {
  if (!right || right.type !== "call") return null;
  const fn = right.childForFieldName("function");
  return fn && fn.type === "identifier" ? fn.text : null;
}

/** Names a Python parameter list binds (names only, never default values).
 *  `types` (optional) collects annotated parameter types alongside. */
function collectPyParamNames(params: Node, out: Set<string>, types: Map<string, string> | null = null): void {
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
        if (nm && c.type === "typed_default_parameter") {
          const t = pyTypeName(c.childForFieldName("type"));
          if (t && types) types.set(nm.text, t);
        }
        break;
      }
      case "typed_parameter": {
        const id = c.namedChildren.find((x) => x && x.type === "identifier");
        if (id) out.add(id.text);
        if (id && types) {
          const t = pyTypeName(c.childForFieldName("type"));
          if (t) types.set(id.text, t);
        }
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
  const types = new Map<string, string>();
  const inferred = new Map<string, string>();
  const poisoned = new Set<string>();
  // any SECOND write to a name kills its type: Python annotations are not
  // enforced, so even an annotated name can be rebound to anything (P1a #3)
  const assigned = new Set<string>();
  const kill = (name: string): void => {
    if (assigned.has(name)) {
      types.delete(name);
      inferred.delete(name);
      poisoned.add(name);
    }
    assigned.add(name);
  };
  const killTargets = (target: Node): void => {
    const tmp = new Set<string>();
    collectPyTargetNames(target, tmp);
    for (const nm of tmp) kill(nm);
  };
  const params = fnNode.childForFieldName("parameters");
  if (params) collectPyParamNames(params, out, types);
  // a parameter binding IS the first write — the body's first assignment to a
  // param must already count as a REassignment and kill its annotation
  // (Python annotations are unenforced — Codex P1a round-2 #1)
  for (const p of out) assigned.add(p);
  const body = fnNode.childForFieldName("body");
  if (!body) return { bound: out, globals, types, inferred, poisoned, typeParams: null };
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
        // `x: T = …` / `x = T(…)` — declared or constructor-bound type; a
        // SECOND write to the same name kills it (kill() above)
        if (left?.type === "identifier") {
          const name = left.text;
          if (n.type === "assignment" && !assigned.has(name)) {
            const ann = pyTypeName(n.childForFieldName("type"));
            const inf = pyCallTypeName(n.childForFieldName("right"));
            if (ann) types.set(name, ann);
            else if (inf) inferred.set(name, inf);
            assigned.add(name);
          } else {
            kill(name);
          }
        } else if (left) {
          killTargets(left); // tuple/starred rebinds
        }
        break; // right side may contain walrus
      }
      case "named_expression": {
        // walrus  x := ...
        const nm = n.childForFieldName("name");
        if (nm) {
          collectPyTargetNames(nm, out);
          killTargets(nm);
        }
        break;
      }
      case "for_statement": {
        const left = n.childForFieldName("left");
        if (left) {
          collectPyTargetNames(left, out);
          killTargets(left);
        }
        break;
      }
      case "as_pattern": {
        // with open(f) as fh / except E as e
        const alias = n.childForFieldName("alias");
        if (alias) {
          collectPyTargetNames(alias, out);
          killTargets(alias);
        }
        break;
      }
    }
    for (const c of n.namedChildren) if (c) scan(c);
  };
  scan(body);
  for (const name of globals) {
    out.delete(name);
    types.delete(name);
    inferred.delete(name);
  }
  for (const name of nonlocals) {
    out.delete(name);
    types.delete(name);
    inferred.delete(name);
  }
  return { bound: out, globals, types, inferred, poisoned, typeParams: null };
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

/** Declared field types of one class body (P1a `this.x` receiver typing):
 *  typed/new-initialized field definitions, TS constructor parameter
 *  properties, and constructor-body `this.x = new T()` assignments. */
function collectJsClassFieldTypes(classNode: Node): Map<string, string> {
  const types = new Map<string, string>();
  const declared = new Set<string>(); // annotation-declared — survives ctor writes
  const dead = new Set<string>(); // conflicting ctor inferences — dropped
  const fieldKey = (raw: string): string => raw.replace(/^#/, ""); // lookup regex strips `#`
  const body = classNode.childForFieldName("body");
  if (!body) return types;
  for (const m of body.namedChildren) {
    if (!m) continue;
    if (m.type === "public_field_definition" || m.type === "field_definition") {
      const nm = m.childForFieldName("name");
      if (!nm || (nm.type !== "property_identifier" && nm.type !== "private_property_identifier")) continue;
      const ann = jsTypeName(m.childForFieldName("type"));
      const t = ann ?? jsNewTypeName(m.childForFieldName("value"));
      if (t) {
        types.set(fieldKey(nm.text), t);
        if (ann) declared.add(fieldKey(nm.text));
      }
    } else if (m.type === "method_definition" && m.childForFieldName("name")?.text === "constructor") {
      // TS parameter properties: constructor(private/readonly x: T) declares field x
      const params = m.childForFieldName("parameters");
      for (const c of params?.namedChildren ?? []) {
        if (!c || (c.type !== "required_parameter" && c.type !== "optional_parameter")) continue;
        const hasModifier = c.children.some((x) => x && (x.type === "accessibility_modifier" || x.type === "readonly"));
        const pattern = c.childForFieldName("pattern");
        const t = jsTypeName(c.childForFieldName("type"));
        if (hasModifier && pattern?.type === "identifier" && t) {
          types.set(pattern.text, t);
          declared.add(pattern.text);
        }
      }
    }
  }
  // INFERRED field types hold only under single-write discipline across the
  // WHOLE class: a field initializer counts as a write, and a `this.x = …`
  // in ANY method (not just the constructor) is a write too — a second write
  // of any shape kills the inference; declared annotations survive (TS
  // enforces them) — Codex P1a round-2 #3.
  const seen = new Set<string>();
  const write = (key: string, t: string | null): void => {
    if (declared.has(key) || dead.has(key)) return;
    if (seen.has(key)) {
      types.delete(key);
      dead.add(key);
      return;
    }
    seen.add(key);
    if (t) types.set(key, t);
  };
  for (const m of body.namedChildren) {
    if (!m) continue;
    if (m.type === "public_field_definition" || m.type === "field_definition") {
      const nm = m.childForFieldName("name");
      if (nm && (nm.type === "property_identifier" || nm.type === "private_property_identifier") && m.childForFieldName("value")) {
        // the initializer write itself (its type was already captured above)
        if (!declared.has(fieldKey(nm.text))) seen.add(fieldKey(nm.text));
      }
    } else if (m.type === "method_definition") {
      const mbody = m.childForFieldName("body");
      const scan = (n2: Node): void => {
        // arrows inherit the method's `this` — their writes COUNT (round-3 #2);
        // only non-arrow nested functions have their own `this`
        if (JS_FN_SCOPE_TYPES.has(n2.type) && n2.type !== "arrow_function") return;
        const thisProp = (target: Node | null): string | null => {
          const propN = target?.childForFieldName("property");
          return target?.type === "member_expression" &&
            target.childForFieldName("object")?.type === "this" &&
            propN && (propN.type === "property_identifier" || propN.type === "private_property_identifier")
            ? fieldKey(propN.text)
            : null;
        };
        if (n2.type === "assignment_expression" || n2.type === "augmented_assignment_expression") {
          const key = thisProp(n2.childForFieldName("left"));
          if (key) write(key, n2.type === "assignment_expression" ? jsNewTypeName(n2.childForFieldName("right")) : null);
        } else if (n2.type === "update_expression") {
          const key = thisProp(n2.childForFieldName("argument"));
          if (key) write(key, null); // this.x++ is a write too
        }
        for (const c2 of n2.namedChildren) if (c2) scan(c2);
      };
      if (mbody) scan(mbody);
    }
  }
  return types;
}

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
    let pushedThis = false;
    if (JS_FN_SCOPE_TYPES.has(n.type)) {
      ctx.scopeStack.push(collectJsFunctionBindings(n));
      // `this` validity for class-field typing: CLASS instance methods yes
      // (an object-literal method's `this` is the literal, not the class —
      // round-2 #4: parent must be a class_body), arrows inherit, everything
      // else (incl. STATIC methods) no (Codex P1a #6)
      const flag =
        n.type === "method_definition"
          ? n.parent?.type === "class_body" && !n.children.some((c) => c && c.type === "static")
          : n.type === "arrow_function"
            ? ctx.thisCtx.length > 0 && ctx.thisCtx[ctx.thisCtx.length - 1]
            : false;
      ctx.thisCtx.push(flag);
      pushedThis = true;
    } else if (JS_BLOCK_SCOPE_TYPES.has(n.type)) {
      const frame = collectJsBlockBindings(n);
      if (!frame.bound.size) {
        visitInner(n);
        return;
      }
      ctx.scopeStack.push(frame);
    } else {
      visitInner(n);
      return;
    }
    try {
      visitInner(n);
    } finally {
      ctx.scopeStack.pop();
      if (pushedThis) ctx.thisCtx.pop();
    }
  };
  const visitInner = (n: Node): void => {
    const defKind = JS_DEF_KINDS[n.type];
    if (defKind) {
      const nameNode = n.childForFieldName("name");
      if (nameNode) {
        const idx = addSymbol(ctx, nameNode, n, defKind, jsIsExported(n));
        ctx.containerStack.push(idx);
        // class body: declared field types feed `this.x` receiver typing (P1a);
        // the class's own type parameters are type VARIABLES (round-2 #5)
        const isClass = defKind === "class";
        if (isClass) {
          ctx.classFieldTypes.push(collectJsClassFieldTypes(n));
          const ctp = new Set<string>();
          for (const c of n.childForFieldName("type_parameters")?.namedChildren ?? []) {
            const nm = c?.childForFieldName("name");
            if (nm) ctp.add(nm.text);
          }
          ctx.classTypeParams.push(ctp);
        }
        for (const c of n.namedChildren) if (c && c !== nameNode) visit(c);
        if (isClass) {
          ctx.classFieldTypes.pop();
          ctx.classTypeParams.pop();
        }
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
          // module-level typed/new-bound variable — no scope frame exists there
          // (container check: a class/namespace body is NOT module level)
          if (ctx.scopeStack.length === 0 && currentContainer(ctx) === -1) {
            const t = jsTypeName(n.childForFieldName("type")) ?? jsNewTypeName(value);
            if (t) ctx.moduleTypes.set(nameNode.text, t);
          }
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
            if (prop && prop.type === "property_identifier") {
              addEdge(ctx, "call", prop, obj?.text ?? null, `js:method-call${rlocal}`, declaredTypeOf(ctx, obj?.text ?? null));
            }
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
      case "update_expression": {
        // x++ / --x is a write too (round-2 #7)
        const arg = n.childForFieldName("argument");
        if (arg?.type === "identifier" && !isLocallyBound(ctx, arg.text)) {
          ctx.moduleTypes.delete(arg.text);
          ctx.modulePoisoned.add(arg.text);
        }
        break;
      }
      case "assignment_expression": {
        // a write to a name NOT bound by any enclosing frame reaches the
        // module binding — poison it even from inside a nested block
        // (round-2 #7: `let e = new Engine(); { e = other(); }`)
        const leftId = n.childForFieldName("left");
        if (leftId?.type === "identifier" && !isLocallyBound(ctx, leftId.text)) {
          ctx.moduleTypes.delete(leftId.text);
          ctx.modulePoisoned.add(leftId.text);
        } else if (leftId && (leftId.type === "object_pattern" || leftId.type === "array_pattern")) {
          // destructuring assignment writes every bound name (round-2 #7)
          const names = new Set<string>();
          collectJsPatternNames(leftId, names);
          for (const nm of names) {
            if (!isLocallyBound(ctx, nm)) {
              ctx.moduleTypes.delete(nm);
              ctx.modulePoisoned.add(nm);
            }
          }
        }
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

/** Declared field types of one Python class (P1a `self.x` receiver typing):
 *  class-body `x: T` annotations and `self.x = T(…)` / `self.x: T = …`
 *  assignments in any method. Nested classes collect their own. */
function collectPyClassFieldTypes(classNode: Node): Map<string, string> {
  const types = new Map<string, string>();
  const seen = new Set<string>();
  const dead = new Set<string>();
  const put = (name: string, t: string | null): void => {
    if (dead.has(name)) return;
    if (seen.has(name)) {
      // a SECOND write to the field (typed or not) makes the inference unsafe
      types.delete(name);
      dead.add(name);
      return;
    }
    seen.add(name);
    if (t) types.set(name, t);
  };
  const body = classNode.childForFieldName("body");
  if (!body) return types;
  const scan = (n: Node): void => {
    if (n.type === "class_definition" && n.id !== classNode.id) return;
    if (n.type === "assignment" || n.type === "augmented_assignment") {
      const left = n.childForFieldName("left");
      const t = n.type === "assignment" ? pyTypeName(n.childForFieldName("type")) ?? pyCallTypeName(n.childForFieldName("right")) : null;
      if (left) {
        if (left.type === "attribute" && left.childForFieldName("object")?.text === "self") {
          const attr = left.childForFieldName("attribute");
          if (attr) put(attr.text, t);
        } else if (left.type === "identifier" && n.parent?.parent?.id === body.id) {
          // class-body-level attribute annotation (`x: T`), not a method local
          put(left.text, t);
        }
      }
    }
    for (const c of n.namedChildren) if (c) scan(c);
  };
  scan(body);
  return types;
}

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
      ctx.scopeStack.push({ bound: collectPyComprehensionBindings(n), globals: null, ...EMPTY_FRAME_EXTRAS });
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
          const isClass = n.type === "class_definition";
          const kind = isClass ? "class" : currentContainer(ctx) !== -1 ? "method" : "function";
          const idx = addSymbol(ctx, nameNode, n, kind, exported);
          ctx.containerStack.push(idx);
          if (isClass) ctx.classFieldTypes.push(collectPyClassFieldTypes(n));
          const body = n.childForFieldName("body");
          if (body) visit(body);
          if (isClass) ctx.classFieldTypes.pop();
          ctx.containerStack.pop();
          return;
        }
        break;
      }
      case "assignment":
      case "augmented_assignment": {
        const left = n.childForFieldName("left");
        if (left?.type === "identifier") {
          const name = left.text;
          // module-level `x: T = …` / `x = T(…)` — no scope frame exists there.
          // Container check: a class suite pushes NO frame, so scopeStack alone
          // would leak class attributes into module scope (Codex P1a #4); a
          // SECOND write poisons (Python annotations are not enforced).
          if (ctx.scopeStack.length === 0 && currentContainer(ctx) === -1) {
            if (n.type === "assignment" && !ctx.moduleTypes.has(name) && !ctx.modulePoisoned.has(name)) {
              const t = pyTypeName(n.childForFieldName("type")) ?? pyCallTypeName(n.childForFieldName("right"));
              if (t) ctx.moduleTypes.set(name, t);
              else ctx.modulePoisoned.add(name); // untyped first write still counts as a write
            } else {
              ctx.moduleTypes.delete(name);
              ctx.modulePoisoned.add(name);
            }
          } else if (ctx.scopeStack.some((f) => f.globals?.has(name))) {
            // `global x; x = …` inside a function WRITES the module binding —
            // call order is unknowable statically, so the type dies (round-3 #4)
            ctx.moduleTypes.delete(name);
            ctx.modulePoisoned.add(name);
          }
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
            if (attr) addEdge(ctx, "call", attr, obj?.text ?? null, `py:method-call${rlocal}`, declaredTypeOf(ctx, obj?.text ?? null));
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

/** Bare PHP type name: unwraps nullable `?`; qualified/namespaced names are
 *  DROPPED, never shortened (`\Vendor\Foo` cut to `Foo` would resolve against
 *  an unrelated local `Foo` — Codex P1a #1); unions/intersections skipped. */
function phpTypeName(typeNode: Node | null): string | null {
  if (!typeNode) return null;
  let t = typeNode;
  if (t.type === "optional_type") t = t.namedChildren[0] ?? t;
  if (t.type === "named_type") t = t.namedChildren[0] ?? t;
  return t.type === "name" ? t.text : null;
}

/** Bare constructor name off `new T()` — bare `name` only (qualified dropped). */
function phpNewTypeName(right: Node | null): string | null {
  if (!right || right.type !== "object_creation_expression") return null;
  const cls = right.namedChildren.find((c) => c && c.type === "name");
  return cls?.text ?? null;
}

/** One PHP function frame: typed params + `$x = new T()` locals, with
 *  reassignment poisoning. `opaque` — PHP functions do NOT capture enclosing
 *  locals, so the typed lookup must stop at this frame (Codex P1a #5; closure
 *  `use` imports are a documented miss). Keys keep the `$`. */
function collectPhpFnFrame(fnNode: Node, opaque = true): ScopeFrame {
  const types = new Map<string, string>();
  const inferred = new Map<string, string>();
  const poisoned = new Set<string>();
  const assigned = new Set<string>();
  // ALL params/locals register in `bound` — a TRANSPARENT (arrow) frame must
  // still shadow an outer typed variable of the same name (round-3 #1)
  const bound = new Set<string>();
  const params = fnNode.childForFieldName("parameters");
  for (const c of params?.namedChildren ?? []) {
    if (!c || (c.type !== "simple_parameter" && c.type !== "property_promotion_parameter")) continue;
    const nm = c.childForFieldName("name");
    if (nm) bound.add(nm.text);
    const t = phpTypeName(c.childForFieldName("type"));
    if (nm && t) types.set(nm.text, t);
  }
  const body = fnNode.childForFieldName("body");
  const scan = (n: Node): void => {
    if ((n.type === "function_definition" || n.type === "method_declaration" || n.type === "anonymous_function_creation_expression" || n.type === "arrow_function") && n.id !== fnNode.id) return;
    if (n.type === "assignment_expression" || n.type === "augmented_assignment_expression") {
      const left = n.childForFieldName("left");
      if (left?.type === "variable_name") {
        const name = left.text;
        bound.add(name);
        const t = n.type === "assignment_expression" ? phpNewTypeName(n.childForFieldName("right")) : null;
        if (assigned.has(name) || types.has(name)) {
          // second write — or a write over a typed PARAM (PHP enforces the
          // type only at entry, a reassignment can bind anything)
          types.delete(name);
          inferred.delete(name);
          poisoned.add(name);
        } else if (t) {
          inferred.set(name, t);
        }
        assigned.add(name);
      }
    }
    for (const c of n.namedChildren) if (c) scan(c);
  };
  if (body) scan(body);
  return { bound, globals: null, types, inferred, poisoned, typeParams: null, opaque };
}

/** Declared property types of one PHP class (P1a `$this->x` receiver typing):
 *  typed property declarations + PHP 8 constructor property promotion. */
function collectPhpClassFieldTypes(classNode: Node): Map<string, string> {
  const types = new Map<string, string>();
  const body = classNode.childForFieldName("body");
  for (const m of body?.namedChildren ?? []) {
    if (!m) continue;
    if (m.type === "property_declaration") {
      const t = phpTypeName(m.childForFieldName("type"));
      if (!t) continue;
      for (const el of m.namedChildren) {
        if (el?.type !== "property_element") continue;
        const nm = el.namedChildren.find((c) => c && c.type === "variable_name");
        if (nm) types.set(nm.text.replace(/^\$/, ""), t);
      }
    } else if (m.type === "method_declaration" && m.childForFieldName("name")?.text === "__construct") {
      const params = m.childForFieldName("parameters");
      for (const c of params?.namedChildren ?? []) {
        if (c?.type !== "property_promotion_parameter") continue;
        const nm = c.childForFieldName("name");
        const t = phpTypeName(c.childForFieldName("type"));
        if (nm && t) types.set(nm.text.replace(/^\$/, ""), t);
      }
    }
  }
  return types;
}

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
          // PHP has no shared scope frames — push a types-only OPAQUE frame so
          // declaredTypeOf sees typed params and `$x = new T()` locals but
          // never inherits an enclosing function's locals
          ctx.scopeStack.push(collectPhpFnFrame(n));
          const body = n.childForFieldName("body");
          if (body) visit(body);
          ctx.scopeStack.pop();
          ctx.containerStack.pop();
          return;
        }
        break;
      }
      case "anonymous_function_creation_expression":
      case "arrow_function": {
        // PHP closures do NOT inherit enclosing locals (frame isolation —
        // Codex P1a round-2 #2; `use` imports are a documented miss). Arrow
        // functions DO auto-capture, so their frame stays transparent.
        ctx.scopeStack.push(collectPhpFnFrame(n, /* opaque */ n.type !== "arrow_function"));
        try {
          for (const c of n.namedChildren) if (c) visit(c);
        } finally {
          ctx.scopeStack.pop();
        }
        return;
      }
      case "class_declaration":
      case "interface_declaration":
      case "trait_declaration":
      case "enum_declaration": {
        const nameNode = n.childForFieldName("name");
        if (nameNode) {
          const idx = addSymbol(ctx, nameNode, n, n.type.replace("_declaration", ""), true);
          ctx.containerStack.push(idx);
          ctx.classFieldTypes.push(collectPhpClassFieldTypes(n));
          const body = n.childForFieldName("body");
          if (body) visit(body);
          ctx.classFieldTypes.pop();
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
        if (nameNode) addEdge(ctx, "call", nameNode, obj?.text ?? null, "php:method-call", declaredTypeOf(ctx, obj?.text ?? null));
        if (obj) visit(obj);
        const args = n.childForFieldName("arguments");
        if (args) visit(args);
        return;
      }
      case "scoped_call_expression": {
        const nameNode = n.childForFieldName("name");
        const scope = n.childForFieldName("scope");
        // `Foo::bar()` — the scope IS the type. Bare names only: a qualified
        // `\Vendor\Foo::bar()` must not be shortened to a same-name local
        // class; self/static/parent stay with the untyped self-receiver path
        const scopeType = scope && scope.type === "name" && !SELF_SCOPES.has(scope.text) ? scope.text : null;
        if (nameNode) addEdge(ctx, "call", nameNode, scope?.text ?? null, "php:static-call", scopeType);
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

const SELF_SCOPES = new Set(["self", "static", "parent"]);

export function extract(root: Node, lang: LangId): ExtractResult {
  const result: ExtractResult = { symbols: [], imports: [], edges: [], errorCount: 0 };
  const ctx: Ctx = { lang, result, containerStack: [], scopeStack: [], moduleTypes: new Map(), modulePoisoned: new Set(), classFieldTypes: [], classTypeParams: [], thisCtx: [] };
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
