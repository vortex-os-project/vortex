// Verify slash-commands: register commands, dispatch via runSlash, assert
// arg parsing + unknown command error path.

import { makeContext } from "@vortex-os/core";
import {
  CommandRegistry,
  CommandNotFoundError,
  runSlash,
} from "@vortex-os/slash-commands";

let failed = false;
const log = (...a) => console.log("[verify-slash-commands]", ...a);
const fail = (...a) => {
  console.error("[verify-slash-commands] FAIL —", ...a);
  failed = true;
};

// A trivial echo command — returns the parsed args + rest.
const echo = {
  name: "echo",
  description: "Return the parsed args object",
  args: [
    { name: "first", description: "first positional" },
    { name: "second", description: "second positional" },
  ],
  handler: async (input) => ({
    args: input.args,
    rest: input.rest,
    raw: input.raw,
  }),
};

const registry = new CommandRegistry();
registry.register(echo);
const context = makeContext(process.cwd());

// 1) Bare name dispatches.
const r1 = await runSlash("echo alpha beta", { registry, context });
if (r1.args.first !== "alpha" || r1.args.second !== "beta") {
  fail(`bare-name dispatch args wrong: ${JSON.stringify(r1.args)}`);
} else if (r1.rest !== "alpha beta") {
  fail(`rest should be 'alpha beta', got '${r1.rest}'`);
} else {
  log(`bare-name dispatch OK (args parsed positionally, rest preserved)`);
}

// 2) Leading slash also dispatches.
const r2 = await runSlash("/echo one two", { registry, context });
if (r2.args.first !== "one" || r2.args.second !== "two") {
  fail(`leading-slash dispatch args wrong: ${JSON.stringify(r2.args)}`);
} else {
  log(`leading-slash dispatch OK`);
}

// 3) Missing positional left undefined in args (not throwing).
const r3 = await runSlash("echo only-first", { registry, context });
if (r3.args.first !== "only-first" || r3.args.second !== undefined) {
  fail(`missing positional should leave second=undefined, got ${JSON.stringify(r3.args)}`);
} else {
  log(`missing-positional OK (second=undefined, no throw)`);
}

// 4) Unknown command throws CommandNotFoundError with the name.
try {
  await runSlash("/missing", { registry, context });
  fail(`/missing should have thrown CommandNotFoundError`);
} catch (e) {
  if (!(e instanceof CommandNotFoundError) || e.commandName !== "missing") {
    fail(`unknown command threw wrong error: ${e?.name} / ${e?.commandName}`);
  } else {
    log(`unknown-command throws CommandNotFoundError OK (name=missing)`);
  }
}

// 5) Empty input throws.
try {
  await runSlash("   ", { registry, context });
  fail(`empty input should have thrown`);
} catch (e) {
  if (!(e instanceof Error) || !e.message.includes("Empty command input")) {
    fail(`empty-input threw wrong error: ${e?.message}`);
  } else {
    log(`empty-input throws OK`);
  }
}

// 6) Registry get/has reflect registration.
if (!registry.get("echo") || registry.get("nope")) {
  fail(`registry.get not behaving — echo missing or nope present`);
} else {
  log(`registry.get OK`);
}

if (failed) {
  console.error("[verify-slash-commands] FAILED");
  process.exit(1);
}
log("ALL CHECKS PASSED");
