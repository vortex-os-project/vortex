import type { ModuleContext } from "@vortex-os/core";

/**
 * Declaration of a single argument expected by a command.
 *
 * Argument parsing in Phase 2 is positional: arguments are read from the
 * tokens following the command name, in declaration order. Named flags
 * (e.g. `--foo bar`) are not handled at this layer — hosts that need them
 * can pre-process input before calling `runSlash`.
 */
export interface CommandArg {
  readonly name: string;
  readonly description: string;
  readonly required?: boolean;
}

/**
 * Value passed to a command's handler.
 *
 * - `raw` — the full input string with any leading `/` removed.
 * - `args` — positional arguments matched against the command's declared
 *   `args` schema, keyed by argument name.
 * - `rest` — the unparsed trailing portion of the input (everything after
 *   the command name), provided as-is for commands that prefer to handle
 *   their own parsing.
 * - `context` — resolved repository paths from `@vortex-os/core.makeContext`.
 */
export interface CommandInput {
  readonly raw: string;
  readonly args: Readonly<Record<string, string>>;
  readonly rest: string;
  readonly context: ModuleContext;
}

/**
 * A registrable, callable command.
 */
export interface Command<Result = unknown> {
  readonly name: string;
  readonly description: string;
  readonly args?: readonly CommandArg[];
  readonly handler: (input: CommandInput) => Result | Promise<Result>;
}
