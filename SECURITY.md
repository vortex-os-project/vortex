# Security Policy

VortEX runs inside AI coding agents and touches sensitive surfaces: it reads and writes files in your instance, runs git and shell commands from session hooks, starts local MCP servers, and (with some add-ons) reads the screen or calls local/remote model endpoints. Please treat security reports accordingly.

## Supported versions

Only the latest published version of each package receives fixes:

| Package | Supported |
|---|---|
| `@vortex-os/base` | latest |
| `@vortex-os/memory-extended` | latest |
| `@vortex-os/ontos` | latest |
| `@vortex-os/computer-use` | latest |
| `@vortex-os/code-map` | latest |

## Reporting a vulnerability

Please **do not open a public issue** for a vulnerability.

Use GitHub's private reporting instead: on the repository page, open the **Security** tab and choose **Report a vulnerability**. Include:

- the affected package and version,
- what an attacker could do (for example: write outside the instance folder, run a command, read a secret, leak data to a remote endpoint),
- the smallest reproduction you have.

You should get an acknowledgement within a few days. Fixes ship as a new patch release, noted in `CHANGELOG.md`.

## Things that are by design

- **Your instance data stays on your machine** unless you configure a git remote and push it. VortEX never uploads `data/` on its own.
- **Secrets are not tracked by default.** The `.gitignore` that `vortex init` writes (only when the folder has none) excludes `data/secrets/`; with an existing `.gitignore`, add the exclusion yourself. Tracking secrets in git is an explicit opt-in for self-hosted private remotes — see "Secrets policy" in `README.md`.
- **Cross-vendor verification** (ontos) is off unless you opt in, and even then only short, non-sensitive excerpts pass a fail-closed privacy gate.
