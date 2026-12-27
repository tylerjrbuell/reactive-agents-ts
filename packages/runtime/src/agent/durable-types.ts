/**
 * durable-types.ts — shared durable-run types and pure tool-effect reconciliation
 * extracted from `agent/durable-facade.ts` to keep that facade below the 1000-LOC
 * module ceiling. Re-exported verbatim from `agent/durable-facade.ts`.
 */
import { toolEffectIdentityKey } from '@reactive-agents/core'
import type {
    EffectReceiptRecord,
    InteractionQuestion,
    PlanFinding,
    RunOrigin,
    ToolEffectRecord,
    TrustGrantApprovalPayload,
} from '@reactive-agents/core'
import type { TaskInput } from './task-input.js'
import type { ToolEffectRow } from '../services/run-store.js'
import type { TodoSeedItem, ToolPosture } from '../chat/todo-seed.js'
import type { SkillsRunOption } from '../runtime-skills-layer.js'
import type { PlanExecution } from './plan-executor.js'
import type { KernelMessage } from '@reactive-agents/reasoning'

/**
 * Reconcile a crashed run's tool-effect rows for resume (GH #262).
 *
 * - `succeeded` rows at/after `checkpointIteration` populate `recoveredMap`,
 *   injected by the kernel act capability without re-executing.
 * - `succeeded` rows stamp `recovered` on the trust receipt; `executing` and
 *   `interrupted` rows stamp `ambiguous-then-replayed`.
 */
export const reconcileToolEffects = (
    rows: readonly ToolEffectRow[],
    checkpointIteration: number,
): {
    recoveredMap: Map<string, ToolEffectRecord>
    receiptEffects: readonly EffectReceiptRecord[]
} => {
    const succeeded = rows.filter((r) => r.status === 'succeeded')
    const executing = rows.filter((r) => r.status === 'executing' || r.status === 'interrupted')
    const recoveredMap = new Map<string, ToolEffectRecord>()
    for (const row of succeeded) {
        if (row.iteration < checkpointIteration) continue
        if (recoveredMap.has(toolEffectIdentityKey(row.toolName, row.argsJson))) continue
        recoveredMap.set(toolEffectIdentityKey(row.toolName, row.argsJson), {
            toolName: row.toolName,
            toolCallId: row.toolCallId,
            iteration: row.iteration,
            argsJson: row.argsJson,
            status: 'succeeded',
            resultContent: row.resultContent ?? '',
            effectId: row.effectId,
        })
    }
    const receiptEffects: EffectReceiptRecord[] = [
        ...succeeded.map(
            (row): EffectReceiptRecord => ({
                toolName: row.toolName,
                argsJson: row.argsJson,
                status: 'recovered',
                effectId: row.effectId,
                iteration: row.iteration,
            }),
        ),
        ...executing.map(
            (row): EffectReceiptRecord => ({
                toolName: row.toolName,
                argsJson: row.argsJson,
                status: 'ambiguous-then-replayed',
                effectId: row.effectId,
                iteration: row.iteration,
            }),
        ),
    ]
    return { recoveredMap, receiptEffects }
}

/** One run waiting on a person's answer to `request_user_input` (live or durable). */
export interface PendingInteraction {
    runId: string
    interactionId: string
    kind: string
    prompt: string
    schema: unknown
    /** Typed questions of a structured call; absent for a legacy kind+schema request. */
    questions?: readonly InteractionQuestion[]
    task: string
    updatedAt: number
}

/** Options accepted by `ReactiveAgent.approveRun(runId, opts)`. */
export interface ApproveRunOptions {
    readonly reason?: string
    readonly gateId?: string
    /** Optional caller session id (e.g. chat session id) preserved across resume so session-scoped TrustGrants match. */
    readonly sessionId?: string
    /** Optional scoped TrustGrant persisted once on resume and used to re-evaluate held calls. */
    readonly grant?: TrustGrantApprovalPayload
    /** Optional per-item overrides for held calls in a batched approval pause. */
    readonly batchItemDecisions?: Readonly<
        Record<string, { readonly approve: boolean; readonly reason?: string }>
    >
}

/** Durable approval decision threaded into `runDurable` -> `approvalDecisionSlot`. */
export interface RunDurableApprovalDecision {
    readonly gateId: string
    readonly status: 'approved' | 'denied'
    readonly reason?: string
    readonly grant?: TrustGrantApprovalPayload
    readonly batchItemDecisions?: Readonly<
        Record<string, { readonly approve: boolean; readonly reason?: string }>
    >
    readonly agentId?: string
    readonly sessionId?: string
    readonly workspaceRoot?: string
}

/**
 * Shape of `ReactiveAgent.runDurable`'s params (the method itself stayed in
 * `reactive-agent.ts` because `run()` shares it; it takes this type).
 */
export interface RunDurableParams {
    readonly input: TaskInput
    readonly taskId?: string
    readonly runId: string
    readonly task: string
    readonly resume?: {
        readonly stateJson: string
        readonly decision?: RunDurableApprovalDecision
        readonly interaction?: { interactionId: string; valueJson: string }
        /** Tool effects a continued run already made (`resumeRun`): served from the journal, not run again. */
        readonly recovered?: ReturnType<typeof reconcileToolEffects>
    }
    /** The run's owner, kept when a resume recreates the run row. */
    readonly userId?: string
    readonly orgId?: string
    /** Per-run model override (Arc 1 Task 6) — bound as run slot `modelOverrideSlot`. */
    readonly modelOverride?: string
    /** Fork lineage (Arc 1 Task 6) — stamped onto the created run row. */
    readonly forkedFrom?: string
    readonly forkedAtIteration?: number
    /** Continuation lineage (`resumeRun` with `newRun`) — stamped onto the run row, the result and `run-started.config`. */
    readonly continuedFrom?: string
    /** Caller's file root, captured when the facade was built (see `makeDurableFacade`). */
    readonly fileRoot?: string | null
    /** The caller's per-run `workspace` (`run(task, { workspace })` on a durable agent). */
    readonly workspace?: string
    /** The caller's per-run skill pins (`run(task, { skills })` on a durable agent). */
    readonly skills?: SkillsRunOption['skills']
    /** The caller's to-do seed (`run(task, { initialTodo })` / `{ plan }` on a durable agent). */
    readonly initialTodo?: readonly TodoSeedItem[]
    /** Recon findings of the plan being executed (`run(task, { plan })`), carried like `initialTodo`. */
    readonly planFindings?: readonly PlanFinding[]
    /** The plan to run in a strategy (`run(task, { plan })`), carried like `initialTodo`. */
    readonly planExec?: PlanExecution
    /** Run only this strategy's planner (`agent.plan({ strategy })`), carried like `planExec`. */
    readonly planOnly?: PlanExecution['strategy']
    /** The caller's posture (`"plan"` ⇒ plan-only), carried like `initialTodo`. */
    readonly posture?: 'execute' | 'plan'
    /** The caller that started the run, recorded on `run-started.origin`. */
    readonly origin?: RunOrigin
    /** The tool posture the caller runs under (`run(task, { toolPosture })` on a durable agent), recorded on `run-started.config`. */
    readonly toolPosture?: ToolPosture
    /** Caller-supplied chat/session id; rides `task.metadata.context.sessionId` to kernel TrustGrant matching. */
    readonly sessionId?: string
    /** Iteration cap for this run (a loop-stop resume's `resumeMaxIterations`); rides `task.metadata.context.maxIterations`. */
    readonly maxIterations?: number
    /** Structured multi-turn `KernelMessage[]` seed (durable ChatSession); rides `task.metadata.context.sessionMessages`. */
    readonly sessionMessages?: readonly KernelMessage[]
}

/** Spread-ready forwarder of {@link RunDurableParams.maxIterations} into the run options (`{}` when absent). */
export const maxIterationsCarry = (p: { readonly maxIterations?: number }): { readonly maxIterations?: number } =>
    p.maxIterations !== undefined ? { maxIterations: p.maxIterations } : {}
