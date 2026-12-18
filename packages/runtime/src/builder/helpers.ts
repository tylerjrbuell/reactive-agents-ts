/**
 * Module-level helper functions used by builder.ts and the runtime
 * agent. Pure functions with no closure dependencies on the builder
 * class.
 *
 * Lifted from builder.ts pre-W25 (6,232-LOC checkpoint).
 */

import { Effect, type Context } from 'effect'
import { resolveTraceDir } from '@reactive-agents/trace'
import type { DeliverableReceipt, TerminatedBy } from '@reactive-agents/core'
import { getProviderDefaultModel } from '@reactive-agents/llm-provider'
import {
    deriveGoalAchieved as deriveGoalAchievedFromOutcome,
    goalAchievedFromOutcome,
} from '../engine/finalize/terminal-outcome-read.js'
import type { AgentPersona } from './types.js'
import { personaTraits } from './persona.js'

/**
 * Resolve a Context.Tag from the surrounding Effect runtime, returning the
 * service typed as its declared interface (rather than `unknown`).
 *
 * Use at gateway/builder boundary call sites that previously did
 * `yield* SomeService as any` because the dep interface only knows the
 * service as `unknown`. The returned Effect requires the service in its R
 * channel exactly the same way `yield* tag` does, so type erasure is local
 * to the consumer — the surrounding runtime contract is unchanged.
 *
 * @example
 * ```ts
 * const gw = yield* yieldService(GatewayService)
 * yield* gw.processEvent(event) // typed
 * ```
 */
export const yieldService = <I, S>(
    tag: Context.Tag<I, S>
): Effect.Effect<S, never, I> =>
    Effect.gen(function* () {
        return yield* tag
    })

/**
 * Resolve the default tracing config (Sprint 3.6).
 *
 * Tracing is **on by default** so `rax diagnose <runId>` always has a JSONL
 * file to inspect. Users disable explicitly via `.withObservability({ tracing: false })` on the
 * builder or `REACTIVE_AGENTS_TRACE=off` in the env (the env switch covers
 * CI, container, or one-off scripted runs that shouldn't write to disk).
 *
 * The directory comes from `resolveTraceDir()` (`@reactive-agents/trace`),
 * the single canonical resolver the recorder also writes through:
 * `REACTIVE_AGENTS_TRACE_DIR` wins, then a per-process temp dir under
 * NODE_ENV=test, then `~/.reactive-agents/traces`. Resolving here by hand
 * once diverged from the recorder, so `metadata.tracePath` went missing
 * while the trace file existed.
 */
export function defaultTracingConfig(): { dir: string } | null {
  const envFlag = (process.env.REACTIVE_AGENTS_TRACE ?? "").toLowerCase()
  if (envFlag === "off" || envFlag === "false" || envFlag === "0") return null
  return { dir: resolveTraceDir() }
}

/**
 * Derive the `goalAchieved` signal from the kernel's `terminatedBy` value.
 *
 * See {@link AgentResult.goalAchieved} for semantics.
 */
export function deriveGoalAchieved(terminatedBy: TerminatedBy | undefined): boolean | null {
    return deriveGoalAchievedFromOutcome(terminatedBy)
}

/**
 * Resolve `goalAchieved` from `terminatedBy` plus the reconciled outcome's
 * declared-deliverable evidence. Delegates to the single canonical rule in
 * `engine/finalize/terminal-outcome-read.ts` (`goalAchievedFromOutcome`).
 */
export function resolveGoalAchieved(
    terminatedBy: TerminatedBy | undefined,
    deliverables: readonly DeliverableReceipt[] | null | undefined,
): boolean | null {
    return goalAchievedFromOutcome(terminatedBy, deliverables)
}

/**
 * Resolve the `modelId` stamped on a TrustReceipt (Arc 1 Task 8) — the SINGLE
 * source used by BOTH receipt-assembly sites (`reactive-agent.ts`
 * buildRunTaskEffect and `engine/execute-stream.ts`), so the same run can
 * never carry different `receipt.modelId` values across `.run()` vs
 * `.runStream()`.
 *
 * Mirrors `createRuntime`'s model-resolution chain (runtime.ts:263-269)
 * exactly: explicit model > `LLM_DEFAULT_MODEL` env > provider registry
 * default > the same hardcoded final fallback. The stream site passes the
 * already-resolved `config.defaultModel` (first branch returns it verbatim);
 * the non-stream site passes the raw builder `_model` + provider and walks
 * the identical chain — converging on the same value by construction.
 */
export function deriveReceiptModelId(model: unknown, provider: unknown): string {
    if (typeof model === 'string' && model.length > 0) return model
    const envModel = process.env.LLM_DEFAULT_MODEL
    if (envModel !== undefined && envModel.length > 0) return envModel
    if (typeof provider === 'string' && provider.length > 0) {
        const providerDefault = getProviderDefaultModel(provider)
        if (providerDefault !== undefined && providerDefault.length > 0) return providerDefault
    }
    return 'claude-sonnet-4-6'
}

// ─── Persona Composition Helper ───────────────────────────────────────────────

/**
 * Compose an AgentPersona into a structured system prompt.
 *
 * Builds a multi-section prompt with Role, Background, Instructions, and Tone (if provided).
 * Empty sections are omitted. This is used internally during agent build to merge persona
 * configuration with explicit system prompts.
 *
 * @param persona - The agent persona to compose
 * @param agentName - Name of the agent (for logging/reference, not included in output)
 * @returns A formatted system prompt string with persona sections
 */
export function composePersonaToSystemPrompt(
    persona: AgentPersona,
    agentName: string
): string {
    const sections: string[] = []

    // Role (required-ish for personas, but we'll include if set)
    if (persona.role) {
        sections.push(`Role: ${persona.role}`)
    }

    // Background
    if (persona.background) {
        sections.push(`Background: ${persona.background}`)
    }

    // Instructions
    if (persona.instructions) {
        sections.push(`Instructions: ${persona.instructions}`)
    }

    // Tone
    if (persona.tone) {
        sections.push(`Tone: ${persona.tone}`)
    }

    // Traits (trimmed, empties dropped) and response style
    const traits = personaTraits(persona)
    if (traits.length > 0) {
        sections.push(`Traits: ${traits.join(', ')}`)
    }
    if (persona.responseStyle) {
        sections.push(`Response style: ${persona.responseStyle}`)
    }

    return sections.join('\n\n')
}

/**
 * Compose a final sub-agent system prompt by merging an optional persona
 * with an optional explicit `systemPrompt`.
 *
 * Wraps the duplicated pattern previously inlined at:
 *   - `builder.ts` (root agent factory)
 *   - `builder/build-effect/local-agent-tools.ts` (local sub-agent registration)
 *   - `builder/build-effect/sub-agent-executor.ts` (dynamic sub-agent executor)
 *
 * Semantics (preserved exactly from the 3 prior call sites):
 *   - No persona → return `systemPrompt` unchanged (may be `undefined`).
 *   - Persona + systemPrompt → `${personaPrompt}\n\n${systemPrompt}`.
 *   - Persona only → return the composed persona prompt alone.
 *
 * @param persona - Optional persona to compose; if absent, the system prompt is returned as-is.
 * @param systemPrompt - Optional explicit system prompt to append after the persona section.
 * @param agentName - Agent name forwarded to `composePersonaToSystemPrompt` (for logging/reference).
 */
export function buildSubAgentSystemPrompt(
    persona: AgentPersona | undefined,
    systemPrompt: string | undefined,
    agentName: string
): string | undefined {
    if (!persona) return systemPrompt
    const personaPrompt = composePersonaToSystemPrompt(persona, agentName)
    return systemPrompt
        ? `${personaPrompt}\n\n${systemPrompt}`
        : personaPrompt
}

/**
 * Interpolate `{{key}}` placeholders in a template string with values from a
 * record. Follows the same `{{key}}` convention as the prompts template engine
 * (`packages/prompts/src/services/template-engine.ts`). Missing keys are left
 * as-is (no throw) so a sub-agent can still run when a caller omits an
 * optional parameter.
 *
 * @param template - Optional template string containing `{{key}}` placeholders.
 * @param vars - Key/value pairs to substitute. Only declared parameter keys
 *   are interpolated; extra keys are ignored.
 * @returns The interpolated string, or `undefined` when `template` is
 *   `undefined`.
 */
export function interpolateTemplate(
    template: string | undefined,
    vars: Record<string, unknown>,
): string | undefined {
    if (!template) return template
    let result = template
    for (const [key, value] of Object.entries(vars)) {
        result = result.replaceAll(`{{${key}}}`, String(value ?? ""))
    }
    return result
}
