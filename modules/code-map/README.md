<!-- docs-version: 0.2.1 -->

# @vortex-os/code-map

Add-on — a **multi-language code graph** for analyzing large service codebases,
layered on `@vortex-os/base`. It indexes files, symbols, raw import/export
facts, **call sites and references** into a local SQLite database, so an agent
can answer *"where is this symbol / who calls it / what references it / what is
the blast radius of changing it"* with `file:line` evidence instead of
re-reading the tree every session.

Where `source-map` (bundled free in base) is a regex-built symbol dictionary,
`code-map` is a parsed graph: web-tree-sitter (WASM — **no native builds**)
with the official grammar packages for JavaScript, TypeScript, TSX, Python,
PHP, Java and Go.

## Honesty model

Every call/reference edge carries a grade — the agent must never over-claim:

| grade | meaning |
|---|---|
| `resolved` | pinned to a definition: same-file def, a relative-import binding (through re-export barrels and `as` aliases, computed to a fixpoint), a `self`/`this` method on the containing class, or a **declared-type receiver** (`x.m()` where `x`'s type is statically provable — annotation, `new T()` binding, typed class field, PHP static scope — and maps to a class through the same provable chains; a wrong type is never guessed: shadowed/reassigned/qualified names drop the capture) |
| `inferred` | exactly one global candidate (never used for `obj.method()` receiver calls) |
| `unresolved` | name preserved with a reason and a candidate count |

Extraction is **scope-aware** (JS family + Python): references to function-local
bindings (params, locals, loop vars) are intra-function noise for a cross-symbol
graph and are not emitted; calls to them survive graded `local-binding`.
Unresolved reasons separate what a v1 static pass cannot or should not resolve
from what is actionable:

| bucket | reasons | meaning |
|---|---|---|
| external | `external-module`, `global-builtin`, `receiver-builtin`, `receiver-external` | platform/package surface — package-name resolution is the v2 layer |
| local | `local-binding`, `receiver-local` | calls to/on function-local bindings (statically unknowable) |
| needs-type | `receiver-unknown`, `method-not-found`, `no-containing-class`, `typed-method-not-found` | receiver calls needing type analysis beyond the declared-type pass (`typed-method-not-found` = class known, method absent — inheritance is v2) |
| ambiguous | `ambiguous(n)`, `ambiguous-local(n)`, `ambiguous-method(n)` | several same-name candidates — qualify with `file:line` |
| broken | `module-unresolved`, `name-not-exported` | a RELATIVE import that does not resolve — actionable |
| unknown | `no-candidate` | genuine unknowns — actionable |

`status` prints these buckets per language; `index` prints
**actionable-unresolved** (ambiguous + broken + unknown) beside the raw ratio.

Queries state their own blind spots (a thin answer must read as *thin
analysis*, never as *no callers*): `callers`/`impact` on a **method** warn that
v1 does not type-resolve receivers (with the count of same-name unresolved
receiver sites that may belong to it); queries seeded in php/java/go note that
cross-file resolution is structurally under-connected in v1; a miss
distinguishes "no such symbol" from "the index is EMPTY". `status` and symbol
queries also **verify freshness** against the repo's current git head (one
`rev-parse` per project) and say `STALE (indexed abc123, repo now at def456)`
instead of guessing.

## Install

Run this inside a VortEX instance (the folder where `@vortex-os/base` is installed). Requires Node.js 22.5 or newer.

```
npm install @vortex-os/code-map
```

Peer dependency: `@vortex-os/base` (`>=0.18.0 <1.0.0`). Parsing uses WebAssembly, so there is no native build step.

## Usage

```
npx code-map add-target <repo-root> [--solution <name>]
                                         # register + first index; the name
                                         #   defaults to the folder name
npx code-map remove-target <name|root>   # drop an analysis — DRY RUN unless --yes
                                         #   --keep-index  unregister but keep the rows
                                         #   --vacuum      return the freed pages to disk
npx code-map index [--solution <name>]   # incremental update; --solution limits it
                                         #   to one registered target
npx code-map index --full                # full rebuild of every target (cannot be
                                         #   combined with --solution)
npx code-map find <name>                 # definitions
npx code-map callers <name|file:line>    # who calls this
npx code-map callees <name|file:line>    # what this calls
npx code-map refs <name|file:line>       # every graded reference
npx code-map impact <symbol|file:line>   # where it is used + what could NOT be seen
npx code-map impact <file>               # file-level candidates (2 hops, over-approximate)
npx code-map status [--json]             # health + VERIFIED freshness + unresolved ratios
npx code-map export --json <file>        # data-contract summary (canonical JSON)
```

`status --json` and `export` carry a **reproducibility stamp** —
`schemaVersion` · `generation` · `codeMapVersion` · `analyzerVersion` plus each
project's `indexedHead`/`dirtyAtIndex`/`parseStatus` — so two artifacts are
comparable and an old one is explainable (JSON is the canonical artifact;
HTML reports render FROM it — direction decision 2026-08-12).

Bare specifiers resolve through the project's own configuration:
tsconfig/jsconfig `baseUrl`+`paths` (with `extends`, deepest-config-governs,
most-specific-single-pattern semantics), workspace package.json names, Python
absolute imports from the project/src roots, and composer PSR-4 — all as
CANDIDATES verified against files that actually exist in the project. The
resolve config is hashed into the index, so editing tsconfig/composer
re-resolves the project on the next incremental run.

Targets are **machine-local**: the authoritative list lives next to the
index in `data/_indexes/code-map.targets.json` (`solution`, `root`, optional
`include`/`exclude`/`maxFileSize`) — per-PC, exactly like the analysis DB, so
two machines syncing one instance no longer break each other with paths that
only exist on one of them. A legacy `.agent/vortex.json` → `codeMap.targets[]`
list is migrated once (keeping only targets that resolve on THIS machine) and
then ignored; register new repos with `code-map add-target <repo-root>`.

## Mechanics (short)

- **Store**: `data/_indexes/code-map.g<N>.sqlite` via built-in `node:sqlite`
  (Node ≥ 22.5). The index is a disposable derivative — schema/extractor
  version mismatch discards and rebuilds (PRAGMA user_version).
- **Freshness**: file manifest (size/mtime as a hash-cache hint, sha256 from
  the exact parsed bytes to confirm). Git HEAD/dirty is advisory only.
- **Incremental**: one transaction per batch; name-level invalidation — adding
  or deleting a same-name export re-grades affected edges project-wide,
  including through re-export chains (bounded fixpoint).
- **Full rebuild**: a new generation file + atomic pointer swap
  (`code-map.active.json`), grace-period GC, heartbeat-guarded single indexer.
- **Scan hygiene**: respects `.gitignore` (`git ls-files -co --exclude-standard`),
  default-excludes vendor/build/minified/oversize files, explicit budget caps
  (truncation is always reported, never silent).

## Verify / release gate

`npm run verify` loads every grammar (ABI gate) and runs a three-language
fixture through index → alias-chain caller attribution → barrel re-export
resolution → self-method resolution → the incremental demote/re-promote cycle.
`prepublishOnly` chains changelog gate → docs gate → build → verify → leak scan.
