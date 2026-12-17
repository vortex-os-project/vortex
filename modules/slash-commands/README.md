# @vortex-os/slash-commands

Slash command registry and dispatcher.

This module provides the infrastructure for declaring, registering, and invoking slash commands. It does not ship any specific commands — those are declared by individual feature modules (or by user code) and registered against the registry exposed here.

## Concepts

- **Command** — a named, callable unit with an optional argument list and a handler function.
- **CommandRegistry** — a collection that holds registered commands and looks them up by name.
- **runSlash** — parses an input string of the form `name [arg1 arg2 ...]` (leading `/` is optional) and dispatches to the matching command.

## Usage

```ts
import {
  CommandRegistry,
  runSlash,
  type Command,
} from "@vortex-os/slash-commands";
import { makeContext } from "@vortex-os/core";

const registry = new CommandRegistry();

const hello: Command<string> = {
  name: "hello",
  description: "Greet someone by name",
  args: [{ name: "who", description: "Name to greet", required: true }],
  handler: ({ args }) => `Hello, ${args["who"] ?? "world"}!`,
};

registry.register(hello);

const ctx = makeContext(process.cwd());
const result = await runSlash("/hello Alice", { registry, context: ctx });
// → "Hello, Alice!"
```

## Module-authored commands

A feature module declares its commands by exporting them and asking a host (CLI runner, Claude Code plugin entry, test harness) to register them:

```ts
// in modules/your-module/src/commands.ts
import type { Command } from "@vortex-os/slash-commands";

export const commands: Command[] = [
  { name: "your-cmd", description: "...", handler: () => { /* ... */ } },
];
```

The host wires the registry up:

```ts
import { CommandRegistry } from "@vortex-os/slash-commands";
import { commands as yourCommands } from "vortex-your-module";

const registry = new CommandRegistry();
for (const c of yourCommands) registry.register(c);
```

This keeps every command's implementation owned by the module it belongs to.

## What this module does not do

- It does not interpret natural language. Commands are dispatched by exact name match.
- It does not handle interactive prompting. Argument parsing is positional and minimal; rich UX belongs to the host.
- It does not create the host's slash-command files. In VortEX, `vortex init` installs those from `plugins/session-rituals/templates/commands/`.

## Error handling

`runSlash` throws on two conditions; the host is expected to catch and surface the message:

- **Unknown command** — `CommandNotFoundError` (subclass of `Error`) with `message: "Unknown command: <name>"` and `commandName: "<name>"` exposed for diagnostics. The host can suggest the closest registered name or invoke a `help` command.
- **Empty input** — `Error("Empty command input")` when the input string is whitespace-only. The host should not dispatch an empty prompt.

Command handlers themselves may throw — those errors propagate from `runSlash` unchanged. Inspect each command's README for its own throw contract.

## Install

Shipped inside `@vortex-os/base`; not published on its own. Install `@vortex-os/base` and import this module through its namespace:

```ts
import { slashCommands } from "@vortex-os/base";
```

The examples above import from the workspace name `@vortex-os/slash-commands`, which resolves only inside this repository.
