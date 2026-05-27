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
| [[worklog]] | Daily work log | `@vortex-os/worklog` |
| [[decision]] | Per-decision record | `@vortex-os/decision-log` |
| [[memory]] | Curated persistent memory | `@vortex-os/memory-system` |
| [[runbook]] | Incident-response or maintenance procedure | `@vortex-os/runbooks` |
| [[hub]] | Topic landing page (data-only) | — |

## Conventions

- The skeletons carry sample frontmatter; replace placeholder dates / tags / labels with real values before saving the new file.
- HTML comments (`<!-- ... -->`) inside each skeleton explain naming and placement rules. Keep them while editing if useful; strip them in the final file.
- Filename rules (date-prefix, slug-only, etc.) live in the per-module `README.md`, not here — see `modules/<name>/README.md`.

## Adding a new skeleton

When you introduce a new content category (e.g. a `note.md` for unstructured captures or a `meeting.md` for meeting minutes), add the file to this directory and append a row to the table above. Keep skeletons under ~80 lines — they are starting points, not full documents.

## What is *not* here

- Sharing artifact templates (report-template.md, share-template.md, etc.) — those are instance-specific compiled output, kept under `data/_shared-output/` or a per-instance subdirectory if the instance does external sharing.
- Style guides — operator preference, not framework-mandated; keep them in `data/_meta/` or wherever your instance documents conventions.
