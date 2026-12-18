---
type: index
status: active
privacy: internal
updated: 2026-05-26
tags: [index, templates]
---

# `_templates/`

> Starter skeletons for the content types VortEX modules expect. Copy a file out of this directory when you create a new entry of the corresponding type — do not edit these in place.

## Available skeletons

| Skeleton | For | Module |
|---|---|---|
| [[worklog]] | Daily work log | bundled `worklog` module in `@vortex-os/base` |
| [[decision]] | Per-decision record | bundled `decision-log` module in `@vortex-os/base` |
| [[memory]] | Curated persistent memory | bundled `memory-system` module in `@vortex-os/base` |
| [[runbook]] | Incident-response or maintenance procedure | bundled `runbooks` module in `@vortex-os/base` |
| [[hub]] | Topic landing page (data-only) | — |

## Conventions

- The skeletons carry sample frontmatter; replace placeholder dates / tags / labels with real values before saving the new file.
- HTML comments (`<!-- ... -->`) inside each skeleton explain naming and placement rules. Keep them while editing if useful; strip them in the final file.
- Filename rules (date-prefix, slug-only, etc.) live in each module's README in the framework repository (`modules/<name>/README.md`), not here.

## Adding a new skeleton

When you introduce a new content category (e.g. a `note.md` for unstructured captures or a `meeting.md` for meeting minutes), add the file to this directory and append a row to the table above. Keep skeletons under ~80 lines — they are starting points, not full documents.

## What is *not* here

- Sharing artifact templates (report-template.md, share-template.md, etc.) — those are instance-specific compiled output, kept under `data/_shared-output/` or a per-instance subdirectory if the instance does external sharing.
- Style guides — operator preference, not framework-mandated; keep them in `data/_meta/` or wherever your instance documents conventions.
