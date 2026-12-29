/**
 * Bounded circuit breaker for repeated identical schema-invalid MCP tool calls.
 *
 * First miss(es) below the threshold pass through so the model receives the
 * concise 1-line repair-not-refuse field hint. Once the same MCP tool plus
 * canonical arguments have failed schema validation `threshold` times, further
 * identical repeats trip the circuit breaker instead of burning turns.
 */
import type { ToolCallSpec } from "@reactive-agents/tools";
import type { KernelInput, KernelState } from "../../state/kernel-state.js";
import { GUARD_OBSERVATION_TAG } from "../../state/kernel-constants.js";
import type { ReasoningStep } from "../../../types/index.js";
import { notRunCallIds } from "../../utils/observation-helpers.js";
import { observationForAction } from "../sense/step-utils.js";
import { isArgumentValidationError } from "./recovery-hint.js";
import type { Guard, GuardOutcome } from "./guard.js";

/** Guard identifier emitted in `guard-fired` events when the MCP schema breaker trips. */
export const MCP_SCHEMA_CIRCUIT_BREAKER_GUARD = "mcp_schema_circuit_breaker";

/**
 * Number of identical schema-validation misses on an MCP tool before the
 * circuit breaker opens and blocks further identical retries.
 */
export const MCP_SCHEMA_CIRCUIT_BREAKER_THRESHOLD = 2;

const EXCERPT_MAX = 200;

/** True for MCP-namespaced tool identifiers (`<server>/<tool>`). */
export function isMcpToolName(toolName: string): boolean {
  const slash = toolName.indexOf("/");
  return slash > 0 && slash < toolName.length - 1;
}

function canonicalizeValue(value: unknown): unknown {
  if (typeof value === "string") return value.trim().replace(/\s+/g, " ");
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalizeValue((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

function mcpCallSignature(name: string, args: unknown): string {
  return JSON.stringify({ tool: name, args: canonicalizeValue(args ?? {}) });
}

function isFailedStep(obs: ReasoningStep | undefined): boolean {
  if (obs?.type !== "observation") return false;
  return obs.metadata?.observationResult?.success === false;
}

function hasPriorBreakerTrip(steps: readonly ReasoningStep[], sig: string): boolean {
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.type !== "action") continue;
    const stepTc = step.metadata?.toolCall as { name?: string; arguments?: unknown } | undefined;
    if (!stepTc?.name || mcpCallSignature(stepTc.name, stepTc.arguments) !== sig) continue;
    const obs = observationForAction(steps, i);
    if (
      obs?.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG &&
      typeof obs.content === "string" &&
      obs.content.includes("Circuit breaker")
    ) {
      return true;
    }
  }
  return false;
}

function inspectValidationMisses(
  tc: ToolCallSpec,
  steps: readonly ReasoningStep[],
  sig: string,
): { readonly misses: number; readonly lastError?: string } {
  const notRun = notRunCallIds(steps);
  let misses = 0;
  let lastError: string | undefined;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.type !== "action") continue;
    const stepTc = step.metadata?.toolCall as { id?: unknown; name?: string; arguments?: unknown } | undefined;
    if (!stepTc?.name || stepTc.name !== tc.name) continue;
    if (typeof stepTc.id === "string" && notRun.has(stepTc.id)) continue;
    if (mcpCallSignature(stepTc.name, stepTc.arguments) !== sig) continue;

    const obs = observationForAction(steps, i);
    if (!isFailedStep(obs)) continue;
    const content = typeof obs?.content === "string" ? obs.content : "";
    if (!isArgumentValidationError(content)) continue;

    misses += 1;
    lastError = content;
  }

  return lastError === undefined ? { misses } : { misses, lastError };
}

/**
 * Create a bounded MCP schema circuit breaker guard with a custom miss limit.
 */
export function makeMcpSchemaCircuitBreakerGuard(
  threshold: number = MCP_SCHEMA_CIRCUIT_BREAKER_THRESHOLD,
): Guard {
  const limit = Math.max(1, Math.floor(threshold));
  return (tc: ToolCallSpec, state: KernelState, _input: KernelInput): GuardOutcome => {
    if (!isMcpToolName(tc.name)) return { pass: true };

    const sig = mcpCallSignature(tc.name, tc.arguments);
    const { misses, lastError } = inspectValidationMisses(tc, state.steps, sig);
    if (misses < limit) return { pass: true };

    const detail = {
      circuitBreaker: true,
      mcpSchemaValidation: true,
      priorValidationMisses: misses,
      threshold: limit,
    } as const;

    if (hasPriorBreakerTrip(state.steps, sig)) {
      return {
        pass: false,
        guard: MCP_SCHEMA_CIRCUIT_BREAKER_GUARD,
        observation: `⚠️ Circuit breaker open for "${tc.name}": identical invalid arguments remain blocked; change the arguments to match the schema or stop and report the blocker.`,
        detail: { ...detail, repeatRefusalCompacted: true },
      };
    }

    const compactErr = (lastError ?? "").replace(/\s*\r?\n\s*/g, " ").replace(/\s+/g, " ").trim();
    const quoted = compactErr.length === 0
      ? ""
      : ` (${compactErr.length > EXCERPT_MAX ? `${compactErr.slice(0, EXCERPT_MAX)}…` : compactErr})`;

    return {
      pass: false,
      guard: MCP_SCHEMA_CIRCUIT_BREAKER_GUARD,
      observation: `⚠️ Circuit breaker tripped for "${tc.name}": these exact arguments failed schema validation ${misses} times${quoted}. Stop repeating the same invalid payload — either supply corrected arguments matching the schema or explain the blocker and finish without retrying.`,
      detail,
    };
  };
}

/** Default bounded MCP schema circuit breaker guard in the act guard pipeline. */
export const mcpSchemaCircuitBreakerGuard: Guard = makeMcpSchemaCircuitBreakerGuard(
  MCP_SCHEMA_CIRCUIT_BREAKER_THRESHOLD,
);
