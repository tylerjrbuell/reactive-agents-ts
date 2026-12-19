/**
 * Skill Write/Retrieve Guard (P2 Spike — zero-token, learner-immutable, unwired).
 *
 * Pure deterministic safety checks over `SkillRecord` payloads at write and
 * retrieve boundaries. Intentionally NOT wired into live runtime paths yet
 * (scheduled after Step 3 per owner ruling 2026-12-17, item 46).
 */
export {
  SkillGuardPhaseSchema,
  SkillGuardEvalPhaseSchema,
  SkillGuardCategorySchema,
  SkillGuardSeveritySchema,
  SkillGuardMatchKindSchema,
  SkillGuardPatternSpecSchema,
  SkillGuardRuleSchema,
  SkillGuardRuleSetSchema,
  SkillGuardProvenanceSchema,
  SkillGuardFindingSchema,
  SkillGuardVerdictSchema,
  SkillGuardTracePayloadSchema,
  SkillGuardTraceCorrelationSchema,
} from "./types.js";
export type {
  SkillGuardPhase,
  SkillGuardEvalPhase,
  SkillGuardCategory,
  SkillGuardSeverity,
  SkillGuardMatchKind,
  SkillGuardPatternSpec,
  SkillGuardRule,
  SkillGuardRuleSet,
  SkillGuardProvenance,
  SkillGuardFinding,
  SkillGuardVerdict,
  SkillGuardTracePayload,
  SkillGuardTraceCorrelation,
  SkillGuardInput,
} from "./types.js";
export {
  SKILL_GUARD_RULESET_VERSION,
  SKILL_GUARD_MAX_INSTRUCTIONS_CHARS,
  SKILL_GUARD_RULESET,
  SHELL_SURFACE_TOOLS,
  NETWORK_SURFACE_TOOLS,
  PRIVILEGED_SURFACE_TOOLS,
  VALID_SKILL_CONFIDENCES,
  VALID_SKILL_SOURCES,
  VALID_SKILL_EVOLUTION_MODES,
} from "./rules.js";
export {
  normalizeTextForGuard,
  computeSkillSha256,
  evaluateSkillGuard,
  evaluateSkillGuardEffect,
  toSkillGuardTraceMetadata,
} from "./evaluator.js";
