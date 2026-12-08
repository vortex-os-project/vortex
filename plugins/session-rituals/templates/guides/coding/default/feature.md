# Adding a feature (default pack)

Read this when you are about to add behavior. Read `principles.md` with it.

1. **Show the behavior that will change, first.** Before building, tell the user in plain words what they will experience differently — what appears, what stops happening, what they have to do. A surprise in behavior is a defect even when the code is right.
2. **Trace what it touches.** Follow the paths the change will run through: callers, stored data, settings, hooks, anything that reads what you will write.
3. **Design the shape.** Decide the data's shape and where the new piece lives, as if the requirement had been there from the start (principle 9). Prefer the smallest change (principle 7).
4. **Check whether it can be split.** What must come first, which parts are independent, which share state. A heavy independent part can be handed off (`delegation.md`); parts that write the same thing are divided before they are run side by side (principle 13).
5. **Build it in verifiable units** (principle 4), writing down for each: the path, the shape of the data, and how you will know it works.
6. **Check it in the real environment**, not only in tests — run the thing the user will run.
7. **Keep the change in small, ordered steps**, each one working on its own — and commit them that way *when committing is yours to do* (the user asked for it, or their scope rule hands it to you). Otherwise leave the steps ready and say they are not committed.

Before you rely on it, a significant feature goes through `cross-check.md` — including the security review when it touches file writes, the shell, the network, secrets or untrusted input. Committing, opening a pull request, pushing and merging follow the user's scope rule (`AI-RULES.md` → "Decide what is yours to decide").
