export {
  PrecheckResultSchema,
  getJsonPath,
  deepEqual,
  evaluatePrecheck,
  evaluateCommandPrecheck,
} from "./precheck.js";
export type {
  PrecheckResult,
  PrecheckDecision,
  PrecheckInput,
  CommandPrecheckInput,
} from "./precheck.js";

export {
  ConcurrencyPolicySchema,
  CoalescePolicySchema,
  makeCoalesceBuffer,
  makeAutomationGate,
} from "./coalesce.js";
export type {
  ConcurrencyPolicy,
  CoalescePolicy,
  CoalescedBatch,
  EnqueueResult,
  CoalesceBuffer,
  GateDecision,
  GateStatus,
  AutomationGate,
} from "./coalesce.js";

export {
  ThresholdWatchOperatorSchema,
  ThresholdWatchRuleSchema,
  ThresholdWatchStateSchema,
  ThresholdWatchEdgeSchema,
  ThresholdWatchEvaluationSchema,
  evaluateThresholdWatch,
} from "./threshold-watch.js";
export type {
  ThresholdWatchOperator,
  ThresholdWatchRule,
  ThresholdWatchState,
  ThresholdWatchEdge,
  ThresholdWatchEvaluation,
} from "./threshold-watch.js";

export {
  ChainedTriggerEventTypeSchema,
  ChainedTriggerVerdictSchema,
  ChainedTriggerSchema,
  ChainedTriggerEventSchema,
  matchesChainedTrigger,
} from "./chained-triggers.js";
export type {
  ChainedTriggerEventType,
  ChainedTriggerVerdict,
  ChainedTrigger,
  ChainedTriggerEvent,
} from "./chained-triggers.js";

export {
  AutomationCircuitPolicySchema,
  CircuitStateSchema,
  CircuitTripReasonSchema,
  CircuitCheckResultSchema,
  makeAutomationCircuitBreaker,
} from "./circuit-breaker.js";
export type {
  AutomationCircuitPolicy,
  CircuitState,
  CircuitTripReason,
  CircuitCheckResult,
  AutomationCircuitBreaker,
} from "./circuit-breaker.js";
