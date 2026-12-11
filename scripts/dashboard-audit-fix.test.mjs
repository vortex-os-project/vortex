// Dashboard "npm audit fix" button: the outcome summary (dashboard/audit-result.mjs) and the
// /api/fix?key=audit route end to end, with a fake `npm` first on PATH (no registry, no real install).
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { overrideNames, summarizeAudit, classifyAuditFix, auditFixOutcome, MAX_NAMES } from "../dashboard/audit-result.mjs";

let fails = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  " + detail}`); if (!ok) fails++; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const report = (counts, names = []) => JSON.stringify({
  auditReportVersion: 2,
  vulnerabilities: Object.fromEntries(names.map((n) => [n, { name: n, severity: "high" }])),
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0, ...counts } },
});

// ---- unit: overrideNames ----
check("overrides: top-level keys, version selector stripped, scoped kept",
  same(overrideNames(JSON.stringify({ overrides: { tar: "^6", "@hono/node-server@1": "1.0.0", "foo@^2": { bar: "1" } } })), ["tar", "@hono/node-server", "bar"]));
// PR #56 round 1: a parent with only nested children has no version of its own; its pinned children do
check("overrides: nested-only parent not named, pinned child named",
  same(overrideNames(JSON.stringify({ overrides: { foo: { bar: "1.0.0" } } })), ["bar"]));
check("overrides: a '.' key pins the parent itself",
  same(overrideNames(JSON.stringify({ overrides: { foo: { ".": "1.0.0", bar: "2" } } })), ["foo", "bar"]));
check("overrides: non-string '.' and empty objects pin nothing",
  same(overrideNames(JSON.stringify({ overrides: { foo: { ".": 1 }, baz: {} } })), []));
{
  let deep = { leaf: "1" }; for (let i = 0; i < 50; i++) deep = { ["p" + i]: deep };
  const wide = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ["n" + i, "1"]));
  check("overrides: depth and size are capped", overrideNames(JSON.stringify({ overrides: deep })).length === 0
    && overrideNames(JSON.stringify({ overrides: wide })).length <= 200);
}
check("overrides: missing / broken / wrong type → []",
  same(overrideNames(JSON.stringify({ name: "x" })), []) && same(overrideNames("{ not json"), []) && same(overrideNames(null), [])
  && same(overrideNames(JSON.stringify({ overrides: ["tar"] })), []) && same(overrideNames(JSON.stringify([1])), []));
check("overrides: invalid names dropped", same(overrideNames(JSON.stringify({ overrides: { "<b>x</b>": "1", "a b": "1", ok: "1" } })), ["ok"]));

// ---- unit: summarizeAudit ----
const clean = summarizeAudit(report({}));
check("clean report → all zero, no names", same(clean, { total: 0, critical: 0, high: 0, moderate: 0, low: 0, overridden: [] }), JSON.stringify(clean));
const rem = summarizeAudit(report({ total: 5, high: 3, critical: 1, moderate: 1 }, ["tar", "@hono/node-server", "lodash"]), ["tar", "@hono/node-server", "react"]);
check("remaining with overrides → counts + only names both vulnerable and overridden (sorted)",
  rem && rem.total === 5 && rem.high === 3 && rem.critical === 1 && same(rem.overridden, ["@hono/node-server", "tar"]), JSON.stringify(rem));
check("malformed JSON → null", summarizeAudit("{ nope") === null && summarizeAudit("") === null && summarizeAudit(undefined) === null);
check("npm error object (no metadata) → null", summarizeAudit(JSON.stringify({ error: { code: "ENOTFOUND", summary: "x" } })) === null);
check("negative count → null", summarizeAudit(report({ total: -1 })) === null);
check("huge count → null", summarizeAudit(report({ total: 1e12 })) === null && summarizeAudit(report({ high: Number.MAX_VALUE })) === null);
check("fractional / string count → null", summarizeAudit(report({ total: 1.5 })) === null && summarizeAudit(report({ total: "5" })) === null);
check("a missing count → null", summarizeAudit(JSON.stringify({ metadata: { vulnerabilities: { total: 1 } } })) === null);
const odd = JSON.parse(report({ total: 2, high: 2 }));
odd.vulnerabilities = { "<script>": {}, "a b": {}, ["x".repeat(215)]: {}, tar: {} };
const oddSum = summarizeAudit(JSON.stringify(odd), ["<script>", "a b", "x".repeat(215), "tar", 42, null]);
check("non-npm names / non-string overrides / over-long names dropped", oddSum && same(oddSum.overridden, ["tar"]), JSON.stringify(oddSum));
const many = Array.from({ length: 30 }, (_, i) => `pkg${String(i).padStart(2, "0")}`);
const manySum = summarizeAudit(report({ total: 30, high: 30 }, many), many);
check(`more than ${MAX_NAMES} overridden names → capped at ${MAX_NAMES}`, manySum && manySum.overridden.length === MAX_NAMES);
check("vulnerabilities as an array (not an object) → counts kept, no names",
  same(summarizeAudit(JSON.stringify({ vulnerabilities: ["tar"], metadata: JSON.parse(report({ total: 1, high: 1 })).metadata }), ["tar"])?.overridden, []));
check("extra fields are not passed through", same(Object.keys(clean).sort(), ["critical", "high", "low", "moderate", "overridden", "total"]));

// ---- unit: classification ----
check("classify: total 0 → clean whatever the fix exit code", classifyAuditFix(false, clean) === "clean" && classifyAuditFix(true, clean) === "clean");
check("classify: total > 0 → remaining", classifyAuditFix(false, rem) === "remaining" && classifyAuditFix(true, rem) === "remaining");
check("classify: fix errored, no audit → failed", classifyAuditFix(false, null) === "failed");
check("classify: fix succeeded, no audit → unknown", classifyAuditFix(true, null) === "unknown");
const o1 = auditFixOutcome({ fixOk: false, auditStdout: report({ total: 2, high: 2 }, ["tar"]), packageJsonText: JSON.stringify({ overrides: { tar: "^6" } }) });
check("outcome: remaining → ok false, overridden from package.json", o1.ok === false && o1.result === "remaining" && same(o1.audit.overridden, ["tar"]));
check("outcome: clean → ok true", auditFixOutcome({ fixOk: false, auditStdout: report({}), packageJsonText: null }).ok === true);
check("outcome: failed → ok false, audit null", same(auditFixOutcome({ fixOk: false, auditStdout: "garbage", packageJsonText: "{" }), { ok: false, result: "failed", audit: null }));

// ---- page: the strings exist in all four languages ----
const html = readFileSync(fileURLToPath(new URL("../dashboard/index.html", import.meta.url)), "utf8");
for (const k of ["health.fixWarn", "health.auditClean", "health.auditRemain", "health.auditOverrides", "health.auditUnknown"]) {
  const n = html.split(`"${k}":`).length - 1;
  check(`page: ${k} in en, ko, ja and zh`, n === 4, `found ${n}`);
}
check("page: remaining sentence carries count, high and critical", (html.match(/"health\.auditRemain":"[^"]*\{0\}[^"]*\{1\}[^"]*\{2\}[^"]*"/g) || []).length === 4);

// ---- end to end: /api/fix?key=audit with a fake npm ----
const base = mkdtempSync(join(tmpdir(), "vx-auditfix-"));
const server = fileURLToPath(new URL("../dashboard/server.mjs", import.meta.url));
const bin = join(base, "bin");
mkdirSync(bin);
// The fake reads its scenario from files next to it: fix-exit, fix-out, audit-out.
writeFileSync(join(bin, "fake-npm.mjs"), `
import { readFileSync } from "node:fs"; import { join, dirname } from "node:path"; import { fileURLToPath } from "node:url";
const d = dirname(fileURLToPath(import.meta.url)); const r = (f) => readFileSync(join(d, f), "utf8");
const a = process.argv.slice(2).join(" ");
if (a === "audit fix") { process.stdout.write(r("fix-out")); process.exitCode = Number(r("fix-exit")); }
else if (a === "audit --json") { process.stdout.write(r("audit-out")); process.exitCode = 1; }
else { process.stderr.write("unexpected npm " + a); process.exitCode = 9; }
`);
writeFileSync(join(bin, "npm.cmd"), `@"${process.execPath}" "%~dp0fake-npm.mjs" %*\r\n`);
writeFileSync(join(bin, "npm"), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/fake-npm.mjs" "$@"\n`);
chmodSync(join(bin, "npm"), 0o755);
const scenario = (fixExit, fixOut, auditOut) => {
  writeFileSync(join(bin, "fix-exit"), String(fixExit));
  writeFileSync(join(bin, "fix-out"), fixOut);
  writeFileSync(join(bin, "audit-out"), auditOut);
};

const root = join(base, "inst");
mkdirSync(join(root, ".agent"), { recursive: true });
mkdirSync(join(root, "data"), { recursive: true });
writeFileSync(join(root, ".agent", "vortex.json"), "{}");
writeFileSync(join(root, "package.json"), JSON.stringify({ name: "inst", overrides: { tar: "^6.2.0", "@hono/node-server": "^1.13.0" } }));

const env = { ...process.env };
const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") || "PATH";
env[pathKey] = bin + delimiter + (env[pathKey] || "");
const port = 20000 + Math.floor(Math.random() * 20000);
const proc = spawn(process.execPath, [server, "--port", String(port), "--data-dir", join(root, "data")], { stdio: "ignore", env });
let exited = false; proc.on("exit", () => { exited = true; });
const url = (p) => `http://127.0.0.1:${port}${p}`;
const fix = async (key) => (await fetch(url(`/api/fix?key=${key}`), { method: "POST", headers: { "X-Vortex-Dashboard": "1" }, signal: AbortSignal.timeout(60000) })).json();

try {
  for (let i = 0; ; i++) {
    if (exited || i > 100) throw new Error("dashboard did not start");
    try {
      const id = await (await fetch(url("/api/server"), { signal: AbortSignal.timeout(3000) })).json();
      if (id?.server?.pid !== proc.pid) throw new Error(`port ${port} is answered by another process`);
      break;
    } catch (e) { if (String(e?.message).includes("another process")) throw e; await new Promise((r) => setTimeout(r, 200)); }
  }

  // the case seen on 2026-12-12: nothing to change, exit 1, vulnerabilities pinned by overrides remain
  scenario(1, "up to date, audited 300 packages\n\n5 vulnerabilities (2 moderate, 3 high)\n",
    report({ total: 5, moderate: 2, high: 3 }, ["tar", "@hono/node-server", "lodash"]));
  const r1 = await fix("audit");
  check("e2e remaining: result remaining, ok false", r1.result === "remaining" && r1.ok === false, JSON.stringify(r1));
  check("e2e remaining: counts and overridden names", r1.audit && r1.audit.total === 5 && r1.audit.high === 3 && r1.audit.critical === 0
    && same(r1.audit.overridden, ["@hono/node-server", "tar"]), JSON.stringify(r1.audit));
  check("e2e remaining: raw fix output kept", typeof r1.output === "string" && r1.output.includes("up to date"), r1.output);

  scenario(0, "changed 2 packages\nfound 0 vulnerabilities\n", report({}));
  const r2 = await fix("audit");
  check("e2e clean: result clean, ok true, total 0", r2.result === "clean" && r2.ok === true && r2.audit?.total === 0, JSON.stringify(r2));

  scenario(1, "npm ERR! code ENOTFOUND\n", "npm ERR! not json");
  const r3 = await fix("audit");
  check("e2e failed: result failed, ok false, audit null", r3.result === "failed" && r3.ok === false && r3.audit === null, JSON.stringify(r3));

  scenario(0, "changed 1 package\n", JSON.stringify({ error: { code: "ETIMEDOUT" } }));
  const r4 = await fix("audit");
  check("e2e unknown: fix ok but audit unreadable → unknown, ok true", r4.result === "unknown" && r4.ok === true && r4.audit === null, JSON.stringify(r4));

  const r5 = await fix("reindex"); // no node_modules here → fails, but keeps the old response shape
  check("other fix keys: no result / audit fields", !("result" in r5) && !("audit" in r5) && typeof r5.ok === "boolean", JSON.stringify(r5));
} finally {
  proc.kill();
  rmSync(base, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAIL` : "\nall PASS");
// exitCode, not process.exit(): exiting while fetch sockets are still closing aborts Node on Windows (libuv assertion)
process.exitCode = fails ? 1 : 0;
