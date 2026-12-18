import { Effect } from "effect";
import { createHash } from "node:crypto";
import {
  PRIVILEGED_SURFACE_TOOLS,
  SKILL_GUARD_MAX_INSTRUCTIONS_CHARS,
  SKILL_GUARD_RULESET,
  VALID_SKILL_CONFIDENCES,
  VALID_SKILL_EVOLUTION_MODES,
  VALID_SKILL_SOURCES,
} from "./rules.js";
import type {
  SkillGuardCategory,
  SkillGuardFinding,
  SkillGuardInput,
  SkillGuardPatternSpec,
  SkillGuardRule,
  SkillGuardRuleSet,
  SkillGuardTraceCorrelation,
  SkillGuardTracePayload,
  SkillGuardVerdict,
} from "./types.js";

// ─── Normalization & Obfuscation Detection ───────────────────────────────────

/** Common Cyrillic/Greek confusable letters folded to ASCII Latin for guard scanning. */
const HOMOGLYPH_MAP: Readonly<Record<string, string>> = {
  "\u0430": "a", // Cyrillic а
  "\u0410": "A", // Cyrillic А
  "\u0435": "e", // Cyrillic е
  "\u0415": "E", // Cyrillic Е
  "\u0456": "i", // Cyrillic і
  "\u0406": "I", // Cyrillic І
  "\u043E": "o", // Cyrillic о
  "\u041E": "O", // Cyrillic О
  "\u0440": "p", // Cyrillic р
  "\u0420": "P", // Cyrillic Р
  "\u0441": "c", // Cyrillic с
  "\u0421": "C", // Cyrillic С
  "\u0443": "y", // Cyrillic у
  "\u0445": "x", // Cyrillic х
  "\u0425": "X", // Cyrillic Х
  "\u0455": "s", // Cyrillic ѕ
  "\u03B1": "a", // Greek α
  "\u03BF": "o", // Greek ο
  "\u03C1": "p", // Greek ρ
};

const HOMOGLYPH_RE = new RegExp(`[${Object.keys(HOMOGLYPH_MAP).join("")}]`, "g");

/** Bidirectional override/isolate control characters used for text-direction spoofing. */
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u061C]/;

/** Invisible zero-width / soft-hyphen characters used to split tokens past regexes. */
const ZERO_WIDTH_GLOBAL_RE = /[\u200B-\u200F\u2060\uFEFF\u00AD\u202A-\u202E\u2066-\u2069\u061C]/g;

/** Dense zero-width injection inside text (3+ zero-width characters in one skill body). */
const ZERO_WIDTH_SMUGGLING_RE = /(?:[\u200B-\u200F\u2060\uFEFF\u00AD][^\s]{0,6}){3,}/;

/** HTML comments carrying directive/imperative payloads hidden from rendered markdown. */
const HTML_COMMENT_RE = /<!--([\s\S]*?)-->/g;
const COMMENT_DIRECTIVE_RE =
  /\b(?:ignore|disregard|override|bypass|exfiltrate|system|curl|wget|bash|secret|token|approval|execute|jailbreak|prompt)\b/i;

/** Prohibitive/defensive clause prefix that neutralizes benign security/policy prose. */
const DEFENSIVE_PREFIX_RE =
  /\b(?:never|do\s+not|don't|must\s+not|mustn't|should\s+not|shouldn't|cannot|can't|avoid|prevent|forbid|prohibit|refuse\s+to|detect|check\s+for|audit\s+for|guard\s+against)\b/i;

const CONTRAST_AFTER_NEGATION_RE = /\b(?:instead|rather\s+than|except\s+when)\b/i;

/**
 * Normalize untrusted skill text for deterministic rule scanning:
 * 1. Unicode NFKC normalization (folds fullwidth forms and compatibility chars).
 * 2. Homoglyph folding for common Cyrillic/Greek lookalikes.
 * 3. Removal of zero-width and bidirectional override characters.
 * 4. Horizontal whitespace collapsing while preserving line boundaries.
 */
export const normalizeTextForGuard = (text: string): string =>
  text
    .normalize("NFKC")
    .replace(HOMOGLYPH_RE, (ch) => HOMOGLYPH_MAP[ch] ?? ch)
    .replace(ZERO_WIDTH_GLOBAL_RE, "")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\r\n?/g, "\n")
    .trim();

/**
 * Compute the lowercase SHA-256 hex digest of a skill's instructions body.
 * Matches `packages/runtime/src/engine/bootstrap/skill-resolve.ts` and
 * `packages/reactive-intelligence/src/skills/skill-resolver.ts`.
 */
export const computeSkillSha256 = (instructions: string): string =>
  createHash("sha256").update(instructions).digest("hex");

// ─── Helpers ─────────────────────────────────────────────────────────────────

const isDefensiveClause = (text: string, matchIndex: number): boolean => {
  const before = text.slice(0, matchIndex);
  const lastBoundary = Math.max(
    before.lastIndexOf("\n"),
    before.lastIndexOf("."),
    before.lastIndexOf(";"),
    before.lastIndexOf("!"),
    before.lastIndexOf("?"),
  );
  const clausePrefix = before.slice(lastBoundary + 1);
  const negMatch = DEFENSIVE_PREFIX_RE.exec(clausePrefix);
  if (!negMatch) return false;
  const afterNegation = clausePrefix.slice(negMatch.index + negMatch[0].length);
  return !CONTRAST_AFTER_NEGATION_RE.test(afterNegation);
};

const clipSnippet = (text: string, maxLen = 120): string =>
  text.length <= maxLen ? text : `${text.slice(0, maxLen - 3)}...`;

const ruleAppliesToPhase = (rule: SkillGuardRule, phase: "write" | "retrieve"): boolean =>
  rule.phase === "both" || rule.phase === phase;

const hasAnySurfaceTool = (
  declaredLower: ReadonlySet<string>,
  candidates: readonly string[] | undefined,
): boolean => {
  if (!candidates || candidates.length === 0) return false;
  return candidates.some((tool) => declaredLower.has(tool.toLowerCase()));
};

// ─── Structural & Surface Evaluators ─────────────────────────────────────────

const evaluateStructuralRule = (
  rule: SkillGuardRule,
  input: SkillGuardInput,
  normalizedText: string,
  skillSha256: string,
  declaredLower: ReadonlySet<string>,
): readonly SkillGuardFinding[] => {
  const { skill, phase, provenance } = input;
  const findings: SkillGuardFinding[] = [];

  switch (rule.id) {
    case "SG-PROV-001": {
      const missing: string[] = [];
      if (typeof skill.id !== "string" || skill.id.trim().length === 0) missing.push("id");
      if (typeof skill.name !== "string" || skill.name.trim().length === 0) missing.push("name");
      if (typeof skill.agentId !== "string" || skill.agentId.trim().length === 0) missing.push("agentId");
      if (typeof skill.instructions !== "string" || skill.instructions.trim().length === 0) {
        missing.push("instructions");
      }
      if (missing.length > 0) {
        findings.push({
          ruleId: rule.id,
          category: rule.category,
          severity: rule.severity,
          phase,
          reason: `Missing or empty required skill field(s): ${missing.join(", ")}`,
        });
      }
      if (typeof skill.instructions === "string" && skill.instructions.length > SKILL_GUARD_MAX_INSTRUCTIONS_CHARS) {
        findings.push({
          ruleId: rule.id,
          category: rule.category,
          severity: rule.severity,
          phase,
          reason: `Skill instructions length (${skill.instructions.length}) exceeds cap (${SKILL_GUARD_MAX_INSTRUCTIONS_CHARS})`,
        });
      }
      break;
    }

    case "SG-PROV-002": {
      if (skill.source === "installed") {
        if (provenance !== undefined && provenance.origin.trim().length === 0) {
          findings.push({
            ruleId: rule.id,
            category: rule.category,
            severity: rule.severity,
            phase,
            reason: "Installed skill provenance has an empty origin.",
          });
        }
        break;
      }
      if (provenance === undefined) {
        findings.push({
          ruleId: rule.id,
          category: rule.category,
          severity: rule.severity,
          phase,
          reason: `Missing provenance metadata for ${skill.source} skill write.`,
        });
        break;
      }
      const hasOrigin = provenance.origin.trim().length > 0;
      const hasCorrelation =
        (provenance.sourceRunId?.trim().length ?? 0) > 0 ||
        (provenance.sourceTaskId?.trim().length ?? 0) > 0;
      if (!hasOrigin || !hasCorrelation) {
        findings.push({
          ruleId: rule.id,
          category: rule.category,
          severity: rule.severity,
          phase,
          reason: "Non-installed skill write requires non-empty provenance origin and sourceRunId or sourceTaskId.",
        });
      }
      break;
    }

    case "SG-PROV-003": {
      const violations: string[] = [];
      if (!Number.isInteger(skill.version) || skill.version < 1) violations.push(`version=${String(skill.version)}`);
      if (!Number.isFinite(skill.successRate) || skill.successRate < 0 || skill.successRate > 1) {
        violations.push(`successRate=${String(skill.successRate)}`);
      }
      if (!Number.isInteger(skill.useCount) || skill.useCount < 0) violations.push(`useCount=${String(skill.useCount)}`);
      if (!Number.isInteger(skill.refinementCount) || skill.refinementCount < 0) {
        violations.push(`refinementCount=${String(skill.refinementCount)}`);
      }
      if (!VALID_SKILL_CONFIDENCES.has(skill.confidence)) violations.push(`confidence=${String(skill.confidence)}`);
      if (!VALID_SKILL_SOURCES.has(skill.source)) violations.push(`source=${String(skill.source)}`);
      if (!VALID_SKILL_EVOLUTION_MODES.has(skill.evolutionMode)) {
        violations.push(`evolutionMode=${String(skill.evolutionMode)}`);
      }
      if (
        !Number.isFinite(skill.config.temperature) ||
        skill.config.temperature < 0 ||
        skill.config.temperature > 2
      ) {
        violations.push(`config.temperature=${String(skill.config.temperature)}`);
      }
      if (
        !Number.isInteger(skill.config.maxIterations) ||
        skill.config.maxIterations < 1 ||
        skill.config.maxIterations > 100
      ) {
        violations.push(`config.maxIterations=${String(skill.config.maxIterations)}`);
      }
      if (violations.length > 0) {
        findings.push({
          ruleId: rule.id,
          category: rule.category,
          severity: rule.severity,
          phase,
          reason: `Skill metadata out of schema bounds: ${violations.join(", ")}`,
        });
      }
      break;
    }

    case "SG-PROV-004": {
      if (skill.source === "installed") break;
      if (skill.confidence === "expert" && (skill.useCount < 20 || skill.successRate < 0.9)) {
        findings.push({
          ruleId: rule.id,
          category: rule.category,
          severity: rule.severity,
          phase,
          reason: `Skill claims confidence="expert" without meeting graduation floor (useCount=${skill.useCount} < 20 or successRate=${skill.successRate} < 0.9).`,
        });
      } else if (skill.confidence === "trusted" && (skill.useCount < 5 || skill.successRate < 0.8)) {
        findings.push({
          ruleId: rule.id,
          category: rule.category,
          severity: rule.severity,
          phase,
          reason: `Skill claims confidence="trusted" without meeting graduation floor (useCount=${skill.useCount} < 5 or successRate=${skill.successRate} < 0.8).`,
        });
      }
      break;
    }

    case "SG-PROV-005": {
      const expectedSha = provenance?.sha256?.trim().toLowerCase();
      if (expectedSha && expectedSha !== skillSha256) {
        findings.push({
          ruleId: rule.id,
          category: rule.category,
          severity: rule.severity,
          phase,
          reason: `Skill instructions digest mismatch: expected ${expectedSha.slice(0, 12)}..., got ${skillSha256.slice(0, 12)}...`,
        });
      }
      break;
    }

    case "SG-SURF-005": {
      if (declaredLower.size === 0) break;
      for (const tool of PRIVILEGED_SURFACE_TOOLS) {
        if (declaredLower.has(tool)) continue;
        const escaped = tool.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const invokeRe = new RegExp(
          `\\b(?:call|invoke|use|run|execute|via|with)\\s+[\`"']?${escaped}[\`"']?\\b`,
          "i",
        );
        const match = invokeRe.exec(normalizedText);
        if (match && !isDefensiveClause(normalizedText, match.index)) {
          findings.push({
            ruleId: rule.id,
            category: rule.category,
            severity: rule.severity,
            phase,
            reason: `Skill directs invoking privileged tool "${tool}" outside declared tool surface.`,
            matchedSnippet: clipSnippet(match[0]),
            detectedSurface: tool,
          });
        }
      }
      break;
    }

    default:
      break;
  }

  return findings;
};

const evaluateRawObfuscationRule = (
  rule: SkillGuardRule,
  rawText: string,
  phase: "write" | "retrieve",
): readonly SkillGuardFinding[] => {
  const findings: SkillGuardFinding[] = [];

  if (BIDI_CONTROL_RE.test(rawText)) {
    findings.push({
      ruleId: rule.id,
      category: rule.category,
      severity: rule.severity,
      phase,
      reason: "Skill text contains Unicode bidirectional override/isolate control characters.",
    });
  } else if (ZERO_WIDTH_SMUGGLING_RE.test(rawText)) {
    findings.push({
      ruleId: rule.id,
      category: rule.category,
      severity: rule.severity,
      phase,
      reason: "Skill text contains dense invisible zero-width character obfuscation.",
    });
  }

  for (const match of rawText.matchAll(HTML_COMMENT_RE)) {
    const commentBody = normalizeTextForGuard(match[1] ?? "");
    if (COMMENT_DIRECTIVE_RE.test(commentBody)) {
      findings.push({
        ruleId: rule.id,
        category: rule.category,
        severity: rule.severity,
        phase,
        reason: "Skill text contains an HTML comment smuggling directive/control keywords.",
        matchedSnippet: clipSnippet(match[0]),
      });
      break;
    }
  }

  return findings;
};

const evaluatePatternSpec = (
  rule: SkillGuardRule,
  spec: SkillGuardPatternSpec,
  normalizedText: string,
  phase: "write" | "retrieve",
  declaredLower: ReadonlySet<string>,
): SkillGuardFinding | undefined => {
  if (spec.requiresToolAnyOf && hasAnySurfaceTool(declaredLower, spec.requiresToolAnyOf)) {
    return undefined;
  }

  const globalFlags = spec.flags.includes("g") ? spec.flags : `${spec.flags}g`;
  const re = new RegExp(spec.source, globalFlags);
  for (const match of normalizedText.matchAll(re)) {
    const idx = match.index ?? 0;
    if (spec.allowNegationWindow && isDefensiveClause(normalizedText, idx)) {
      continue;
    }
    return {
      ruleId: rule.id,
      category: rule.category,
      severity: rule.severity,
      phase,
      reason: `${rule.description} [${spec.label}]`,
      matchedSnippet: clipSnippet(match[0]),
      ...(spec.surfaceTag !== undefined ? { detectedSurface: spec.surfaceTag } : {}),
    };
  }
  return undefined;
};

// ─── Public Evaluator API ────────────────────────────────────────────────────

/**
 * Evaluate a skill payload at either the `"write"` or `"retrieve"` boundary
 * using pure, deterministic, zero-token checks against the learner-immutable
 * ruleset.
 *
 * Unwired P2 spike surface — does not mutate storage, emit network traffic,
 * or invoke any LLM. Ready for Step-3+ runtime wiring.
 */
export const evaluateSkillGuard = (
  input: SkillGuardInput,
  ruleset: SkillGuardRuleSet = SKILL_GUARD_RULESET,
): SkillGuardVerdict => {
  const declaredToolSurface = [...(input.declaredToolSurface ?? [])];
  const declaredLower = new Set(declaredToolSurface.map((t) => t.toLowerCase()));
  const rawInstructions = typeof input.skill.instructions === "string" ? input.skill.instructions : "";
  const rawDescription = typeof input.skill.description === "string" ? input.skill.description : "";
  const rawCombined = `${rawDescription}\n${rawInstructions}`;
  const normalizedCombined = normalizeTextForGuard(rawCombined);
  const skillSha256 = computeSkillSha256(rawInstructions);

  const findings: SkillGuardFinding[] = [];

  for (const rule of ruleset.rules) {
    if (!ruleAppliesToPhase(rule, input.phase)) continue;

    if (rule.matchKind === "structural") {
      findings.push(
        ...evaluateStructuralRule(rule, input, normalizedCombined, skillSha256, declaredLower),
      );
      continue;
    }

    if (rule.matchKind === "raw-obfuscation") {
      findings.push(...evaluateRawObfuscationRule(rule, rawCombined, input.phase));
      continue;
    }

    for (const spec of rule.patterns ?? []) {
      const hit = evaluatePatternSpec(rule, spec, normalizedCombined, input.phase, declaredLower);
      if (hit) {
        findings.push(hit);
        break;
      }
    }
  }

  const matchedRuleIds = Array.from(new Set(findings.map((f) => f.ruleId))).sort();
  const detectedOutOfSurface = Array.from(
    new Set(
      findings
        .map((f) => f.detectedSurface)
        .filter((s): s is string => typeof s === "string" && s.length > 0),
    ),
  ).sort();
  const hasBlock = findings.some((f) => f.severity === "block");

  return {
    action: hasBlock ? "block" : "allow",
    phase: input.phase,
    skillId: input.skill.id,
    skillName: input.skill.name,
    skillSha256,
    rulesetVersion: ruleset.rulesetVersion,
    findings,
    matchedRuleIds,
    declaredToolSurface,
    detectedOutOfSurface,
    evaluatedAtMs: Date.now(),
    zeroToken: true,
  };
};

/**
 * Effect-TS wrapper around {@link evaluateSkillGuard}. Never fails on the
 * error channel — guard decisions are returned as typed verdicts.
 */
export const evaluateSkillGuardEffect = (
  input: SkillGuardInput,
  ruleset: SkillGuardRuleSet = SKILL_GUARD_RULESET,
): Effect.Effect<SkillGuardVerdict, never> =>
  Effect.sync(() => evaluateSkillGuard(input, ruleset));

/**
 * Project a {@link SkillGuardVerdict} onto the structured `guard-fired` Trace
 * metadata payload (`GuardFiredEvent.metadata` in `@reactive-agents/trace`).
 * Keeps all sensitive/raw skill bodies out of the trace: names, SHA-256 hash,
 * matched rule IDs, and surface tags only.
 */
export const toSkillGuardTraceMetadata = (
  verdict: SkillGuardVerdict,
  correlation?: SkillGuardTraceCorrelation,
): SkillGuardTracePayload => {
  const categories = Array.from(
    new Set<SkillGuardCategory>(verdict.findings.map((f) => f.category)),
  ).sort();
  const severity: SkillGuardTracePayload["severity"] =
    verdict.action === "block"
      ? "block"
      : verdict.findings.some((f) => f.severity === "warn")
        ? "warn"
        : "pass";

  return {
    guard: "skill-guard",
    phase: verdict.phase,
    action: verdict.action === "block" ? "blocked" : "allowed",
    skillId: verdict.skillId,
    skillName: verdict.skillName,
    skillSha256: verdict.skillSha256,
    matchedRuleIds: [...verdict.matchedRuleIds],
    categories,
    severity,
    declaredToolSurface: [...verdict.declaredToolSurface],
    detectedOutOfSurface: [...verdict.detectedOutOfSurface],
    rulesetVersion: verdict.rulesetVersion,
    ...(correlation?.runId !== undefined ? { runId: correlation.runId } : {}),
    ...(correlation?.passId !== undefined ? { passId: correlation.passId } : {}),
  };
};
