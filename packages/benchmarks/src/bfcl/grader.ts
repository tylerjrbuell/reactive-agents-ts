// File: src/bfcl/grader.ts
//
// Deterministic grader for BFCL v4 `simple_python`, `multiple`, and
// `irrelevance` tasks. Zero LLM judging: evaluates exact tool names,
// parameter presence, allowed values, and absence of spurious calls.
import type { BfclGradeResult, BfclGroundTruthCall, BfclTask, BfclToolCall } from "./types.js";

/**
 * Convert a BFCL function name (which may contain dots like `math.factorial`)
 * into a provider-safe tool identifier (`[a-zA-Z0-9_-]`).
 */
export const sanitizeToolName = (name: string): string => name.replaceAll(".", "__");

/** Deep equality check with numeric int/float equivalence (`5 === 5.0`). */
export const valuesEqual = (actual: unknown, expected: unknown): boolean => {
  if (typeof actual === "number" && typeof expected === "number") {
    return Object.is(actual, expected) || actual === expected;
  }
  if (actual === expected) return true;
  if (actual === null || expected === null || typeof actual !== "object" || typeof expected !== "object") {
    return false;
  }
  if (Array.isArray(actual) !== Array.isArray(expected)) return false;
  if (Array.isArray(actual) && Array.isArray(expected)) {
    if (actual.length !== expected.length) return false;
    return actual.every((item, i) => valuesEqual(item, expected[i]));
  }
  const actualObj = actual as Record<string, unknown>;
  const expectedObj = expected as Record<string, unknown>;
  const actualKeys = Object.keys(actualObj).sort();
  const expectedKeys = Object.keys(expectedObj).sort();
  if (actualKeys.length !== expectedKeys.length) return false;
  return actualKeys.every((key, i) => key === expectedKeys[i] && valuesEqual(actualObj[key], expectedObj[key]));
};

/**
 * Check whether an actual parameter value matches a BFCL `possible_answer`
 * candidate. Handles BFCL's nested-dict convention where inner property values
 * are themselves wrapped in allowed-value arrays (e.g. `{"min": [300000]}`).
 */
export const matchesAllowedValue = (actual: unknown, expected: unknown): boolean => {
  if (
    actual !== null &&
    expected !== null &&
    typeof actual === "object" &&
    typeof expected === "object" &&
    !Array.isArray(actual) &&
    !Array.isArray(expected)
  ) {
    const actualObj = actual as Record<string, unknown>;
    const expectedObj = expected as Record<string, unknown>;
    const expectedKeys = Object.keys(expectedObj);
    const actualKeys = Object.keys(actualObj);
    if (actualKeys.some((k) => !Object.prototype.hasOwnProperty.call(expectedObj, k))) {
      return false;
    }
    return expectedKeys.every((key) => {
      const spec = expectedObj[key];
      const hasKey = Object.prototype.hasOwnProperty.call(actualObj, key) && actualObj[key] !== undefined;
      if (Array.isArray(spec)) {
        const allowsOmitted = spec.some((v) => v === "");
        if (!hasKey) return allowsOmitted;
        return spec.some((allowed) => matchesAllowedValue(actualObj[key], allowed));
      }
      return hasKey && valuesEqual(actualObj[key], spec);
    });
  }
  return valuesEqual(actual, expected);
};

/**
 * Check whether one recorded tool call satisfies one BFCL ground-truth spec.
 * Returns `null` on match, or a short deterministic mismatch reason.
 */
const matchCallToGroundTruth = (
  call: BfclToolCall,
  gt: BfclGroundTruthCall,
): string | null => {
  const entries = Object.entries(gt);
  if (entries.length !== 1) return "malformed ground truth entry";
  const [expectedName, paramSpecs] = entries[0]!;
  if (call.name !== expectedName && call.name !== sanitizeToolName(expectedName)) {
    return `expected function ${expectedName}, got ${call.name}`;
  }

  for (const [paramName, allowedValues] of Object.entries(paramSpecs)) {
    const allowsOmitted = allowedValues.some((v) => v === "");
    const hasParam = Object.prototype.hasOwnProperty.call(call.arguments, paramName) && call.arguments[paramName] !== undefined;

    if (!hasParam) {
      if (allowsOmitted) continue;
      return `missing required parameter "${paramName}" for ${expectedName}`;
    }

    const actualVal = call.arguments[paramName];
    const matched = allowedValues.some((allowed) => matchesAllowedValue(actualVal, allowed));
    if (!matched) {
      return `parameter "${paramName}" for ${expectedName} got ${JSON.stringify(actualVal)}, expected one of ${JSON.stringify(allowedValues)}`;
    }
  }

  return null;
};

/**
 * Deterministically grade a single BFCL v4 task from its captured tool calls.
 *
 * - `irrelevance`: PASS iff zero tool calls were invoked.
 * - `simple_python` / `multiple`: PASS iff the exact number of ground-truth
 *   calls were made and each matches a distinct ground-truth entry.
 */
export const gradeBfclTask = (
  task: BfclTask,
  actualCalls: readonly BfclToolCall[],
): BfclGradeResult => {
  const expectedCount = task.groundTruth.length;
  const actualCount = actualCalls.length;

  if (task.category === "irrelevance") {
    if (actualCount === 0) {
      return {
        passed: true,
        reason: "correctly abstained from calling irrelevant tools",
        expectedCount: 0,
        actualCount: 0,
      };
    }
    const names = actualCalls.map((c) => c.name).join(", ");
    return {
      passed: false,
      reason: `called irrelevant tool(s): ${names}`,
      expectedCount: 0,
      actualCount,
    };
  }

  if (actualCount === 0) {
    const expectedNames = task.groundTruth.flatMap((g) => Object.keys(g)).join(", ");
    return {
      passed: false,
      reason: `no tool call made; expected ${expectedNames}`,
      expectedCount,
      actualCount: 0,
    };
  }

  if (actualCount !== expectedCount) {
    const actualNames = actualCalls.map((c) => c.name).join(", ");
    return {
      passed: false,
      reason: `expected ${expectedCount} tool call(s), got ${actualCount} (${actualNames})`,
      expectedCount,
      actualCount,
    };
  }

  const used = new Set<number>();
  const reasons: string[] = [];

  for (const gt of task.groundTruth) {
    let matchedIdx = -1;
    let firstMismatch = "no unused call matched";
    for (let i = 0; i < actualCalls.length; i++) {
      if (used.has(i)) continue;
      const err = matchCallToGroundTruth(actualCalls[i]!, gt);
      if (err === null) {
        matchedIdx = i;
        break;
      }
      firstMismatch = err;
    }
    if (matchedIdx === -1) {
      reasons.push(firstMismatch);
    } else {
      used.add(matchedIdx);
    }
  }

  if (reasons.length > 0) {
    return {
      passed: false,
      reason: reasons.join("; "),
      expectedCount,
      actualCount,
    };
  }

  const calledNames = actualCalls.map((c) => c.name).join(", ");
  return {
    passed: true,
    reason: `matched expected tool call(s): ${calledNames}`,
    expectedCount,
    actualCount,
  };
};
