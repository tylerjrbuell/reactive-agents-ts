// ─── Types ───
export type {
  ViolationType,
  Severity,
  GuardrailViolation,
  GuardrailResult,
  CustomDetectorScope,
  CustomDetector,
  AgentContract,
  GuardrailConfig,
} from "./types.js";

export {
  ViolationType as ViolationTypeSchema,
  Severity as SeveritySchema,
  GuardrailViolationSchema,
  GuardrailResultSchema,
  CustomDetectorScope as CustomDetectorScopeSchema,
  AgentContractSchema,
  GuardrailConfigSchema,
  defaultGuardrailConfig,
  maxSeverity,
} from "./types.js";

// ─── Errors ───
export { GuardrailError, ViolationError } from "./errors.js";

// ─── Detectors ───
export { detectInjection } from "./detectors/injection-detector.js";
export type { DetectionResult } from "./detectors/injection-detector.js";
export { detectPii } from "./detectors/pii-detector.js";
export { detectToxicity } from "./detectors/toxicity-detector.js";
export {
  runJudgmentBattery,
  buildJudgmentBatteryQuestions,
  buildJudgmentBatteryState,
} from "./detectors/judgment-battery.js";
export type { JudgmentBatteryResult } from "./detectors/judgment-battery.js";

// ─── Contracts ───
export { checkContract } from "./contracts/agent-contract.js";

// ─── Kill Switch ───
export { KillSwitchService, KillSwitchServiceLive } from "./kill-switch.js";

// ─── Behavioral Contracts ───
export {
  BehavioralContractService,
  BehavioralContractServiceLive,
  BehavioralContractSchema,
} from "./behavioral-contracts.js";
export type {
  BehavioralContract,
  ContractViolation,
} from "./behavioral-contracts.js";

// ─── Service ───
export { GuardrailService, GuardrailServiceLive } from "./guardrail-service.js";

// ─── Runtime ───
export { createGuardrailsLayer } from "./runtime.js";
