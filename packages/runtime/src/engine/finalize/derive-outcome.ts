import type { TaskResult, TaskContract, RunPosture, TerminatedBy, TrustReceipt, EffectReceiptRecord } from '@reactive-agents/core'
import { computeTrustReceipt, deriveInterventionsFromSteps } from '@reactive-agents/core'
import {
    resolveGoalAchieved,
    deriveReceiptToolCalls,
    deriveReceiptDeliverables,
    deriveReceiptModelId,
} from '../../builder/helpers.js'
import type { ReasoningStep } from '@reactive-agents/reasoning'
import type { RunLedgerEntryShape } from '../../types.js'
import type { AgentOutcome } from '../../builder/agent-result.js'
import { ExecutionError } from '../../errors.js'

/**
 * Terminal outcome of a completed run — the single computed answer to "what
 * happened" that both `reactive-agent.ts`'s `run()` and
 * `execute-stream.ts`'s `runStream()` surface to callers. Extracted
 * (FM-4 part 1, 2026-08-13) from two independently-obtained `TaskResult`
 * blocks that called the same four helpers in the same sequence but had no
 * shared owner, so the two computations could silently diverge even though
 * the underlying algorithm was identical. See `deriveTaskOutcome`'s JSDoc.
 */
export interface TaskOutcome {
    readonly toolCalls: ReturnType<typeof deriveReceiptToolCalls>
    readonly deliverables: ReturnType<typeof deriveReceiptDeliverables>
    readonly goalAchieved: boolean | null
    readonly receipt: TrustReceipt
}

export interface DeriveTaskOutcomeCtx {
    /** The original task/question text (RunContract compilation input). */
    readonly task: string
    readonly requiredTools?: readonly string[]
    readonly taskContract?: TaskContract
    /** Run posture (`"plan"` withholds artifact/tool deliverables from the receipt). */
    readonly posture?: RunPosture
    /** Resolved via `deriveReceiptModelId` at the call site (different config
     * shapes between `run()`'s builder config and `runStream()`'s
     * `ReactiveAgentsConfig`) — pass the already-resolved string here. */
    readonly modelId?: string
    /** Injection point for `Date.now()` so this stays a pure function of its
     * inputs (see the unit test — same input must give the same output). */
    readonly now?: number
    /** Durable-resume config hash (`run()` only) — passed through verbatim
     * onto the receipt, does not affect verdict/confidence. */
    readonly configHash?: string
    /** Fork lineage (`run()` only, `options.forkedFrom`) — passed through
     * verbatim onto the receipt, does not affect verdict/confidence. */
    readonly forkedFrom?: string
    /**
     * Durable tool-effect reconciliation ledger (GH #262): the resume path
     * derives these from the crashed run's `run_effects` rows (succeeded →
     * `recovered`, terminal-less `executing` → `ambiguous-then-replayed`)
     * and threads them here so the receipt binds the crash-window outcome to
     * the stable identity. OMITTED on every ordinary run — an empty/absent
     * list leaves the receipt byte-identical to pre-#262 shape (the effects
     * passthrough in `computeTrustReceipt` is additive-only).
     */
    readonly effects?: readonly EffectReceiptRecord[]
    /**
     * True when the run paused for approval/interaction before this
     * `TaskResult` became terminal. Forces `deliverables` to `undefined`
     * (a paused run's artifact scan is incomplete — the RunContract's
     * declared deliverables cannot yet be graded produced/missing), which
     * in turn makes `goalAchieved` fall back to the pure `terminatedBy`
     * heuristic — typically `null` (ambiguous) for a still-paused run,
     * since it usually has no `terminatedBy` yet. Restores the
     * pre-extraction behavior, where `receiptDeliverables` was
     * force-`undefined` on the pause branch BEFORE `goalAchieved` was
     * computed from it (not just before the receipt was assembled).
     * Callers additionally suppress the returned `receipt` field
     * themselves on a paused run — see each call site's `isPausedRun`
     * guard — since a receipt belongs to a TERMINAL result only.
     */
    readonly isPausedRun?: boolean
}

/**
 * Single owner of "what is the terminal outcome" for a completed `TaskResult`.
 *
 * Lifted verbatim (extraction, not a rewrite) from the identical sequence
 * both `reactive-agent.ts:1499-1609` and `execute-stream.ts:646-690`
 * independently ran: `deriveReceiptDeliverables` → `resolveGoalAchieved` →
 * `deriveReceiptToolCalls` → `deriveInterventionsFromSteps` →
 * `computeTrustReceipt`. Both call sites now call this ONE function instead
 * of re-deriving the same four helpers on their own locally-obtained
 * `TaskResult`, so the two paths can no longer silently disagree about
 * whether the run achieved its goal or how the receipt reads.
 *
 * A paused run (approval-gate / awaiting-interaction) is unfinished, so a
 * receipt belongs to a TERMINAL result only — grading it now would stamp a
 * misleading verdict, and the resumed run produces its own receipt on
 * completion. Pass `ctx.isPausedRun` so this function suppresses
 * `deliverables` (and, transitively, `goalAchieved`'s deliverable-evidence
 * upgrade) itself — see `DeriveTaskOutcomeCtx.isPausedRun`'s JSDoc. Callers
 * additionally suppress the returned `receipt` field on a paused run at the
 * call site (mirrored in both `reactive-agent.ts` and `execute-stream.ts`).
 */
export function deriveTaskOutcome(taskResult: TaskResult, ctx: DeriveTaskOutcomeCtx): TaskOutcome {
    const r = taskResult as TaskResult & {
        readonly terminatedBy?: TerminatedBy
        readonly metadata: {
            readonly reasoningSteps?: readonly ReasoningStep[]
            readonly runLedger?: ReadonlyArray<RunLedgerEntryShape>
            readonly cacheHit?: boolean
            readonly verifierVerdict?: string
            readonly receiptToolCalls?: ReadonlyArray<{ readonly name: string; readonly ok: boolean }>
        }
    }
    const rawMetadata = r.metadata

    // B2 (meta-loop 4a): declared deliverables × produced-status, computed
    // from the run's RunContract (recompiled here from the same task inputs)
    // × the reasoning-step artifact scan. A partial multi-file run names its
    // missing files on the receipt.
    //
    // Forced `undefined` on a paused run (`ctx.isPausedRun`) — a paused
    // run's artifact scan is incomplete, so the RunContract's declared
    // deliverables cannot yet be graded produced/missing. This must happen
    // BEFORE `goalAchieved` below, not just before the receipt is
    // assembled: computing real deliverables here for a paused run would
    // let `resolveGoalAchieved` see "declared but not yet produced" and
    // return a definitive `false` instead of the correct ambiguous `null`
    // — a paused run isn't a failed one.
    const deliverables = ctx.isPausedRun
        ? undefined
        : deriveReceiptDeliverables({
              task: ctx.task,
              ...(ctx.requiredTools ? { requiredTools: ctx.requiredTools } : {}),
              ...(ctx.taskContract !== undefined ? { taskContract: ctx.taskContract } : {}),
              ...(ctx.posture === 'plan' ? { posture: ctx.posture } : {}),
              reasoningSteps: rawMetadata.reasoningSteps,
              // Wave C1 (task 6) — same forwarded ledger deriveReceiptToolCalls
              // reads below; a ledger `artifact` entry marks a declared
              // deliverable produced without re-scanning reasoningSteps.
              runLedger: rawMetadata.runLedger,
              output: String(r.output ?? ''),
          })

    const goalAchieved = resolveGoalAchieved(r.terminatedBy, deliverables)

    const toolCalls = deriveReceiptToolCalls(rawMetadata)

    const receipt = computeTrustReceipt({
        toolCalls,
        ...(deliverables !== undefined ? { deliverables } : {}),
        ...((): { interventions?: readonly import('@reactive-agents/core').InterventionReceipt[] } => {
            const iv = deriveInterventionsFromSteps(rawMetadata.reasoningSteps)
            return iv.length > 0 ? { interventions: iv } : {}
        })(),
        ...(r.terminatedBy !== undefined ? { terminatedBy: r.terminatedBy } : {}),
        // Result-boundary verification — the verifier reaches EVERY path, so
        // this field has a writer outside the react kernel.
        ...(rawMetadata.verifierVerdict !== undefined ? { verifierVerdict: rawMetadata.verifierVerdict } : {}),
        // A semantic-cache hit short-circuits the loop: no LLM call, no
        // tools, no steps. The receipt says so rather than letting a replay
        // read like an ordinary run.
        replayed: rawMetadata.cacheHit === true,
        goalAchieved,
        abstained: r.terminatedBy === 'abstained',
        success: r.success ?? true,
        // Both call sites always pass an already-resolved `deriveReceiptModelId(...)`
        // string, so this fallback is defensive (keeps the function total for
        // callers that omit `ctx.modelId`, e.g. the unit test) rather than a
        // path either call site is expected to hit in practice.
        modelId: ctx.modelId ?? 'claude-sonnet-4-6',
        ...(ctx.configHash !== undefined ? { configHash: ctx.configHash } : {}),
        ...(ctx.forkedFrom !== undefined ? { forkedFrom: ctx.forkedFrom } : {}),
        // Durable tool-effect recovery ledger (GH #262) — absent/empty on
        // every ordinary run, so the receipt stays byte-identical there.
        ...(ctx.effects !== undefined && ctx.effects.length > 0 ? { effects: ctx.effects } : {}),
        now: ctx.now ?? Date.now(),
    })

    return { toolCalls, deliverables, goalAchieved, receipt }
}

export interface AgentOutcomeInput {
    /** The final success bit (after every runtime veto and the verifier gate). */
    readonly success: boolean
    readonly terminatedBy?: TerminatedBy | string
    /** The strategy result's own status (`completed | partial | failed | abstained`), when known. */
    readonly kernelStatus?: string
    /** The shipped output (the model's answer only). */
    readonly output: string
}

/**
 * The ONE rule for `AgentResult.outcome` (see `AgentOutcome` for the reading
 * table). Pure; `success === true` exactly when the result is `"success"`.
 * An abstention is checked first so an honest decline is never labelled
 * `failed`; a kernel or provider failure is `failed` even if text exists; any
 * other non-success that still carries the model's answer is `partial`.
 */
export function deriveAgentOutcome(input: AgentOutcomeInput): AgentOutcome {
    if (input.terminatedBy === 'abstained' || input.kernelStatus === 'abstained') return 'abstained'
    if (input.success) return 'success'
    if (input.kernelStatus === 'failed' || input.terminatedBy === 'llm_error') return 'failed'
    return input.output.trim().length > 0 ? 'partial' : 'failed'
}

/**
 * The one builder of `deriveTaskOutcome`'s context, for `run()` and
 * `runStream()`. Both pass raw config pieces; the model id, the omit-when-empty
 * rules and `now` are decided here, so the two receipts cannot disagree on
 * lineage or recovered-effect evidence. `runStream()` has no fork or recovery
 * entry, so it leaves `forkedFrom` and `recoveredToolEffects` unset.
 */
export function buildOutcomeCtx(
    deps: {
        readonly requiredTools?: readonly string[]
        readonly taskContract?: TaskContract
        readonly model?: unknown
        readonly provider?: unknown
    },
    task: string,
    opts: {
        readonly posture?: RunPosture
        readonly configHash?: string
        readonly forkedFrom?: string
        readonly recoveredToolEffects?: readonly EffectReceiptRecord[]
        readonly isPausedRun?: boolean
    } = {},
): DeriveTaskOutcomeCtx {
    return {
        task,
        ...(deps.requiredTools ? { requiredTools: deps.requiredTools } : {}),
        ...(deps.taskContract !== undefined ? { taskContract: deps.taskContract } : {}),
        modelId: deriveReceiptModelId(deps.model, deps.provider),
        ...(opts.configHash !== undefined ? { configHash: opts.configHash } : {}),
        ...(opts.forkedFrom !== undefined ? { forkedFrom: opts.forkedFrom } : {}),
        ...(opts.recoveredToolEffects !== undefined && opts.recoveredToolEffects.length > 0
            ? { effects: opts.recoveredToolEffects }
            : {}),
        ...(opts.posture === 'plan' ? { posture: opts.posture } : {}),
        ...(opts.isPausedRun !== undefined ? { isPausedRun: opts.isPausedRun } : {}),
        now: Date.now(),
    }
}

/** `terminatedBy` values a bare builder (no explicit `.withReasoning()`) re-throws. */
export const BARE_BUILDER_THROWS_ON: ReadonlySet<string> = new Set(['llm_error', 'max_iterations', 'guard_stop'])

/** What `run()` does with a terminal result: resolve it, or reject with `error`. */
export type RunDisposition =
    | { readonly _tag: 'resolved' }
    | { readonly _tag: 'rejected'; readonly error: ExecutionError }

/**
 * The one table for "does this stop reject or resolve". `run()` throws on
 * `rejected`; `runStream()` reads the same answer and reports it as a
 * `StreamCompleted` with `success: false` (never a rejection). Only a bare
 * builder (`enableReasoning` false) rejects, and only for the stops in
 * `BARE_BUILDER_THROWS_ON`; an explicit `.withReasoning()` builder resolves them.
 */
export function runDisposition(
    result: { readonly terminatedBy?: string; readonly error?: string; readonly taskId?: string },
    opts: { readonly enableReasoning: boolean },
): RunDisposition {
    if (result.terminatedBy === undefined || opts.enableReasoning || !BARE_BUILDER_THROWS_ON.has(result.terminatedBy)) {
        return { _tag: 'resolved' }
    }
    return {
        _tag: 'rejected',
        error: new ExecutionError({
            message: result.error ?? `Agent run failed: ${result.terminatedBy}`,
            taskId: result.taskId ?? '',
            phase: 'execution',
        }),
    }
}

/**
 * `terminatedBy` + `outcome` for a run that failed before any `TaskResult`
 * existed (the `execute` Effect failed). `runStream()` puts these on its
 * `StreamError`. An input-guardrail block is a harness guard stop
 * (`guard_stop`); any other failure has no honest stop reason, so
 * `terminatedBy` is omitted. `outcome` follows `terminalOutcomeFields`.
 */
export function failureOutcomeFields(err: unknown): { terminatedBy?: TerminatedBy; outcome: AgentOutcome } {
    const guardBlocked = typeof err === 'object' && err !== null && '_tag' in err && err._tag === 'GuardrailViolationError'
    const fields = terminalOutcomeFields(false, {
        success: false,
        ...(guardBlocked ? { terminatedBy: 'guard_stop' as const } : {}),
        output: '',
    })
    return { ...(fields.terminatedBy !== undefined ? { terminatedBy: fields.terminatedBy } : {}), outcome: fields.outcome ?? 'failed' }
}

/**
 * `success` + `terminatedBy` + `outcome` of a result, one rule for `run()`
 * and `runStream()`. A run paused for approval or interaction has not
 * terminated: it reports `success: false`, no `terminatedBy` and no `outcome`
 * (its `status` and `pendingApproval`/`pendingInteraction` say why). A
 * terminal run passes `success`/`terminatedBy` through and carries the
 * engine's `outcome` (derived by the same rule when a producer omitted it).
 */
export function terminalOutcomeFields(
    paused: boolean,
    taskResult: {
        readonly success?: unknown
        readonly terminatedBy?: TerminatedBy
        readonly outcome?: AgentOutcome
        readonly output?: unknown
    },
): { success: boolean; terminatedBy?: TerminatedBy; outcome?: AgentOutcome } {
    if (paused) return { success: false }
    const success = Boolean(taskResult.success)
    return {
        success,
        ...(taskResult.terminatedBy !== undefined ? { terminatedBy: taskResult.terminatedBy } : {}),
        outcome:
            taskResult.outcome ??
            deriveAgentOutcome({
                success,
                ...(taskResult.terminatedBy !== undefined ? { terminatedBy: taskResult.terminatedBy } : {}),
                output: String(taskResult.output ?? ''),
            }),
    }
}

/**
 * `AgentResultMetadata.toolCalls` — single owner for `run()` and
 * `runStream()`. Extracted verbatim (task 4, wire-or-delete hardening wave,
 * 2026-09-14) from `reactive-agent.ts`'s inline `derivedToolCalls`
 * computation so `execute-stream.ts` can compute the identical projection
 * instead of leaving `runStream()`'s `metadata.toolCalls` unset.
 */
export function deriveMetadataToolCalls(
    steps: ReadonlyArray<{ readonly type: string; readonly metadata?: Record<string, unknown> }> | undefined,
): Array<{ name: string; arguments?: unknown; id?: string }> {
    return (steps ?? [])
        .filter((s) => s.type === 'action')
        .map((s) => {
            const tc = s.metadata?.toolCall as { name?: string; arguments?: unknown; id?: string } | undefined
            return tc?.name
                ? {
                      name: tc.name,
                      ...(tc.arguments !== undefined ? { arguments: tc.arguments } : {}),
                      ...(tc.id !== undefined ? { id: tc.id } : {}),
                  }
                : null
        })
        .filter((x): x is { name: string; arguments?: unknown; id?: string } => x !== null)
}
