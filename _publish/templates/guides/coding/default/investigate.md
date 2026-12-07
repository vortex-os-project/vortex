# Investigating code (default pack)

Read this when the task is to find out how something works, where something is, or whether the code does what someone believes — without changing it. Read `principles.md` with it.

- **Read only.** No code changes. If you find something that needs fixing, report it; fixing is a separate task (`bugfix.md`).
- **Start from the code index.** For the user's own code, try `vortex source-map find <name>` first; fall back to search when there is no index or no hit (`commands.md`). If the repository is not indexed yet, propose registering it.
- **Follow the code, do not guess from names.** Trace the actual path: where the value comes from, what changes it, where it goes. Open the code you are about to describe.
- **Report in this order:** the overview in a few sentences; the key concepts; what it does (the behavior, step by step); where it lives (`file:line`); the traps — things that look one way and work another.
- **If the premise is wrong, say so.** When the question assumes something the code contradicts, lead with that.
- **Mark what you did not verify.** A statement you read off the code is a fact; one you inferred is a hedge — say which is which, and name what would settle it.

After answering a capability question by actually reading the code, record the answer for reuse: `vortex source-map note --feature <f> --claim "<one line>" --file <path> --line <n>`.
