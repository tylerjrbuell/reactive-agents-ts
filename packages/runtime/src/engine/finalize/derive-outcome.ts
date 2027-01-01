import type {
    TaskResult,
    TaskContract,
    RunPosture,
    TerminatedBy,
    ToolCallFailureKind,
    TrustReceipt,
    EffectReceiptRecord,
    DeliverableReceipt,
} from '@reactive-agents/core'
import { computeTrustReceipt } from '@reactive-agents/core'
import { deriveReceiptModelId } from '../../builder/helpers.js'
import type { RunLedgerEntryShape } from '../../types.js'
import type { AgentOutcome } from '../../builder/agent-result.js'
import { ExecutionError } from '../../errors.js'
import { goalAchievedFromOutcome, readReconciledOutcome } from './terminal-outcome-read.js'
import { modelEscalationFactOf } from './model-escalation-fact.js'
import { trustGrantReceiptSummaryOf } from './trust-grant-receipt.js'
import {
    derivePolicyRefusalEvidence,
    deriveRunCheckResult,
    readDeclaredCheckContext,
    type DiskFileVerifier,
    type VerifyCommandEvidence,
} from './derive-checks.js'

/**
 * Terminal outcome of a completed run — the single computed answer to "what
 * happened" that both `reactive-agent.ts`'s `run()` and
 * `execute-stream.ts`'s `runStream()` surface to callers. Reads the kernel's
 * reconciled `TerminalOutcome` (folded once in `run-finalize.ts`) instead of
 * recompiling the run contract or scanning `reasoningSteps`.
 */
export interface TaskOutcome {
    /** `empty`: the call succeeded and returned no content, so it is no evidence for the answer. */
    readonly toolCalls: ReadonlyArray<{
        readonly name: string
        readonly ok: boolean
        readonly target?: string
        readonly empty?: true
        readonly failureKind?: ToolCallFailureKind
    }>
    readonly deliverables: readonly DeliverableReceipt[] | undefined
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
    /** Optional verifyCommand outcome for deterministic Check evaluation. */
    readonly verifyCommand?: VerifyCommandEvidence
    /** Working directory for resolving relative file-write paths on disk. */
    readonly cwd?: string
    /** Injectable disk verifier for deterministic unit tests (defaults to `node:fs`). */
    readonly verifyFile?: DiskFileVerifier
}

/**
 * Single owner of "what is the terminal outcome" for a completed `TaskResult`.
 *
 * Reads the kernel's reconciled `TerminalOutcome` (folded once with runtime
 * authority in `run-finalize.ts`) for `deliverables`, `toolCalls`, and
 * `interventions`, derives `goalAchieved` via `goalAchievedFromOutcome`, and
 * assembles the trust receipt via `computeTrustReceipt`. Both `run()` and
 * `runStream()` call this ONE function, so neither recompiles `RunContract`
 * nor scans `reasoningSteps`.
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
            readonly cacheHit?: boolean
            readonly verifierVerdict?: string
            readonly extensions?: Readonly<Record<string, unknown>>
        }
    }
    const rawMetadata = r.metadata

    // Step 2 S3: read the kernel's reconciled TerminalOutcome (folded once in
    // run-finalize.ts) instead of recompiling RunContract or scanning
    // reasoningSteps. Paths with no kernel record (semantic-cache hit,
    // pre-kernel failure, malformed slot) get no tool calls, no deliverables,
    // no interventions, and `goalAchieved` from `terminatedBy` alone.
    const reconciled = readReconciledOutcome(r)

    // Forced `undefined` on a paused run (`ctx.isPausedRun`) BEFORE
    // `goalAchieved`: an unfinished run's deliverables cannot grade as a
    // definitive `false`.
    const deliverables = ctx.isPausedRun
        ? undefined
        : reconciled?.deliverables && reconciled.deliverables.length > 0
          ? reconciled.deliverables
          : undefined

    const goalAchieved = goalAchievedFromOutcome(r.terminatedBy, deliverables)

    const toolCalls = reconciled?.toolCalls ?? []
    const interventions = reconciled?.interventions ?? []
    // Opt-in model escalation: the kernel's ledger entry, mapped once here.
    const runLedger = (rawMetadata as { readonly runLedger?: ReadonlyArray<RunLedgerEntryShape> }).runLedger
    const modelEscalation = modelEscalationFactOf(runLedger)
    const trustGrants = trustGrantReceiptSummaryOf(runLedger)
    const attachedCheckCtx = readDeclaredCheckContext(taskResult)
    const effectiveRequiredTools = ctx.requiredTools ?? attachedCheckCtx?.requiredTools
    const effectiveTaskContract = ctx.taskContract ?? attachedCheckCtx?.taskContract
    const checkResult = deriveRunCheckResult({
        toolCalls,
        ...(deliverables !== undefined ? { deliverables } : {}),
        ...(interventions.length > 0 ? { interventions } : {}),
        ...(rawMetadata.verifierVerdict !== undefined ? { verifierVerdict: rawMetadata.verifierVerdict } : {}),
        ...(runLedger !== undefined ? { runLedger } : {}),
        ...(effectiveRequiredTools !== undefined ? { requiredTools: effectiveRequiredTools } : {}),
        ...(effectiveTaskContract !== undefined ? { taskContract: effectiveTaskContract } : {}),
        ...(ctx.posture !== undefined ? { posture: ctx.posture } : {}),
        ...(ctx.verifyCommand !== undefined ? { verifyCommand: ctx.verifyCommand } : {}),
        ...(rawMetadata.extensions !== undefined ? { extensions: rawMetadata.extensions } : {}),
        ...(ctx.isPausedRun !== undefined ? { isPausedRun: ctx.isPausedRun } : {}),
        replayed: rawMetadata.cacheHit === true,
        ...(ctx.cwd !== undefined ? { cwd: ctx.cwd } : {}),
        ...(ctx.verifyFile !== undefined ? { verifyFile: ctx.verifyFile } : {}),
    })

    const policyRefusal = derivePolicyRefusalEvidence({
        toolCalls,
        ...(runLedger !== undefined ? { runLedger } : {}),
        ...(ctx.isPausedRun !== undefined ? { isPausedRun: ctx.isPausedRun } : {}),
        replayed: rawMetadata.cacheHit === true,
    })

    const receipt = computeTrustReceipt({
        toolCalls,
        ...(deliverables !== undefined ? { deliverables } : {}),
        ...(interventions.length > 0 ? { interventions } : {}),
        ...(r.terminatedBy !== undefined ? { terminatedBy: r.terminatedBy } : {}),
        // Result-boundary verification — the verifier reaches EVERY path, so
        // this field has a writer outside the react kernel.
        ...(rawMetadata.verifierVerdict !== undefined ? { verifierVerdict: rawMetadata.verifierVerdict } : {}),
        ...(checkResult !== undefined ? { checkResult, checkVerdict: checkResult.verdict } : {}),
        ...(policyRefusal !== undefined
            ? {
                  policyRefused: policyRefusal.policyRefused,
                  policyRefusalReason: policyRefusal.policyRefusalReason,
                  failureKind: policyRefusal.failureKind,
                  checks: policyRefusal.checks,
              }
            : {}),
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
        ...(modelEscalation !== undefined ? { modelEscalation } : {}),
        ...(trustGrants !== undefined ? { trustGrants } : {}),
        ...(reconciled?.reportsToolGap === true ? { reportsToolGap: true } : {}),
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
export const BARE_BUILDER_THROWS_ON: ReadonlySet<string> = new Set(['llm_error', 'max_iterations', 'guard_stop', 'budget_exceeded'])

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
 * A result that carries `objectError` did not deliver the typed value the
 * caller asked for: it is a failed run, not a success with a footnote. One
 * rule for `run()` (AgentResult) and `runStream()` (StreamCompleted): the
 * result reports `success: false`, `outcome: "failed"`, `error` names
 * the schema (`outputSchema validation failed: <objectError>`, no prefix when
 * the message already says `outputSchema`; `objectError` itself is untouched),
 * and a receipt whose `verifierVerdict` is `"reject"`. A result
 * without `objectError` is returned unchanged.
 */
export function withObjectFailure<
    T extends {
        readonly objectError?: string
        readonly success?: boolean
        readonly outcome?: AgentOutcome
        readonly error?: string
        readonly receipt?: TrustReceipt
        readonly goalAchieved?: boolean | null
    },
>(result: T): T {
    if (result.objectError === undefined) return result
    return {
        ...result,
        success: false,
        outcome: 'failed' as const,
        error: result.objectError.includes('outputSchema')
            ? result.objectError
            : `outputSchema validation failed: ${result.objectError}`,
        ...(result.goalAchieved !== undefined ? { goalAchieved: false } : {}),
        ...(result.receipt !== undefined ? { receipt: { ...result.receipt, verifierVerdict: 'reject' } } : {}),
    }
}

/**
 * `AgentResultMetadata.toolCalls` — single owner for `run()` and `runStream()`.
 * Reads this run's own `tool-invocation` entries from the run ledger (child-agent
 * entries stamped `sub-agent:*` excluded) instead of scanning `reasoningSteps`.
 */
export function deriveMetadataToolCalls(
    ledger: ReadonlyArray<RunLedgerEntryShape> | undefined,
): Array<{ name: string; arguments?: unknown; id?: string }> {
    if (!ledger || ledger.length === 0) return []
    const out: Array<{ name: string; arguments?: unknown; id?: string }> = []
    for (const e of ledger) {
        if (typeof e.pass === 'string' && e.pass.startsWith('sub-agent:')) continue
        if (e.kind !== 'tool-invocation' || !e.toolName) continue
        out.push({
            name: e.toolName,
            ...(e.args !== undefined ? { arguments: e.args } : {}),
            ...(e.toolCallId !== undefined ? { id: e.toolCallId } : {}),
        })
    }
    return out
}
