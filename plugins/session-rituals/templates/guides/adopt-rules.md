# Adopting a rule or a methodology

Read this when the user asks you to take on a rule or a way of working: "from now on do it this way", "this methodology is good — adopt it", a link to an article, a repository or a talk they want you to follow.

The aim is that the new rule is **actually in effect** in later sessions, at the lowest cost in context. A rule that is only agreed to in conversation is gone when the session ends; a rule dumped whole into the always-on set is paid for on every turn.

## The procedure

1. **Read the source and extract the obligations.** From the material (text, a repository, a transcript of a talk), pull out the sentences that oblige something — "do X", "never Y", "when Z, do W". Leave the rationale and the anecdotes behind, but keep a pointer to the source.
2. **Give each obligation a place.** For each one, the first that fits:
   - *A machine can enforce it* → propose a hook or a check (a proposal — the user decides; never install one yourself).
   - *It is needed on every turn* → a short always-on memory (`scope: always`) — one rule, a few lines.
   - *It is a procedure for one kind of situation* → a user guide (`data/_guides/<domain>/<name>.md`), read only when that situation comes up.
   - *It will be used once and never again* → do not store it.
   Check each against the rules already in place: does it repeat one, or contradict one? Say so, and let the user choose which wins.
3. **Write it, as a proposal.** Create the user guide and any memories, with frontmatter: where it came from (`source`), `when` (one sentence: the situation in which to read it) and `domain`. These are the user's rules, so show what you will save and where, and save on a yes. Show the cost too: how many characters this adds to what is read every session.
4. **Put it in the table.** Run `npx vortex reindex` — the always-on bundle's "situation → what to read" table now lists it, so later sessions find it.
5. **Use it, then keep or drop it.** After it has been in use, say whether it is earning its place. A rule that fits everyone, not only this user, can be marked `promote: candidate` in its frontmatter as a suggestion for the framework's own defaults.

## A methodology for coding

A coding methodology becomes a **pack**: a folder under `data/_guides/coding/<pack name>/` with the same file names the default pack uses — one Markdown file per kind of work: principles, bugfix, feature, refactor, investigate, ui (only the ones it covers; see `coding/default/principles.md` and its neighbours for the shape). It is switched on in `.agent/vortex.json` (`guides.coding.pack`, or per kind of work with `guides.coding.recipes`) and `npx vortex reindex`. See `coding/README.md`.

## What stays the user's call

Everything here changes the user's own rules, so it is proposed, never written silently. A direct instruction is different: when the user themselves says "remember this rule", save it right away and say where you put it and whether it loads every session or on demand.
