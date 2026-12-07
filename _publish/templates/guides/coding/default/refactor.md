# Changing structure (default pack)

Read this when you are about to change how code is organized without changing what it does. Read `principles.md` with it.

1. **Pin the current behavior.** Before moving anything, fix what it does now: characterization tests, or a saved before-output to compare against. Without a pin you cannot tell a refactor from a regression.
2. **Name the structure that is missing.** Say what is wrong with the present shape in one or two sentences — the rule that is scattered, the state that is too wide, the wrapper that hides nothing.
3. **State the target shape in words** before writing it.
4. **Delete first.** Remove dead code and duplicate checks before adding the new structure (principle 7).
5. **Move in small steps, each one passing the pin.**
6. **Prove on the real thing that behavior is unchanged** — the same before/after output, not only green tests.
7. **If the reader's load did not go down, revert.** A refactor that leaves the code no easier to read (principle 8) is not worth its risk.

"Move the callers, then delete the old thing in one go" is for code with no outside users. Where something is published or used by others — a package's exports, a file format, a command — keep the old form working, or treat the change as a feature with a migration path.

A significant restructuring goes through `cross-check.md` before you rely on it.
