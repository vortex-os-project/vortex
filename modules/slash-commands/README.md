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
- It does not auto-sync with `.claude-plugin/` manifests. That bridge will be added later.


## Install

```bash
npm install @vortex-os/slash-commands
```

> 2026-05-25 현재 npm registry에는 `@vortex-os/placeholder@0.0.1` 한 패키지만 publish된 상태입니다 (scope 점유 marker). 본 패키지의 본격 publish는 Phase 10 시점에 진행됩니다. 그 전까지는 framework monorepo 워크스페이스로 사용합니다.
>
> As of 2026-05-25, only `@vortex-os/placeholder@0.0.1` is on the npm registry (scope marker). This package will be published from Phase 10 onward; until then it is used as a workspace inside the framework monorepo.

framework 저장소를 Claude Code plugin marketplace로 등록하면 단독 설치도 가능합니다 (Phase 10부터):

```
/plugin marketplace add https://github.com/dydan77/vortex
/plugin install @vortex-os/slash-commands
```
