/**
 * Runtime profile descriptors shared by `createRuntime` ("full") and
 * `createLightRuntime` ("light").
 *
 * Centralizes the fixed overrides and default iteration/memory settings so the
 * `"light"` sub-agent runtime is derived as a declared profile slice over the
 * shared `ReactiveAgentsConfig` contract instead of drifting via inline literals.
 */
import { DEFAULT_MAX_ITERATIONS } from "./run-defaults.js";

/** Identifier for a built-in runtime construction profile. */
export type RuntimeProfileId = "full" | "light";

/** Fixed boolean capability overrides applied by a runtime profile. */
export interface RuntimeProfileFixedOverrides {
  readonly enableVerification: boolean;
  readonly enableAudit: boolean;
  readonly enableKillSwitch: boolean;
  readonly enableBehavioralContracts: boolean;
  readonly enableSelfImprovement: boolean;
  readonly adaptiveToolFiltering: boolean;
  readonly enableExperienceLearning: boolean;
  readonly enableMemoryConsolidation: boolean;
}

/** Declarative descriptor for a runtime construction profile. */
export interface RuntimeProfileDescriptor {
  readonly id: RuntimeProfileId;
  readonly defaultMaxIterations: number;
  readonly memoryTier: "1" | "2";
  readonly fixedOverrides: Partial<RuntimeProfileFixedOverrides>;
}

/** Default full runtime profile used by `createRuntime()`. */
export const FULL_RUNTIME_PROFILE: RuntimeProfileDescriptor = Object.freeze({
  id: "full",
  defaultMaxIterations: DEFAULT_MAX_ITERATIONS,
  memoryTier: "1",
  fixedOverrides: Object.freeze({}),
});

/**
 * Lightweight runtime profile used by `createLightRuntime()` for sub-agents.
 *
 * Heavy cross-run and audit layers are fixed off; parent-toggleable layers
 * (`enableGuardrails`, `enableCostTracking`, `enableMemory`, `enableJudgment`,
 * `enableObservability`) and cross-cutting inheritance fields (`taskContract`,
 * `fabricationGuard`, `grounding`, `approvalPolicy`, `maxCallsPerTool`) still
 * flow through from `LightRuntimeOptions`.
 */
export const LIGHT_RUNTIME_PROFILE: RuntimeProfileDescriptor & {
  readonly fixedOverrides: RuntimeProfileFixedOverrides;
} = Object.freeze({
  id: "light",
  defaultMaxIterations: 4,
  memoryTier: "1",
  fixedOverrides: Object.freeze({
    enableVerification: false,
    enableAudit: false,
    enableKillSwitch: false,
    enableBehavioralContracts: false,
    enableSelfImprovement: false,
    adaptiveToolFiltering: false,
    enableExperienceLearning: false,
    enableMemoryConsolidation: false,
  }),
});

/** Registry of built-in runtime profiles indexed by {@link RuntimeProfileId}. */
export const RUNTIME_PROFILES: Readonly<Record<RuntimeProfileId, RuntimeProfileDescriptor>> =
  Object.freeze({
    full: FULL_RUNTIME_PROFILE,
    light: LIGHT_RUNTIME_PROFILE,
  });
