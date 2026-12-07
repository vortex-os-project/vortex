# Coding guides — packs, and which file to read

Read this when you start to change or investigate code and the **coding path table** is not in your context. (Normally it is: the always-on bundle carries it, already resolved for this instance.)

## What to read

When you start code work, read two files before you act:

1. the **principles** file — always, for any code work;
2. the file for the **kind** of work:

| Kind of work | File |
|---|---|
| Fixing something that is broken | `bugfix.md` |
| Adding behavior | `feature.md` |
| Changing structure without changing behavior | `refactor.md` |
| Finding out how something works (read-only) | `investigate.md` |
| Building or changing something a person looks at — a page, a dashboard, command-line output | `ui.md` (in addition to the file above that fits) |

With no table in view, the files are the default pack: `.agent/guides/coding/default/<file>`.

There is no special syntax and no command: you read the file for the work at hand and follow it. Significant changes still go through the check in `cross-check.md`; heavy self-contained parts can be handed off as `delegation.md` describes.

## Packs

A **pack** is a folder holding some or all of those file names. The framework ships one, `default/`. The user can bring their own — a team's conventions, a methodology they like — as `data/_guides/coding/<pack name>/`, and switch it on in `.agent/vortex.json`:

```json
{ "guides": { "coding": { "pack": "my-pack", "recipes": { "bugfix": "another-pack" } } } }
```

For each kind of work the file is taken from the first place that has it: the pack named for that kind in `recipes`, then the pack named in `pack`, then `default/`. A pack that covers only some kinds is normal — the rest fall through. A pack or a file that is named but missing falls through too, and the session-start report says so.

After changing the setting, run `npx vortex reindex`: the bundle's table is rebuilt, and that table — not this file — is what you follow. Files inside a pack are reached only through that table; they are never listed in the general "situation → what to read" table.

To turn a methodology into a pack, see `adopt-rules.md`.
