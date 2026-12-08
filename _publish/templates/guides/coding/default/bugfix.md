# Fixing a bug (default pack)

Read this when something is broken and you are about to fix it. Read `principles.md` with it.

1. **Reproduce it yourself.** Run the failing case and watch it fail before touching code. If you cannot reproduce it, say so and work on reproducing it — do not fix from the description alone.
2. **Narrow the hypotheses with evidence until one is left.** For each candidate cause, name what you would observe if it were true, and go and observe it. Reading the code suggests hypotheses; only a run settles them.
3. **Plan the fix.** Fix where it first went wrong (principle 2). If the fix crosses a function or module boundary, settle the design first — the shape before the logic (principle 9).
4. **Keep the failing reproduction.** Write it down as a test (or a script) that fails now, before you write the fix.
5. **Fix, then run the original reproduction in the same environment** and see it pass. Then look for the same defect elsewhere.
6. **Undo what a wrong hypothesis left behind.** A change made for a cause that turned out false comes out again. Do not ship a second guard "in case it also helps".
7. **Report:** what was broken, the cause, the fix, and the output that went from failing to passing — as it is, not paraphrased.

A significant fix goes through `cross-check.md` before you rely on it. Your own failure on the way (a fix that had to be redone, a wrong claim) is recorded as `records.md` describes.
