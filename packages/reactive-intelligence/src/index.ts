// @reactive-agents/reactive-intelligence
// Phase 1: Entropy Sensor

// ── Types ──
export type {
  TokenLogprob,
  TokenEntropy,
  StructuralEntropy,
  SemanticEntropy,
  BehavioralEntropy,
  ContextSection,
  ContextPressure,
  EntropyTrajectoryShape,
  EntropyTrajectory,
  EntropyScore,
  ModelCalibration,
  EntropyMeta,
  ModelRegistryEntry,
  ReactiveIntelligenceConfig,
  ControllerDecision,
  ReactiveControllerConfig,
  ControllerEvalParams,
  ToolCallIdentity,
  ControllerNotice,
  ControllerOutput,
} from "./types.js";
export { defaultReactiveIntelligenceConfig, isControllerNotice } from "./types.js";

export type {
  EntropyScored,
  ContextWindowWarning,
  CalibrationDrift,
  ReactiveDecision,
} from "./events.js";

// ── Sensor modules ──
export { computeTokenEntropy } from "./sensor/token-entropy.js";
export { computeStructuralEntropy } from "./sensor/structural-entropy.js";
export { computeSemanticEntropy, updateCentroid } from "./sensor/semantic-entropy.js";
export { computeBehavioralEntropy } from "./sensor/behavioral-entropy.js";
export { computeContextPressure } from "./sensor/context-pressure.js";
export { computeCompositeEntropy } from "./sensor/composite.js";
export { computeEntropyTrajectory, iterationWeight, classifyTrajectoryShape } from "./sensor/entropy-trajectory.js";
export { cosineSimilarity } from "./sensor/math-utils.js";

// ── Calibration ──
export { lookupModel, MODEL_REGISTRY } from "./calibration/model-registry.js";
export {
  computeConformalThreshold,
  computeCalibration,
  measureRunDrift,
  isMeaningfulDrift,
  CALIBRATION_DRIFT_MIN_SAMPLES,
  CALIBRATION_DRIFT_MIN_SIGMA,
  type RunDriftMeasurement,
} from "./calibration/conformal.js";
export { CalibrationStore } from "./calibration/calibration-store.js";

// ── Service ──
export {
  EntropySensorServiceLive,
  meanStructural,
  meanBehavioral,
  fallbackScore,
  uncalibratedDefault,
} from "./sensor/entropy-sensor-service.js";

// ── Controller ──
export { ReactiveControllerService, ReactiveControllerServiceLive } from "./controller/controller-service.js";
export { InterventionDispatcherService, InterventionDispatcherServiceLive } from "./controller/dispatcher-service.js";
export type { Dispatcher, DispatchResult } from "./controller/dispatcher.js";
export {
  makeDispatcher,
  registerHandler,
} from "./controller/dispatcher.js";
export type {
  InterventionConfig,
  InterventionHandler,
  InterventionContext,
  InterventionOutcome,
  KernelStatePatch,
} from "./controller/intervention.js";
export { defaultInterventionConfig } from "./controller/intervention.js";
export { defaultInterventionRegistry } from "./controller/handlers/index.js";
export { earlyStopHandler } from "./controller/handlers/early-stop.js";

// ── Telemetry ──
export { getOrCreateInstallId } from "./telemetry/install-id.js";
export { signPayload } from "./telemetry/signing.js";
export type { RunReport, SkillFragment } from "./telemetry/types.js";
export { TelemetryClient, telemetryOptedOut } from "./telemetry/telemetry-client.js";

// ── Learning ──
export { classifyTaskCategory } from "./learning/task-classifier.js";
export { BanditStore, readBanditArmStats, splitContextBucket } from "./learning/bandit-store.js";
export type { ArmStats, ArmStatsView, ArmStatsFilter } from "./learning/bandit-store.js";
export { banditReward, selectArm, updateArm } from "./learning/bandit.js";
export { shouldSynthesizeSkill, extractSkillFragment, skillFragmentToProceduralEntry, skillFragmentToSkillRecord, guardSynthesizedSkill } from "./learning/skill-synthesis.js";
export type { SynthesisGuardOptions, SynthesisGuardResult } from "./learning/skill-synthesis.js";
export { LearningEngineService, LearningEngineServiceLive } from "./learning/learning-engine.js";
export type { RunCompletedData, LearningResult, LearningEngineOptions } from "./learning/learning-engine.js";
export {
  StrategySelectorService,
  StrategySelectorServiceLive,
  deriveContextBucket,
  DEFAULT_BANDIT_ARM_IDS,
} from "./learning/strategy-selector.js";
export type { StrategySelectionContext } from "./learning/strategy-selector.js";

// ── Event Subscriber ──
export { subscribeEntropyScoring } from "./sensor/entropy-event-subscriber.js";
export { subscribeCalibrationUpdates } from "./sensor/calibration-update-subscriber.js";

// ── Skills ──
export { SkillResolverService, makeSkillResolverService, buildSkillCatalog } from "./skills/skill-resolver.js";
export type { ResolvedSkills, ActivatableSkill, SkillResolverConfig } from "./skills/skill-resolver.js";
export { SkillDistillerService, makeSkillDistillerService } from "./skills/skill-distiller.js";
export type { DistillationFailure, DistillationResult, SkillDistillerConfig, SkillDistillerDeps } from "./skills/skill-distiller.js";

// ── Skill utilities ──
export { compressSkillContent, getDefaultCompressionStage, estimateTokens } from "./skills/skill-compression.js";
export {
  parseSKILLmd,
  parseSKILLmdContent,
  parseSkillMarkdownLoose,
  discoverSkills,
  skillScanPaths,
} from "./skills/skill-registry.js";
export type { InstalledSkill, SkillDiscoveryResult, DiscoverSkillsOptions } from "./skills/skill-registry.js";

// ── Runtime ──
export { createReactiveIntelligenceLayer, resolveControllerConfig } from "./runtime.js";
export type { ResolvedControllerConfig } from "./runtime.js";
export type { SkillLayerConfig } from "./runtime.js";

// ── Calibration: Observations ──
export {
  emptyObservations,
  OBSERVATIONS_SCHEMA_VERSION,
  OBSERVATIONS_WINDOW,
  type ModelObservations,
  type RunObservation,
} from "./calibration/observations-types.js";
export {
  loadObservations,
  appendObservation,
  observationsPath,
  normalizeModelIdForFile,
  type StoreOptions,
} from "./calibration/observations-store.js";
export { mergeObservationsIntoPrior, OVERRIDE_THRESHOLD } from "./calibration/observations-merge.js";
export { resolveCalibration, type ResolveOptions } from "./calibration/calibration-resolver.js";
export {
  fetchCommunityProfile,
  resolveDefaultProfileEndpoint,
  type CommunityProfileClientOptions,
} from "./calibration/community-profile-client.js";
