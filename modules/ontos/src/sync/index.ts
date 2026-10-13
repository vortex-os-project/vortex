/**
 * @vortex-os/ontos — extraction sync across machines (design:
 * docs/ontos-extraction-sync-design.md). Core only: canonical forms, content-addressed
 * artifact/verdict files, the reader, and the full reconcile. Nothing here runs unless a
 * caller invokes it; the CLI integration is a separate step.
 */
export * from "./types.js";
export * from "./canonical.js";
export * from "./hashes.js";
export * from "./validate.js";
export * from "./io.js";
export * from "./snapshot.js";
export { reconcileSynced, headerlessTranscriptId, acquireMigrationLock, exportLocalForSyncLocked } from "./reconcile.js";
export type { ReconcileOptions, ReconcileResult, CandidateSkip, LegacyFile, LegacyOccurrence } from "./reconcile.js";
export * from "./protocol.js";
export * from "./policy.js";
export * from "./cli.js";
export * from "./migrate.js";
