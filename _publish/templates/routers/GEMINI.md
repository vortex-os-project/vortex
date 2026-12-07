# GEMINI.md

This is the first file Gemini CLI reads when working in this VortEX instance.

## Shared rules (required — auto-loaded)

The rules shared by every agent in this instance live in `AI-RULES.md`, imported here so Gemini CLI loads it automatically at launch:

@AI-RULES.md

Your own always-on rules (the `scope: always` memories in `data/_memory`, gathered into one generated file) load the same way:

@data/_indexes/always-on.md

This `GEMINI.md` holds only Gemini-specific supplements; everything shared is in `AI-RULES.md` (above), and the procedures it points to are in `.agent/guides/` — read the guide its table names before acting in that situation.

## Gemini-specific config

- Dedicated dir: `.gemini/`
- Shared dir: `.agent/`
