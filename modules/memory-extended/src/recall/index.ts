/**
 * `recall` namespace — two-stage hybrid retrieval (Phase 11c, 2026-05-29).
 *
 * The module exports the *engine* and pure helpers; the `/recall` slash
 * command is defined in the host plugin (`session-rituals`), mirroring how
 * `/curate` is defined there over the `proactive-curator` module. This
 * keeps the module free of any slash-commands dependency.
 *
 * Surfaces:
 *  - {@link recall} — the engine. Returns structured {@link RecallResult}
 *    data — the "callable tool surface" for ambient, in-conversation use
 *    (the host phrases a hit as prose). Decision 5: the engine never
 *    formats a report itself.
 *  - {@link renderRecallHits} — optional compact list render for the
 *    explicit `/recall` surface.
 */
export { recall } from "./engine.js";
export type { RecallDeps } from "./engine.js";
export { parseIntent } from "./intent.js";
export { renderRecallHits } from "./render.js";
export { fuse, fetchK, fusionKey, RRF_K, TOOL_RESULT_MULTIPLIER } from "./fusion.js";
export type { Lane, LaneItem, LaneName, FusedEntry } from "./fusion.js";
export type {
  ParsedIntent,
  RecallHit,
  RecallMode,
  RecallParams,
  RecallResult,
  RecallStageInfo,
} from "./types.js";
