---
type: runbook
status: active
privacy: internal
last_tested: 2026-05-26
incident-type: <e.g. network-outage | data-corruption | maintenance>
tags: [runbook]
related: []
---

<!--
Runbook skeleton for @vortex-os/runbooks.

VortEX convention location: data/runbooks/<slug>.md
  · The module README's `<rootDir>` = data/runbooks/ (VortEX instance default)
  · The module itself works with any rootDir; this convention is settled on the instance side
  · flat layout — no nested directories
  · slug: kebab-case slug
  · The name is based on "what it does" (no incident-time or date prefix)
  · e.g. "network-outage-response.md", "service-restart-procedure.md"

Frontmatter:
  · type: runbook  (required)
  · last_tested: ISO date of the most recent successful end-to-end dry-run
    · missing or stale `last_tested` triggers `getStaleByLastTested(N)` —
      treat absence as "never verified" (the most overdue case)
  · incident-type: free text (used for incident-triage search)

This template has a 4-section structure — Symptom·Prerequisites·Procedure·Verification.
Verifiability — "anyone following this procedure reaches the same result" — is the core.
-->

# Runbook — short descriptive title

## Symptom

How the operator recognizes that this runbook applies. Concrete signals: log line patterns, metric thresholds, user-visible behavior. If the symptom is ambiguous, link to a triage runbook that fans out into more specific ones.

## Prerequisites

- Access requirements (SSH, kubeconfig context, console credentials).
- Tools the operator must have installed.
- Conditions that must hold before starting (e.g. "confirm the cluster is otherwise healthy via `kubectl get nodes`").

## Procedure

Numbered, atomic steps. Each step is a single observable command or action; nothing implicit.

1. **Step name** — `command --with-flags`. Expected output / state after this step.
2. **Step name** — …

Branch points are explicit:

> **If** the previous command returns non-zero, jump to "Recovery" below.

## Recovery / rollback

What to do if the procedure fails partway. The runbook is not done until rollback is documented.

## Verification

How to confirm the issue is resolved. Specific checks (metric returned to baseline, request succeeded end-to-end, etc.).

## Last tested

- **YYYY-MM-DD** — operator initials. Notes on environment differences from last verification, if any.

## Related

- [[other-runbook]] — when to use this one instead
- [[upstream-incident-notes]]
