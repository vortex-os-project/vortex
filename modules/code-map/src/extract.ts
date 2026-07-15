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

interface Ctx {
  lang: LangId;
  result: ExtractResult;
  containerStack: number[];
}

function currentContainer(ctx: Ctx): number {
  return ctx.containerStack.length ? ctx.containerStack[ctx.containerStack.length - 1] : -1;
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
            addEdge(ctx, "call", fn, null, `js:call`);
          } else if (fn.type === "member_expression") {
            const prop = fn.childForFieldName("property");
            const obj = fn.childForFieldName("object");
            if (prop && prop.type === "property_identifier") addEdge(ctx, "call", prop, obj?.text ?? null, `js:method-call`);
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
        if (ctor && ctor.type === "identifier") addEdge(ctx, "call", ctor, null, `js:new`);
        const args = n.childForFieldName("arguments");
        if (args) visit(args);
        return;
      }
      case "identifier": {
        addEdge(ctx, "reference", n, null, `js:ref`);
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
            addEdge(ctx, "call", fn, null, "py:call");
          } else if (fn.type === "attribute") {
            const attr = fn.childForFieldName("attribute");
            const obj = fn.childForFieldName("object");
            if (attr) addEdge(ctx, "call", attr, obj?.text ?? null, "py:method-call");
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
        addEdge(ctx, "reference", n, null, "py:ref");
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
  const ctx: Ctx = { lang, result, containerStack: [] };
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
