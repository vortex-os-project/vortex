// Outcome of the dashboard's "npm audit fix" button (/api/fix?key=audit).
//
// `npm audit fix` exits 1 whenever vulnerabilities REMAIN, even when it changed nothing it could
// change ("up to date"), so its exit code alone made a normal outcome look like a broken button.
// After the fix the server runs `npm audit --json` and hands the text here, together with the
// instance package.json, to get a small, validated summary the page can explain in plain words.
//
// Everything read from npm's output or package.json is untrusted text: only whole numbers in a sane
// range and package names that match the npm name rule pass through; anything else is dropped (or
// makes the whole summary null), never forwarded raw.

const COUNT_KEYS = ["total", "critical", "high", "moderate", "low"];
const MAX_COUNT = 1_000_000; // a real audit reports hundreds at most; anything larger is not trusted
export const MAX_NAMES = 20;
export const MAX_NAME_LEN = 214; // npm's own limit for a package name
// npm package name (optionally scoped). Case-insensitive because some legacy packages have capitals.
export const NPM_NAME_RE = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const validName = (n) => typeof n === "string" && n.length > 0 && n.length <= MAX_NAME_LEN && NPM_NAME_RE.test(n);
const validCount = (n) => Number.isSafeInteger(n) && n >= 0 && n <= MAX_COUNT;

function parseJson(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Top-level `overrides` keys of the instance package.json, as package names. A key may carry a
// version selector ("tar@6" → "tar", "@scope/pkg@^1" → "@scope/pkg"). Missing or broken JSON → [].
export function overrideNames(packageJsonText) {
  const pkg = parseJson(packageJsonText);
  if (!isPlainObject(pkg) || !isPlainObject(pkg.overrides)) return [];
  // A name counts only where a version is actually set for it: a string value, or an object with a "." key
  // (npm's "this package itself" inside a nested override). Children of a nested override are pinned too
  // ({"foo": {"bar": "1"}} pins bar under foo), so they count; the parent alone does not (PR #56 round 1).
  // Depth and size are capped so a hostile package.json cannot make this walk large.
  const names = new Set();
  const nameOf = (key) => { const m = /^(@?[^@]+)(?:@.*)?$/.exec(key); return m && validName(m[1]) ? m[1] : null; };
  const walk = (obj, depth) => {
    for (const key of Object.keys(obj).slice(0, 500)) {
      if (key === "." || names.size >= 200) continue;
      const v = obj[key], n = nameOf(key);
      if (typeof v === "string") { if (n) names.add(n); }
      else if (isPlainObject(v)) {
        if (n && typeof v["."] === "string") names.add(n);
        if (depth < 4) walk(v, depth + 1);
      }
    }
  };
  walk(pkg.overrides, 1);
  return [...names];
}

// `npm audit --json` stdout → { total, critical, high, moderate, low, overridden } or null when the
// text is not a usable audit report (npm error object, network failure, malformed or out-of-range).
export function summarizeAudit(auditJsonText, overrides = []) {
  const report = parseJson(auditJsonText);
  if (!isPlainObject(report) || !isPlainObject(report.metadata)) return null;
  const v = report.metadata.vulnerabilities;
  if (!isPlainObject(v)) return null;
  const out = {};
  for (const k of COUNT_KEYS) {
    if (!validCount(v[k])) return null;
    out[k] = v[k];
  }
  const pinned = new Set(Array.isArray(overrides) ? overrides.filter(validName) : []);
  const vulnerable = isPlainObject(report.vulnerabilities) ? Object.keys(report.vulnerabilities) : [];
  out.overridden = vulnerable.filter((n) => validName(n) && pinned.has(n)).sort().slice(0, MAX_NAMES);
  return out;
}

// clean: nothing left (whatever the fix exit code) · remaining: the fix ran, some are left ·
// failed: the fix errored and the follow-up audit gave nothing · unknown: the fix succeeded but the
// follow-up audit could not be read, so how many remain is not known.
export function classifyAuditFix(fixOk, audit) {
  if (audit) return audit.total === 0 ? "clean" : "remaining";
  return fixOk ? "unknown" : "failed";
}

// The fields /api/fix adds for the audit key. `ok` keeps its old meaning for older pages: the fix
// is fine (clean, or succeeded without a readable follow-up audit).
export function auditFixOutcome({ fixOk, auditStdout, packageJsonText }) {
  const audit = summarizeAudit(auditStdout, overrideNames(packageJsonText));
  const result = classifyAuditFix(Boolean(fixOk), audit);
  return { ok: result === "clean" || result === "unknown", result, audit };
}
