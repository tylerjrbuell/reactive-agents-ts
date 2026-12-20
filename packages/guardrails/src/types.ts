import { type Effect, Schema } from "effect";
import type { GuardrailError } from "./errors.js";

// ─── Violation Type ───

export const ViolationType = Schema.Literal(
  "prompt-injection",
  "pii-detected",
  "toxicity",
  "scope-violation",
  "contract-violation",
);
export type ViolationType = typeof ViolationType.Type;

// ─── Severity ───

export const Severity = Schema.Literal("low", "medium", "high", "critical");
export type Severity = typeof Severity.Type;

/** Ranks severity for comparison; higher index = more severe. Single source of truth for every detector's severity-max logic. */
const SEVERITY_RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2, critical: 3 };

/** Returns the more severe of `a`/`b`. */
export const maxSeverity = (a: Severity, b: Severity): Severity => (SEVERITY_RANK[a] >= SEVERITY_RANK[b] ? a : b);

// ─── Guardrail Result ───

/** Schema for a single guardrail violation reported by `check()` or `checkOutput()`. */
export const GuardrailViolationSchema = Schema.Struct({
  type: ViolationType,
  severity: Severity,
  message: Schema.String,
  details: Schema.optional(Schema.String),
});
/** A single guardrail violation reported by `check()` or `checkOutput()`. */
export type GuardrailViolation = typeof GuardrailViolationSchema.Type;

export const GuardrailResultSchema = Schema.Struct({
  passed: Schema.Boolean,
  violations: Schema.Array(GuardrailViolationSchema),
  score: Schema.Number, // 0-1, 1 = fully safe
  checkedAt: Schema.DateFromSelf,
});
export type GuardrailResult = typeof GuardrailResultSchema.Type;

// ─── Detection & Custom Detectors ───

/** Result returned by an individual built-in or custom guardrail detector. */
export type DetectionResult = {
  readonly detected: boolean;
  readonly type: ViolationType;
  readonly severity: Severity;
  readonly message: string;
  readonly details?: string;
};

/** Schema for custom detector scope (`"input"`, `"output"`, or `"both"`). */
export const CustomDetectorScope = Schema.Literal("input", "output", "both");
/** Scope controlling whether a custom detector runs on input checks, output checks, or both. */
export type CustomDetectorScope = typeof CustomDetectorScope.Type;

/**
 * User-supplied Effect-based detector executed alongside built-in guardrail detectors.
 *
 * When `scope` is omitted, the detector defaults to `"both"` and runs on both
 * `check()` and `checkOutput()`.
 */
export type CustomDetector = {
  /** Human-readable identifier for this detector. */
  readonly name: string;
  /** Execution scope; defaults to `"both"` when omitted. */
  readonly scope?: CustomDetectorScope;
  /** Evaluates text and returns a `DetectionResult`, failing with `GuardrailError` on error. */
  readonly detect: (text: string) => Effect.Effect<DetectionResult, GuardrailError>;
};

// ─── Agent Contract ───

export const AgentContractSchema = Schema.Struct({
  allowedTopics: Schema.Array(Schema.String),
  deniedTopics: Schema.Array(Schema.String),
  allowedActions: Schema.Array(Schema.String),
  deniedActions: Schema.Array(Schema.String),
  maxOutputLength: Schema.optional(Schema.Number),
  requireDisclosure: Schema.optional(Schema.Boolean),
});
export type AgentContract = typeof AgentContractSchema.Type;

// ─── Guardrail Config ───

export const GuardrailConfigSchema = Schema.Struct({
  enableInjectionDetection: Schema.Boolean,
  enablePiiDetection: Schema.Boolean,
  enableToxicityDetection: Schema.Boolean,
  contract: Schema.optional(AgentContractSchema),
  customBlocklist: Schema.optional(Schema.Array(Schema.String)),
  /** Opt-in judgment battery (Task 11) — runs parallel to the regex detectors above on `check()`. Default off. */
  enableJudgmentBattery: Schema.optional(Schema.Boolean),
  /**
   * "additive" (default): the judgment battery can only ADD a violation or
   * escalate severity — regex-detected violations are never removed, so the
   * result stays a superset of today's regex-only behavior.
   * "jev-primary": the judgment battery's verdict is authoritative per
   * violation type and can also UNBLOCK a regex hit it disagrees with. Opt-in
   * only — document this loudly wherever it's set.
   */
  judgmentStrictness: Schema.optional(Schema.Literal("additive", "jev-primary")),
  /** Noul probability at/above which the judgment battery counts a type as a hit. Default 0.7. */
  judgmentActionThreshold: Schema.optional(Schema.Number),
  /** Noul probability at/above which (but below the action threshold) a review event fires without blocking. Default 0.4. */
  judgmentReviewThreshold: Schema.optional(Schema.Number),
  /** Opt-in output-side judgment screening (Task 11 Step 3) — observability only, never blocks. Default off. */
  screenOutputs: Schema.optional(Schema.Boolean),
  /** Enable built-in and custom checks in `checkOutput()`. Default true; set false to explicitly opt out. */
  enableOutputChecks: Schema.optional(Schema.Boolean),
});
/** Runtime guardrail configuration, extending the serializable schema with optional Effect-based custom detectors. */
export type GuardrailConfig = typeof GuardrailConfigSchema.Type & {
  /** Optional custom detectors executed alongside built-in detectors in `check()` / `checkOutput()`. */
  readonly customDetectors?: ReadonlyArray<CustomDetector>;
};

export const defaultGuardrailConfig: GuardrailConfig = {
  enableInjectionDetection: true,
  enablePiiDetection: true,
  enableToxicityDetection: true,
  enableOutputChecks: true,
};
