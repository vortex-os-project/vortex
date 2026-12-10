# Pre-sync CLI baseline (frozen)

These four scripts are `modules/ontos/scripts/*` exactly as they were at commit `3c022d2`
("extraction-sync core engine, not wired yet") — the last state before extraction sync was
wired into the CLIs. `verify.mjs` → "sync e2e §13.13" runs them side by side with the current
scripts and requires byte-identical output and SQLite contents when the sync flag is off.

They used to be read with `git show 3c022d2:...`, but that commit is not in the public
repository's history, so a fresh clone could never run the check. Do not edit these files;
they are a fixed reference, not code that ships (they are outside the package `files` list).
