/**
 * Public exports for the Path C Wave 8b Dual-Surface Chaos & Cortex Gauntlet.
 */
export {
  CHAOS_FIXTURE_IDS,
  createChaosFixture,
  isChaosFixtureId,
  resolveGauntletTasks,
} from "./chaos-fixtures.js";
export type { ChaosFixtureHandle } from "./chaos-fixtures.js";
export {
  resolveGauntletCortexTrustGrants,
  resolveRepoRoot,
  runCortexCell,
  startIsolatedCortexServer,
  traceEventsBelongToCell,
} from "./cortex-surface.js";
export type {
  CortexCellRunInput,
  CortexCellRunOutput,
  CortexServerHandle,
  CortexTrustGrantSpec,
} from "./cortex-surface.js";
export {
  parseModelSpec,
  resolveModels,
  resolveSurfaces,
  runGauntlet,
  validateCloudPolicy,
} from "./runner.js";
export {
  buildGauntletSummary,
  computeSliceStats,
  extractCellTelemetry,
  renderGauntletMarkdown,
} from "./scorecard.js";
export { parseGauntletArgs } from "./cli.js";
export {
  CLOUD_API_KEY_ENV_VARS,
  CLOUD_PROVIDERS,
  errorMessage,
  GauntletError,
  TIER_B_MODELS,
  TIER_C_EXTRA_MODELS,
  TIER_C_MODELS,
} from "./types.js";
export type {
  ChaosFixtureId,
  ChaosGradeResult,
  GauntletCellResult,
  GauntletCellTelemetry,
  GauntletModelSpec,
  GauntletOptions,
  GauntletProvider,
  GauntletReport,
  GauntletSliceStats,
  GauntletSummary,
  GauntletSurface,
  GauntletSurfaceSelection,
  GauntletTaskDescriptor,
  GauntletTaskId,
  GauntletTaskKind,
  GauntletToolPosture,
  GauntletTier,
} from "./types.js";
