/**
 * Extraction sync (design: docs/ontos-extraction-sync-design.md) — canonical forms.
 *
 * Everything shared between machines is hashed over ONE canonical byte form, so the
 * same logical object always yields the same name on every machine (§3, §4):
 *   - JSON: keys sorted (recursively), UTF-8, no insignificant whitespace;
 *   - timestamps: `YYYY-MM-DDTHH:MM:SS(.sss)Z` only — any other form is malformed;
 *   - paths: data-root-relative `/` keys; every other absolute path is dropped (§4).
 * Pure (no fs) except nothing — all functions here are deterministic and side-effect free.
 */

import { createHash } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";

/** sha256 hex of a string (UTF-8) or bytes. */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Canonical JSON: object keys sorted by code unit, no whitespace, `undefined` members
 * omitted (as JSON does). Non-finite numbers and non-plain values are refused — they have
 * no stable JSON form and would make two machines disagree on a hash.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new Error("canonicalJson: non-finite number");
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return "[" + value.map((v) => canonicalJson(v === undefined ? null : v)).join(",") + "]";
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) throw new Error("canonicalJson: non-plain object");
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort();
      return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
    }
    default:
      throw new Error(`canonicalJson: unsupported type ${typeof value}`);
  }
}

const STRICT_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{3})?Z$/;

/** True for `YYYY-MM-DDTHH:MM:SS(.sss)Z` that is also a real instant (no 2026-02-31). */
export function isStrictUtc(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const m = STRICT_UTC.exec(s);
  if (!m) return false;
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return false;
  // Round-trip the calendar fields: Date.parse silently rolls 02-31 over to 03-03.
  const iso = new Date(ms).toISOString();
  return iso.slice(0, 19) === s.slice(0, 19);
}

/** Parse a strict UTC timestamp to epoch ms; throws on any other form. */
export function parseStrictUtc(s: string): number {
  if (!isStrictUtc(s)) throw new Error(`not a strict UTC timestamp: ${String(s)}`);
  return Date.parse(s);
}

/**
 * Writer-side normalisation of a timestamp that came from local state (a proposal row's
 * `proposed_at`, a transcript's message time): parseable → strict UTC with ms; else null.
 */
export function toStrictUtcOrNull(s: string | null | undefined): string | null {
  if (s == null || s === "") return null;
  if (isStrictUtc(s)) return s;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** `2026-10-14T01:50:12.345Z` → `20261014T015012345Z` (event-id prefix). */
export function utcCompact(at: string): string {
  parseStrictUtc(at);
  return at.replace(/[-:.]/g, "");
}

/** UTC calendar date of a strict timestamp — the settled row's `confirmed`/`rejected_at`. */
export function utcDate(at: string): string {
  parseStrictUtc(at);
  return at.slice(0, 10);
}

/** CRLF → LF (the shared `bodyHash` definition, §3). Lone CR is left alone. */
export function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

/** §3 bodyHash: sha256 (full hex) of the LF-normalised body. */
export function bodyHash(body: string): string {
  return sha256Hex(normalizeLf(body));
}

// ── paths (§4 + §17) ─────────────────────────────────────────────────────────

/**
 * Absolute-path predicate for PATH-TYPED fields only (§17): a drive letter (`C:` with or
 * without a separator), a UNC / rooted prefix (`\\`, `\`, `/`), or anything Node calls
 * absolute. Whitespace does NOT matter here — a path field never holds free text.
 */
export function isAbsolutePathValue(s: string): boolean {
  return /^[A-Za-z]:/.test(s) || /^[\\/]/.test(s) || isAbsolute(s);
}

/**
 * Is this member name path-typed (§17)? `key`/`path` themselves and any name ending in
 * `Path`/`path`/`Key`/`key` (`source.key`, `evidenceKey`, `raw.evidencePath`,
 * `transcriptPath`, …). Everything else — quotes, labels, message text — is free text and
 * is never path-scrubbed (it must stay byte-exact for anchor validation).
 */
export function isPathField(name: string): boolean {
  return /(?:^|[a-z0-9_])(?:Path|path|Key|key)$/.test(name);
}

/** Data-relative key (`/`-separated) for an absolute path under `dataDir`, else null. */
export function toDataKey(dataDir: string, p: string): string | null {
  if (!p || !isAbsolute(p)) return null;
  const rel = relative(dataDir, p);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  const key = rel.split(sep).join("/").replace(/\\/g, "/");
  return isDataKey(key) ? key : null;
}

/**
 * Writer-side normaliser (§4, scoped by §17): every string in a PATH-TYPED member becomes
 * a data-relative key when it already is one or lies under `dataDir`, and is DROPPED (null;
 * removed from an array) otherwise. Free-text members are returned verbatim. Pure.
 */
export function normalizeSharedPaths<T>(value: T, dataDir: string): T {
  const fixPath = (v: string): string | null =>
    isDataKey(v) ? v : isAbsolutePathValue(v) ? toDataKey(dataDir, v) : null;
  const walk = (v: unknown, pathTyped: boolean): unknown => {
    if (typeof v === "string") return pathTyped ? fixPath(v) : v;
    if (Array.isArray(v)) {
      const out: unknown[] = [];
      for (const e of v) {
        const w = walk(e, pathTyped);
        if (pathTyped && typeof e === "string" && w === null) continue;
        out.push(w);
      }
      return out;
    }
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, e] of Object.entries(v as Record<string, unknown>)) out[k] = walk(e, isPathField(k));
      return out;
    }
    return v;
  };
  return walk(value, false) as T;
}

/**
 * Validator side (§17): the dotted name of the first PATH-TYPED member whose string value is
 * not a well-formed data key (absolute, `..`, device name, …), or null. Free text is ignored.
 */
export function findBadPathField(value: unknown, at = ""): string | null {
  const scan = (v: unknown, name: string, pathTyped: boolean): string | null => {
    if (typeof v === "string") return pathTyped && !isDataKey(v) ? name : null;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        const f = scan(v[i], `${name}[${i}]`, pathTyped);
        if (f) return f;
      }
      return null;
    }
    if (v && typeof v === "object") {
      for (const [k, e] of Object.entries(v as Record<string, unknown>)) {
        const f = scan(e, name ? `${name}.${k}` : k, isPathField(k));
        if (f) return f;
      }
    }
    return null;
  };
  return scan(value, at, false);
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)$/i;

/**
 * A data-relative source key that resolves the same way on every OS (§17): non-empty,
 * ≤ 1024 chars, `/`-separated, not absolute, no `\`, `:`, or control characters (incl. NUL),
 * no empty / `.` / `..` / `.git` segment, no segment ending in `.` or space (Windows aliasing),
 * no Windows reserved device name as a segment
 * (also with an extension: `con.md`).
 */
export function isDataKey(s: unknown): s is string {
  if (typeof s !== "string" || !s || s.length > 1024) return false;
  if (isAbsolutePathValue(s) || s.includes("\\") || s.includes(":")) return false;
  if (/[\u0000-\u001f\u007f]/.test(s)) return false;
  return !s.split("/").some(
    (p) =>
      p === "" ||
      p === "." ||
      p === ".." ||
      // Windows strips a trailing '.'/' ' — "a." and "a" would alias the same file there.
      p.endsWith(".") ||
      p.endsWith(" ") ||
      p.toLowerCase() === ".git" ||
      RESERVED.test(p.split(".")[0].trimEnd()),
  );
}
