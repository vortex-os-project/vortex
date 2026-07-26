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
 * - `argv` — pre-split argument tokens (everything after the command name),
 *   present only when the caller already holds the shell-split argv (e.g. the
 *   `vortex` CLI). A command that does its own quote-aware tokenization should
 *   prefer this over re-parsing `rest`: it avoids the lossy
 *   string-join-then-re-tokenize round-trip, so quotes/spaces/empty values in a
 *   token can never shift the boundaries of later tokens. Absent for the
 *   typed-slash path, where the command falls back to tokenizing `rest`.
 * - `stdin` — content piped into the host on stdin, when there was any. This is
 *   the ONLY lossless channel for multi-line payloads on Windows: `npx`/`vortex`
 *   resolve to a `.cmd` batch wrapper there, and cmd.exe's `%*` forwarding
 *   TRUNCATES an argument at its first newline — silently, with no error. So a
 *   command that accepts a body (e.g. `log`) must read it from here rather than
 *   from `rest`/`argv`. Absent when nothing was piped.
 * - `context` — resolved repository paths from `@vortex-os/core.makeContext`.
 */
export interface CommandInput {
  readonly raw: string;
  readonly args: Readonly<Record<string, string>>;
  readonly rest: string;
  readonly argv?: readonly string[];
  readonly stdin?: string;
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
