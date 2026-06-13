# Role playbook — system engineer / infra & ops

Read when the first-steps flow (or a goal proposal) involves someone who runs
servers, networks, deployments, or internal services. Their daily reality:
procedures live in heads and scattered notes; repeat work is retyped; "how was
this set up?" takes an afternoon to answer. Everything below is material for
YOU to localize and adapt — never quote it verbatim.

## Candidate goals (offer 3-4, their wording, free text allowed)

- "Get our <service> from manual deploys to CI/CD" (e.g. Gitea + runners)
- "Make the servers I manage documented — inventory + how each is set up"
- "Turn my repeating ops work into runbooks I can hand to the agent"
  (automation tools like Ansible slot in here when they mention them)
- "Map an existing complex workflow so it stops living only in my head"

## Interview items (ask as CHOICES; a path/URL/file beats any answer)

For a CI/CD goal: where does code live (Gitea/GitHub/GitLab — URL?) · is there
a runner/CI already (yes/no/unsure) · deploy target (VM / container / static
files) · how do deploys happen today (by hand / script / someone else) · what
must never break (the rollback expectation) · who approves server changes.

For an inventory goal: roughly how many hosts (1-5 / 6-20 / more) · where do
configs live (paste/drag any — compose files, nginx conf, inventory files) ·
what would a new teammate need to know first.

## First missions (~10 min each — pick the one matching the chosen goal)

1. **Deployment map / CI/CD decision brief** (CI/CD goal). NOT "implement
   CI/CD" — that is a project, not a first mission. Interview by choices (list
   above), read anything they drag in, then draft the brief IN CHAT: current
   flow → target flow → gaps → explicit UNKNOWNS (each with how to find out).
   The unknowns are the value: the doc drives the next decisions. Then propose
   saving it (e.g. `data/<topic>/cicd-plan.md`) and write the file only after
   they accept.
2. **Server/workflow map** (inventory or complex-workflow goal). Ask only for
   ENTRY POINTS (paths, repo URLs, config files — drag & drop). Read them and
   draft the map YOURSELF, then ask the user to correct it: people can't
   describe their setup from scratch but they spot a wrong diagram instantly.
   Decompose what you learn (propose, don't impose): repeating procedures →
   `data/runbooks/`, layout/facts → a topic doc, "why it's built this way" →
   the decision log.
3. **Runbook from their own exhaust** (the deferral "dividend" — see
   onboarding.md). When worklogs/sessions already show a repeated procedure
   (a vulnerability scan, a migration test), offer to distill it into ONE
   runbook with numbered steps + verification. Close with: "from now on,
   '<run the X procedure>' is a one-liner — I'll follow the runbook."

## Folder suggestion (byproduct of the first artifact, 2-3 max)

`data/<service-or-topic>/` for the map/brief · `data/runbooks/` once the first
procedure lands. Nothing else until content exists to fill it.

## What accumulates for them (your talking points, one line at a time)

Procedures stop living in one person's head; "how was this set up?" becomes a
lookup; documented runbooks become EXECUTABLE — the agent can run them on
request, with the worklog as the audit trail of every run.
