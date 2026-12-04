# Contributing to VortEX

Thanks for your interest. This is a small project, so the process is light.

## Development setup

Requires Node.js 22 or newer (`code-map` and the source-map index need 22.5+ for the built-in sqlite).

```bash
git clone https://github.com/vortex-os-project/vortex.git
cd vortex
npm install
npm run build
npm test          # runs every workspace's scripts/verify.mjs
npm run typecheck
```

Repository layout:

- `core/`, `modules/*`, `plugins/session-rituals/` — workspaces. Most are bundled into `@vortex-os/base`; `memory-extended`, `ontos`, `computer-use` and `code-map` are published as separate add-ons.
- `_publish/` — the `@vortex-os/base` package (bundling, templates, release gates).
- `dashboard/` — the local status dashboard shipped with base.
- `docs/` — design notes. Some are historical; `docs/STATUS.md` is the current overview.

## Before you commit: the privacy guard

This repository is public, so nothing personal may land in a file, a commit message, or an author name. Install the local guard once:

```bash
node scripts/pii-guard.mjs --install-hooks
```

It wires three git hooks:

- `pre-commit` scans the added lines of your staged changes and your author identity,
- `commit-msg` scans the commit message,
- `pre-push` scans every outgoing commit's message and identity, then runs the release leak scan (`_publish/scripts/scan-leaks.mjs`).

Pull-request titles, descriptions and comments are just as public as the code, but no git hook sees them. Check them before posting:

```bash
node scripts/pii-guard.mjs --text pr-body.md   # then: gh pr create --body-file pr-body.md
```

Personal terms come from a local, gitignored `_publish/scripts/leak-denylist.json` (copy `leak-denylist.example.json` and fill in your own name, employer, internal domains and so on). Without it only the built-in secret patterns run.

Use neutral placeholders in tests and examples (`Alice`, `example.com`, `192.0.2.x`), never real people, companies or hosts.

## Pull requests

- Keep each PR to one change, with a test in the matching `scripts/verify.mjs` when behavior changes.
- Add an entry to `CHANGELOG.md` under the next version.
- Make sure `npm test` and `npm run typecheck` pass.
