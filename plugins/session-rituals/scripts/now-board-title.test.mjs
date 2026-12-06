// Titles and scrubbing for what the "now" board stores (PR #11 review rounds 5-7).
// commandTitle never parses shell: it shows only a plain program name and falls
// back to a fixed word for anything else (an assignment, a quote, a substitution).
import test from "node:test";
import assert from "node:assert/strict";
import { commandTitle, scrubLine, COMMAND_FALLBACK_TITLE as FB } from "../dist/now-board.js";

const B = "\\"; // one backslash

const titleCases = [
  // assignment first → fixed word, whatever follows
  [`VAR=a${B} b cmd`, FB],
  [`A="x y"z B=1 run q`, FB],
  [`DEPLOY_TOKEN="fixture markerABC" sleep 5`, FB],
  [`PW='a b' curl x`, FB],
  [`PW=/tmp/fixturepw`, FB],
  [`PW=$(echo fixturepw | tr a-z A-Z) sleep 5`, FB],
  [`VAR="unterminated go`, FB],
  [`TOKEN=abc`, FB],
  // not a plain program name → fixed word
  [`$(echo secret) go`, FB],
  [`"weird prog" arg`, FB],
  // plain program names (with or without a path) → name only
  [`/usr/local/bin/deploy --token xyz`, "deploy …"],
  [`curl -u admin:fixturepw https://e.test`, "curl …"],
  [`env TOKEN=x curl y`, "env …"],
  [`watch.sh`, "watch.sh"],
];
const secrets = ["markerABC", "fixturepw", "secret", "xyz", "a b", "unterminated", "admin"];

for (const [cmd, want] of titleCases) {
  test(`commandTitle(${JSON.stringify(cmd)})`, () => {
    const got = commandTitle(cmd);
    assert.equal(got, want);
    for (const s of secrets) if (cmd.includes(s)) assert.ok(!got.includes(s), `leaked ${s}`);
  });
}

test("commandTitle stays fast on long assignment-only input (no backtracking)", () => {
  const long = "A=" + "/a".repeat(5000);
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 50; i++) commandTitle(long);
  for (let i = 0; i < 50; i++) scrubLine(long, 200);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 500, `took ${ms.toFixed(0)} ms`);
});

const scrubCases = [
  [`curl -ubuild:fixturepw https://e.test`, "fixturepw"],
  [`curl -u"build user:fixturepw" https://e.test`, "fixturepw"],
  [`mysql --password="long fixturepw phrase" -h db`, "fixturepw"],
  [`DEPLOY_TOKEN=fixturepw`, "fixturepw"],
  [`db_password: fixturepw`, "fixturepw"],
  [`Authorization: fixturepw rotate`, "fixturepw"],
  [`Authorization: Bearer fixturepw`, "fixturepw"],
  [`call with --token fixturepw now`, "fixturepw"],
  [`fetch https://me:fixturepw@host/x`, "fixturepw"],
];
for (const [line, secret] of scrubCases) {
  test(`scrubLine hides the value in ${JSON.stringify(line)}`, () => {
    const got = scrubLine(line);
    assert.ok(!got.includes(secret), `leaked in ${JSON.stringify(got)}`);
    assert.ok(!got.includes("rotate") || !line.startsWith("Authorization"), "the rest of an Authorization line is hidden too");
  });
}

test("post-cap check: escaped quote inside a quoted value, secret-word in a URL password, long paths, long words", () => {
  const esc = scrubLine(`mysql --password="long ${B}" fixturepw" -h db`);
  assert.ok(!esc.includes("fixturepw"), esc);
  const url = scrubLine("fetch https://build:fixturepw_api_token=abc@host/x");
  assert.ok(!url.includes("fixturepw") && url.includes("…@host/x"), url);
  assert.equal(commandTitle("/tmp/" + "a".repeat(196) + "/watch.sh 1"), "watch.sh …");
  assert.equal(commandTitle(`C:${B}tools${B}deploy.exe --x`), FB); // drive colon is outside the plain-name shape: fail closed
  const t0 = process.hrtime.bigint();
  for (const w of ["a".repeat(20000), "pass".repeat(5000), "x=".repeat(10000)]) scrubLine(w);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 200, `took ${ms.toFixed(0)} ms`);
});

test("scrubLine leaves ordinary text alone", () => {
  for (const s of ["npm run build -- --use-x", "mkdir -p out/dir", "대시보드 고쳐줘", "PR #11 교차 검토"]) assert.equal(scrubLine(s), s);
});
