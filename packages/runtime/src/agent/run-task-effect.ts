/**
 * `ReactiveAgent.buildRunTaskEffect` — the core task-execution Effect builder —
 * moved out of `reactive-agent.ts` (#217 / HS-247) as the largest single method
 * (~400 LOC). The class keeps a thin private delegate that constructs the
 * {@link RunTaskDeps} object per call and forwards here.
 *
 * Function bodies were moved verbatim; class-state writes
 * (`_lastDebrief`, `_lastRunObservations`, `_lastReasoningSteps`) became explicit
 * setter dep closures so the class fields remain the single source of truth.
 * `parseJsonLoose` now lives in `engine/finalize/extract-object.ts` (shared with
 * the per-turn stream schema).
 *
 * D1 bridge family 4 (Quality program Task 11) boundary audit: this module's
 * public seam — `buildRunTaskEffect` — has returned
 * `Effect.Effect<AgentResult, Error>` since the #217 extraction, so the
 * family is already Effect-native at the module boundary. The remaining
 * Promise-boundary decisions, per site:
 *   - the receipt-signing site keeps its preserved `Effect.promise` boundary
 *     (it never surfaces rejections: the `.catch` degrades to the unsigned
 *     result on every arm);
 *   - the two debrief-fiber sites (lazy `debriefRich()` closure + the
 *     fire-and-forget dispose tracker) route through the shared shell bridge
 *     `runFacadeEffect` — provably identity-safe because BOTH arms discard
 *     every rejection value (the closure `.catch` resolves to the synchronous
 *     debrief, the tracker `.catch` is a no-op), so raw-vs-wrapper rejection
 *     identity is unobservable at those boundaries; they are tripwired in
 *     `packages/runtime/tests/seam-agent-run-task-facade.test.ts`;
 *   - the shell delegates in `reactive-agent.ts` KEEP their structure (the
 *     brief's STOP rule, not a forced fold): `run()` threads the killswitch
 *     AbortSignal as a `runPromise` options argument the shared bridge cannot
 *     carry (dropping it would change terminate() interrupt behavior —
 *     `terminate-aborts-inflight.test.ts` pins that flow); `runDurable`'s
 *     pipeline await is the preserved rejection-VALUE boundary family 3
 *     (#278) documented for its facade consumers (wrapper identity delivered
 *     verbatim through their `Effect.promise` dep boundary); `runEffect` is
 *     already Effect-typed at its public seam and its inner
 *     runtime-round-trip preserves the wrapper instance it has always
 *     delivered (folding it would change the public requirements signature).
 */

import {
    Effect,
    Either,
    Schema,
    Fiber,
} from 'effect'
import { ManagedRuntime } from 'effect'
import { durableStoreRef } from '../services/run-store-layer.js'
import type { RunStore } from '../services/run-store.js'
import { runFacadeEffect } from './run-facade-effect.js'
import { surfaceLoopStop, tapLoopStop } from '../engine/loop-stop-resume.js'
import { SESSION_ID_CONTEXT_KEY, todoSeedMetadata, TOOL_POSTURE_CONTEXT_KEY, type TodoSeedItem, type ToolPosture } from '../chat/todo-seed.js'
import { planExecContext, type PlanExecution } from './plan-executor.js'
import { SKILLS_ACTIVATE_CONTEXT_KEY } from '../runtime-skills-layer.js'
import { SESSION_MESSAGES_CONTEXT_KEY, type SessionMessagesOption } from './session-run-options.js'
import {
    generateTaskId,
    AgentId,
    TaskId,
    rootContext,
    type TrustReceipt,
    type EffectReceiptRecord,
    type RunOrigin,
} from '@reactive-agents/core'
import type {
    Task,
    TaskResult,
    TaskError,
    OutputFormat,
    TerminatedBy,
    TaskCurrentTurn,
    PlanFinding,
} from '@reactive-agents/core'
import { LLMService, lastFallbackExhaustedSlot, resolveCapability } from '@reactive-agents/llm-provider'
import { getRunSlot } from '@reactive-agents/core/internal/run-scope'
import { attachResultCause } from './run-contract.js'
import type { SchemaContract, ReasoningStep } from '@reactive-agents/reasoning'
import {
    groundedExtract,
    buildEvidenceCorpusFromSteps,
    groundFields,
} from '@reactive-agents/reasoning'
import { buildOutcomeCtx, deriveTaskOutcome, deriveMetadataToolCalls, terminalOutcomeFields, withObjectFailure } from '../engine/finalize/derive-outcome.js'
import { isPausedResult } from '../engine/finalize/run-finalize.js'
import { publishRunReceipt } from '../engine/finalize/receipt-event.js'
import { readRunCost, resultCost, withPostRunCost } from '../engine/finalize/run-cost.js'
import { appendTaskText, preflightTaskInput, taskInputText, toTaskInputPayload, type TaskInput } from './task-input.js'
import { resolveReceiptSigningKey, signReceipt } from '../receipt-signing.js'
import { projectAbstention } from '../engine/abstention-projection.js'
import { extractObjectFromAnswer, parseJsonLoose, providedValueViolation } from '../engine/finalize/extract-object.js'
import { chooseStructuredEngine } from '../engine/finalize/structured-route.js'
import { StructuredOutputError } from '../errors/structured-output-error.js'
import type { RuntimeErrors } from '../errors.js'
import type {
    AgentResult,
    AgentResultMetadata,
    AgentOutcome,
    OutputSchemaOptions,
} from '../builder/types.js'
import type { AgentDebrief } from '../debrief.js'
import { safeParseJson } from './_json.js'
import { observationsFromSteps, type ObservationStep } from '../chat/last-run-context.js'
import { resolveWorkspaceDir, startRun, type RunStateSpec } from '../engine/start-run.js'
import { reportCarriedTools, type DiscoveredToolsOption } from '../chat/discovered-tools-carry.js'
import { settleFromExit, withLiveApprover, type LiveApprovalCallback } from '../engine/human-gate.js'

/** Options of `buildRunTaskEffect` — mirrors the class method's inline options type verbatim. */
export interface RunTaskEffectOptions extends DiscoveredToolsOption, SessionMessagesOption {
    readonly taskId?: string
    readonly maxIterations?: number
    /** Chat environment-change notice; rides `task.metadata.context.environmentUpdate` to the run envelope. */
    readonly environmentUpdate?: string
    /** Run posture; `"plan"` rides `task.metadata.context.posture` to `rails.posture`. */
    readonly posture?: 'execute' | 'plan'
    /** Caller origin; rides `task.metadata.context.origin` to `run-started.origin`. */
    readonly origin?: RunOrigin
    /** Tool posture the caller runs under; rides `task.metadata.context.toolPosture` to `run-started.config.builder.toolPosture`. */
    readonly toolPosture?: ToolPosture
    /** Caller-supplied chat/session id; rides `task.metadata.context.sessionId` to kernel TrustGrant matching. */
    readonly sessionId?: string
    /** A prior to-do list (a plan's checklist); rides `task.metadata.context.initialTodo` to `rails.initialAdvisory`. */
    readonly initialTodo?: readonly TodoSeedItem[]
    /** Recon findings of the plan being executed; ride `task.metadata.context.planFindings` to `rails.planFindings`. */
    readonly planFindings?: readonly PlanFinding[]
    /** A plan to run in a strategy; rides `task.metadata.context.planExec` (see `plan-executor.ts`). */
    readonly planExec?: PlanExecution
    /** Run only this strategy's planner (`agent.plan({ strategy })`); rides `task.metadata.context.planOnly`. */
    readonly planOnly?: PlanExecution['strategy']
    /** The typed current turn (input before history was folded in); rides `task.metadata.currentTurn`. */
    readonly currentTurn?: TaskCurrentTurn
    readonly durableRunId?: string
    /** Fork lineage (Arc 1 Task 6) — threaded from `runDurable`/`fork()` so the trust receipt (Task 8) can surface it. */
    readonly forkedFrom?: string
    /** Continuation lineage (`resumeRun` with `newRun`); rides `task.metadata.context.continuedFrom` to `run-started.config` and onto the result. */
    readonly continuedFrom?: string
    /**
     * Durable tool-effect reconciliation ledger (GH #262) — threaded by the
     * resume path (`resumeRun`) from the crashed run's `run_effects` rows so
     * the trust receipt binds recovered/ambiguous effects to their stable
     * identity. Absent on every ordinary run.
     */
    readonly recoveredToolEffects?: readonly EffectReceiptRecord[]
    /**
     * File root captured at a synchronous public entry (the durable facades
     * run this builder on a fiber, where the caller's AsyncLocalStorage root
     * is not reliable; `null`: captured, none). Absent: `startRun` captures
     * it here.
     */
    readonly fileRoot?: string | null
    /**
     * The caller's per-run working directory (`run(task, { workspace })`).
     * Validated here; an invalid value fails the run with `ToolsOptionError`
     * before anything executes. Wins over the builder workspace and `fileRoot`.
     */
    readonly workspace?: string
    /** Per-run skill pins (`run(task, { skills: { activate } })` via `skillsCarry`); ride `task.metadata.context.skillsActivate`. */
    readonly skillsActivate?: readonly string[]
    /** Per-run state the entry binds into the run scope (controller, resume, model override...). */
    readonly runState?: RunStateSpec
    /**
     * `run(task, { onApproval })`: answers this run's LIVE approval waits
     * (`mode: "detach"` without durable runs, engine/human-gate.ts). The
     * durable pause loop (`driveApprovals`) uses the same callback.
     */
    readonly onApproval?: LiveApprovalCallback
}

/**
 * Explicit dependency surface — exactly the `ReactiveAgent` fields/methods the
 * moved `buildRunTaskEffect` body reads/writes.
 */
export interface RunTaskDeps {
    readonly agentId: string
    readonly engine: {
        execute: (
            task: Task
        ) => Effect.Effect<TaskResult, RuntimeErrors | TaskError>
    }
    /**
     * The agent's ManagedRuntime. This module never runs an effect through it
     * directly — the field is forwarded to the shared family bridge
     * (`runFacadeEffect`, whose runtime parameter is deliberately
     * requirement-generic by design). ManagedRuntime is contravariant in its requirement type, so
     * a `never`-typed field would not flow into that bridge; `unknown` is the
     * tightest requirement type that does, and the bridge's own effect
     * (`Fiber.join`, `R = never`) never needs more.
     */
    readonly runtime: ManagedRuntime.ManagedRuntime<unknown, never>
    /** Runtime configuration snapshot (the class's private `config` field). */
    readonly config: Record<string, unknown>
    readonly outputSchemaConfig?: {
        readonly contract: SchemaContract<unknown>
        readonly options: OutputSchemaOptions
    }
    readonly durableResume?: { readonly dir: string; readonly store?: RunStore; readonly configHash: string }
    /** Whether `.withTools()` (or `.withDocuments()`) was called at build (the class's `_enableTools`). */
    readonly enableTools: boolean
    readonly setTaskDescription?: (desc: string) => void
    /** The class `_pendingDebriefs` Set, passed by reference (dispose() joins it). */
    readonly pendingDebriefs: Set<
        Fiber.RuntimeFiber<{ debrief?: AgentDebrief; tokensUsed: number }, never>
    >
    /** Setter closure: the class's `_lastDebrief` stays the single source of truth. */
    readonly setLastDebrief: (debrief: AgentDebrief) => void
    /** Setter closure: the class's `_lastRunObservations` stays the single source of truth. */
    readonly setLastRunObservations: (observations: string[]) => void
    /** Setter closure: the class's `_lastReasoningSteps` stays the single source of truth. */
    readonly setLastReasoningSteps: (steps: ReasoningStep[]) => void
    /** Pure `buildSchemaSteering` from `agent/schema-steering.ts` (shared with `streamObject`). */
    readonly buildSchemaSteering: (contract: SchemaContract<unknown>) => string
}

/**
 * Core task execution Effect (requires services from the agent's ManagedRuntime).
 * Moved verbatim from `ReactiveAgent.buildRunTaskEffect`.
 */
export const buildRunTaskEffect = (
    deps: RunTaskDeps,
    input: TaskInput,
    options?: RunTaskEffectOptions
): Effect.Effect<AgentResult, Error> => {
    const inputText = taskInputText(input)
    // Per-run workspace: refuse a bad directory before the run starts.
    const workspace = options?.workspace !== undefined ? resolveWorkspaceDir(options.workspace, 'run({ workspace })') : undefined
    if (workspace !== undefined && Either.isLeft(workspace)) return Effect.fail(workspace.left)

    // Pre-set the task description so sub-agents spawned on the first iteration
    // have access to the full user prompt (including phone numbers, URLs, etc.)
    deps.setTaskDescription?.(inputText.slice(0, 500))

    const taskId = options?.taskId
        ? Schema.decodeSync(TaskId)(options.taskId)
        : generateTaskId()
    // Remembers the run's last checkpoint (a loop-stopped run's terminal state) so the stop can be surfaced below.
    const readLoopStop = tapLoopStop(options?.runState?.runController)

    // Steer the agent to emit schema-shaped JSON when a schema is configured.
    // This lets parse-first (below) skip the extra LLM extraction call on the
    // happy path — same pattern used by streamObject.
    const steeredInput = deps.outputSchemaConfig
        ? appendTaskText(input, deps.buildSchemaSteering(deps.outputSchemaConfig.contract))
        : input

    const task: Task = {
        id: taskId,
        agentId: Schema.decodeSync(AgentId)(deps.agentId),
        type: 'query' as const,
        input: toTaskInputPayload(steeredInput),
        priority: 'medium' as const,
        status: 'pending' as const,
        metadata: {
            tags: [],
            ...(options?.currentTurn ? { currentTurn: options.currentTurn } : {}),
            ...(options?.maxIterations !== undefined || options?.environmentUpdate || options?.posture === 'plan' || options?.origin !== undefined || options?.toolPosture !== undefined || options?.sessionId !== undefined || options?.continuedFrom !== undefined || options?.skillsActivate?.length || options?.initialTodo?.length || options?.planFindings?.length || options?.planExec || options?.planOnly || options?.sessionMessages?.length
                ? {
                      context: {
                          ...todoSeedMetadata(options.initialTodo, options.planFindings).context,
                          ...planExecContext(options),
                          ...(options.maxIterations !== undefined ? { maxIterations: options.maxIterations } : {}),
                          ...(options.environmentUpdate ? { environmentUpdate: options.environmentUpdate } : {}),
                          ...(options.posture === 'plan' ? { posture: options.posture } : {}),
                          ...(options.origin !== undefined ? { origin: options.origin } : {}),
                          ...(options.toolPosture !== undefined ? { [TOOL_POSTURE_CONTEXT_KEY]: options.toolPosture } : {}),
                          ...(options.sessionId !== undefined && options.sessionId.length > 0 ? { [SESSION_ID_CONTEXT_KEY]: options.sessionId } : {}),
                          ...(options.continuedFrom !== undefined ? { continuedFrom: options.continuedFrom } : {}),
                          ...(options.skillsActivate?.length ? { [SKILLS_ACTIVATE_CONTEXT_KEY]: [...options.skillsActivate] } : {}),
                          ...(options.sessionMessages?.length ? { [SESSION_MESSAGES_CONTEXT_KEY]: options.sessionMessages } : {}),
                      },
                  }
                : {}),
        },
        createdAt: new Date(),
    }

    return Effect.zipRight(preflightTaskInput(input, deps.config.provider, deps.config.model), deps.engine.execute(task)).pipe(
        Effect.flatMap((result: TaskResult) => {
            const r = result as TaskResult & {
                format?: OutputFormat
                terminatedBy?: TerminatedBy
                debrief?: AgentDebrief
                evidenceDelta?: number
                outcome?: AgentOutcome
                awaitingApprovalFor?: {
                    gateId: string
                    toolName: string
                    args: unknown
                    pauseReasonKind?: import('@reactive-agents/core').PauseReasonKind
                    effect?: string
                    reason?: string
                    batch?: import('@reactive-agents/core').PendingApprovalBatch
                }
                awaitingInteractionFor?: { interactionId: string; kind: string; prompt: string; schemaJson: string }
            }
            // Derive toolCalls from reasoning steps so consumers don't
            // have to filter `metadata.reasoningSteps` themselves. The
            // public AgentResult never exposed steps until now — task
            // gate / eval scripts were reading `result.steps` (undefined)
            // and seeing empty toolCalls arrays even when tools ran.
            const rawMetadata = r.metadata as AgentResultMetadata
            const reasoningSteps = (rawMetadata as { reasoningSteps?: ReadonlyArray<{
                readonly id?: string
                readonly type: string
                readonly content: string
                readonly metadata?: Record<string, unknown>
            }> }).reasoningSteps
            const runLedger = (rawMetadata as { runLedger?: ReadonlyArray<import('../types.js').RunLedgerEntryShape> }).runLedger
            const derivedToolCalls = deriveMetadataToolCalls(runLedger)
            const enrichedMetadata: AgentResultMetadata = {
                ...rawMetadata,
                ...(reasoningSteps !== undefined ? { reasoningSteps } : {}),
                ...(derivedToolCalls.length > 0 ? { toolCalls: derivedToolCalls } : {}),
            }
            // Rich LLM debrief: the engine forks it off the critical path and
            // attaches the fiber here. debriefRich() awaits it lazily; the
            // fiber is tracked so dispose() joins it (no dropped persist).
            const debriefFiber = (r as { _debriefFiber?: Fiber.RuntimeFiber<{ debrief?: AgentDebrief; tokensUsed: number }, never> })._debriefFiber
            // Trust receipt (Arc 1 Task 8) — graded evidence about HOW the
            // answer was produced, computed from in-memory run data (works
            // without tracing). See @reactive-agents/core's TrustReceipt
            // JSDoc: NOT a truth certificate.
            // Receipts belong to TERMINAL results only: a run paused for
            // approval/interaction is unfinished — grading it now would
            // stamp a misleading verdict, and the resumed run produces its
            // own receipt on completion. Mirrors the TrustEvent pause
            // suppression in engine/execute-stream.ts.
            const isPausedRun = isPausedResult(r)
            // Single terminal-outcome computation (FM-4 part 1) — shared
            // with execute-stream.ts's runStream() path via
            // deriveTaskOutcome (engine/finalize/derive-outcome.ts), so
            // the two paths cannot silently diverge on deliverables,
            // goalAchieved, or the trust receipt. Computed unconditionally
            // (pure function, no side effects) — but `isPausedRun` is
            // threaded through so deriveTaskOutcome itself suppresses
            // `deliverables` (and, transitively, `goalAchieved`'s
            // deliverable-evidence upgrade) on a paused run — see
            // DeriveTaskOutcomeCtx.isPausedRun's JSDoc for why this must
            // happen INSIDE the shared function rather than only being
            // gated by the RECEIPT discard below: a paused run with
            // declared-but-not-yet-produced deliverables would otherwise
            // read as a definitive "goal not achieved" (false) instead of
            // the correct ambiguous (null). goalAchieved is still
            // reported on paused runs, matching prior behavior (it falls
            // back to the terminatedBy-only heuristic).
            // The context comes from `buildOutcomeCtx`, shared with the
            // streaming site. Durable tool-effect reconciliation (GH #262):
            // the resume path threads the crashed run's effect rows through
            // `recoveredToolEffects` so the receipt surfaces them.
            const requiredTools = (deps.config['requiredTools'] as { tools?: readonly string[] } | undefined)?.tools
            const taskContract = deps.config['taskContract'] as import('@reactive-agents/core').TaskContract | undefined
            const outcome = deriveTaskOutcome(r, buildOutcomeCtx(
                {
                    ...(requiredTools !== undefined ? { requiredTools } : {}),
                    ...(taskContract !== undefined ? { taskContract } : {}),
                    model: deps.config.model,
                    provider: deps.config.provider,
                },
                inputText,
                {
                    ...(options?.posture !== undefined ? { posture: options.posture } : {}),
                    ...(deps.durableResume?.configHash !== undefined ? { configHash: deps.durableResume.configHash } : {}),
                    ...(options?.forkedFrom !== undefined ? { forkedFrom: options.forkedFrom } : {}),
                    ...(options?.recoveredToolEffects !== undefined ? { recoveredToolEffects: options.recoveredToolEffects } : {}),
                    isPausedRun,
                },
            ))
            const goalAchieved = outcome.goalAchieved
            // A receipt belongs to a TERMINAL result only — suppressed
            // separately here even though `isPausedRun` already forced
            // `deliverables`/`goalAchieved`'s upgrade off inside
            // deriveTaskOutcome, because the receipt carries other
            // terminal-only evidence (tool calls, interventions,
            // verifier verdict) that shouldn't be stamped on an
            // unfinished run either.
            const receipt: TrustReceipt | undefined = isPausedRun ? undefined : outcome.receipt
            const agentResult: AgentResult = {
                output: String(r.output ?? ''),
                // A durable pause (status below) is not a terminal result.
                ...terminalOutcomeFields(isPausedRun && options?.durableRunId !== undefined, r),
                taskId: String(r.taskId),
                agentId: String(r.agentId),
                metadata: enrichedMetadata,
                ...(receipt !== undefined ? { receipt } : {}),
                ...(r.format !== undefined ? { format: r.format } : {}),
                goalAchieved,
                ...(projectAbstention(r) !== undefined
                    ? { abstention: projectAbstention(r) }
                    : {}),
                // Durable HITL (Phase D): when the run paused for human approval,
                // surface status + the pending action (with the durable runId so
                // callers can approveRun/denyRun it). durableRunId is threaded by
                // the run()/resume durable wrapper; absent on non-durable runs.
                ...(r.awaitingApprovalFor !== undefined && options?.durableRunId !== undefined
                    ? {
                          status: 'awaiting-approval' as const,
                          pendingApproval: {
                              runId: options.durableRunId,
                              gateId: r.awaitingApprovalFor.gateId,
                              toolName: r.awaitingApprovalFor.toolName,
                              args: r.awaitingApprovalFor.args,
                              ...(r.awaitingApprovalFor.pauseReasonKind !== undefined
                                  ? { pauseReasonKind: r.awaitingApprovalFor.pauseReasonKind }
                                  : {}),
                              ...(r.awaitingApprovalFor.effect !== undefined
                                  ? { effect: r.awaitingApprovalFor.effect }
                                  : {}),
                              ...(r.awaitingApprovalFor.reason !== undefined
                                  ? { reason: r.awaitingApprovalFor.reason }
                                  : {}),
                              ...(r.awaitingApprovalFor.batch !== undefined
                                  ? { batch: r.awaitingApprovalFor.batch }
                                  : {}),
                          },
                      }
                    : {}),
                // Agentic-UI interaction rail (Task 10): when the run paused
                // for user interaction, surface status + the pending
                // interaction (with the durable runId so callers can
                // respondToInteraction it). Mirrors awaitingApprovalFor above.
                ...(r.awaitingInteractionFor !== undefined && options?.durableRunId !== undefined
                    ? {
                          status: 'awaiting-interaction' as const,
                          pendingInteraction: {
                              runId: options.durableRunId,
                              interactionId: r.awaitingInteractionFor.interactionId,
                              kind: r.awaitingInteractionFor.kind,
                              prompt: r.awaitingInteractionFor.prompt,
                              schema: safeParseJson(r.awaitingInteractionFor.schemaJson),
                          },
                      }
                    : {}),
                ...(r.debrief !== undefined ? { debrief: r.debrief } : {}),
                ...(r.evidenceDelta !== undefined ? { evidenceDelta: r.evidenceDelta } : {}),
                ...(debriefFiber
                    ? {
                          // Task 11 (D1 family 4): shared-bridge conversion.
                          // The join's error channel is `never` and every
                          // rejection arm (typed failure, defect, interrupt)
                          // is discarded below — raw-vs-wrapper rejection
                          // identity is unobservable at this boundary, so
                          // routing it through the bridge is value-flow
                          // identical by construction (pinned in
                          // seam-agent-run-task-facade.test.ts).
                          debriefRich: () =>
                              runFacadeEffect(deps.runtime, Fiber.join(debriefFiber))
                                  .then((res) => res.debrief ?? r.debrief)
                                  .catch(() => r.debrief),
                      }
                    : {}),
                // The run's final cost: the value finalize attached (the same
                // one RunCostFinalized carries). A lost debrief join resolves
                // to the answer's spend flagged incomplete, never a rejection.
                totalCost: () =>
                    runFacadeEffect(deps.runtime, readRunCost(r) ?? Effect.succeed(resultCost(r.metadata)))
                        .catch(() => ({ usd: resultCost(r.metadata).usd, complete: false })),
                ...(r.error !== undefined ? { error: r.error } : {}),
            }
            // Capture debrief for use as context in subsequent chat() calls.
            // result.debrief is the instant deterministic fallback.
            if (agentResult.debrief) deps.setLastDebrief(agentResult.debrief)

            // Track the fiber for dispose(); upgrade _lastDebrief to the rich
            // version once it resolves; deregister when done (fire-and-forget).
            if (debriefFiber) {
                deps.pendingDebriefs.add(debriefFiber)
                // Task 11 (D1 family 4): shared-bridge conversion — the
                // tracker's only observable effects are the success-arm
                // upgrade of _lastDebrief and the pendingDebriefs cleanup;
                // rejections are discarded (no-op catch) so the bridge's
                // raw-vs-wrapper rejection difference cannot surface to any
                // caller (pinned in seam-agent-run-task-facade.test.ts).
                void runFacadeEffect(deps.runtime, Fiber.join(debriefFiber))
                    .then((res) => {
                        if (res.debrief) deps.setLastDebrief(res.debrief)
                    })
                    .catch(() => {})
                    .finally(() => {
                        deps.pendingDebriefs.delete(debriefFiber)
                    })
            }
            // Capture reasoning context so chat() has access to actual data.
            // Includes: tool observations + agent analysis thoughts (which contain
            // the synthesized data from tool results, not just compressed previews).
            deps.setLastRunObservations(
                observationsFromSteps(((r.metadata as { reasoningSteps?: readonly unknown[] } | undefined)?.reasoningSteps ??
                    []) as readonly ObservationStep[]),
            )
            // Reuses the SAME `reasoningSteps` variable (and its existing
            // single-assertion cast pattern, see buildEvidenceCorpusFromSteps
            // below) rather than the narrower inline-typed `steps` local
            // above — avoids introducing a new `as unknown as` double-cast
            // site (WS-5b ceiling, packages/runtime/test/as-unknown-as-ceiling.test.ts).
            deps.setLastReasoningSteps((reasoningSteps ?? []) as readonly ReasoningStep[] as ReasoningStep[])

            // ── Structured output extraction (Task 1.4 / 1.5) ───────────
            const outputSchemaConfig = deps.outputSchemaConfig
            if (!outputSchemaConfig) {
                return Effect.succeed(agentResult)
            }
            // Task 1.5 / 2.5: resolve the fast/grounded route before extracting.
            // LLMService is in the ManagedRuntime context (same requirement as
            // extractObjectFromAnswer / groundedExtract), so we can flatMap over it here.
            // Build evidence corpus from reasoning steps — used by the grounded engine.
            // reasoningSteps is already captured above; we cast to ReasoningStep[] for
            // buildEvidenceCorpusFromSteps (only accesses type/content/metadata fields
            // that are present on the inline type captured at line ~793).
            const evidenceCorpus = buildEvidenceCorpusFromSteps(
                (reasoningSteps ?? []) as readonly ReasoningStep[]
            )
            // ── Parse-first: try to extract the object from the agent's own
            // answer before touching the LLM. The steering injected above
            // (buildSchemaSteering) makes the agent emit schema-shaped JSON
            // directly, so on the happy path this succeeds and we skip the
            // extra extraction LLM call entirely (~28s on local models).
            const parsedLoose = parseJsonLoose(agentResult.output)
            const directValidation = parsedLoose !== null
                ? outputSchemaConfig.contract.validate(parsedLoose)
                : null

            const onParseFail = outputSchemaConfig.options.onParseFail ?? 'degrade'

            if (directValidation?.ok === true) {
                // ── Happy path: agent already emitted valid JSON — zero extra LLM calls.
                // For grounded mode we still compute provenance/confidence via groundFields
                // (pure function, no LLM) so callers get the expected grounding fields.
                // Arrays are skipped for grounding (no top-level Object.entries).
                const jsonSchema = outputSchemaConfig.contract.toJsonSchema()
                const isTopLevelObject = !jsonSchema || jsonSchema["type"] === "object"
                const needsGrounding = (() => {
                    // Determine if grounded mode would have been selected, but we need
                    // to avoid an LLM call just for the engine choice. Use a synchronous
                    // heuristic: mode === "grounded" explicitly always needs grounding;
                    // "auto" and "fast" don't need groundFields on parse-first success.
                    return outputSchemaConfig.options.mode === 'grounded'
                })()

                if (needsGrounding && isTopLevelObject && typeof parsedLoose === 'object' && parsedLoose !== null && !Array.isArray(parsedLoose)) {
                    // Pure provenance computation — no LLM call.
                    const grounded = groundFields(
                        parsedLoose as Record<string, unknown>,
                        evidenceCorpus
                    )
                    const result: AgentResult = {
                        ...agentResult,
                        object: directValidation.value,
                        provenance: grounded.provenance,
                        confidence: grounded.confidence,
                    }
                    return Effect.succeed(result)
                }
                return Effect.succeed({
                    ...agentResult,
                    object: directValidation.value,
                } satisfies AgentResult)
            }

            // The answer is JSON whose provided values break the contract (e.g. an
            // out-of-enum member): report that, never let extraction rewrite it.
            const violation = providedValueViolation(parsedLoose, directValidation)
            if (violation !== undefined) {
                return onParseFail === 'throw'
                    ? Effect.fail(new StructuredOutputError({ rawText: agentResult.output, issues: [violation] }))
                    : Effect.succeed({ ...agentResult, objectError: violation } satisfies AgentResult)
            }

            // ── Fallback: parse-first missed — run the LLM extraction pipeline.
            // This preserves all existing behavior for prose answers / model
            // non-compliance, and handles onParseFail:"throw" correctly.
            return LLMService.pipe(
                Effect.flatMap((llm) => llm.getStructuredOutputCapabilities()),
                Effect.flatMap((structCaps) => {
                    const engine = chooseStructuredEngine({
                        mode: outputSchemaConfig.options.mode ?? 'auto',
                        nativeJsonMode: structCaps.nativeJsonMode,
                        toolsRegistered: deps.enableTools,
                        // Known model = a shipped capability entry (static table / probe /
                        // user override). An unknown model resolves to the conservative
                        // fallback and routes to the grounded repair path.
                        calibrated: isKnownModel(deps.config.provider, deps.config.model, deps.config['numCtx']),
                    })
                    if (engine === 'grounded') {
                        // ── Task 2.5: grounded engine path ───────────────────────────────
                        // groundedExtract error channel is `never`; all failures degrade to
                        // { objectError }. We translate objectError → thrown error here when
                        // onParseFail === "throw" (callers expect StructuredOutputError).
                        return groundedExtract({
                            contract: outputSchemaConfig.contract,
                            finalAnswer: agentResult.output,
                            evidenceCorpus,
                            onParseFail,
                            abstainBelow: outputSchemaConfig.options.abstainBelow,
                            traceContext: { taskId: String(r.taskId) },
                        }).pipe(
                            Effect.flatMap((g) => {
                                if (g.objectError !== undefined && onParseFail === 'throw') {
                                    return Effect.fail(new StructuredOutputError({
                                        rawText: agentResult.output,
                                        issues: [g.objectError],
                                    }))
                                }
                                const result: AgentResult = {
                                    ...agentResult,
                                    ...(g.object !== undefined ? { object: g.object } : {}),
                                    ...(g.objectError !== undefined ? { objectError: g.objectError } : {}),
                                    ...(g.provenance !== undefined ? { provenance: g.provenance } : {}),
                                    ...(g.confidence !== undefined ? { confidence: g.confidence } : {}),
                                    ...(g.abstained !== undefined ? { abstained: g.abstained } : {}),
                                }
                                return Effect.succeed(result)
                            })
                        )
                    }
                    // ── Fast path (auto → fast) ───────────────────────────────────────
                    return extractObjectFromAnswer({
                        contract: outputSchemaConfig.contract,
                        finalAnswer: agentResult.output,
                        onParseFail,
                        traceContext: { taskId: String(r.taskId) },
                    }).pipe(
                        Effect.map((extracted) => ({
                            ...agentResult,
                            ...(extracted.object !== undefined ? { object: extracted.object } : {}),
                            ...(extracted.objectError !== undefined ? { objectError: extracted.objectError } : {}),
                            ...(extracted.objectReport !== undefined ? { objectReport: extracted.objectReport } : {}),
                        } satisfies AgentResult)),
                        // If onParseFail: "throw" let StructuredOutputError propagate as-is.
                        // If "degrade" extractObjectFromAnswer already catches and returns
                        // { objectError } in the success channel — nothing extra needed.
                        Effect.catchTag('StructuredOutputError', (e: StructuredOutputError) =>
                            Effect.fail(e)
                        ),
                    )
                }),
            )
        }),
        // A result with `objectError` never delivered the typed value: failed run, one rule shared with runStream.
        Effect.map(withObjectFailure),
        // The extraction above runs after the engine's meter settled: meter it
        // into the run's final cost (RunCostFinalized + totalCost(), which wait
        // for it). metadata.cost stays the engine's settled spend.
        withPostRunCost(String(taskId), deps.outputSchemaConfig !== undefined),
        // Trust receipt signing (Arc 1 Task 9) — optional, additive. Signs
        // the ALREADY-COMPUTED receipt (attached above, whichever branch
        // produced this result) with the configured Ed25519 key, if any.
        // Never fails the run: signing errors degrade to an unsigned
        // receipt rather than surfacing a spurious failure to the caller.
        // See receipt-signing.ts's honest-claims note — the signature
        // certifies provenance/integrity of the receipt, never the
        // correctness of `result.output`.
        // Task 11: PRESERVED BOUNDARY — this `Effect.promise` wrapper is the
        // template's preserved form; the inner `.catch` degrades every
        // signing rejection to the unsigned result, so the value flow is
        // independent of rejection identity either way.
        Effect.flatMap((result: AgentResult): Effect.Effect<AgentResult, never> => {
            const key = resolveReceiptSigningKey(deps.config['receiptSigningKey'])
            const receipt = result.receipt
            if (!key || !receipt) return Effect.succeed(result)
            return Effect.promise(() =>
                signReceipt(receipt, key)
                    .then((signed) => ({ ...result, receipt: signed }) satisfies AgentResult)
                    .catch(() => result)
            )
        }),
        // The final (signed) receipt goes on the bus: RunReceiptRecorded, once per terminal run.
        Effect.tap((result: AgentResult) =>
            publishRunReceipt({ taskId: result.taskId, agentId: result.agentId, receipt: result.receipt })),
        // Durable runs: surface the run id and, when a loop guard stopped the run, its stop summary + resumable flag.
        Effect.flatMap((result: AgentResult) =>
            surfaceLoopStop(result, {
                ...(options?.durableRunId !== undefined ? { runId: options.durableRunId } : {}),
                ...(options?.continuedFrom !== undefined ? { continuedFrom: options.continuedFrom } : {}),
                ...(deps.durableResume !== undefined ? durableStoreRef(deps.durableResume) : {}),
                record: readLoopStop(),
            })),
        // Carry any provider-fallback exhaustion cause into failed results so
        // `run()` preserves `LLMProviderFallbackExhaustedError` across string-formatted kernel stops.
        Effect.tap((result: AgentResult) =>
            result.success
                ? Effect.void
                : getRunSlot(lastFallbackExhaustedSlot).pipe(
                      Effect.tap((box) =>
                          Effect.sync(() => {
                              if (box.current !== null) attachResultCause(result, box.current)
                          }),
                      ),
                      Effect.asVoid,
                  )),
        Effect.mapError(
            (e: RuntimeErrors | TaskError | Error) =>
                e instanceof Error ? e : new Error('message' in e ? (e as { message: string }).message : String(e))
        ),
        // A run that waited at the live human gate hands its final result to
        // whoever answered it (`approveRun`), success or failure alike.
        Effect.onExit((exit) => settleFromExit(String(taskId), exit)),
        withLiveApprover(String(taskId), options?.onApproval),
        // Chat carry: the run's discovered and used tools go back to the
        // session, read inside the run scope (success or failure alike).
        Effect.onExit(reportCarriedTools(options?.onDiscoveredTools)),
        // The run's root entry (engine/start-run.ts): built synchronously here,
        // so run(), runEffect() and runDurable capture the file root active
        // where they were called (facades pass theirs as options.fileRoot).
        startRun({
            context: rootContext(String(taskId), deps.agentId),
            ...(options?.fileRoot !== undefined ? { fileRoot: options.fileRoot } : {}),
            ...(workspace !== undefined ? { workspace: workspace.right } : {}),
            ...(options?.runState !== undefined || options?.discoveredTools?.length
                ? { state: { ...options?.runState, ...(options?.discoveredTools?.length ? { carriedDiscoveredTools: options.discoveredTools } : {}) } }
                : {}),
        })
    ) as Effect.Effect<AgentResult, Error>
}

/**
 * True when (provider, model) resolves to a real capability entry rather than the conservative fallback.
 * `numCtx` is this agent's declared window (`.withModel({ numCtx })`), applied per call, never global.
 */
function isKnownModel(provider: unknown, model: unknown, numCtx: unknown): boolean {
  if (typeof provider !== "string" || typeof model !== "string" || !provider || !model) return false
  const userNumCtx = typeof numCtx === "number" ? numCtx : undefined
  return resolveCapability(provider, model, { userNumCtx }).source !== 'fallback'
}
