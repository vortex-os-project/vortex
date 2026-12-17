# Session-Start Cosmetics Design

> **Design record.** Written before implementation and not kept current. The shipped behavior is described in the package README and `CHANGELOG.md`.

> Design reference for the `/session-start` boot sequence — the cosmetic layer that visibly tells the operator the framework loaded and the ritual ran. Not blocking any phase; lands incrementally inside the `session-rituals` plugin.
>
> Sister docs: [session-rituals plugin entry in roadmap.md](./roadmap.md#plugins-phase-7e), [transcript-adapter-design.md](./transcript-adapter-design.md).

## Goal & non-goals

**Goal.** Turn `/session-start` from a plain status report into a visible "system loaded" moment so the operator (and anyone watching) can see that CLAUDE.md / AGENTS.md was loaded and the session-start ritual actually executed. Doubles as branding surface for the framework when shared externally.

**Non-goals.**
- True async loading. The "progressive" effect is host output streaming, not real-time work. Steps are computed and then revealed in order; this is theater that mirrors actual work, not a substitute for it.
- Cross-host parity. Terminal hosts (Claude Code CLI, Codex CLI) can render full color and animation; GUI hosts (Claude Desktop) cannot. The design degrades gracefully: full version where supported, minimal one-line header elsewhere.

## Boot sequence — current reference draft

Eight lines, ordered to mirror the CLAUDE.md session-start ritual. Each line is a checkpoint with status marker, label, dotted leader, and result.

```
[VortEX ASCII banner]
                    Personal AI Work OS  ·  v0.1.0-rc

+ ▶ [OK] CLAUDE.md  loaded ................ ritual 7-step armed
+ ▶ [OK] Time       ...................... 2026-05-28 02:04:22 (Thu)
+ ▶ [OK] Env        ...................... 🏠 home (alex)
+ ▶ [OK] Git        ...................... pull · already up to date
+ ▶ [OK] Memory     ...................... sync 29/29 shared
+ ▶ [OK] Lint       ...................... last 21d ago · fresh
+ ▶ [OK] TIL        ...................... 2026-05-28-example-worklog-entry
+ ▶ [OK] Index      ...................... _INDEX.md · 179 lines

  ▶ Ready.  awaiting input
```

**Status markers.**
- `+ ▶ [OK]` — step succeeded (green `+` when color is available).
- `- ▶ [!!]` — step failed (red `-` when color is available). The line still appears so the operator sees which step broke.
- `~ ▶ [..]` — step skipped or not applicable (e.g., `Lint` skipped when not due).

**Label width and dotted leader.** Fixed-width label column so dots line up regardless of label length. Result strings are free-form but kept on one line; if they exceed terminal width, truncate with `…` rather than wrapping.

**Step-to-ritual mapping.** The eight lines correspond to the seven substantive ritual steps from CLAUDE.md plus the loaded-header line. If the CLAUDE.md ritual grows or shrinks, the boot sequence updates in lockstep — the plugin reads the active ritual definition and renders one line per step.

## ASCII art banner

The reference banner is "VortEX" in block-style monospace lettering, followed by a tagline line `Personal AI Work OS  ·  v<version>-rc`. The exact glyphs are deferred — the constraint is:

- Monospace-safe (no proportional-font assumptions).
- Roughly 5-7 rows tall, 30-50 cols wide (fits standard 80-col terminals).
- Recognizable at a glance; readable on dark and light backgrounds.

Final glyph design will be picked or generated when the plugin work starts. Until then, any sketch (including the one explored in chat) is a placeholder; treat it as direction, not specification.

## Rendering reality — markdown vs terminal

A separate cycle confirmed concretely what each rendering surface can show:

| Surface | What renders | What does not |
|---|---|---|
| Markdown code block (this doc, chat messages) | `+`-prefixed green lines, `-`-prefixed red lines (diff-style highlighting). | Per-character ANSI color (cyan logo, violet arrow, yellow cursor blink). All ANSI escape sequences appear as raw text or are stripped. |
| Terminal with ANSI support (Claude Code CLI, Codex CLI, plain shell) | Full color, per-character styling, optional blink. | Nothing — full fidelity. |
| GUI host without ANSI (Claude Desktop content area) | Plain text only. | Even diff-style coloring is absent. Banner renders as monospaced ASCII without highlighting. |

**Implication.** The "rich" version (cyan logo, violet `▶`, yellow blinking cursor on the `Ready.` line) requires direct terminal output, which means a hook layer that writes to the host's terminal — not the model's assistant message stream. The model's message stream gets the markdown-renderable subset (diff-style + and −) only.

## Config flag

```jsonc
// vortex.config.json (operator-editable)
{
  "cosmetics": {
    "boot": "auto"   // "auto" | "full" | "minimal" | "off"
  }
}
```

| Value | Behavior |
|---|---|
| `auto` (default) | Full sequence on the first N sessions of a fresh instance (N = 5 provisional), then `minimal` thereafter. Counter stored in `data/_state/cosmetics.json`. |
| `full` | Full banner + 8-line sequence every session. |
| `minimal` | One-line header: `▶ VortEX · 8/8 OK · 2026-05-28 04:14` (status counts only, no banner, no per-step lines). |
| `off` | Plain text status report (current behavior pre-cosmetics). |

`auto` covers the two real use cases: first-impression for someone trying the framework (full banner), and quiet daily use for the regular operator (minimal after fatigue threshold).

## Two-tier delivery

The plugin ships in two tiers so the cheap version lands first and the expensive one is opt-in:

**Tier 1 — markdown-streamed (ships with first session-rituals release).**
- Renders the eight lines and the banner inside the model's assistant message at session start.
- Uses diff-style `+` / `-` markers; no per-character color.
- Works across every host that displays markdown.
- No hook configuration required from the operator.

**Tier 2 — terminal-hooked (later, opt-in).**
- Adds an OS-level hook that writes ANSI-colored output directly to the terminal at session start, before the model's first message.
- Enables: cyan logo, violet arrows, yellow blinking cursor on `Ready.`.
- Requires per-host hook setup (e.g., a wrapper script around `claude` / `codex` / `gemini` launchers).
- Not portable to GUI hosts.

Tier 1 establishes the layout; Tier 2 is a fidelity upgrade for operators willing to install a hook.

## Open decisions

1. **Tier 2 hook implementation surface.** Wrapper script (`vortex-launch claude`) vs shell init hook (`.zshrc` / PowerShell profile snippet) vs per-host plugin (where the host supports it). No decision yet — depends on how many of the three CLI hosts expose a pre-prompt callback.
2. **ASCII banner final glyphs.** Any reasonable monospace block lettering will do; pick when the plugin work starts.
3. **Fresh-instance counter location.** `data/_state/cosmetics.json` is provisional. If a more general "instance state" file emerges (Phase 11 may introduce one), fold the counter into that file instead of standing up a dedicated one.

## Revision history

- 2026-05-28 — initial draft. Boot sequence layout (8 lines), banner placeholder, config flag, two-tier delivery model captured from cross-session design exploration. Tier 1 (markdown-streamed) is the next implementation target; Tier 2 (terminal-hooked) deferred pending the hook surface decision.
