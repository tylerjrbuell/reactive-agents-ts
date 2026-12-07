/**
 * Module-level helper functions used by builder.ts and the runtime
 * agent. Pure functions with no closure dependencies on the builder
 * class.
 *
 * Lifted from builder.ts pre-W25 (6,232-LOC checkpoint).
 */

import { Effect, type Context } from 'effect'
import { resolveTraceDir } from '@reactive-agents/trace'
import type { DeliverableReceipt, RunPosture, TaskContract, TerminatedBy } from '@reactive-agents/core'
import { getProviderDefaultModel } from '@reactive-agents/llm-provider'
import { META_TOOLS, HARNESS_PSEUDO_TOOLS, ABSTAIN_TOOL_NAME, compileRunContract, computeDeliverableReport, type ArtifactEntry, type ReasoningStep, type RunLedger } from '@reactive-agents/reasoning'
import { REQUEST_USER_INPUT_TOOL_NAME } from '@reactive-agents/tools'
import type { AgentPersona } from './types.js'
import { personaTraits } from './persona.js'
import type { RunLedgerEntryShape } from '../types.js'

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
    switch (terminatedBy) {
        case "final_answer_tool":
        case "final_answer":
            return true
        case "max_iterations":
        case "guard_stop":
        case "llm_error":
        case "abstained":
            return false
        case "end_turn":
        case undefined:
            return null
    }
}

/**
 * Resolve `goalAchieved` from the terminatedBy heuristic PLUS the declared-
 * deliverable evidence (2026-07-11): before this, an `end_turn` run stayed
 * `null` forever — even when every declared deliverable verifiably landed
 * (probe p5: success:true, file produced, goalAchieved:null) — while the
 * deterministic answer sat one field away on the receipt.
 *
 * Rules (deterministic authority — the deliverable flags come from the
 * RunContract × step-ledger scan, not any model claim):
 *   1. Any DECLARED deliverable missing → false. A model's explicit
 *      final-answer claim does not outrank a missing artifact (mirrors the
 *      receipt's verdict cap, e247e6b8).
 *   2. All declared deliverables produced → upgrade null → true; an explicit
 *      false (max_iterations / guard_stop / llm_error / abstained) is NOT upgraded — the
 *      files landing doesn't un-fail a capped or errored run.
 *   3. No declared deliverables (pure Q&A) → the heuristic verbatim.
 */
export function resolveGoalAchieved(
    terminatedBy: TerminatedBy | undefined,
    deliverables: readonly DeliverableReceipt[] | undefined,
): boolean | null {
    const base = deriveGoalAchieved(terminatedBy)
    if (!deliverables || deliverables.length === 0) return base
    if (deliverables.some((d) => !d.produced)) return false
    return base === false ? false : true
}

/**
 * Whether a tool name counts as SUBSTANTIVE grounding evidence for the trust
 * receipt (Arc 1 Task 8). Excluded, per the kernel's own "not real work"
 * classification (live-smoke defect fix 2026-07-06):
 *
 * - `META_TOOLS` (kernel-constants.ts, the single source of truth): harness
 *   inline tools — final-answer, task-complete, context-status, brief, pulse,
 *   find, recall, checkpoint, activate-skill, discover-tools. EVERY kernel
 *   run terminates via `final-answer`, so
 *   counting it made verdict "ungrounded" unreachable on the kernel path and
 *   graded pure-knowledge answers "tool-grounded" — inverting the receipt's
 *   whole purpose.
 * - `HARNESS_PSEUDO_TOOLS` (same file): harness-injected observation
 *   pseudo-names (system, completion-guard, abstention-legitimacy). Its JSDoc
 *   documents this exact masking hazard for the kernel's own grounded-terminal
 *   invariant; excluded here defensively (they never appear as action
 *   `toolCall` names or ToolCallCompleted events today).
 * - `ABSTAIN_TOOL_NAME` ("abstain", meta-tool-handlers.ts — NOT in
 *   META_TOOLS): termination meta-tool. Safe to exclude: verdict rule 1
 *   (abstained) is driven by `terminatedBy === "abstained"`, never by
 *   toolCalls.
 * - `REQUEST_USER_INPUT_TOOL_NAME` ("request_user_input", tools pkg): the
 *   interaction PAUSE tool — paused runs never grade (receipt suppressed),
 *   but a resumed-then-completed run's steps can still contain it.
 *
 * All names import from their owning packages — no hardcoded copies to drift.
 */
const isSubstantiveReceiptTool = (name: string): boolean =>
    !META_TOOLS.has(name) &&
    !HARNESS_PSEUDO_TOOLS.has(name) &&
    name !== ABSTAIN_TOOL_NAME &&
    name !== REQUEST_USER_INPUT_TOOL_NAME

/**
 * Derive `{name, ok}` tool-call outcomes for the trust receipt (Arc 1 Task 8)
 * from a run's result metadata. Meta/termination/pseudo tools are excluded at
 * BOTH sources (see {@link isSubstantiveReceiptTool}) — only substantive
 * calls are grounding evidence. Two sources, in preference order:
 *
 * 1. `reasoningSteps` (kernel path) — pairs each `action` step's
 *    `metadata.toolCall.id` with the `observation` step carrying the matching
 *    `metadata.toolCallId`, reading `metadata.observationResult.success` as
 *    the ok/fail signal (see `packages/reasoning/.../act/tool-observe.ts` and
 *    `act.ts`, which both stamp this exact shape on every tool call). Steps
 *    are preferred because they also cover calls that never reached the
 *    ToolCallCompleted event (e.g. allowedTools-blocked calls become a
 *    failed action/observation pair).
 * 2. `receiptToolCalls` (fallback) — `{name, ok}` outcomes forwarded by
 *    execution-engine.ts from its ToolCallCompleted event log. This is the
 *    ONLY source on the minimal/inline loop, which executes tools but
 *    produces no reasoningSteps — without it, tool-using minimal runs would
 *    falsely grade "ungrounded".
 *
 * An action step with no resolvable observation pairing (e.g. the run was
 * interrupted mid-call) is conservatively treated as failed rather than
 * dropped, so `toolCallStats` still accounts for every attempted call.
 */
/**
 * Compute the receipt's `deliverables[]` (meta-loop 4a / B2) — the declared
 * deliverables × produced-status. Compiles the run's RunContract from the SAME
 * task inputs the kernel used (task prose + required tools + declared
 * TaskContract; deterministic, DAG-clean) and verifies each deliverable against
 * the run's reasoning steps with the pure `computeDeliverableReport` gate. A
 * partial multi-file run (rw-8: 1 of 3) names the two missing files here.
 *
 * Returns `undefined` when the contract declares no deliverable (pure Q&A) — the
 * caller then leaves `receipt.deliverables` absent, so those receipts stay
 * byte-identical to v1.
 */
export function deriveReceiptDeliverables(args: {
    readonly task: string
    readonly requiredTools?: readonly string[]
    readonly taskContract?: TaskContract
    /** Run posture: under `"plan"` the contract drops artifacts/tools the posture withholds. */
    readonly posture?: RunPosture
    readonly reasoningSteps?: readonly ReasoningStep[]
    readonly output: string
    /**
     * The append-only RunLedger (Wave C1 task 6), when the strategy forwarded
     * one via `extraMetadata.runLedger`. A `kind: "artifact"` entry whose
     * `path` matches a declared deliverable marks it produced WITHOUT
     * re-scanning `reasoningSteps` — see `computeDeliverableReport`'s `opts`.
     */
    readonly runLedger?: readonly RunLedgerEntryShape[]
}): readonly DeliverableReceipt[] | undefined {
    const contract = compileRunContract(args.task, {
        ...(args.requiredTools ? { requiredTools: args.requiredTools } : {}),
        ...(args.taskContract ? { taskContract: args.taskContract } : {}),
        ...(args.posture === 'plan' ? { posture: args.posture } : {}),
    })
    if (contract.deliverables.length === 0) return undefined
    // Hand the ledger's artifact facts WHOLE to the one artifact authority
    // (`verify` → `isArtifactProduced`). The previous flatten to a path list
    // dropped `op`, so a deleted file's path read as produced.
    const ledgerArtifacts = liftArtifactEntries(args.runLedger)
    const report = computeDeliverableReport(contract, args.reasoningSteps ?? [], args.output, {
        ...(ledgerArtifacts.length > 0 ? { ledger: ledgerArtifacts } : {}),
    })
    return report.length > 0 ? report : undefined
}

/**
 * A stable fingerprint of what a tool call was ABOUT, so the trust receipt can
 * tell a retry of the same attempt from a call to something else entirely. Two
 * `file-read`s are the same evidence attempt only when they name the same file.
 *
 * Key order is normalised, because a model may emit the same arguments in a
 * different order across turns and that must not read as a different target.
 */
export function toolCallTarget(args: unknown): string | undefined {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
    const entries = Object.entries(args as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    if (entries.length === 0) return undefined
    try {
        return JSON.stringify(entries)
    } catch {
        return undefined // circular / non-serialisable — no fingerprint, stays unresolved
    }
}

/** The `op` values `ArtifactEntry` declares; anything else degrades to `"unknown"`. */
const ARTIFACT_OPS = ['write', 'append', 'delete', 'unknown'] as const
type ArtifactOp = (typeof ARTIFACT_OPS)[number]

/** Narrow an unknown `op` to the declared union without a cast. */
function toArtifactOp(value: unknown): ArtifactOp {
    return ARTIFACT_OPS.find((op) => op === value) ?? 'unknown'
}

/**
 * Lift the structural mirror back to the reasoning package's typed
 * `artifact` entries, so the receipt can hand a real ledger to the ONE
 * artifact authority (`verify` → `isArtifactProduced`) instead of carrying its
 * own path-matching copy.
 *
 * `op` is preserved rather than flattened away. The previous shape passed only
 * a list of paths, which made an `op: "delete"` entry read as PRODUCED — a
 * false-met on the receipt, the one direction a success authority must never
 * fail in. An unrecognised `op` degrades to `"unknown"` (still not `"delete"`,
 * so an unknown op is treated as production, matching the entry contract's own
 * default) rather than being dropped.
 */
function liftArtifactEntries(
    ledger: ReadonlyArray<RunLedgerEntryShape> | undefined,
): RunLedger {
    const out: ArtifactEntry[] = []
    for (const e of ledger ?? []) {
        if (e.kind !== 'artifact' || typeof e.path !== 'string') continue
        out.push({
            kind: 'artifact',
            seq: e.seq,
            iteration: e.iteration,
            path: e.path,
            op: toArtifactOp(e.op),
        })
    }
    return out
}

export function deriveReceiptToolCalls(
    metadata: {
        readonly reasoningSteps?: ReadonlyArray<{
            readonly type: string
            readonly metadata?: Record<string, unknown>
        }>
        readonly receiptToolCalls?: ReadonlyArray<{
            readonly name: string
            readonly ok: boolean
        }>
        /**
         * The append-only RunLedger (Wave C1), when the strategy forwarded
         * one via `extraMetadata.runLedger`. Authoritative over `reasoningSteps`
         * when present — see `deriveFromLedger`'s JSDoc for why the ledger
         * wins ties instead of merely supplementing steps.
         */
        readonly runLedger?: ReadonlyArray<RunLedgerEntryShape>
    } | undefined
): ReadonlyArray<{ readonly name: string; readonly ok: boolean; readonly target?: string }> {
    const fromLedger = deriveFromLedger(metadata?.runLedger)
    if (fromLedger.length > 0) return fromLedger
    const fromSteps = deriveFromSteps(metadata?.reasoningSteps)
    if (fromSteps.length > 0) return fromSteps
    return (metadata?.receiptToolCalls ?? []).filter((tc) =>
        isSubstantiveReceiptTool(tc.name),
    )
}

/**
 * Ledger-first receipt evidence (Wave C1 ledger-convergence, task 5). The
 * RunLedger is the append-only substrate every projection (steps, trace,
 * receipt) is meant to converge onto (DAG law — run-ledger.ts's header
 * comment); reading it FIRST here — instead of merely as a third fallback —
 * means a steps/ledger divergence (adaptive handoffs, a strategy that mutates
 * steps post-hoc) can no longer leak stale/contradictory tool-call evidence
 * onto the trust receipt. Steps-derivation stays intact as the fallback for
 * strategies that don't populate a ledger.
 */
function deriveFromLedger(
    ledger: ReadonlyArray<RunLedgerEntryShape> | undefined,
): ReadonlyArray<{ readonly name: string; readonly ok: boolean; readonly target?: string }> {
    if (!ledger || ledger.length === 0) return []
    // A delegated child's merged entries (stamped `sub-agent:<name>`, Wave C.2)
    // are the CHILD's calls, not the parent's. Child call ids restart per run
    // ("call-0-0"), so a child's result would also overwrite the parent's own
    // outcome for the same id. The receipt's tool-call stats count this run's
    // own calls; a child's outcome reaches the parent through its spawn call.
    const own = ledger.filter((e) => !(typeof e.pass === "string" && e.pass.startsWith("sub-agent:")))
    const okByCallId = new Map<string, boolean>()
    for (const e of own) {
        if (e.kind === "tool-result" && typeof e.toolCallId === "string" && typeof e.success === "boolean") {
            okByCallId.set(e.toolCallId, e.success)
        }
    }
    const result: Array<{ name: string; ok: boolean; target?: string }> = []
    for (const e of own) {
        if (e.kind !== "tool-invocation" || !e.toolName) continue
        // Meta/termination/pseudo tools are not grounding evidence on the
        // ledger path either — mirrors deriveFromSteps's exclusion below.
        if (!isSubstantiveReceiptTool(e.toolName)) continue
        const ok = typeof e.toolCallId === "string" ? (okByCallId.get(e.toolCallId) ?? false) : false
        const target = toolCallTarget(e.args)
        result.push({ name: e.toolName, ok, ...(target !== undefined ? { target } : {}) })
    }
    return result
}

function deriveFromSteps(
    reasoningSteps: ReadonlyArray<{
        readonly type: string
        readonly metadata?: Record<string, unknown>
    }> | undefined
): ReadonlyArray<{ readonly name: string; readonly ok: boolean; readonly target?: string }> {
    if (!reasoningSteps || reasoningSteps.length === 0) return []

    const okByCallId = new Map<string, boolean>()
    for (const step of reasoningSteps) {
        if (step.type !== "observation") continue
        const callId = step.metadata?.toolCallId
        const observationResult = step.metadata?.observationResult as
            | { success?: boolean }
            | undefined
        if (typeof callId === "string" && typeof observationResult?.success === "boolean") {
            okByCallId.set(callId, observationResult.success)
        }
    }

    const result: Array<{ name: string; ok: boolean; target?: string }> = []
    for (const step of reasoningSteps) {
        if (step.type !== "action") continue
        const toolCall = step.metadata?.toolCall as
            | { id?: string; name?: string; arguments?: unknown }
            | undefined
        if (!toolCall?.name) continue
        // Meta/termination/pseudo tools are not grounding evidence — see
        // isSubstantiveReceiptTool (live-smoke defect: final-answer counted).
        if (!isSubstantiveReceiptTool(toolCall.name)) continue
        const ok = typeof toolCall.id === "string" ? okByCallId.get(toolCall.id) ?? false : false
        const target = toolCallTarget(toolCall.arguments)
        result.push({ name: toolCall.name, ok, ...(target !== undefined ? { target } : {}) })
    }
    return result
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
