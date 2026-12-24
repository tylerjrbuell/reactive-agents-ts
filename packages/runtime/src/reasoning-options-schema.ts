/**
 * JSON-serializable `.withReasoning()` shape (no `synthesisStrategy` function).
 * @see ReasoningOptions in types.ts — encoded row + optional runtime strategy
 */
import { Schema } from "effect";
import {
  ReactiveConfigSchema,
  PlanExecuteConfigSchema,
  TreeOfThoughtConfigSchema,
  ReflexionConfigSchema,
  ReasoningStrategy,
} from "@reactive-agents/reasoning";
import { HarnessConfigSchema } from "./harness-schema.js";

const StrategyIcsOverlaySchema = Schema.Struct({
  synthesis: Schema.optional(Schema.Literal("auto", "fast", "deep", "custom", "off")),
  synthesisModel: Schema.optional(Schema.String),
  synthesisProvider: Schema.optional(Schema.String),
  synthesisTemperature: Schema.optional(Schema.Number),
});

export const ReactiveStrategyBundleSchema = Schema.extend(ReactiveConfigSchema, StrategyIcsOverlaySchema);
export const PlanExecuteStrategyBundleSchema = Schema.extend(PlanExecuteConfigSchema, StrategyIcsOverlaySchema);
export const TreeOfThoughtStrategyBundleSchema = Schema.extend(TreeOfThoughtConfigSchema, StrategyIcsOverlaySchema);
export const ReflexionStrategyBundleSchema = Schema.extend(ReflexionConfigSchema, StrategyIcsOverlaySchema);

export const ReasoningStrategiesJsonSchema = Schema.partial(
  Schema.Struct({
    reactive: ReactiveStrategyBundleSchema,
    planExecute: PlanExecuteStrategyBundleSchema,
    treeOfThought: TreeOfThoughtStrategyBundleSchema,
    reflexion: ReflexionStrategyBundleSchema,
  }),
);

/**
 * `.withReasoning({ modelEscalation })`: opt-in move to a stronger model of the
 * SAME provider when a run shows concrete distress (entropy, stall, empty tool
 * arguments). Mirrors the kernel's `ModelEscalationConfig`. Absent = the run
 * never changes model.
 */
export const ModelEscalationJsonSchema = Schema.Struct({
  /** Stronger model id to continue on. Same provider as the run. Must not be blank. */
  model: Schema.String,
  /** Escalations allowed per run. Default 1. */
  maxEscalations: Schema.optional(Schema.Number),
  /** Entropy composite at or above which the run counts as diverging. Default 0.8. */
  entropyThreshold: Schema.optional(Schema.Number),
  /** Consecutive no-progress iterations that count as a stall. Default 2. */
  stallIterations: Schema.optional(Schema.Number),
  /** Consecutive empty-argument turns that trigger. Default 2. */
  emptyArgsTurns: Schema.optional(Schema.Number),
});

export const ReasoningOptionsJsonSchema = Schema.Struct({
  /**
   * Opt-in model escalation: continue on a stronger same-provider model on
   * entropy, stall or repeated empty-argument distress. Off by default; an
   * escalated run's trust receipt carries `modelEscalation`.
   */
  modelEscalation: Schema.optional(ModelEscalationJsonSchema),
  defaultStrategy: Schema.optional(ReasoningStrategy),
  strategies: Schema.optional(ReasoningStrategiesJsonSchema),
  adaptive: Schema.optional(
    Schema.Struct({
      enabled: Schema.optional(Schema.Boolean),
      /** @deprecated No effect: strategy selection reads only `adaptive.enabled`. Remove it; there is no replacement. */
      learning: Schema.optional(Schema.Boolean),
    }),
  ),
  enableStrategySwitching: Schema.optional(Schema.Boolean),
  maxStrategySwitches: Schema.optional(Schema.Number),
  fallbackStrategy: Schema.optional(Schema.String),
  maxIterations: Schema.optional(Schema.Number),
  /** When false, tool calls from a single LLM response execute sequentially (debug/correctness mode). Default: true. */
  parallelToolCalls: Schema.optional(Schema.Boolean),
  /**
   * LLM-based observation fact extraction for large tool results.
   * - `true`: always extract for results exceeding compression budget
   * - `false`: never extract (default)
   * - `"auto"`: extract only for local/mid tiers when results exceed budget
   */
  observationSummary: Schema.optional(Schema.Union(Schema.Boolean, Schema.Literal("auto"))),
  /**
   * Opt-in — emit a per-tool-call rationale block (the model's "why") for
   * debrief audit. Default OFF: a cross-tier ablation showed the mandatory
   * rationale instruction is a pure speed/token tax with zero quality benefit
   * (qwen3:14b −27% latency / −20% output tokens; flat success). This is an
   * AUDIT feature, not a performance one. Threads to `KernelInput.auditRationale`,
   * read by the reactive think gate (env override: `RA_RATIONALE_AUDIT=1`).
   */
  auditRationale: Schema.optional(Schema.Boolean),
  /**
   * Harness mechanism switches (W3). Precedence: this config beats the
   * matching `RA_`-prefixed environment variable, which beats the built-in
   * default. Set via `.withHarness({...})`. Resolved once per run into
   * `RunEnvelope.harness`; `auditRationale` above is the legacy single-field
   * spelling of `harness.auditRationale` and both are honoured.
   */
  harness: Schema.optional(HarnessConfigSchema),
  synthesis: Schema.optional(Schema.Literal("auto", "fast", "deep", "custom", "off")),
  synthesisModel: Schema.optional(Schema.String),
  synthesisProvider: Schema.optional(Schema.String),
  synthesisTemperature: Schema.optional(Schema.Number),
});

export type ReasoningOptionsEncoded = typeof ReasoningOptionsJsonSchema.Type;
