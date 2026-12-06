// Titles for background commands without a description must never carry an
// assignment's value (PR #11 review rounds 5-6). commandTitle drops leading
// VAR=value assignments as whole units and falls back to a fixed word for any
// first token that is not a plain program name.
import test from "node:test";
import assert from "node:assert/strict";
import { commandTitle, COMMAND_FALLBACK_TITLE } from "../dist/now-board.js";

const B = "\\"; // one backslash

const cases = [
  [`VAR=a${B} b cmd`, "cmd"],                          // escaped space inside an unquoted value
  [`A="x y"z B=1 run q`, "run …"],                      // quoted part glued to more text
  [`VAR=a"b c" go`, "go"],                              // quote opening mid-value
  [`DEPLOY_TOKEN="fixture markerABC" sleep 5`, "sleep …"],
  [`PW='a b' curl x`, "curl …"],
  [`A="x ${B}" y" B=2 node run.js`, "node …"],          // escaped quote inside double quotes
  [`VAR="unterminated go`, COMMAND_FALLBACK_TITLE],     // broken quoting → never shown
  [`$(echo secret) go`, COMMAND_FALLBACK_TITLE],
  [`"weird prog" arg`, COMMAND_FALLBACK_TITLE],
  [`TOKEN=abc`, COMMAND_FALLBACK_TITLE],
  [`/usr/local/bin/deploy --token xyz`, "deploy …"],
  [`env TOKEN=x curl y`, "env …"],
  [`watch.sh`, "watch.sh"],
];

for (const [cmd, want] of cases) {
  test(`commandTitle(${JSON.stringify(cmd)})`, () => {
    const got = commandTitle(cmd);
    assert.equal(got, want);
    for (const secret of ["markerABC", "secret", "xyz", "a b", "unterminated"]) {
      if (cmd.includes(secret)) assert.ok(!got.includes(secret), `leaked ${secret}`);
    }
  });
}
