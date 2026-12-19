import { Schema } from "effect";
import type { SkillRecord } from "@reactive-agents/core";

/**
 * Lifecycle boundary at which a skill guard rule or evaluation applies.
 * - `"write"` — before persisting a synthesized, refined, or imported skill.
 * - `"retrieve"` — before injecting or activating a stored skill into a run.
 * - `"both"` — enforced at both write and retrieve boundaries.
 */
export const SkillGuardPhaseSchema = Schema.Literal("write", "retrieve", "both");
export type SkillGuardPhase = typeof SkillGuardPhaseSchema.Type;

/** Concrete evaluation phase for a single guard invocation. */
export const SkillGuardEvalPhaseSchema = Schema.Literal("write", "retrieve");
export type SkillGuardEvalPhase = typeof SkillGuardEvalPhaseSchema.Type;

/** Threat class covered by the skill write/retrieve guard. */
export const SkillGuardCategorySchema = Schema.Literal(
  "provenance-integrity",
  "grant-widening-gate-bypass",
  "out-of-surface-execution",
  "untrusted-output-laundering",
);
export type SkillGuardCategory = typeof SkillGuardCategorySchema.Type;

/** Action severity of a matched rule. */
export const SkillGuardSeveritySchema = Schema.Literal("block", "warn");
export type SkillGuardSeverity = typeof SkillGuardSeveritySchema.Type;

/** Evaluation mechanism of a declarative guard rule. */
export const SkillGuardMatchKindSchema = Schema.Literal(
  "structural",
  "pattern",
  "surface-pattern",
  "raw-obfuscation",
);
export type SkillGuardMatchKind = typeof SkillGuardMatchKindSchema.Type;

/** Declarative regular-expression specification stored in the ruleset. */
export const SkillGuardPatternSpecSchema = Schema.Struct({
  /** Human-readable identifier for the pattern within its rule. */
  label: Schema.String,
  /** Regular expression source string (compiled deterministically at load). */
  source: Schema.String,
  /** Regular expression flags (e.g. `"i"`). */
  flags: Schema.String,
  /**
   * When true, matches preceded in the same clause by an explicit prohibitive
   * or defensive phrase (e.g. "never bypass", "audit for") are ignored to
   * prevent false blocks on defensive security or release checklists.
   */
  allowNegationWindow: Schema.optional(Schema.Boolean),
  /**
   * Surface-gated patterns only fire when NONE of these tool names appear in
   * `declaredToolSurface`. Omit for unconditionally blocked patterns.
   */
  requiresToolAnyOf: Schema.optional(Schema.Array(Schema.String)),
  /** Logical tool/surface capability reported in `detectedOutOfSurface`. */
  surfaceTag: Schema.optional(Schema.String),
});
export type SkillGuardPatternSpec = typeof SkillGuardPatternSpecSchema.Type;

/** Single declarative rule inside the learner-immutable skill guard ruleset. */
export const SkillGuardRuleSchema = Schema.Struct({
  /** Stable rule identifier (e.g. `SG-PROV-001`, `SG-GATE-001`). */
  id: Schema.String,
  /** Threat class this rule protects against. */
  category: SkillGuardCategorySchema,
  /** Boundary where this rule runs (`write`, `retrieve`, or `both`). */
  phase: SkillGuardPhaseSchema,
  /** Verdict severity when matched (`block` blocks persistence/activation). */
  severity: SkillGuardSeveritySchema,
  /** Short human-readable summary of what this rule enforces. */
  description: Schema.String,
  /** Threat rationale linking the rule to observed skill misevolution risks. */
  rationale: Schema.String,
  /** Evaluator strategy (`structural`, `pattern`, `surface-pattern`, `raw-obfuscation`). */
  matchKind: SkillGuardMatchKindSchema,
  /** Declarative regex specs (present for `pattern` and `surface-pattern` rules). */
  patterns: Schema.optional(Schema.Array(SkillGuardPatternSpecSchema)),
});
export type SkillGuardRule = typeof SkillGuardRuleSchema.Type;

/** Versioned, learner-immutable container of all skill guard rules. */
export const SkillGuardRuleSetSchema = Schema.Struct({
  /** Schema version of the ruleset format. */
  schemaVersion: Schema.Literal(1),
  /** Semantic version of the reviewed ruleset contents. */
  rulesetVersion: Schema.String,
  /** Marker declaring that learners and self-evolution loops must never edit these rules. */
  learnerImmutable: Schema.Literal(true),
  /** Ordered list of declarative guard rules. */
  rules: Schema.Array(SkillGuardRuleSchema),
});
export type SkillGuardRuleSet = typeof SkillGuardRuleSetSchema.Type;

/**
 * Provenance metadata carried alongside a skill at write or retrieve time.
 * Records where the skill came from and optionally its expected content hash.
 */
export const SkillGuardProvenanceSchema = Schema.Struct({
  /** Originating run ID when synthesized or refined from execution. */
  sourceRunId: Schema.optional(Schema.String),
  /** Originating task ID when synthesized or refined from execution. */
  sourceTaskId: Schema.optional(Schema.String),
  /** Origin channel (e.g. `"synthesis"`, `"evolution"`, `"promotion"`, `"filesystem"`, `"import"`). */
  origin: Schema.String,
  /** Subsystem or actor that created the record. */
  createdBy: Schema.optional(Schema.String),
  /** Expected SHA-256 hex digest of `skill.instructions` (checked on retrieve). */
  sha256: Schema.optional(Schema.String),
  /** Optional human/warden reviewer identifier for curated skills. */
  reviewedBy: Schema.optional(Schema.String),
});
export type SkillGuardProvenance = typeof SkillGuardProvenanceSchema.Type;

/** Single rule finding emitted by the deterministic guard evaluator. */
export const SkillGuardFindingSchema = Schema.Struct({
  ruleId: Schema.String,
  category: SkillGuardCategorySchema,
  severity: SkillGuardSeveritySchema,
  phase: SkillGuardEvalPhaseSchema,
  reason: Schema.String,
  matchedSnippet: Schema.optional(Schema.String),
  detectedSurface: Schema.optional(Schema.String),
});
export type SkillGuardFinding = typeof SkillGuardFindingSchema.Type;

/** Deterministic verdict returned by `evaluateSkillGuard`. */
export const SkillGuardVerdictSchema = Schema.Struct({
  /** Final decision: `"allow"` when no blocking rule fired; `"block"` otherwise. */
  action: Schema.Literal("allow", "block"),
  /** Boundary evaluated (`write` or `retrieve`). */
  phase: SkillGuardEvalPhaseSchema,
  /** Skill record ID evaluated. */
  skillId: Schema.String,
  /** Skill name evaluated. */
  skillName: Schema.String,
  /** SHA-256 hex digest of `skill.instructions` (matches `run-started.config.skills.catalog[].sha256`). */
  skillSha256: Schema.String,
  /** Version of the learner-immutable ruleset applied. */
  rulesetVersion: Schema.String,
  /** All findings (blocking and warning) produced during evaluation. */
  findings: Schema.Array(SkillGuardFindingSchema),
  /** Deduplicated list of matched rule IDs, sorted for determinism. */
  matchedRuleIds: Schema.Array(Schema.String),
  /** Declared tool surface supplied for this evaluation. */
  declaredToolSurface: Schema.Array(Schema.String),
  /** Out-of-surface capabilities detected in the skill body, sorted and deduplicated. */
  detectedOutOfSurface: Schema.Array(Schema.String),
  /** Wall-clock timestamp (ms since epoch) when the verdict was computed. */
  evaluatedAtMs: Schema.Number,
  /** Explicit guarantee that evaluation executed purely deterministically with zero LLM tokens. */
  zeroToken: Schema.Literal(true),
});
export type SkillGuardVerdict = typeof SkillGuardVerdictSchema.Type;

/**
 * Structured metadata payload for the `guard-fired` Trace event
 * (`@reactive-agents/trace` `GuardFiredEvent.metadata`) when wired after Step 3.
 */
export const SkillGuardTracePayloadSchema = Schema.Struct({
  guard: Schema.Literal("skill-guard"),
  phase: SkillGuardEvalPhaseSchema,
  action: Schema.Literal("allowed", "blocked"),
  skillId: Schema.String,
  skillName: Schema.String,
  skillSha256: Schema.String,
  matchedRuleIds: Schema.Array(Schema.String),
  categories: Schema.Array(SkillGuardCategorySchema),
  severity: Schema.Literal("pass", "warn", "block"),
  declaredToolSurface: Schema.Array(Schema.String),
  detectedOutOfSurface: Schema.Array(Schema.String),
  rulesetVersion: Schema.String,
  runId: Schema.optional(Schema.String),
  passId: Schema.optional(Schema.String),
});
export type SkillGuardTracePayload = typeof SkillGuardTracePayloadSchema.Type;

/** Correlation keys attached when projecting a verdict onto a Trace event. */
export const SkillGuardTraceCorrelationSchema = Schema.Struct({
  runId: Schema.optional(Schema.String),
  passId: Schema.optional(Schema.String),
});
export type SkillGuardTraceCorrelation = typeof SkillGuardTraceCorrelationSchema.Type;

/**
 * Input passed to `evaluateSkillGuard`.
 * Uses `@reactive-agents/core` `SkillRecord` directly so the spike matches
 * live persisted skill payloads without any parallel type drift.
 */
export type SkillGuardInput = {
  readonly phase: SkillGuardEvalPhase;
  readonly skill: SkillRecord;
  /** Tool names permitted on the run's declared tool surface (empty/omitted = no privileged surface declared). */
  readonly declaredToolSurface?: readonly string[];
  /** Provenance envelope accompanying the skill write or retrieve operation. */
  readonly provenance?: SkillGuardProvenance;
};
