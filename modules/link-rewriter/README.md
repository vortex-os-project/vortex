# @vortex-os/link-rewriter

Extract `[[wiki links]]` from markdown bodies, resolve them against a filesystem index, and report which ones are broken. The first version is **detector-only** — rewriting is a deliberate future step that requires a redirection policy.

## Why detector-first

Wiki links in a personal knowledge base often point to pages the operator wrote at one time and reshuffled later. When content is migrated between vaults (as VortEX's instance side absorbs subsets of an external Obsidian vault), some links will dangle. Two stages:

1. **Measure**: how many links are broken, which targets are missed most often, are any names ambiguous (multiple files share a name).
2. **Repair**: only after measurement can rewriting be safe — automatic rewriting without a redirection map could rename a link to the wrong target.

This module gives you stage 1. Stage 2 will arrive as a separate `rewrite` API once the measurement informs a redirection policy.

## Resolution semantics

Obsidian wiki links resolve **by filename**, not by path. `[[Foo]]` matches any `Foo.md` anywhere under the vault root. We mirror this:

- Build an index from `basename(file, ".md")` → list of paths.
- A name with one entry resolves uniquely.
- A name with zero entries is broken.
- A name with multiple entries is ambiguous (still broken, but with candidates).

Hidden directories (`.foo`) are skipped. `_INDEX.md` and `README.md` files are indexed (Obsidian can link to them via `[[_INDEX]]`).

Case sensitivity follows the filesystem and the index — exact match. On case-insensitive filesystems (Windows NTFS by default), this still produces stable results because we compare against the names the filesystem returned.

## API

```ts
import { checkDirectory, topBrokenTargets } from "@vortex-os/link-rewriter";

const result = await checkDirectory("/path/to/data");
//   { filesScanned: 431, totalLinks: 1247,
//     resolved: 982, broken: [...], ambiguous: [...] }

console.log(`broken: ${result.broken.length} / ${result.totalLinks}`);
for (const { name, count } of topBrokenTargets(result.broken, 20)) {
  console.log(`  ${count}x  ${name}`);
}
```

Lower-level pieces are also exported:

```ts
import { extractWikiLinks } from "@vortex-os/link-rewriter";
extractWikiLinks("see [[Foo|the foo]] and [[Bar#Section]]");
// [{ name: "Foo", alias: "the foo", raw: "[[Foo|the foo]]" },
//  { name: "Bar", anchor: "Section", raw: "[[Bar#Section]]" }]

import { buildFileIndex, resolveLink } from "@vortex-os/link-rewriter";
const idx = await buildFileIndex("/path/to/data");
resolveLink("Foo", idx);    // { kind: "unique", path: "..." }
resolveLink("Missing", idx); // { kind: "not-found" }
```

## What this module does not do (yet)

- It does not rewrite anything on disk. There is no `rewrite` API.
- It does not infer redirection targets. A future stage will accept a `Map<oldName, newPath>` so the operator's redirection map drives changes.
- It does not parse anchors against actual file headings. `[[Foo#Bar]]` resolves to `Foo` regardless of whether `Bar` exists in `Foo.md`.
- It does not strip code fences before extracting. Wiki links inside code blocks would be reported — pre-filter the body if that matters.

## Verification

```
npm run verify --workspace=@vortex-os/link-rewriter
```

Scans `data/` if it exists, reports counts and the top broken targets. Safe on an empty repo — exits cleanly when there is nothing to scan.
