// Aggregate bundle — every framework workspace exposed under a namespace
// so consumers can `import { sessionRituals, proactiveCurator } from "@vortex-os/base"`
// in one go. Targets @vortex-os/base v0.2.0 (Phase 10a v2 + proactive-curator).

export * as core from "@vortex-os/core";
export * as slashCommands from "@vortex-os/slash-commands";
export * as memorySystem from "@vortex-os/memory-system";
export * as dataLint from "@vortex-os/data-lint";
export * as aiCodingPitfalls from "@vortex-os/ai-coding-pitfalls";
export * as toolRules from "@vortex-os/tool-rules";
export * as reportGenerator from "@vortex-os/report-generator";
export * as worklog from "@vortex-os/worklog";
export * as decisionLog from "@vortex-os/decision-log";
export * as indexGenerator from "@vortex-os/index-generator";
export * as runbooks from "@vortex-os/runbooks";
export * as linkRewriter from "@vortex-os/link-rewriter";
export * as proactiveCurator from "@vortex-os/proactive-curator";
export * as sessionRituals from "@vortex-os/session-rituals";
