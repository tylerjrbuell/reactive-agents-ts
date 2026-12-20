// @reactive-agents/diagnose — programmatic API.
//
// The CLI (`rax-diagnose`) is the primary surface. Programmatic exports are
// for tests and for other tools (e.g. the harness-improvement-loop skill)
// that want to call commands directly.

export { resolveTracePath, listTraces, candidateTraceDirs, DEFAULT_TRACE_DIR } from "./lib/resolve.js";
export type { TraceFileInfo } from "./lib/resolve.js";
export { DiagnoseUsageError, GrepExpressionError, TraceNotFoundError } from "./errors.js";
export { replayCommand } from "./commands/replay.js";
export type { ReplayOpts } from "./commands/replay.js";
export { grepCommand } from "./commands/grep.js";
export { diffCommand } from "./commands/diff.js";
export { listCommand } from "./commands/list.js";
export { debriefCommand } from "./commands/debrief.js";
export { replayRunCommand } from "./commands/replay-run.js";
export type { ReplayRunOpts } from "./commands/replay-run.js";
export { signalsCommand, renderSignalGaps } from "./commands/signals.js";
export type { SignalsOpts } from "./commands/signals.js";
export { botFactsCommand } from "./commands/bot-facts.js";
export type { BotFactsOpts } from "./commands/bot-facts.js";
export { detectSignalGaps } from "./lib/signal-gap-detector.js";
export type { SignalGapFinding } from "./lib/signal-gap-detector.js";
export { causeCommand, classifyCohort, classifyDirectories, renderCauseReport, renderCauseTally, listTraceFilesRecursive } from "./commands/cause.js";
export type { CauseOpts, CohortCause } from "./commands/cause.js";
export { loadCohort, renderSkippedLines } from "./lib/cohort.js";
export type { Cohort, CohortFile } from "./lib/cohort.js";
export { attributeCommand, attributeCohort, attributeDirectories, renderAttributionTally, tallyActivity } from "./commands/attribute.js";
export type { AttributeOpts, CohortAttribution } from "./commands/attribute.js";
export { dossierCommand, buildDossier, renderDossierMarkdown, ATTRIBUTABILITY_WEIGHT, DEFAULT_EVIDENCE_LIMIT, RANKING_RULE } from "./commands/dossier.js";
export type { Dossier, DossierProposal, DossierEvidenceLink, DossierActivity, DossierSummary, DossierBuildOpts, DossierOpts } from "./commands/dossier.js";
