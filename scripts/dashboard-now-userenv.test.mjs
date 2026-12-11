// Dashboard authenticated sources: on Windows, a credential variable the process does not have is read from the
// user's saved environment (dashboard/now-feeds.mjs userEnvValue / parseRegQueryValue). The reader is replaced by
// a stub here, so this test never reads this machine's registry and runs the same on every system.
// Run: node scripts/<this file> (part of `npm run test:tooling`). Exit code 1 on any FAIL.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const feeds = await import("../dashboard/now-feeds.mjs");
const { buildSnapshot, describeSnapshot, parseRegQueryValue, setUserEnvReader } = feeds;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) process.exitCode = 1; };

// the default reader: Windows only
const original = setUserEnvReader(null);
ok(process.platform === "win32" ? typeof original === "function" : original === null, `default reader only on Windows (${process.platform}: ${typeof original})`);

// ── reg.exe output parsing (shape taken from a real `reg query HKCU\Environment /v TEMP`) ──
{
  const out = (name, type, value) => "\r\nHKEY_CURRENT_USER\\Environment\r\n    " + name + "    " + type + (value === undefined ? "" : "    " + value) + "\r\n\r\n";
  ok(parseRegQueryValue(out("LAB_TOKEN", "REG_SZ", "abc def  123"), "LAB_TOKEN") === "abc def  123", "REG_SZ value with inner spaces is kept whole");
  ok(parseRegQueryValue(out("Lab_Token", "REG_SZ", "v1"), "LAB_TOKEN") === "v1", "names compare case-insensitively (as Windows does)");
  ok(parseRegQueryValue(out("OTHER", "REG_SZ", "v1"), "LAB_TOKEN") === "", "another name's line is not taken");
  ok(parseRegQueryValue(out("LAB_TOKEN", "REG_DWORD", "0x1"), "LAB_TOKEN") === "" && parseRegQueryValue(out("LAB_TOKEN", "REG_BINARY", "00"), "LAB_TOKEN") === "", "only string types are read");
  ok(parseRegQueryValue(out("LAB_TOKEN", "REG_SZ", undefined), "LAB_TOKEN") === "" && parseRegQueryValue("\r\n\r\n", "LAB_TOKEN") === "" && parseRegQueryValue("", "LAB_TOKEN") === "", "empty value, not-found output and empty output give nothing");
  ok(parseRegQueryValue(out("LAB_TOKEN", "REG_SZ", "t\u00e9st"), "LAB_TOKEN") === "" && parseRegQueryValue(out("LAB_TOKEN", "REG_SZ", "a\u0001b"), "LAB_TOKEN") === "", "a value with non-ASCII or control characters is refused");
  process.env.VX_USERENV_TEST_DIR = "C:\\Users\\x";
  ok(parseRegQueryValue(out("LAB_TOKEN", "REG_EXPAND_SZ", "%VX_USERENV_TEST_DIR%\\t-%VX_USERENV_NOT_SET%"), "LAB_TOKEN") === "C:\\Users\\x\\t-%VX_USERENV_NOT_SET%", "REG_EXPAND_SZ: known references expanded, unknown ones kept as written");
  delete process.env.VX_USERENV_TEST_DIR;
  ok(parseRegQueryValue(out("BAD-NAME", "REG_SZ", "v"), "BAD-NAME") === "" && parseRegQueryValue(null, "X") === "" && parseRegQueryValue("x", { toString: null }) === "", "invalid names and non-string input give nothing");
}

// ── the fallback in buildSnapshot ──
{
  const inst = mkdtempSync(join(tmpdir(), "vx-userenv-"));
  const saved = process.env.VORTEX_DASHBOARD_TEST_NO_USER_ENV;
  delete process.env.VORTEX_DASHBOARD_TEST_NO_USER_ENV;
  const NAME = "VX_USERENV_TEST_TOKEN";
  delete process.env[NAME];
  const calls = [];
  const store = { [NAME]: "user-saved-token-77", VX_USERENV_TEST_CID: "user-saved-cid-88" };
  setUserEnvReader((n) => { calls.push(n); return Object.hasOwn(store, n) ? store[n] : ""; });
  try {
    const entry = { id: "x", url: "https://h.example/now", tokenEnv: NAME, headers: { "X-Cid": "VX_USERENV_TEST_CID" } };
    const s = buildSnapshot(entry, { instanceRoot: inst });
    ok(!s.error && s.headers[0][3] === "Bearer user-saved-token-77" && s.headers[1][3] === "user-saved-cid-88", "missing from the process: token and header values come from the user's saved environment");
    ok(!JSON.stringify(describeSnapshot(s)).includes("user-saved"), "the approval preview names variables, never their values");
    const n = calls.length;
    buildSnapshot(entry, { instanceRoot: inst });
    ok(calls.length === n, "an answer is kept for a while: no second lookup right away");
    calls.length = 0;
    ok(buildSnapshot(entry, { instanceRoot: inst, env: {} }).error === "missing env " + NAME && calls.length === 0, "an explicit environment (not the process's) is never completed from the user's");
    process.env[NAME] = "process-token-99";
    setUserEnvReader((n) => { calls.push(n); return Object.hasOwn(store, n) ? store[n] : ""; });
    const p = buildSnapshot({ id: "x", url: "https://h.example/now", tokenEnv: NAME }, { instanceRoot: inst });
    ok(p.headers?.[0]?.[3] === "Bearer process-token-99" && calls.length === 0, "a variable the process has wins; no lookup");
    delete process.env[NAME];
    const miss = buildSnapshot({ id: "x", url: "https://h.example/now", tokenEnv: "VX_USERENV_NOWHERE" }, { instanceRoot: inst });
    ok(miss.error === "missing env VX_USERENV_NOWHERE", "set nowhere: the usual fixed phrase");
    setUserEnvReader(() => { throw new Error("user-saved-token-77 boom"); });
    const thr = buildSnapshot(entry, { instanceRoot: inst });
    ok(thr.error === "missing env " + NAME && !thr.error.includes("boom"), "a failing reader counts as unset, its text never shows");
    setUserEnvReader(() => "   ");
    ok(buildSnapshot(entry, { instanceRoot: inst }).error === "missing env " + NAME, "a blank saved value counts as unset");
    setUserEnvReader(() => "user-saved-token-77");
    process.env.VORTEX_DASHBOARD_TEST_NO_USER_ENV = "1";
    ok(buildSnapshot(entry, { instanceRoot: inst }).error === "missing env " + NAME, "the test switch turns the lookup off");
    delete process.env.VORTEX_DASHBOARD_TEST_NO_USER_ENV;
    calls.length = 0;
    setUserEnvReader((n) => { calls.push(n); return "v"; });
    buildSnapshot({ id: "x", url: "https://h.example/now", tokenEnv: "BAD-NAME", headers: { "X-A": "ALSO BAD" } }, { instanceRoot: inst });
    buildSnapshot({ id: "x", url: "https://h.example/now", headers: { "X-A": "toString" } }, { instanceRoot: inst });
    ok(!calls.includes("BAD-NAME") && !calls.includes("ALSO BAD"), `only well-formed variable names reach the reader (${calls.join(",")})`);
    // the other address's key (LAN block) also comes from the saved environment: still refused inside this URL
    calls.length = 0;
    setUserEnvReader((n) => (n === "VX_USERENV_LAN_KEY" ? "lankey-5555" : n === NAME ? "outkey-6666" : ""));
    const withLan = { id: "f", list: "feeds", url: "https://h.example/lankey-5555/now", tokenEnv: NAME, lan: { url: "https://lab.home.arpa/now", tokenEnv: "VX_USERENV_LAN_KEY", ca: "x.pem" } };
    ok(buildSnapshot(withLan, { instanceRoot: inst }).error === "credential in url", "a LAN key read from the saved environment is still refused in the outside URL");
  } finally {
    setUserEnvReader(original);
    if (saved === undefined) delete process.env.VORTEX_DASHBOARD_TEST_NO_USER_ENV; else process.env.VORTEX_DASHBOARD_TEST_NO_USER_ENV = saved;
    delete process.env[NAME];
    rmSync(inst, { recursive: true, force: true });
  }
}
