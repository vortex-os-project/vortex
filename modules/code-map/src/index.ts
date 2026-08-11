// @vortex-os/code-map — public surface.
export { runCodeMapCli, freshnessVerdict, type Freshness, type WorkingTree } from "./cli.js";
export { runIndex, type IndexOptions, type IndexSummary, type ProjectSummary } from "./indexer.js";
export { openStore, createStagingGeneration, gcGenerations, CodeMapStore, IndexLock, CODE_MAP_VERSION, SCHEMA, pathKey, indexDirOf } from "./store.js";
export { loadTargets, addTarget, listTargetFiles, readFileVerified, gitHead, type CodeMapTarget } from "./scan.js";
export { extract, type ExtractResult, type RawSymbol, type RawImport, type RawEdge } from "./extract.js";
export { langForPath, loadLanguage, parserFor, allLangIds, grammarVersions, supportedExtensions, type LangId } from "./languages.js";
export { moduleCandidates, computeEffectiveExports, resolveImports, resolveEdges } from "./resolve.js";
export { loadResolveConfig, EMPTY_RESOLVE_CONFIG, type ResolveConfig, type TsAlias, type PkgEntry, type Psr4Entry } from "./projconfig.js";
