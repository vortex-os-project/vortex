export type {
  BrokenLink,
  LinkCheckResult,
  WikiLink,
} from "./types.js";
export { extractWikiLinks } from "./extract.js";
export {
  buildFileIndex,
  resolveLink,
  toRel,
} from "./resolve.js";
export type { FileIndex, ResolveOpts, ResolveOutcome } from "./resolve.js";
export { checkDirectory, topBrokenTargets } from "./checker.js";
