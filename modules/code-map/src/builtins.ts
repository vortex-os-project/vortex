// Platform builtins per language — used ONLY to classify an otherwise
// unmatched name as `global-builtin` / `receiver-builtin` instead of the
// catch-all `no-candidate`. Classification is resolver-side and last-resort:
// a project symbol with the same name always wins first, so a project that
// defines its own `Set` still resolves to its own definition.
//
// The lists are deliberately conservative (universally-known globals only) —
// a missing entry just leaves an honest `no-candidate`, an over-broad entry
// would hide a real typo. Java/Go/PHP sets are empty for now: their noise
// profile is dominated by package resolution (v2), not globals.

import type { LangId } from "./languages.js";

const JS_BUILTINS = new Set([
  // ECMAScript
  "Object", "Array", "String", "Number", "Boolean", "Math", "JSON", "Date",
  "RegExp", "Error", "TypeError", "RangeError", "SyntaxError", "EvalError",
  "ReferenceError", "URIError", "AggregateError", "Promise", "Symbol", "Map",
  "Set", "WeakMap", "WeakSet", "WeakRef", "Proxy", "Reflect", "Intl", "BigInt",
  "Function", "Atomics", "SharedArrayBuffer", "ArrayBuffer", "DataView",
  "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
  "Int32Array", "Uint32Array", "Float32Array", "Float64Array", "BigInt64Array",
  "BigUint64Array", "globalThis", "undefined", "NaN", "Infinity",
  "isNaN", "isFinite", "parseInt", "parseFloat", "encodeURIComponent",
  "decodeURIComponent", "encodeURI", "decodeURI", "structuredClone",
  // timers / microtasks (Node + browser)
  "setTimeout", "setInterval", "clearTimeout", "clearInterval", "setImmediate",
  "clearImmediate", "queueMicrotask",
  // Node globals
  "console", "process", "Buffer", "require", "module", "exports",
  "__dirname", "__filename",
  // WHATWG/runtime globals common to Node 18+ and browsers
  "URL", "URLSearchParams", "TextEncoder", "TextDecoder", "AbortController",
  "AbortSignal", "fetch", "Response", "Request", "Headers", "FormData",
  "Blob", "File", "ReadableStream", "WritableStream", "TransformStream",
  "WebSocket", "Event", "EventTarget", "CustomEvent", "DOMException",
  "performance", "crypto", "atob", "btoa", "navigator",
  // browser documents (kept small — DOM types beyond these stay no-candidate)
  "window", "document", "localStorage", "sessionStorage", "alert",
]);

const PY_BUILTINS = new Set([
  "print", "len", "range", "str", "int", "float", "bool", "list", "dict",
  "set", "frozenset", "tuple", "bytes", "bytearray", "type", "isinstance",
  "issubclass", "getattr", "setattr", "hasattr", "delattr", "super", "open",
  "enumerate", "zip", "map", "filter", "sorted", "reversed", "sum", "min",
  "max", "abs", "round", "divmod", "pow", "any", "all", "next", "iter",
  "repr", "hash", "id", "input", "format", "vars", "dir", "globals",
  "locals", "callable", "staticmethod", "classmethod", "property", "object",
  "slice", "memoryview", "ord", "chr", "hex", "oct", "bin", "exec", "eval",
  "compile", "__import__", "exit", "quit",
  // common exception types
  "Exception", "BaseException", "ValueError", "TypeError", "KeyError",
  "IndexError", "RuntimeError", "StopIteration", "StopAsyncIteration",
  "FileNotFoundError", "FileExistsError", "PermissionError", "OSError",
  "IOError", "NotImplementedError", "AttributeError", "ImportError",
  "ModuleNotFoundError", "NameError", "UnboundLocalError", "ZeroDivisionError",
  "OverflowError", "ArithmeticError", "AssertionError", "KeyboardInterrupt",
  "SystemExit", "TimeoutError", "ConnectionError", "UnicodeDecodeError",
  "UnicodeEncodeError", "RecursionError", "NotImplemented", "Ellipsis",
]);

const EMPTY = new Set<string>();

export function builtinsFor(lang: LangId): Set<string> {
  switch (lang) {
    case "javascript":
    case "typescript":
    case "tsx":
      return JS_BUILTINS;
    case "python":
      return PY_BUILTINS;
    default:
      return EMPTY; // php/java/go: v2 (package resolution dominates their noise)
  }
}
