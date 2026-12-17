# VortEX — Status

> The current overview: what is published, what each package does, and how they fit together. Last updated 2026-12-18.
> Release-by-release history is in [`CHANGELOG.md`](../CHANGELOG.md). `docs/development.md` is the contributor guide; the other documents in `docs/` are design records and historical plans, and each says so at the top.

## What VortEX is

A multi-agent personal AI work OS. An instance is a folder: `npm i @vortex-os/base`, then `npx vortex init`, then run a coding agent (Claude Code, Codex CLI, Gemini CLI or Cursor) in that folder. Commands are agent-mediated: the agent runs the `vortex` CLI, which does the deterministic work, and presents the result. No API key is needed, because the host is already an agent.

## Published packages (npm, 2026-12-18)

| Package | Version | What it does |
|---|---|---|
| `@vortex-os/base` | 0.18.64 | The framework: the `vortex` CLI, session hooks, slash commands, rule templates and guides, and a local status dashboard. Required. |
| `@vortex-os/memory-extended` | 0.8.0 | Keyword and semantic recall over memories and the conversation archive (`/recall`, MCP server `vortex-mcp-recall`), with a local embedding model. |
| `@vortex-os/ontos` | 0.4.6 | A lightweight knowledge graph built from records (and, opt-in, conversation transcripts as proposals): "why did we decide X?" trails, recurring-failure warnings, opt-in extraction sync across machines. |
| `@vortex-os/computer-use` | 0.11.6 | Read-only screen perception and local speech as an MCP server. Windows first; macOS partial. No mouse or keyboard control. |
| `@vortex-os/code-map` | 0.2.1 | A multi-language code graph of your own repositories (symbols, callers, references, impact) in a local SQLite database, with honest resolution grades. |

All add-ons are optional and independent. Each package's README has the details.

## How the packages fit together

- **Everything lives in this monorepo.** Published add-ons sit under `modules/` next to the internal workspaces; each one's `package.json` sets `repository.directory` to its folder.
- **base is self-contained.** Its build inlines every internal `@vortex-os/*` workspace (`core`, the bundled modules, `proactive-curator`, the `session-rituals` plugin), so its only runtime dependency is `yaml`. Those internal workspaces are not published on their own.
- **Add-ons are installed next to base.** Each declares `@vortex-os/base` as a peer: `>=0.3.0 <1.0.0` for memory-extended, ontos and computer-use; `>=0.18.0 <1.0.0` for code-map. base reaches an installed add-on through lazy imports and works without it.
- **memory-extended** has no runtime `@vortex-os/*` imports. Peers: `better-sqlite3` (required) and `classic-level` (optional, only for Claude Desktop transcripts). Optional dependencies: `@huggingface/transformers` (the local embedder) and `@modelcontextprotocol/sdk` (the MCP server).
- **ontos** needs `better-sqlite3`; **code-map** parses with `web-tree-sitter` (WASM, no native build); **computer-use** optionally uses `@modelcontextprotocol/sdk` and `onnxruntime-node`.

## What base provides today

- **Rules:** `AI-RULES.md` is a small core read on every turn, with a table pointing to on-demand guides in `.agent/guides/`. Each agent auto-loads a thin entry file (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursorrules`). The user's own `scope: always` rules are gathered into a generated bundle, `data/_indexes/always-on.md`.
- **Session rituals:** a session-start report (recent work, hand-offs, warnings, update notices), worklog timing, hand-offs in `data/_handoff/`, a decision log, a failure ledger, and the `/agenda`, `/resume`, `/handoff` and `/curate` commands.
- **Conversation archive** (needs `@vortex-os/memory-extended`; base alone skips it): session start archives finished sessions from Claude Code, Codex and Gemini into `data/_session-archive/`. With memory-extended installed, session start also launches a background worker that keeps the semantic-recall index current: a one-time setup that downloads the model (unless `autoRecord.vectorizeAutoDownload` is off), then incremental updates.
- **Updates:** `vortex upgrade` updates base and all installed add-ons in one step, with rollback on failure; `vortex update` refreshes framework templates and never overwrites a file you edited; `vortex check-updates` only reports.
- **Status bars:** `vortex statusline install` for Claude Code, and `vortex statusline install --codex` for an optional Codex CLI footer.
- **Other tools:** a local status dashboard on 127.0.0.1 (`vortex dashboard`), a symbol index of your own code (`vortex source-map`), use from any folder (`vortex global-setup`), and rule-overlap checks (`vortex check-rules`).

Claude Code gets session hooks and slash commands from `vortex init`. Codex CLI reads `AGENTS.md` and can show the VortEX footer; computer-use adds an optional Codex Stop hook that reads the final answer aloud.

## What comes next

There is no fixed public roadmap. Changes waiting for the next release are listed under `[Unreleased]` in `CHANGELOG.md`, and each package README lists its known limits.
