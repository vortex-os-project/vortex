# Coding principles (default pack)

Read this for any code work, together with the file for the kind of work (`bugfix.md`, `feature.md`, `refactor.md`, `investigate.md`, `ui.md`).

Thirteen principles in three groups. They are short on purpose: each is a test you can hold a change against.

*Source: selected and rewritten from pstack 0.15.51 by Lauren Tan (MIT license), plus this project's own practice. The wording here is our own.*

## Proof

1. **Show it running.** Before you say it is done, check the real thing yourself. A modified timestamp, your own report, "it compiles" — none of these is evidence. Show the output that went from failing to passing, as it is.
2. **Fix the root.** Reproduce first. Fix the place where it first went wrong, not the place where the symptom showed. Then look for every other place with the same defect.
3. **Question the premise.** When two fixes built on the same assumption have failed, stop before the third: write the assumption down in one sentence, name an observation that would differ if it were false, and make that observation.
4. **Work in units you can verify.** Split the work into small units that can each be checked, and do not move on until the current one passes.
5. **Test behavior.** Assert only what a user of the code can observe. Keep a test that fails when the behavior breaks and passes when only the internals change; drop the others.
6. **Explain the number.** Before measuring, write down what result would change the decision and how large the noise is. Put the run count and the spread next to every number.

## Economy

7. **Subtract before you add.** Choose the smallest change. Delete dead code and duplicate checks first. Do not add defensive code "just in case" — a guard for a case that cannot happen is a new path to maintain.
8. **Lighten the reader's load.** Someone seeing this for the first time should be able to answer "where does this value come from, and what changes it?" within thirty seconds. Merge a wrapper that has a single caller. Narrow the scope of state.

## Structure

9. **Settle the shape first.** Decide the shape of the data before the logic. Fit a new requirement in as if it had been there from the start, rather than bolting it on.
10. **Put the domain into the structure.** Carry the rules in a state machine, a type or a table instead of scattered conditionals. Do not force it: the signal is a condition that grows a branch at a time, or a second boolean that must be kept in step with the first.
11. **Check at the boundary only.** Validate input and handle errors at the edge of the system; inside it, trust the types.
12. **Same end however often it runs.** Running it twice, or being cut off anywhere, must reach the same state. Read the current state and apply only the difference; write to a temporary path, then rename.
13. **When several workers write the same thing, divide it first.** If concurrent workers would touch the same target, split the target before reaching for a lock.

## Where these stop

A repository's own conventions come first: comment style, naming, layout and test framework are whatever the repository already does. And a principle never outranks the user's request or a rule of their own.
